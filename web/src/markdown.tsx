/**
 * Markdown as the web UI shows it: what agents, people and other parties' instances write.
 *
 * The text is another party's — a message may come from a linked instance and a desk report from a
 * stranger — so nothing here turns it into HTML. `marked`'s lexer gives a token tree (no HTML
 * string, no `dangerouslySetInnerHTML` anywhere in this file), and each token is rendered as React
 * elements by the rules below:
 *
 * - Raw HTML in the source is shown as the text it is, never parsed.
 * - A link is followed only for `http`, `https` and `mailto`, and only away from this app: a
 *   relative or same-origin link, and anything else (`javascript:`, `data:`, and `know://`, which
 *   has its own affordance elsewhere), is shown as its words and its URL, both as text. The only
 *   in-app links are the entry and task ids this file finds itself. A followed link opens in a new
 *   tab with `rel="noopener noreferrer"`, and its host is shown beside the text unless the text the
 *   reader sees is that same host, so a link cannot pretend to go somewhere else.
 * - An image is NOT loaded: fetching it would tell its server the reader's address and when they
 *   read the message. It is shown as a link to the image with its alt text.
 * - Bidirectional overrides are taken out of every piece of rendered text, and the pieces are
 *   isolated from each other in the stylesheet, so that the words cannot reorder their surroundings
 *   or the host label. View source and the code block's Copy are the exception: those are the text
 *   as it arrived, byte for byte, with the reordering held off by the stylesheet instead.
 * - A link that sends mail shows the address it sends to unless the words are that address.
 * - Nothing is fetched while rendering. An entry or task id becomes an in-app link, which resolves
 *   when it is clicked.
 *
 * The text is also someone else's in size and shape, and the lexer recurses once per level of
 * nesting: the bounds below are counted before anything is handed to it, because a stack overflow
 * inside the lexer does not always arrive as an exception — in Chromium a line of a thousand list
 * markers ends the renderer process, which no `catch` and no error boundary can undo.
 *
 * Styling is through the variables in `markdown.css` alone, so that this survives the move to
 * another component library.
 */
import { marked, type Token, type Tokens } from "marked";
import { createContext, type JSX, lazy, type ReactNode, Suspense, useContext, useId, useMemo, useState } from "react";
import { destination, saysDestination, strip } from "./link-label.ts";
import { entryHref, taskHref } from "./route.ts";
import { entryBlocks } from "./views/knowledge/snippets.ts";
import "./markdown.css";

/** Schemes a link may be followed for. Everything else is shown as text. */
const FOLLOWED = new Set(["http:", "https:", "mailto:"]);
/**
 * The most text lexed and rendered at once; the rest is shown as it was written, once asked for.
 * This is the cap the daemon puts on a message body, a task description and an inbox reply
 * (`protocol/index.ts`), so all of those are rendered whole, and only an entry field — which is not
 * capped at all — is cut. The lexer is worse than linear: measured under bun 1.4.5 on this machine,
 * 8,000 characters of prose lex in about 5 ms and 20,000 in 27 ms, and 20,000 characters of
 * whitespace in 100 ms. A megabyte of entry field used to build 180,504 DOM nodes to be clipped by
 * the stylesheet; it now builds the first 8,000 characters' worth.
 */
const LEX_LIMIT = 8_000;
/**
 * Block nesting (`>` and list markers at the start of a line) allowed before lexing. marked
 * recurses once per level, and `>` × 2,000 overflows the stack; two dozen is past anything written
 * by hand — a quoted reply chain is a handful deep — and far below where the recursion hurts.
 */
const MAX_DEPTH = 24;
/**
 * Emphasis and link delimiters allowed in one paragraph, each of which can open a token the lexer
 * recurses into: `*a ` × 1,990 nests that deep and overflows. A table row of sixteen bold cells
 * uses thirty-two, so this leaves written text alone while keeping the recursion in the hundreds.
 */
const MAX_MARKS = 192;
/**
 * Depth at which rendering stops recursing and shows the rest as it was written. Blocks are already
 * bounded above; this is what inline emphasis, which nests inside one line, can reach, and it keeps
 * React's own recursion over the tree shallow.
 */
