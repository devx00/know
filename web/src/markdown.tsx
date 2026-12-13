/**
 * Markdown as the web UI shows it: what agents, people and other parties' instances write.
 *
 * The text is another party's — a message may come from a linked instance and a desk report from a
 * stranger — so nothing here turns it into HTML. `marked`'s lexer gives a token tree (no HTML
 * string, no `dangerouslySetInnerHTML` anywhere in this file), and each token is rendered as React
 * elements by the rules below:
 *
 * - Raw HTML in the source is shown as the text it is, never parsed.
 * - A link is followed only for `http`, `https` and `mailto`; anything else (`javascript:`,
 *   `data:`, and `know://`, which has its own affordance elsewhere) is left as plain text. An
 *   external link opens in a new tab with `rel="noopener noreferrer"` and its host is shown beside
 *   the text when the text does not say it, so a link cannot pretend to go somewhere else.
 * - An image is NOT loaded: fetching it would tell its server the reader's address and when they
 *   read the message. It is shown as a link to the image with its alt text.
 * - Nothing is fetched while rendering. An entry or task id becomes an in-app link, which resolves
 *   when it is clicked.
 *
 * Styling is through the variables in `markdown.css` alone, so that this survives the move to
 * another component library.
 */
import { marked, type Token, type Tokens } from "marked";
import { type JSX, type ReactNode, useId, useState } from "react";
import { entryHref, taskHref } from "./route.ts";
import "./markdown.css";

/** Schemes a link may be followed for. Everything else is shown as text. */
const FOLLOWED = new Set(["http:", "https:", "mailto:"]);
/** Past this many characters the block is collapsed until the reader asks for the rest. */
const LONG = 1200;

const lexer = (text: string): Token[] => marked.lexer(text, { gfm: true, breaks: true });

/** The URL if it may be followed, else null; relative URLs count as this app's own. */
function followable(href: string): { url: URL; external: boolean } | null {
	let url: URL;
	try {
		url = new URL(href, window.location.origin);
	} catch {
		return null;
	}
	if (!FOLLOWED.has(url.protocol)) return null;
	return { url, external: url.protocol !== "mailto:" && url.origin !== window.location.origin };
}

