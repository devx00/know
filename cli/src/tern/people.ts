/**
 * What People and the directory share on the native screen: the documents the TUI reads as lines,
 * drawn as native nodes instead, and the buttons that stay pressed while a filter is on.
 */
import { type KvItem, type Node, ui } from "@stencil-hq/tern";
import type { Line } from "../tui/term/text.ts";
import { DocBuilder, seg } from "../tui/ui.ts";
import { type Native, spans } from "./ui.ts";

/** Sets a line in under the one above it. Not a space: runs of those may be drawn as one. */
export const INDENT = "\u2003";

/** A run of fields, drawn as one grid, or anything else. */
type Part = Node | KvItem[];

/**
 * A document as native nodes: fields that follow each other as one grid of labels and values,
 * headings as sections, and what Enter acts on in the TUI as buttons. It is a `DocBuilder`, so
 * what a view says about something is written once and read on both screens; nothing is wrapped
 * or cut here, since Tern lays the text out itself.
 */
export class Sheet extends DocBuilder {
	readonly #groups: { head: string | null; parts: Part[] }[] = [{ head: null, parts: [] }];

	/** `omit`: the links, by id, that the buttons beside the sheet already are. */
	constructor(
		readonly ctx: Native,
		readonly omit: readonly string[] = [],
	) {
		super(10_000);
	}

	#add(part: Part): this {
		this.#groups.at(-1)?.parts.push(part);
		return this;
	}

	/** Nothing to draw: the gaps between nodes are Tern's. */
	override blank(): this {
		return this;
	}

	override heading(text: string): this {
		this.#groups.push({ head: text, parts: [] });
		return this;
	}

	override text(text: string, style = 0, indent = 0): this {
		return text === "" ? this : this.#add(this.ctx.line([seg(indent > 0 ? `${INDENT}${text}` : text, style)]));
	}

	override line(line: Line, action?: () => void, id?: string): this {
		if (action !== undefined) return this.link(line, action, id);
		return line.length === 0 ? this : this.#add(this.ctx.line(line));
	}

	override field(label: string, value: string, style = 0): this {
		const item: KvItem = { k: label, v: spans([seg(value, style)]) };
		const last = this.#groups.at(-1)?.parts.at(-1);
		if (Array.isArray(last)) last.push(item);
		else this.#add([item]);
		return this;
	}

	/** A button of the line's first piece, with the rest of the line beside it. */
	override link(line: Line, action: () => void, id?: string): this {
		if (id !== undefined && this.omit.includes(id)) return this;
		const [first, ...rest] = typeof line === "string" ? [seg(line)] : line;
		if (first === undefined) return this;
		return this.#add(ui.row({ gap: "sm", align: "center", wrap: true }, this.ctx.button(first[0], action, "quiet"), rest.length === 0 ? null : this.ctx.line(rest)));
	}

	node(): Node {
		return ui.col(
			{ gap: "md" },
			this.#groups.map((group, at) => {
				const body = ui.col(
					{ key: `g${at}`, gap: "xs" },
					group.parts.map((part, n) => (Array.isArray(part) ? ui.kv({ key: `kv${n}`, items: part }) : part)),
				);
				return group.head === null ? body : ui.section({ key: `g${at}`, head: group.head }, body);
			}),
		);
	}
}

/** A button that stays pressed while what it stands for is on: one of a row of filters. */
export function chip(ctx: Native, key: string, label: string, on: boolean, flip: () => void, title?: string): Node {
	return ui.button(
		{
			key,
			size: "sm",
			on,
			title,
			onClick: () => {
				flip();
				// The keys are the page's again, not those of a field that was being typed in.
				ctx.blur();
			},
		},
		label,
	);
}
