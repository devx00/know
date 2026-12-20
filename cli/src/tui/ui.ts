/** What every screen is made of: styles, panes, and the list, document and text-field widgets. */
import { BOLD, type Canvas, COLOR, DIM, fg, REV, UNDER } from "./term/screen.ts";
import type { KeyEvent } from "./term/input.ts";
import { cells, type Line, lineWidth, type Seg, truncate, width, wrap, wrapLine } from "./term/text.ts";

/** Colour only ever adds to what a glyph, a word or an attribute already says: `NO_COLOR` drops the colours and nothing else. */
export const st = {
	plain: 0,
	bold: BOLD,
	dim: DIM,
	selected: REV,
	link: UNDER,
	accent: fg(COLOR.cyan),
	good: fg(COLOR.green),
	warn: fg(COLOR.yellow),
	bad: fg(COLOR.red) | BOLD,
	who: fg(COLOR.magenta),
} as const;

export function seg(text: string, style = 0): Seg {
	return [text, style];
}

/** Something a key does. Every screen lists its own in the legend and under `?`. */
export interface Action {
	/** The key's name as `KeyEvent.name` has it. */
	key: string;
	/** A word or two for the legend. */
	label: string;
	/** A sentence for the help screen; the label when left out. */
	help?: string;
	/** Only on the help screen: the legend is for what is used all the time. */
	quiet?: boolean;
	run(): void;
}

/** The movement a key asks for in a list or a document, when it is not named after it. */
const MOVES: Record<string, string> = { k: "up", j: "down", "ctrl-p": "up", "ctrl-n": "down", "ctrl-b": "pgup", "ctrl-f": "pgdn", space: "pgdn", g: "home", G: "end" };

/** A column of the screen: a view shows as many of its panes side by side as fit. */
export abstract class Pane {
	/** The narrowest it is of use. */
	min = 30;
	/** Its share of the width that is left over. */
	grow = 1;
	/** Where it was drawn last, for the mouse. */
	area: Canvas | null = null;
	abstract title(): string;
	abstract render(c: Canvas, focused: boolean): void;
	/** Keys the pane takes itself, before its actions are looked at. */
	key(_event: KeyEvent): boolean {
		return false;
	}
	actions(): Action[] {
		return [];
	}
	/** Whether a text field of the pane has the keys: letters are then text, not commands. */
	typing(): boolean {
		return false;
	}
	paste(_text: string): void { }
	/** A click at (`x`, `y`) of the area it was drawn in. */
	click(_x: number, _y: number): void { }
}

/** A list with one row selected. Rows are all `rowHeight` lines tall. */
export class ListBox<T> {
	items: readonly T[] = [];
	index = 0;
	#top = 0;
	/** Items on a page in the current renderer, for Page Up and Page Down. */
	pageSize = 1;
	/** Rows that cannot be selected: headings between groups. */
	heading: (item: T) => boolean = () => false;
	/** Whether the selection is marked while the list does not have the keys: off for a list that is one of several side by side. */
	marked = true;

	constructor(
		readonly rowHeight: number,
		readonly keyOf: (item: T) => string,
	) { }

	get selected(): T | undefined {
		return this.items[this.index];
	}

	/** Replaces the items; the selection stays on the item with the same key if it is still there. */
	set(items: readonly T[]): void {
		const key = this.selected === undefined ? null : this.keyOf(this.selected);
		this.items = items;
		const kept = key === null ? -1 : items.findIndex(item => this.keyOf(item) === key);
		this.index = kept !== -1 ? kept : Math.max(0, Math.min(this.index, items.length - 1));
		this.#settle(1);
	}

	select(key: string): boolean {
		const at = this.items.findIndex(item => this.keyOf(item) === key);
		if (at === -1) return false;
		this.index = at;
		return true;
	}

