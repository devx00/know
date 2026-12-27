/**
 * Markdown as Tern draws it: what agents, people and other parties' instances write, by the rules
 * of the web UI (`web/src/markdown.tsx`), whose bounds and link rules these are.
 *
 * The text is another party's, so it is never handed to Tern's own Markdown, which runs fences and
 * loads images. `marked`'s lexer gives a token tree, and each token becomes native nodes:
 *
 * - Raw HTML in the source is shown as the text it is.
 * - A link is followed only for `http`, `https` and `mailto`, and never back to this instance. Only
 *   such a link gets an `href`: Tern opens one without a scheme as a file, so a relative link, and
 *   anything else (`file:`, `javascript:`, `know://`), is its words and its URL, both as text. The
 *   destination is shown beside a followed link unless the words the reader sees name it.
 * - An image is not loaded: it is a link to the image with its alt text.
 * - Bidirectional overrides are taken out of every piece of text that is drawn.
 * - An entry or task id is marked in the text and opened in the app from a button under its block:
 *   a span can carry an address but nothing to run here, so the id cannot be the link itself.
 *
 * The lexer recurses once per level of nesting and is worse than linear, so what is handed to it is
 * bounded first, and what is past the bounds is shown as it was written.
 */
import { type Node, type SpanData, ui } from "@stencil-hq/tern";
import { marked, type Token, type Tokens } from "marked";
import { destination, saysDestination, strip } from "../../../web/src/link-label.ts";
import { entryBlocks } from "../../../web/src/views/knowledge/snippets.ts";
import type { App } from "../tui/app.ts";