const MAX_RENDER_DEPTH = 64;
/** Past this many rendered lines the block is collapsed until the reader asks for the rest. */
const LONG_LINES = 16;
/** Characters a line fits before it wraps, for the estimate that decides the collapse. */
const WRAP = 80;
/**
 * How much of a text a preview is taken from. A preview is one line of at most `max` characters, so
 * reading further only costs time — and this is the bound that keeps a 300,000-character field from
 * being walked again for every row of a list on every render.
 */
const PREVIEW_SCAN = 20_000;

/**
 * How many blocks a line opens: `>` for a quote, `-`, `*`, `+` or `1.` for a list item. `charAt`
 * rather than indexing: past the end of the line it is the empty string, which is no marker.
 */
function blockDepth(line: string): number {
	let depth = 0;
	let i = 0;
	while (i < line.length) {
		while (line.charAt(i) === " " || line.charAt(i) === "\t") i++;
		if (line.charAt(i) === ">") {
			depth++;
			i++;
			continue;
		}
		const marker = line.charAt(i);
		const after = line.charAt(i + 1);
		if ((marker === "-" || marker === "*" || marker === "+") && (after === " " || after === "\t")) {
			depth++;
			i += 2;
			continue;
		}
		let digits = i;
		while (digits - i < 9 && line.charAt(digits) >= "0" && line.charAt(digits) <= "9") digits++;
		const dot = line.charAt(digits);
		if (digits > i && (dot === "." || dot === ")") && (line.charAt(digits + 1) === " " || line.charAt(digits + 1) === "\t")) {
			depth++;
			i = digits + 2;
			continue;
		}
		break;
	}
	return depth;
}

/** Whether the text is within the bounds above, counted in one pass that does not itself recurse. */
function lexable(text: string): boolean {
	let marks = 0;
	for (const line of text.split("\n")) {
		if (blockDepth(line) > MAX_DEPTH) return false;
		// Emphasis nests across the lines of a paragraph, so the count runs until a blank line ends
		// one: counted per line, `"*a\n"` × 1,990 lexes to a depth of 1,991.
		if (line.trim() === "") {
			marks = 0;
			continue;
		}
		for (let i = 0; i < line.length; i++) {
			const c = line[i];
			if (c === "[") {
				if (++marks > MAX_MARKS) return false;
			} else if (c === "*" || c === "_" || c === "~") {
				if (++marks > MAX_MARKS) return false;
				// A run of the same character opens one token, however long it is.
				while (line[i + 1] === c) i++;
			}
		}
	}
	return true;
}

/** Roughly how many lines the text takes once rendered: a long line wraps, a short one is a line. */
function renderedLines(text: string): number {
	let lines = 0;
	for (const line of text.split("\n")) lines += Math.max(1, Math.ceil(line.length / WRAP));
	return lines;
}

/**
 * The URL if the link may be followed, else null. A relative or same-origin link is not followed
 * either: this app's own pages are reached through the ids below, so that a message cannot aim the
 * reader at one of its forms.
 */
function followable(href: string): URL | null {
	let url: URL;
	try {
		url = new URL(href, window.location.origin);
	} catch {
		return null;
	}
	if (!FOLLOWED.has(url.protocol)) return null;
	if (url.protocol !== "mailto:" && url.origin === window.location.origin) return null;
	return url;
}

/** A URL beside the words it belongs to: enough of it to judge, not enough to fill the bubble. */
function shownUrl(href: string): string {
	const shown = strip(href).trim();
	return shown.length > 120 ? `${shown.slice(0, 119)}…` : shown;
}

/** The words a link shows, which is all the reader has to judge it by. */
function displayText(tokens: readonly Token[] | undefined): string {
	if (tokens === undefined) return "";
	let out = "";
	for (const token of tokens) {
		switch (token.type) {
			case "text":
			case "escape":
			case "codespan":
				out += "tokens" in token && token.tokens !== undefined ? displayText(token.tokens) : (token as Tokens.Text).text;
				break;
			case "em":
			case "strong":
			case "del":
				out += displayText((token as Tokens.Em).tokens);
				break;
			default:
				// An image, raw HTML or a nested link says nothing about where this link goes.
				break;
		}
	}
	return out;
}