	/** Moves off a heading, onwards in `direction` and back if there is nothing there. */
	#settle(direction: number): void {
		const count = this.items.length;
		for (const step of [direction, -direction]) {
			let at = this.index;
			while (at >= 0 && at < count && this.heading(this.items[at] as T)) at += step;
			if (at >= 0 && at < count) {
				this.index = at;
				return;
			}
		}
	}

	/** Whether the key moved the selection (or would have, at an end). */
	key(event: KeyEvent): boolean {
		const last = this.items.length - 1;
		const before = this.index;
		switch (MOVES[event.name] ?? event.name) {
			case "up":
				this.index = Math.max(0, this.index - 1);
				this.#settle(-1);
				break;
			case "down":
				this.index = Math.min(last, this.index + 1);
				this.#settle(1);
				break;
			case "pgup":
				this.index = Math.max(0, this.index - this.pageSize);
				this.#settle(-1);
				break;
			case "pgdn":
				this.index = Math.min(last, this.index + this.pageSize);
				this.#settle(1);
				break;
			case "home":
				this.index = 0;
				this.#settle(1);
				break;
			case "end":
				this.index = Math.max(0, last);
				this.#settle(-1);
				break;
			default:
				return false;
		}
		if (this.index < 0) this.index = before;
		return true;
	}

	/** Whether the selection is on the last row: where a list that pages asks for more. */
	get atEnd(): boolean {
		return this.index >= this.items.length - 1;
	}

	render(c: Canvas, focused: boolean, row: (item: T, selected: boolean, width: number) => readonly Line[], empty: string): void {
		this.pageSize = Math.max(1, Math.floor(c.h / this.rowHeight));
		if (this.items.length === 0) {
			wrap(empty, c.w - 2).forEach((text, y) => c.line(y, [seg(` ${text}`, st.dim)]));
			return;
		}
		if (this.index < this.#top) this.#top = this.index;
		if (this.index >= this.#top + this.pageSize) this.#top = this.index - this.pageSize + 1;
		// A heading above the first row scrolls into view with it.
		if (this.#top > 0 && this.index === this.#top && this.heading(this.items[this.#top - 1] as T)) this.#top--;
		this.#top = Math.max(0, Math.min(this.#top, Math.max(0, this.items.length - this.pageSize)));
		// The last column is the scroll bar's.
		const body = c.sub(0, 0, c.w - 1, c.h);
		for (let shown = 0; shown < this.pageSize; shown++) {
			const at = this.#top + shown;
			const item = this.items[at];
			if (item === undefined) break;
			const selected = at === this.index && (focused || this.marked);
			const lines = row(item, selected, body.w - 1);
			for (let line = 0; line < this.rowHeight; line++) {
				const y = shown * this.rowHeight + line;
				const base = selected ? (focused ? st.selected : st.bold) : 0;
				body.line(y, lines[line] ?? "", base, 1);
				// The bar marks the row where a terminal shows no reverse video, and in a pane that does not have the keys.
				if (selected) body.text(0, y, "▌", focused ? st.accent : st.dim);
			}
		}
		if (this.items.length > this.pageSize) {
			// Where the window is within the list, on the right edge.
			const track = c.h;
			const size = Math.max(1, Math.round((this.pageSize / this.items.length) * track));
			const start = Math.round((this.#top / this.items.length) * track);
			for (let y = start; y < Math.min(track, start + size); y++) c.text(c.w - 1, y, "▐", st.dim);
		}
	}

	/** A click on row `y` of the area drawn in; true when it was on the row already selected. */
	click(y: number): boolean {
		const at = this.#top + Math.floor(y / this.rowHeight);
		const item = this.items[at];
		if (item === undefined || this.heading(item)) return false;
		const again = at === this.index;
		this.index = at;
		return again;
	}
}

export interface DocLine {
	line: Line;
	/** What Enter does on this line. */
	action?: () => void;
	/** Names the line, so that the cursor stays on it when the document is built again. */
	id?: string;
}

/** Builds a document for a width: text is wrapped as it is added. */
export class DocBuilder {
	readonly lines: DocLine[] = [];
	constructor(readonly width: number) { }

	blank(): this {
		if (this.lines.length > 0 && this.lines.at(-1)?.line !== "") this.lines.push({ line: "" });
		return this;
	}

	heading(text: string): this {
		this.blank();
		return this.text(text, st.bold);
	}

	/** Wrapped text, every row indented by `indent`. */
	text(text: string, style = 0, indent = 0): this {
		const pad = " ".repeat(indent);
		for (const row of wrap(text, this.width - indent)) this.lines.push({ line: [seg(pad + row, style)] });
		return this;
	}

	/** A line of styled pieces, wrapped when it is too long. What Enter does on it, it does on each of its rows. */
	line(line: Line, action?: () => void, id?: string): this {
		if (lineWidth(line) <= this.width) this.lines.push({ line, action, id });
		else wrapLine(line, this.width, 2).forEach((row, at) => this.lines.push({ line: row, action, id: id === undefined || at === 0 ? id : `${id}+${at}` }));
		return this;
	}

	/** The narrowest column that labels are given, so that the values of fields that follow each other line up. */
	labels = 10;

	/** `label  value`, the value wrapped beside the label. */
	field(label: string, value: string, style = 0): this {
		const head = `${label}  `;
		const indent = Math.min(Math.max(width(head), this.labels + 2), Math.max(8, Math.floor(this.width / 3)));
		const rows = wrap(value, this.width - indent);
		rows.forEach((row, at) => {
			this.lines.push({ line: [seg(at === 0 ? truncate(head, indent).padEnd(indent) : " ".repeat(indent), st.dim), seg(row, style)] });
		});
		return this;
	}

	/** A line Enter acts on, marked as one. */
	link(line: Line, action: () => void, id?: string): this {
		const body: readonly Seg[] = typeof line === "string" ? [seg(line, st.link)] : line;
		return this.line([seg("› ", st.accent), ...body], action, id);
	}

	note(text: string): this {
		return this.text(text, st.dim);
	}
}

/** Lines to read and move through, some of which Enter acts on. */
export class Doc {
	lines: readonly DocLine[] = [];
	cursor = 0;
	#top = 0;
	#rows = 1;
	/** Keeps the cursor on the last line while it is there: a conversation follows what arrives. */
	follow = false;
	#atEnd = true;

	set(lines: readonly DocLine[]): void {
		const id = this.lines[this.cursor]?.id;
		this.lines = lines;
		const last = Math.max(0, lines.length - 1);
		if (this.follow && this.#atEnd) {
			this.cursor = last;
			return;
		}
		const kept = id === undefined ? -1 : lines.findIndex(line => line.id === id);
		this.cursor = kept !== -1 ? kept : Math.min(this.cursor, last);
	}

	/** Moves the cursor to the line named `id`. */
	seek(id: string): boolean {
		const at = this.lines.findIndex(line => line.id === id);
		if (at === -1) return false;
		this.cursor = at;
		this.#atEnd = at >= this.lines.length - 1;
		return true;
	}

	toEnd(): void {
		this.cursor = Math.max(0, this.lines.length - 1);
		this.#atEnd = true;
	}

	toStart(): void {
		this.cursor = 0;
		this.#top = 0;
		this.#atEnd = this.lines.length <= 1;
	}

	get atStart(): boolean {
		return this.cursor === 0;
	}

	key(event: KeyEvent): boolean {
		const last = Math.max(0, this.lines.length - 1);
		switch (MOVES[event.name] ?? event.name) {
			case "up":
				this.cursor = Math.max(0, this.cursor - 1);
				break;
			case "down":
				this.cursor = Math.min(last, this.cursor + 1);
				break;
			case "pgup":
				this.cursor = Math.max(0, this.cursor - this.#rows);
				break;
			case "pgdn":
				this.cursor = Math.min(last, this.cursor + this.#rows);
				break;
			case "home":
				this.cursor = 0;
				break;
			case "end":
				this.cursor = last;
				break;
			case "enter": {
				const action = this.lines[this.cursor]?.action;
				if (action === undefined) return false;
				action();
				return true;
			}
			default:
				return false;
		}
		this.#atEnd = this.cursor >= last;
		return true;
	}

	render(c: Canvas, focused: boolean): void {
		this.#rows = Math.max(1, c.h);
		if (this.cursor < this.#top) this.#top = this.cursor;
		if (this.cursor >= this.#top + this.#rows) this.#top = this.cursor - this.#rows + 1;
		this.#top = Math.max(0, Math.min(this.#top, Math.max(0, this.lines.length - this.#rows)));
		const body = c.sub(1, 0, c.w - 2, c.h);
		for (let y = 0; y < this.#rows; y++) {
			const at = this.#top + y;
			const line = this.lines[at];
			if (line === undefined) break;
			const here = focused && at === this.cursor;
			body.line(y, line.line, here && line.action !== undefined ? st.selected : 0);
			if (here) c.text(0, y, "▌", st.accent);
		}
		if (this.lines.length > this.#rows) {
			const size = Math.max(1, Math.round((this.#rows / this.lines.length) * c.h));
			const start = Math.round((this.#top / this.lines.length) * c.h);
			for (let y = start; y < Math.min(c.h, start + size); y++) c.text(c.w - 1, y, "▐", st.dim);
		}
	}

	/** A click on row `y`: the cursor goes there, and a line already under it is acted on. */
	click(y: number): void {
		const at = this.#top + y;
		const line = this.lines[at];
		if (line === undefined) return;
		if (at === this.cursor) line.action?.();
		this.cursor = at;
		this.#atEnd = at >= this.lines.length - 1;
	}
}

/** A text field: one line that scrolls sideways, or with `multiline` several that wrap. */
export class TextInput {
	#chars: string[] = [];
	#cursor = 0;
	#scroll = 0;

	constructor(readonly multiline = false) { }

	get value(): string {
		return this.#chars.join("");
	}

	set value(text: string) {
		this.#chars = cells(this.multiline ? text.replace(/\r\n?/g, "\n") : text.replace(/\s*\n\s*/g, " ")).map(cell => cell.char);
		this.#cursor = this.#chars.length;
	}

	paste(text: string): void {
		// One line takes what was pasted as one line; the break a copied line ends in is not part of it.
		const typed = cells(this.multiline ? text : text.replace(/^\n+|\n+$/g, "").replace(/\s*\n\s*/g, " ")).map(cell => cell.char);
		this.#chars.splice(this.#cursor, 0, ...typed);
		this.#cursor += typed.length;
	}

	/** Whether the key edited the text or moved within it. Enter, Tab and Escape are the owner's. */
	key(event: KeyEvent): boolean {
		const chars = this.#chars;
		switch (event.name) {
			case "left":
			case "ctrl-b":
				this.#cursor = Math.max(0, this.#cursor - 1);
				return true;
			case "right":
			case "ctrl-f":
				this.#cursor = Math.min(chars.length, this.#cursor + 1);
				return true;
			case "home":
			case "ctrl-a":
				while (this.#cursor > 0 && chars[this.#cursor - 1] !== "\n") this.#cursor--;
				return true;
			case "end":
			case "ctrl-e":
				while (this.#cursor < chars.length && chars[this.#cursor] !== "\n") this.#cursor++;
				return true;
			case "backspace":
				if (this.#cursor > 0) chars.splice(--this.#cursor, 1);
				return true;
			case "delete":
			case "ctrl-d":
				chars.splice(this.#cursor, 1);
				return true;
			case "ctrl-u": {
				let from = this.#cursor;
				while (from > 0 && chars[from - 1] !== "\n") from--;
				chars.splice(from, this.#cursor - from);
				this.#cursor = from;
				return true;
			}
			case "ctrl-k": {
				let to = this.#cursor;
				while (to < chars.length && chars[to] !== "\n") to++;
				chars.splice(this.#cursor, to - this.#cursor);
				return true;
			}
			case "ctrl-w":
			case "alt-backspace": {
				let from = this.#cursor;
				while (from > 0 && /\s/.test(chars[from - 1] ?? "")) from--;
				while (from > 0 && !/\s/.test(chars[from - 1] ?? "")) from--;
				chars.splice(from, this.#cursor - from);
				this.#cursor = from;
				return true;
			}
			case "ctrl-j":
			case "shift-enter":
			case "alt-enter":
				if (!this.multiline) return false;
				this.paste("\n");
				return true;
			case "up":
			case "down":
				return this.multiline && this.#vertical(event.name === "up" ? -1 : 1);
			default:
				if (event.text === "") return false;
				this.paste(event.text);
				return true;
		}
	}

	#width = 20;

	/** The rows the text takes at the width it was last drawn at: each the indices of its first character and one past its last. */
	#layout(): { from: number; to: number }[] {
		const rows: { from: number; to: number }[] = [];
		let from = 0;
		let used = 0;
		this.#chars.forEach((char, at) => {
			if (char === "\n") {
				rows.push({ from, to: at });
				from = at + 1;
				used = 0;
				return;
			}
			const wide = width(char);
			if (used + wide > this.#width) {
				rows.push({ from, to: at });
				from = at;
				used = 0;
			}
			used += wide;
		});
		rows.push({ from, to: this.#chars.length });
		return rows;
	}

	#place(rows: { from: number; to: number }[]): { row: number; column: number } {
		// At the seam of a wrapped row the cursor belongs to the row that follows.
		let row = rows.findLastIndex(candidate => candidate.from <= this.#cursor);
		if (row === -1) row = 0;
		const column = width(this.#chars.slice(rows[row]?.from ?? 0, this.#cursor).join(""));
		return { row, column };
	}

	#vertical(by: number): boolean {
		const rows = this.#layout();
		const { row, column } = this.#place(rows);
		const target = rows[row + by];
		if (target === undefined) return false;
		let at = target.from;
		let used = 0;
		while (at < target.to && used + width(this.#chars[at] ?? "") <= column) used += width(this.#chars[at++] ?? "");
		this.#cursor = at;
		return true;
	}

	/** How many rows the text takes at `columns`, for an owner that grows with it. */
	rows(columns: number): number {
		this.#width = Math.max(1, columns);
		return this.multiline ? this.#layout().length : 1;
	}

	render(c: Canvas, focused: boolean, placeholder = ""): void {
		this.#width = Math.max(1, c.w - 1);
		if (this.#chars.length === 0 && placeholder !== "") c.line(0, [seg(placeholder, st.dim)]);
		if (!this.multiline) {
			const before = width(this.#chars.slice(0, this.#cursor).join(""));
			if (before < this.#scroll) this.#scroll = before;
			if (before >= this.#scroll + this.#width) this.#scroll = before - this.#width + 1;
			let x = -this.#scroll;
			for (const char of this.#chars) {
				const wide = width(char);
				if (x >= 0 && x + wide <= c.w) c.text(x, 0, char);
				x += wide;
			}
			if (focused) c.cursor(before - this.#scroll, 0);
			return;
		}
		const rows = this.#layout();
		const { row, column } = this.#place(rows);
		if (row < this.#scroll) this.#scroll = row;
		if (row >= this.#scroll + c.h) this.#scroll = row - c.h + 1;
		this.#scroll = Math.max(0, Math.min(this.#scroll, Math.max(0, rows.length - c.h)));
		for (let y = 0; y < c.h; y++) {
			const shown = rows[this.#scroll + y];
			if (shown === undefined) break;
			c.text(0, y, this.#chars.slice(shown.from, shown.to).join(""));
		}
		if (focused) c.cursor(column, row - this.#scroll);
	}
}