/** Schemes a link may be followed for. Everything else is shown as text. */
const FOLLOWED: Record<string, true> = { "http:": true, "https:": true, "mailto:": true };
/** The most text lexed at once; the rest is shown as it was written. */
const LEX_LIMIT = 8_000;
/** Block nesting (`>` and list markers at the start of a line) allowed before lexing. */
const MAX_DEPTH = 24;
/** Emphasis and link delimiters allowed in one paragraph, each of which can open a token the lexer recurses into. */
const MAX_MARKS = 192;
/** Depth at which rendering stops recursing and shows the rest as it was written. */
const MAX_RENDER_DEPTH = 64;
/** A table cell is cut where it does not fit its column: past this many characters a table is read row by row instead. */
const CELL = 48;
/** How many ids of one block are offered to open. */
const MAX_IDS = 8;
/** Every frame draws the same texts again, and lexing is the dear part: the token trees are kept by text. */
const CACHE = 200;
const ALIGN = { left: "start", center: "center", right: "end" } as const;
/** An id of an entry or a task as agents write it: the UUID, or the first eight characters of one. */
const ID_IN_TEXT = /\b(entry|task)\s+([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi;

/** How many blocks a line opens: `>` for a quote, `-`, `*`, `+` or `1.` for a list item. */
function blockDepth(line: string): number {
	// `charAt` rather than indexing: past the end of the line it is the empty string, which is no marker.
	const blank = (at: number): boolean => line.charAt(at) === " " || line.charAt(at) === "\t";
	let depth = 0;
	let i = 0;
	while (i < line.length) {
		while (blank(i)) i++;
		const marker = line.charAt(i);
		let digits = i;
		while (digits - i < 9 && line.charAt(digits) >= "0" && line.charAt(digits) <= "9") digits++;
		if (marker === ">") i++;
		else if ((marker === "-" || marker === "*" || marker === "+") && blank(i + 1)) i += 2;
		else if (digits > i && (line.charAt(digits) === "." || line.charAt(digits) === ")") && blank(digits + 1)) i = digits + 2;
		else break;
		depth++;
	}
	return depth;
}

/** Whether the text is within the bounds above, counted in one pass that does not itself recurse. */
function lexable(text: string): boolean {
	let marks = 0;
	for (const line of text.split("\n")) {
		if (blockDepth(line) > MAX_DEPTH) return false;
		// Emphasis nests across the lines of a paragraph, so the count runs until a blank line ends one.
		if (line.trim() === "") {
			marks = 0;
			continue;
		}
		for (let i = 0; i < line.length; i++) {
			const c = line[i];
			if (c !== "[" && c !== "*" && c !== "_" && c !== "~") continue;
			if (++marks > MAX_MARKS) return false;
			// A run of the same emphasis character opens one token, however long it is.
			if (c !== "[") while (line[i + 1] === c) i++;
		}
	}
	return true;
}

/** How much of the text is lexed: whole blocks up to the limit, so that the cut does not fall inside a fence or a table. */
function headLength(text: string): number {
	if (text.length <= LEX_LIMIT) return text.length;
	const within = text.slice(0, LEX_LIMIT);
	const blank = within.lastIndexOf("\n\n");
	if (blank > 0) return blank + 1;
	const line = within.lastIndexOf("\n");
	return line > 0 ? line + 1 : LEX_LIMIT;
}

const lexed = new Map<string, readonly Token[] | null>();

/** The text's tokens, or null where it is shown as written: past the bounds, nothing but reference definitions, or more than the lexer took. */
function lex(head: string): readonly Token[] | null {
	const seen = lexed.get(head);
	if (seen !== undefined) return seen;
	let tokens: readonly Token[] | null = null;
	if (lexable(head)) {
		try {
			const all = marked.lexer(head, { gfm: true, breaks: true });
			if (all.some(token => token.type !== "def" && token.type !== "space")) tokens = all;
		} catch {
			// The lexer gave up on a shape the bounds let through: the words are still worth showing.
		}
	}
	if (lexed.size >= CACHE) lexed.clear();
	lexed.set(head, tokens);
	return tokens;
}

/** What one block is rendered with. `own`: this instance's host. `ids`: what its text names, to open. */
interface Block {
	app: App;
	entry: boolean;
	complete: boolean;
	own: string | null;
	ids: Map<string, () => void>;
}

/** How a run of text is drawn. `linked`: inside a link, where ids stay words and no link nests. */
interface Run {
	s: string;
	href?: string;
	linked: boolean;
}

function put(out: SpanData[], t: string, s: string, href?: string): void {
	if (t !== "") out.push({ t, ...(s.trim() === "" ? {} : { s: s.trim() }), ...(href === undefined ? {} : { href }) });
}

/** The URL if the link may be followed, else null. A relative link has nothing here to be relative to. */
function followable(href: string, own: string | null): URL | null {
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return null;
	}
	if (FOLLOWED[url.protocol] !== true) return null;
	// This instance's own pages are reached through the ids, so that a message cannot aim the reader at one of its forms.
	return url.protocol !== "mailto:" && url.host === own ? null : url;
}

/** A URL beside the words it belongs to: enough of it to judge. */
function shownUrl(href: string): string {
	const shown = strip(href).trim();
	return shown.length > 120 ? `${shown.slice(0, 119)}…` : shown;
}

/** The words a link shows, which is all the reader has to judge it by. */
function displayText(tokens: readonly Token[] | undefined, d = 0): string {
	if (tokens === undefined || d > MAX_RENDER_DEPTH) return "";
	let out = "";
	for (const token of tokens) {
		// An image, raw HTML or a nested link says nothing about where this link goes.
		if (token.type === "em" || token.type === "strong" || token.type === "del") out += displayText((token as Tokens.Em).tokens, d + 1);
		else if (token.type === "text" || token.type === "escape" || token.type === "codespan") out += "tokens" in token && token.tokens !== undefined ? displayText(token.tokens, d + 1) : (token as Tokens.Text).text;
	}
	return out;
}

/** Plain text, with the ids in it marked and kept to be opened. */
function words(b: Block, text: string, run: Run, out: SpanData[]): void {
	const clean = strip(text);
	let last = 0;
	if (!run.linked) {
		for (const match of clean.matchAll(ID_IN_TEXT)) {
			const [whole, kind = "", id = ""] = match;
			const at = match.index ?? 0;
			const task = kind.toLowerCase() === "task";
			put(out, clean.slice(last, at), run.s);
			put(out, whole, `${run.s} link`);
			b.ids.set(`${task ? "task" : "entry"} ${id.toLowerCase().slice(0, 8)}`, () => b.app.go(task ? { view: "tasks", task: id } : { view: "knowledge", entry: { id, instance: null } }));
			last = at + whole.length;
		}
	}
	put(out, clean.slice(last), run.s, run.href);
}

function inline(b: Block, tokens: readonly Token[] | undefined, run: Run, d: number, out: SpanData[]): SpanData[] {
	if (tokens === undefined) return out;
	// Past here the rest is shown as it was written, rather than recursing to the bottom of the stack.
	if (d > MAX_RENDER_DEPTH) {
		put(out, strip(tokens.map(token => token.raw).join("")), `${run.s} mono`, run.href);
		return out;
	}
	for (const token of tokens) {
		switch (token.type) {
			case "text":
				// A text token of a paragraph may carry inline tokens of its own.
				if ("tokens" in token && token.tokens !== undefined) inline(b, token.tokens, run, d + 1, out);
				else words(b, (token as Tokens.Text).text, run, out);
				break;
			case "escape":
				put(out, strip((token as Tokens.Escape).text), run.s, run.href);
				break;
			case "strong":
			case "em":
			case "del":
				inline(b, (token as Tokens.Strong).tokens, { ...run, s: `${run.s} ${token.type}` }, d + 1, out);
				break;
			case "codespan":
				put(out, strip((token as Tokens.Codespan).text), `${run.s} code`, run.href);
				break;
			case "br":
				out.push({ t: "\n" });
				break;
			case "link": {
				const link = token as Tokens.Link;
				// A scheme that is not followed, a link into this instance and a link already inside one all stay text.
				const url = run.linked ? null : followable(link.href, b.own);
				inline(b, link.tokens, { s: run.s, linked: true, ...(url !== null ? { href: url.toString() } : run.href === undefined ? {} : { href: run.href }) }, d + 1, out);
				if (url === null) put(out, ` (${shownUrl(link.href)})`, `${run.s} muted`, run.href);
				// Only the words the reader sees count, and only when they name that same place.
				else if (destination(url) !== "" && !saysDestination(displayText(link.tokens), url)) put(out, ` (${strip(destination(url))})`, "muted");
				break;
			}
			case "image": {
				// Not loaded: an image of another party's would report the reader to its server.
				const image = token as Tokens.Image;
				const url = run.linked ? null : followable(image.href, b.own);
				const label = strip(image.text) === "" ? "image" : strip(image.text);
				if (url === null) {
					put(out, label, run.s, run.href);
					put(out, ` (image, not loaded: ${shownUrl(image.href)})`, `${run.s} muted`, run.href);
				} else put(out, `${label} (image, not loaded)`, run.s, url.toString());
				break;
			}
			case "checkbox":
				// The marker of a task-list item; the item draws its own box.
				break;
			case "html":
				// Shown as what it is. Nothing here parses it.
				put(out, strip(token.raw), `${run.s} mono`, run.href);
				break;
			default:
				words(b, token.raw, run, out);
		}
	}
	return out;
}

/** Text as it was written, with only the overrides taken out. */
function written(text: string): Node {
	return ui.text({ wrap: "char", spans: [{ t: strip(text), s: "mono" }] });
}

function blocks(b: Block, tokens: readonly Token[], d: number): Node[] {
	// Past here the rest is shown as it was written, rather than recursing to the bottom of the stack.
	if (d > MAX_RENDER_DEPTH) return [written(tokens.map(token => token.raw).join("\n"))];
	const prose = (inner: readonly Token[] | undefined, s = ""): SpanData[] => inline(b, inner, { s, linked: false }, d + 1, []);
	const out: Node[] = [];
	for (const token of b.entry ? entryBlocks(tokens) : tokens) {
		switch (token.type) {
			case "space":
			// A task-list item's tokens begin with its marker; the item draws its own box.
			case "checkbox":
			// A reference definition is a link's address, not a line of the text.
			case "def":
				break;
			case "heading":
				out.push(ui.text({ spans: prose((token as Tokens.Heading).tokens, (token as Tokens.Heading).depth === 1 ? "title" : "strong") }));
				break;
			case "paragraph":
			case "text":
				out.push(ui.text({ measure: b.entry ? "prose" : undefined, spans: prose("tokens" in token && token.tokens !== undefined ? token.tokens : [token]) }));
				break;
			case "code": {
				// Highlighted, never run. The language is the writer's word, so only a plain name is passed on.
				const code = token as Tokens.Code;
				const lang = /^[\w+#.-]{1,24}$/.test(code.lang ?? "") ? code.lang : undefined;
				const body = ui.code({ text: strip(code.text), lang, wrap: b.entry ? true : undefined });
				out.push(b.entry ? ui.col(
					{ gap: "xs", role: "entry-code" },
					ui.row(
						{ align: "center", justify: "between" },
						ui.text({ spans: [{ t: lang ?? "Code", s: "mono muted" }] }),
						b.complete && ui.button({ text: "Copy", title: "Copy code", size: "sm", variant: "quiet", onClick: () => b.app.copy(code.text, "code") }),
					),
					body,
				) : body);
				break;
			}
			case "blockquote":
				out.push(ui.row({ gap: "sm", align: "start" }, ui.text({ shrink: 0, spans: [{ t: "▎", s: "dim" }] }), ui.col({ gap: "sm", grow: 1 }, blocks(b, (token as Tokens.Blockquote).tokens, d + 1))));
				break;
			case "list": {
				const list = token as Tokens.List;
				const first = typeof list.start === "number" ? list.start : 1;
				out.push(
					ui.col(
						{ gap: "xs" },
						list.items.map((item, j) =>
							ui.row(
								{ gap: "sm", align: "start" },
								ui.text({ shrink: 0, spans: [{ t: item.task ? (item.checked === true ? "☑" : "☐") : list.ordered ? `${first + j}.` : "•", s: "muted" }] }),
								ui.col({ gap: "xs", grow: 1 }, blocks(b, item.tokens, d + 1)),
							),
						),
					),
				);
				break;
			}
			case "table": {
				const table = token as Tokens.Table;
				const head = table.header.map(cell => prose(cell.tokens));
				const rows = table.rows.map(row => row.map(cell => prose(cell.tokens)));
				const long = rows.some(row => row.some(cell => cell.reduce((length, piece) => length + piece.t.length, 0) > CELL || cell.some(piece => piece.t === "\n")));
				out.push(
					long
						? ui.col({ gap: "sm" }, rows.map(row => ui.kv({ items: head.map((k, j) => ({ k, v: row[j] ?? "" })) })))
						: ui.table({
								cols: head.map((cell, j) => ({ id: `c${j}`, head: cell, align: ALIGN[table.align[j] ?? "left"] })),
								rows: rows.map((row, r) => ({ id: `r${r}`, cells: Object.fromEntries(row.map((cell, j) => [`c${j}`, cell])) })),
							}),
				);
				break;
			}
			case "hr":
				out.push(ui.rule());
				break;
			default:
				// Raw HTML and whatever else the lexer names: shown as what it is.
				out.push(written(token.raw));
		}
	}
	return out;
}

/**
 * Markdown written by an agent, a person or another instance, as native nodes. All of the text is
 * drawn: what is past the bounds as it was written. Clipping a long one and showing its source are
 * the caller's.
 */
export function markdown(app: App, text: string, { entry = false, clipped = false } = {}): Node {
	const head = text.slice(0, headLength(text));
	const rest = text.slice(head.length);
	const tokens = lex(head);
	// A blank line can still be inside indented code. Keep the preview marker out of
	// the lexer and ignore trailing space tokens when locating the cut block.
	const cut = clipped || rest !== "" ? tokens?.findLast(token => token.type !== "space") : undefined;
	let own: string | null = null;
	try {
		own = new URL(app.conn.url).host;
	} catch {
		// Not reached over an address a link could name.
	}
	const body: Node[] = [];
	// Block by block, so that what opens an id sits under the block that names it.
	for (const token of tokens ?? []) {
		const block: Block = { app, own, entry, complete: token !== cut, ids: new Map() };
		body.push(...blocks(block, [token], 0));
		if (block.ids.size > 0) {
			body.push(ui.row({ gap: "xs", wrap: true }, [...block.ids].slice(0, MAX_IDS).map(([label, open]) => ui.button({ text: `Open ${label}`, size: "sm", variant: "quiet", onClick: () => open() }))));
		}
	}
	if (tokens === null && head.trim() !== "") body.push(written(head));
	if (rest !== "") body.push(ui.text({ spans: [{ t: "Too long to render past here; the rest is shown as written.", s: "muted" }] }), written(rest));
	return ui.col({ gap: "sm" }, body);
}
