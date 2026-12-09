/**
 * The screen as a grid of cells. A frame is drawn into the grid from scratch, and `frame()` returns
 * the escape sequences that change the terminal from the frame before into this one, so only what
 * changed is written.
 */
import { cells, clean, type Line, lineWidth } from "./text.ts";

/** A style is a number: these attributes, any of them, with `fg` and `bg` added. */
export const BOLD = 1;
export const DIM = 2;
export const ITALIC = 4;
export const UNDER = 8;
export const REV = 16;

/** The terminal's own sixteen colours, so the user's theme decides what they look like. */
export const COLOR = { black: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6, white: 7, grey: 8 } as const;
export type Color = (typeof COLOR)[keyof typeof COLOR];

export function fg(color: Color): number {
	return (color + 1) << 5;
}

export function bg(color: Color): number {
	return (color + 1) << 10;
}

function sgr(style: number, colors: boolean): string {
	let out = "\x1b[0";
	if (style & BOLD) out += ";1";
	if (style & DIM) out += ";2";
	if (style & ITALIC) out += ";3";
	if (style & UNDER) out += ";4";
	if (style & REV) out += ";7";
	if (colors) {
		const front = (style >> 5) & 31;
		const back = (style >> 10) & 31;
		if (front > 0) out += `;${front > 8 ? 90 + front - 9 : 30 + front - 1}`;
		if (back > 0) out += `;${back > 8 ? 100 + back - 9 : 40 + back - 1}`;
	}
	return `${out}m`;
}

export class Screen {
	width = 0;
	height = 0;
	/** Where the terminal's cursor is shown after the frame; null hides it. */
	cursor: { x: number; y: number } | null = null;
	readonly #colors: boolean;
	/** One string per cell: what is drawn there, or "" for the second half of a wide character. */
	#chars: string[] = [];
	#styles: number[] = [];
	#shownChars: string[] | null = null;
	#shownStyles: number[] = [];

	constructor(colors: boolean) {
		this.#colors = colors;
	}

	resize(width: number, height: number): void {
		this.width = width;
		this.height = height;
		this.#chars = new Array<string>(width * height).fill(" ");
		this.#styles = new Array<number>(width * height).fill(0);
		this.#shownChars = null;
	}

	/** Starts a frame: every cell empty, no cursor. */
	begin(): void {
		this.#chars.fill(" ");
		this.#styles.fill(0);
		this.cursor = null;
	}

	/** Forgets what the terminal shows, so the next frame draws every cell. */
	forget(): void {
		this.#shownChars = null;
	}

	set(x: number, y: number, char: string, style: number, wide: number): void {
		if (y < 0 || y >= this.height || x < 0 || x + wide > this.width) return;
		const at = y * this.width + x;
		// Half of a wide character cannot stay: the terminal would draw the whole of it over this cell.
		if (this.#chars[at] === "" && x > 0) this.#chars[at - 1] = " ";
		const last = at + wide - 1;
		if (x + wide < this.width && this.#chars[last + 1] === "") this.#chars[last + 1] = " ";
		this.#chars[at] = char;
		this.#styles[at] = style;
		if (wide === 2) {
			this.#chars[at + 1] = "";
			this.#styles[at + 1] = style;
		}
	}

	/** The escape sequences that turn what the terminal shows into this frame. */
	frame(): string {
		const shown = this.#shownChars;
		let out = "";
		let style = -1;
		for (let y = 0; y < this.height; y++) {
			// Where the terminal's cursor is on this row after what was written; -1 when that is not known.
			let pen = -1;
			for (let x = 0; x < this.width; x++) {
				const at = y * this.width + x;
				const char = this.#chars[at] ?? " ";
				const cellStyle = this.#styles[at] ?? 0;
				if (char === "") continue;
				if (shown !== null && shown[at] === char && this.#shownStyles[at] === cellStyle) continue;
				if (pen !== x) out += `\x1b[${y + 1};${x + 1}H`;
				if (style !== cellStyle) {
					out += sgr(cellStyle, this.#colors);
					style = cellStyle;
				}
				out += char;
				// Terminals do not agree on how wide every character is, so only plain ones are trusted to advance by one.
				pen = char.length === 1 && char >= " " && char <= "~" ? x + 1 : -1;
			}
		}
		this.#shownChars = [...this.#chars];
		this.#shownStyles = [...this.#styles];
		const cursor = this.cursor === null ? "\x1b[?25l" : `\x1b[${this.cursor.y + 1};${this.cursor.x + 1}H\x1b[?25h`;
		if (out === "") return cursor;
		// Synchronized output: a terminal that knows it shows the frame at once, the others ignore it.
		return `\x1b[?2026h${out}\x1b[0m${cursor}\x1b[?2026l`;
	}
}

/** A rectangle of the screen that is drawn into with its own coordinates; nothing lands outside it. */
export class Canvas {
	constructor(
		readonly screen: Screen,
		readonly x: number,
		readonly y: number,
		readonly w: number,
		readonly h: number,
	) {}

	/** The part of this canvas at (`x`, `y`) of `w` by `h`, cut to what lies inside. */
	sub(x: number, y: number, w: number, h: number): Canvas {
		const left = Math.max(0, Math.min(x, this.w));
		const top = Math.max(0, Math.min(y, this.h));
		return new Canvas(this.screen, this.x + left, this.y + top, Math.max(0, Math.min(w, this.w - left)), Math.max(0, Math.min(h, this.h - top)));
	}

	/** Draws `text` from (`x`, `y`) as far as it fits, and returns the column after it. */
	text(x: number, y: number, text: string, style = 0): number {
		if (y < 0 || y >= this.h) return x;
		let at = x;
		for (const cell of cells(clean(text))) {
			if (cell.width === 0) continue;
			if (at + cell.width > this.w) break;
			if (at >= 0) this.screen.set(this.x + at, this.y + y, cell.char, style, cell.width);
			at += cell.width;
		}
		return at;
	}

	/** Draws one line on row `y` from column `x`, cut with `…` if it is too long. `base` is added to every style and fills the row. */
	line(y: number, line: Line, base = 0, x = 0): void {
		if (y < 0 || y >= this.h) return;
		if (base !== 0) for (let column = 0; column < this.w; column++) this.screen.set(this.x + column, this.y + y, " ", base, 1);
		const room = this.w - x;
		if (room <= 0) return;
		const fits = lineWidth(line) <= room;
		const limit = fits ? this.w : this.w - 1;
		const area = fits ? this : this.sub(0, 0, limit, this.h);
		let at = x;
		let lastStyle = base;
		for (const [text, style] of typeof line === "string" ? [[line, 0] as const] : line) {
			if (at >= limit) break;
			lastStyle = style | base;
			at = area.text(at, y, text, lastStyle);
		}
		if (!fits) this.text(Math.min(at, this.w - 1), y, "…", lastStyle);
	}

	fill(style = 0, char = " "): void {
		for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) this.screen.set(this.x + x, this.y + y, char, style, 1);
	}

	/** Shows the terminal's cursor at (`x`, `y`) if that is inside. */
	cursor(x: number, y: number): void {
		if (x >= 0 && x < this.w && y >= 0 && y < this.h) this.screen.cursor = { x: this.x + x, y: this.y + y };
	}

	/** Whether the screen position (`x`, `y`) is inside. */
	contains(x: number, y: number): boolean {
		return x >= this.x && x < this.x + this.w && y >= this.y && y < this.y + this.h;
	}
}
