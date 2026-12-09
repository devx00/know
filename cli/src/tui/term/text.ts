/** Text as a terminal shows it: how wide it is, cut to a width, wrapped to one. */

/** A piece of a line with its style (see `screen.ts`). */
export type Seg = readonly [text: string, style: number];
/** One row of text: plain, or pieces each with a style. */
export type Line = string | readonly Seg[];

const PLAIN = /^[\x20-\x7e]*$/;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Columns `text` takes. */
export function width(text: string): number {
	return PLAIN.test(text) ? text.length : Bun.stringWidth(text);
}

/** What is drawn cell by cell: control characters would move the cursor, so they become spaces. */
export function clean(text: string): string {
	return text.replace(/\t/g, "  ").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

/** The characters of `text` as the terminal draws them, each with its width (0, 1 or 2). */
export function cells(text: string): { char: string; width: number }[] {
	if (PLAIN.test(text)) return Array.from(text, char => ({ char, width: 1 }));
	const out: { char: string; width: number }[] = [];
	for (const { segment } of graphemes.segment(text)) out.push({ char: segment, width: Bun.stringWidth(segment) });
	return out;
}

/** `text` cut to `max` columns, ending in `…` when something was cut. */
export function truncate(text: string, max: number): string {
	if (max <= 0) return "";
	if (width(text) <= max) return text;
	let used = 0;
	let out = "";
	for (const cell of cells(text)) {
		if (used + cell.width > max - 1) break;
		out += cell.char;
		used += cell.width;
	}
	return `${out}…`;
}

/** `text` on one line: runs of white space, line breaks included, become one space. */
export function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function padEnd(text: string, to: number): string {
	const missing = to - width(text);
	return missing > 0 ? text + " ".repeat(missing) : text;
}

/** One paragraph broken at spaces into rows of at most `max` columns; a word longer than a row is broken inside. */
function wrapParagraph(paragraph: string, max: number): string[] {
	if (width(paragraph) <= max) return [paragraph];
	const rows: string[] = [];
	let row = "";
	let used = 0;
	const push = (): void => {
		rows.push(row.trimEnd());
		row = "";
		used = 0;
	};
	for (const word of paragraph.split(/(?<= )/)) {
		const wide = width(word);
		if (used + width(word.trimEnd()) <= max) {
			row += word;
			used += wide;
			continue;
		}
		if (used > 0) push();
		if (width(word.trimEnd()) <= max) {
			row = word;
			used = wide;
			continue;
		}
		for (const cell of cells(word)) {
			if (used + cell.width > max) push();
			row += cell.char;
			used += cell.width;
		}
	}
	if (row !== "" || rows.length === 0) rows.push(row.trimEnd());
	return rows;
}

/** `text` as rows of at most `max` columns. Its own line breaks are kept, and so is the indentation of each line. */
export function wrap(text: string, max: number): string[] {
	const columns = Math.max(1, max);
	return text
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.flatMap(line => wrapParagraph(clean(line), columns));
}

/**
 * A styled line broken at spaces into rows of at most `max` columns; rows after the first start
 * `hang` columns in. A word longer than a row is broken inside.
 */
export function wrapLine(line: Line, max: number, hang = 0): Seg[][] {
	const segs: readonly Seg[] = typeof line === "string" ? [[line, 0]] : line;
	const columns = Math.max(hang + 1, max);
	const rows: Seg[][] = [[]];
	let used = 0;
	const next = (): void => {
		// The space a row was broken at is not part of it: it would count towards its width.
		const last = rows.at(-1)?.pop();
		if (last !== undefined) rows.at(-1)?.push([last[0].trimEnd(), last[1]]);
		rows.push(hang > 0 ? [[" ".repeat(hang), 0]] : []);
		used = hang;
	};
	for (const [text, style] of segs) {
		for (const word of clean(text).split(/(?<= )/)) {
			const wide = width(word);
			if (used + width(word.trimEnd()) > columns && used > hang) next();
			if (used + width(word.trimEnd()) <= columns) {
				rows.at(-1)?.push([word, style]);
				used += wide;
				continue;
			}
			for (const cell of cells(word)) {
				if (used + cell.width > columns) next();
				rows.at(-1)?.push([cell.char, style]);
				used += cell.width;
			}
		}
	}
	return rows;
}

/** The columns a line takes. */
export function lineWidth(line: Line): number {
	if (typeof line === "string") return width(line);
	let total = 0;
	for (const [text] of line) total += width(text);
	return total;
}

/** The text of a line without its styles. */
export function lineText(line: Line): string {
	return typeof line === "string" ? line : line.map(([text]) => text).join("");
}