/** An id of an entry or a task as agents write it: the UUID, or the first eight characters of one. */
const ID_IN_TEXT = /\b(entry|task)\s+([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\b/gi;

/** Plain text with the ids in it linked; nothing is fetched until one is clicked. */
function withIds(text: string, key: string): ReactNode[] {
	const out: ReactNode[] = [];
	let last = 0;
	for (const match of text.matchAll(ID_IN_TEXT)) {
		const [whole, kind = "", id = ""] = match;
		const at = match.index;
		if (at > last) out.push(text.slice(last, at));
		const href = kind.toLowerCase() === "task" ? taskHref(id) : entryHref(id);
		out.push(
			<a key={`${key}-${at}`} href={href} className="md-id">
				{whole}
			</a>,
		);
		last = at + whole.length;
	}
	if (last < text.length) out.push(text.slice(last));
	return out;
}

function Link({ token, k }: { token: Tokens.Link; k: string }) {
	const target = followable(token.href);
	const text = <Inline tokens={token.tokens} k={k} />;
	// A scheme that is not followed stays text: the reader sees the words and the URL, and nothing
	// of this page can be made to run by writing a link.
	if (target === null) return <span className="md-dead-link">{text}</span>;
	const host = target.url.host;
	const says = token.text.includes(host) || (token.title ?? "").includes(host);
	return (
		<>
			<a
				href={target.url.toString()}
				title={target.url.toString()}
				{...(target.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
			>
				{text}
			</a>
			{/* Where the link text does not say where it goes, the host is shown beside it. */}
			{target.external && !says && <span className="md-host"> ({host})</span>}
		</>
	);
}

function Inline({ tokens, k }: { tokens: readonly Token[] | undefined; k: string }) {
	if (tokens === undefined) return null;
	return (
		<>
			{tokens.map((token, i) => {
				const key = `${k}-${i}`;
				switch (token.type) {
					case "text":
						// A text token of a paragraph may carry inline tokens of its own.
						return "tokens" in token && token.tokens !== undefined ? (
							<Inline key={key} tokens={token.tokens} k={key} />
						) : (
							<span key={key}>{withIds((token as Tokens.Text).text, key)}</span>
						);
					case "escape":
						return <span key={key}>{(token as Tokens.Escape).text}</span>;
					case "strong":
						return (
							<strong key={key}>
								<Inline tokens={(token as Tokens.Strong).tokens} k={key} />
							</strong>
						);
					case "em":
						return (
							<em key={key}>
								<Inline tokens={(token as Tokens.Em).tokens} k={key} />
							</em>
						);
					case "del":
						return (
							<del key={key}>
								<Inline tokens={(token as Tokens.Del).tokens} k={key} />
							</del>
						);
					case "codespan":
						return (
							<code key={key} className="md-code">
								{(token as Tokens.Codespan).text}
							</code>
						);
					case "br":
						return <br key={key} />;
					case "link":
						return <Link key={key} token={token as Tokens.Link} k={key} />;
					case "image": {
						// Not loaded: an image of another party's would report the reader to its server.
						const image = token as Tokens.Image;
						const target = followable(image.href);
						const label = image.text === "" ? "image" : image.text;
						return target === null ? (
							<span key={key} className="md-dead-link">
								{label}
							</span>
						) : (
							<a key={key} href={target.url.toString()} target="_blank" rel="noopener noreferrer" className="md-image-link" title={target.url.toString()}>
								{label} (image, not loaded)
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
								{(token as Tokens.HTML).raw}
							</span>
						);
					default:
						return <span key={key}>{withIds(token.raw, key)}</span>;
				}
			})}
		</>
	);
}

function Code({ token }: { token: Tokens.Code }) {
	const [copied, setCopied] = useState(false);
	return (
		<div className="md-pre">
			<button
				type="button"
				className="md-copy"
				onClick={() => {
					void navigator.clipboard.writeText(token.text).then(() => {
						setCopied(true);
						setTimeout(() => setCopied(false), 1500);
					});
				}}
			>
				{copied ? "Copied" : "Copy"}
			</button>
			<pre>
				<code>{token.text}</code>
			</pre>
		</div>
	);
}

function Blocks({ tokens, k }: { tokens: readonly Token[]; k: string }): JSX.Element {
	return (
		<>
			{tokens.map((token, i) => {
				const key = `${k}-${i}`;
				switch (token.type) {
					case "space":
					// A task-list item's tokens begin with its marker; the item renders its own checkbox.
					case "checkbox":
						return null;
					case "heading": {
						const heading = token as Tokens.Heading;
						// One level down: a message's own headings must not outrank the page's.
						const Tag = (["h3", "h4", "h5", "h6", "h6", "h6"][heading.depth - 1] ?? "h6") as "h3";
						return (
							<Tag key={key}>
								<Inline tokens={heading.tokens} k={key} />
							</Tag>
						);
					}
					case "paragraph":
						return (
							<p key={key}>
								<Inline tokens={(token as Tokens.Paragraph).tokens} k={key} />
							</p>
						);
					case "text":
						return (
							<p key={key}>
								<Inline tokens={"tokens" in token ? token.tokens : undefined} k={key} />
							</p>
						);
					case "code":
						return <Code key={key} token={token as Tokens.Code} />;
					case "blockquote":
						return (
							<blockquote key={key}>
								<Blocks tokens={(token as Tokens.Blockquote).tokens} k={key} />
							</blockquote>
						);
					case "list": {
						const list = token as Tokens.List;
						const items = list.items.map((item, j) => (
							<li key={`${key}-${j}`} className={item.task ? "md-task" : undefined}>
								{item.task && <input type="checkbox" checked={item.checked === true} readOnly aria-label="done" />}
								<Blocks tokens={item.tokens} k={`${key}-${j}`} />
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
													<Inline tokens={cell.tokens} k={`${key}-h${j}`} />
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{table.rows.map((row, r) => (
											<tr key={`${key}-r${r}`}>
												{row.map((cell, j) => (
													<td key={`${key}-r${r}c${j}`} style={{ textAlign: table.align[j] ?? undefined }}>
														<Inline tokens={cell.tokens} k={`${key}-r${r}c${j}`} />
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
								{(token as Tokens.HTML).raw}
							</p>
						);
					default:
						return (
							<p key={key} className="md-raw">
								{token.raw}
							</p>
						);
				}
			})}
		</>
	);
}

/**
 * Markdown written by an agent, a person or another instance. `inline` renders one paragraph's
 * worth without block spacing, for a line in a list.
 */
export function Markdown({ text, className }: { text: string; className?: string }) {
	const id = useId();
	const [open, setOpen] = useState(false);
	const [source, setSource] = useState(false);
	const long = text.length > LONG;
	if (text.trim() === "") return null;
	return (
		<div className={className === undefined ? "md" : `md ${className}`}>
			<div className={long && !open ? "md-body md-clipped" : "md-body"}>
				{source ? <pre className="md-source">{text}</pre> : <Blocks tokens={lexer(text)} k={id} />}
			</div>
			<div className="md-tools">
				{long && (
					<button type="button" className="md-more" onClick={() => setOpen(current => !current)}>
						{open ? "Show less" : "Show more"}
					</button>
				)}
				{/* Agents quote the text back, so the words as they were written stay reachable. */}
				<button type="button" className="md-more" onClick={() => setSource(current => !current)}>
					{source ? "Rendered" : "View source"}
				</button>
			</div>
		</div>
	);
}

/** The same text on one line with the marks taken off: a preview, an activity line, a title. */
export function plainText(text: string, max = 300): string {
	const out: string[] = [];
	const walk = (tokens: readonly Token[]): void => {
		for (const token of tokens) {
			switch (token.type) {
				case "code":
					out.push((token as Tokens.Code).text);
					break;
				case "image":
					out.push((token as Tokens.Image).text || "image");
					break;
				case "html":
					out.push((token as Tokens.HTML).raw);
					break;
				case "table": {
					const table = token as Tokens.Table;
					for (const cell of table.header) walk(cell.tokens);
					for (const row of table.rows) for (const cell of row) walk(cell.tokens);
					break;
				}
				case "list":
					for (const item of (token as Tokens.List).items) walk(item.tokens);
					break;
				case "checkbox":
					// The marker of a task-list item: a preview says the words, not `[x]`.
					break;
				default:
					if ("tokens" in token && token.tokens !== undefined) walk(token.tokens);
					else if ("text" in token) out.push(String(token.text));
					else out.push(token.raw);
			}
			out.push(" ");
		}
	};
	walk(lexer(text));
	const line = out.join("").replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