/** An id of an entry or a task as agents write it: the UUID, or the first eight characters of one. */
const ID_IN_TEXT = /\b(entry|task)\s+([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi;

/** Plain text with the ids in it linked; nothing is fetched until one is clicked. */
function withIds(text: string, key: string, linked: boolean): ReactNode[] {
	const clean = strip(text);
	// Inside a link the ids stay words: an anchor within an anchor is not a thing a browser renders.
	if (linked) return [clean];
	const out: ReactNode[] = [];
	let last = 0;
	for (const match of clean.matchAll(ID_IN_TEXT)) {
		const [whole, kind = "", id = ""] = match;
		const at = match.index;
		if (at > last) out.push(clean.slice(last, at));
		const href = kind.toLowerCase() === "task" ? taskHref(id) : entryHref(id);
		out.push(
			<a key={`${key}-${at}`} href={href} className="md-id">
				{whole}
			</a>,
		);
		last = at + whole.length;
	}
	if (last < clean.length) out.push(clean.slice(last));
	return out;
}

/** A link that is not followed: the words and where it would have gone, both as text. */
function LinkAsText({ text, href }: { text: ReactNode; href: string }) {
	return (
		<span className="md-dead-link">
			<span className="md-link-text">{text}</span> ({shownUrl(href)})
		</span>
	);
}

function Link({ token, k, d, linked }: { token: Tokens.Link; k: string; d: number; linked: boolean }) {
	const text = <Inline tokens={token.tokens} k={k} d={d + 1} linked={true} />;
	const url = followable(token.href);
	// A scheme that is not followed, a link into this app and a link already inside one all stay
	// text: the reader sees the words and the URL, and nothing of this page can be made to run or to
	// act by writing a link.
	if (url === null || linked) return <LinkAsText text={text} href={token.href} />;
	const mail = url.protocol === "mailto:";
	const dest = destination(url);
	// Only the words the reader sees count, and only when they name that same place.
	const says = saysDestination(displayText(token.tokens), url);
	return (
		<>
			<a href={url.toString()} title={url.toString()} {...(mail ? {} : { target: "_blank", rel: "noopener noreferrer" })}>
				<span className="md-link-text">{text}</span>
			</a>
			{/* Where the link text does not say where it goes, the destination is shown beside it. */}
			{dest !== "" && !says && <span className="md-host"> ({strip(dest)})</span>}
		</>
	);
}

function Inline({ tokens, k, d, linked }: { tokens: readonly Token[] | undefined; k: string; d: number; linked: boolean }) {
	if (tokens === undefined) return null;
	// Past here the rest is shown as it was written, rather than recursing to the bottom of the stack.
	if (d > MAX_RENDER_DEPTH) return <span className="md-raw">{strip(tokens.map(token => token.raw).join(""))}</span>;
	return (
		<>
			{tokens.map((token, i) => {
				const key = `${k}-${i}`;
				switch (token.type) {
					case "text":
						// A text token of a paragraph may carry inline tokens of its own.
						return "tokens" in token && token.tokens !== undefined ? (
							<Inline key={key} tokens={token.tokens} k={key} d={d + 1} linked={linked} />
						) : (
							<span key={key}>{withIds((token as Tokens.Text).text, key, linked)}</span>
						);
					case "escape":
						return <span key={key}>{strip((token as Tokens.Escape).text)}</span>;
					case "strong":
						return (
							<strong key={key}>
								<Inline tokens={(token as Tokens.Strong).tokens} k={key} d={d + 1} linked={linked} />
							</strong>
						);
					case "em":
						return (
							<em key={key}>
								<Inline tokens={(token as Tokens.Em).tokens} k={key} d={d + 1} linked={linked} />
							</em>
						);
					case "del":
						return (
							<del key={key}>
								<Inline tokens={(token as Tokens.Del).tokens} k={key} d={d + 1} linked={linked} />
							</del>
						);
					case "codespan":
						return (
							<code key={key} className="md-code">
								{strip((token as Tokens.Codespan).text)}
							</code>
						);
					case "br":
						return <br key={key} />;
					case "link":
						return <Link key={key} token={token as Tokens.Link} k={key} d={d} linked={linked} />;
					case "image": {
						// Not loaded: an image of another party's would report the reader to its server.
						const image = token as Tokens.Image;
						const url = followable(image.href);
						const label = strip(image.text) === "" ? "image" : strip(image.text);
						// Inside a link it is words: an anchor within an anchor is not a thing a browser renders.
						return url === null || linked ? (
							<span key={key} className="md-dead-link">
								<span className="md-link-text">{label}</span> (image, not loaded: {shownUrl(image.href)})
							</span>
						) : (
							<a key={key} href={url.toString()} target="_blank" rel="noopener noreferrer" className="md-image-link" title={url.toString()}>
								<span className="md-link-text">{label}</span> (image, not loaded)
							</a>
						);
					}
					case "checkbox":
						// The marker of a task-list item; the item renders its own checkbox.
						return null;
					case "html":
						// Shown as what it is. Nothing here parses it.
						return (
							<span key={key} className="md-raw">
								{strip((token as Tokens.HTML).raw)}
							</span>
						);
					default:
						return <span key={key}>{withIds(token.raw, key, linked)}</span>;
				}
			})}
		</>
	);
}

/** `navigator.clipboard` is absent on a plain-http origin, which an instance on a LAN address is. */
const CAN_COPY = typeof navigator !== "undefined" && "clipboard" in navigator;
const Highlight = lazy(() => import("./views/knowledge/highlight.tsx"));

function Code({ token }: { token: Tokens.Code }) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	const entry = useContext(MarkdownSource) !== undefined;
	const lang = /^[\w+#.-]{1,24}$/.test(token.lang ?? "") ? token.lang : undefined;
	// What is shown has the overrides taken out; what is copied is the code as it was written, since
	// code that has been altered in the copying is worse than code that reads oddly on the page.
	const shown = strip(token.text);
	return (
		<div className="md-pre">
			{entry && <span className="md-language">{lang ?? "Code"}</span>}
			{CAN_COPY && (
				<button
					type="button"
					className="md-copy"
					onClick={() => {
						void navigator.clipboard.writeText(token.text).then(
							() => {
								setState("copied");
								setTimeout(() => setState("idle"), 1500);
							},
							() => {
								setState("failed");
								setTimeout(() => setState("idle"), 1500);
							},
						);
					}}
				>
					{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : "Copy"}
				</button>
			)}
			<pre>
				<code>{entry ? <Suspense fallback={shown}><Highlight text={shown} lang={lang} /></Suspense> : shown}</code>
			</pre>
		</div>
	);
}

function Blocks({ tokens, k, d }: { tokens: readonly Token[]; k: string; d: number }): JSX.Element {
	const entry = useContext(MarkdownSource) !== undefined;
	// Past here the rest is shown as it was written, rather than recursing to the bottom of the stack.
	if (d > MAX_RENDER_DEPTH) return <pre className="md-source">{strip(tokens.map(token => token.raw).join("\n"))}</pre>;
	return (
		<>
			{(entry ? entryBlocks(tokens) : tokens).map((token, i) => {
				const key = `${k}-${i}`;
				switch (token.type) {
					case "space":
					// A task-list item's tokens begin with its marker; the item renders its own checkbox.
					case "checkbox":
					// A reference definition is a link's address, not a line of the text.
					case "def":
						return null;
					case "heading": {
						const heading = token as Tokens.Heading;
						// One level down: a message's own headings must not outrank the page's.
						const Tag = (["h3", "h4", "h5", "h6", "h6", "h6"][heading.depth - 1] ?? "h6") as "h3";
						return (
							<Tag key={key}>
								<Inline tokens={heading.tokens} k={key} d={d + 1} linked={false} />
							</Tag>
						);
					}
					case "paragraph":
						return (
							<p key={key}>
								<Inline tokens={(token as Tokens.Paragraph).tokens} k={key} d={d + 1} linked={false} />
							</p>
						);
					case "text":
						return (
							<p key={key}>
								<Inline tokens={"tokens" in token ? token.tokens : undefined} k={key} d={d + 1} linked={false} />
							</p>
						);
					case "code":
						return <Code key={key} token={token as Tokens.Code} />;
					case "blockquote":
						return (
							<blockquote key={key}>
								<Blocks tokens={(token as Tokens.Blockquote).tokens} k={key} d={d + 1} />
							</blockquote>
						);
					case "list": {
						const list = token as Tokens.List;
						const items = list.items.map((item, j) => (
							<li key={`${key}-${j}`} className={item.task ? "md-task" : undefined}>
								{item.task && <input type="checkbox" checked={item.checked === true} readOnly aria-label="done" />}
								<Blocks tokens={item.tokens} k={`${key}-${j}`} d={d + 1} />
							</li>
						));
						return list.ordered ? (
							<ol key={key} start={typeof list.start === "number" ? list.start : undefined}>
								{items}
							</ol>
						) : (
							<ul key={key}>{items}</ul>
						);
					}
					case "table": {
						const table = token as Tokens.Table;
						return (
							// Its own box: a wide table scrolls in here, never the page.
							<div key={key} className="md-table">
								<table>
									<thead>
										<tr>
											{table.header.map((cell, j) => (
												<th key={`${key}-h${j}`} style={{ textAlign: table.align[j] ?? undefined }}>
													<Inline tokens={cell.tokens} k={`${key}-h${j}`} d={d + 1} linked={false} />
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{table.rows.map((row, r) => (
											<tr key={`${key}-r${r}`}>
												{row.map((cell, j) => (
													<td key={`${key}-r${r}c${j}`} style={{ textAlign: table.align[j] ?? undefined }}>
														<Inline tokens={cell.tokens} k={`${key}-r${r}c${j}`} d={d + 1} linked={false} />
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
						);
					}
					case "hr":
						return <hr key={key} />;
					case "html":
						return (
							<p key={key} className="md-raw">
								{strip((token as Tokens.HTML).raw)}
							</p>
						);
					default:
						return (
							<p key={key} className="md-raw">
								{strip(token.raw)}
							</p>
						);
				}
			})}
		</>
	);
}

/** What a block of Markdown renders to, and whatever was past `LEX_LIMIT`, which waits to be asked for. */
type Rendered = { body: JSX.Element; rest: string; lines: number };

/**
 * How much of the text is rendered: all of it when it is short enough, else up to the last blank
 * line before the limit, so that what is rendered is whole blocks and the cut does not fall inside
 * a fence or a table. A text with no blank line in its first `LEX_LIMIT` characters is cut at the
 * last line break instead, and one with no line break at all at the limit itself.
 */
function headLength(text: string): number {
	if (text.length <= LEX_LIMIT) return text.length;
	const within = text.slice(0, LEX_LIMIT);
	const blank = within.lastIndexOf("\n\n");
	if (blank > 0) return blank + 1;
	const line = within.lastIndexOf("\n");
	return line > 0 ? line + 1 : LEX_LIMIT;
}

function render(text: string, id: string): Rendered {
	const head = text.slice(0, headLength(text));
	const rest = text.slice(head.length);
	const lines = renderedLines(head);
	if (lexable(head)) {
		try {
			const tokens = marked.lexer(head, { gfm: true, breaks: true });
			// A body made only of reference definitions renders to nothing, and an empty bubble says
			// less than the words do: show it as what it is instead.
			if (tokens.some(token => token.type !== "def" && token.type !== "space")) {
				return { body: <Blocks tokens={tokens} k={id} d={0} />, rest, lines };
			}
		} catch {
			// The lexer gave up on a shape the bounds let through: the words are still worth showing,
			// and a failure here must not take the view that holds this text with it.
		}
	}
	return { body: <pre className="md-source">{strip(head)}</pre>, rest, lines };
}

/** A shared switch for related blocks. Outside a group each block has its own switch. */
export const MarkdownSource = createContext<boolean | undefined>(undefined);

/**
 * Markdown written by an agent, a person or another instance. Past a screenful the body is clipped
 * until the reader asks for the rest, counted in rendered lines: by characters, six hundred
 * one-character lines were not a long text.
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
	const id = useId();
	const [open, setOpen] = useState(false);
	const shared = useContext(MarkdownSource);
	const [local, setLocal] = useState(false);
	const source = shared ?? local;
	// By text: a conversation redraws every bubble whenever anything in it changes.
	const view = useMemo(() => render(text, id), [text, id]);
	if (text.trim() === "") return null;
	const long = view.rest !== "" || view.lines > LONG_LINES;
	return (
		<div className={`md${shared === undefined ? "" : " md-entry"}${className ? ` ${className}` : ""}`}>
			<div className={long && !open ? "md-body md-clipped" : "md-body"}>
				{/* The source is the text as it arrived, byte for byte: agents quote it back and compare
				    it, so nothing is taken out of it. `md-verbatim` keeps any overrides in it from
				    reordering what is drawn around them. */}
				{source ? <pre className="md-source md-verbatim">{text}</pre> : view.body}
				{/* What is past the limit is not in the page at all until it is asked for: clipping it
				    with the stylesheet would still build every node of it. */}
				{!source && open && view.rest !== "" && (
					<>
						<p className="md-note">Too long to render past here; the rest is shown as written.</p>
						<pre className="md-source">{strip(view.rest)}</pre>
					</>
				)}
			</div>
			{(long || shared === undefined) && (
				<div className="md-tools">
					{long && (
						<button type="button" className="md-more" onClick={() => setOpen(current => !current)}>
							{open ? "Show less" : "Show more"}
						</button>
					)}
					{shared === undefined && (
						<button type="button" className="md-more" onClick={() => setLocal(current => !current)}>
							{source ? "Rendered" : "View source"}
						</button>
					)}
				</div>
			)}
		</div>
	);
}

/** A preview is drawn for every row of a list on every render; the text behind it rarely changes. */
const previews = new Map<string, string>();
const PREVIEW_CACHE = 500;

/**
 * The same text on one line with the marks taken off: a preview, an activity line, a title.
 *
 * This does not lex. A preview wants the marks gone, not a parse, and the lexer is where a line of
 * two thousand markers ends the renderer process — one message would take every channel row, every
 * activity line and every search result with it. Stripping marks by hand is coarser than a parse
 * (`a * b` keeps its star, a fence keeps its code), which is what a preview can afford.
 */
export function plainText(text: string, max = 300): string {
	const head = text.length > PREVIEW_SCAN ? text.slice(0, PREVIEW_SCAN) : text;
	const key = `${max}\u0000${head}`;
	const seen = previews.get(key);
	if (seen !== undefined) return seen;
	const line = strip(head)
		// A fence, a rule or a table rule is a mark with nothing to say on one line.
		.replace(/^ {0,3}(?:`{3,}|~{3,}).*$/gm, "")
		.replace(/^[ \t]*[-:| \t]{3,}$/gm, "")
		// A reference definition is a link's address, not a line of the text.
		.replace(/^ {0,3}\[[^\]\n]*\]:.*$/gm, "")
		// Quote, list, heading and task markers at the start of a line. Quotes and list items nest in
		// each other on one line (`- > - > …`), so they come off together; every position matches at
		// most one of the three, which is what keeps this pass linear.
		.replace(/^[ \t]*(?:>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)+/gm, "")
		.replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
		.replace(/^[ \t]*\[[ xX]\][ \t]+/gm, "")
		// An image is its alt text, a link its words, an autolink its URL. One pair of brackets
		// inside the URL — `…/X_(disambiguation)` — and no more: nesting the quantifier is where a
		// regular expression starts to backtrack for a living.
		.replace(/!\[([^\]\n]*)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)?\)/g, (_whole, alt: string) => (alt === "" ? "image" : alt))
		.replace(/\[([^\]\n]*)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)?\)/g, "$1")
		.replace(/\[([^\]\n]*)\]\[[^\]\n]*\]/g, "$1")
		.replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
		.replace(/`+/g, "")
		.replace(/[*_~]+/g, (mark: string, at: number, whole: string) => {
			const before = whole[at - 1] ?? " ";
			const after = whole[at + mark.length] ?? " ";
			// Emphasis hugs the words it marks: `2 * 3` is arithmetic and `snake_case` is a name.
			if (/\s/.test(before) && /\s/.test(after)) return mark;
			if (mark.startsWith("_") && /\w/.test(before) && /\w/.test(after)) return mark;
			return "";
		})
		// An escape is the character it escapes.
		.replace(/\\([\\`*_{}[\]()#+\-.!>|~])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	const out = line.length > max ? `${line.slice(0, max - 1)}…` : line;
	// A list redraws the same rows over and over; when the cache is full, starting again is cheaper
	// than keeping ages for entries nothing will ask for twice.
	if (previews.size >= PREVIEW_CACHE) previews.clear();
	previews.set(key, out);
	return out;
}
