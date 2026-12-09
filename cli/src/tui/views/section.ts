/**
 * What a section of Config is made of: a list, and what is read beside it about the selected
 * item. A section is declared by saying how its items are loaded, shown and acted on.
 */
import { docFor } from "../app.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import type { Line } from "../term/text.ts";
import { type Action, Doc, type DocBuilder, ListBox, Pane, seg, st } from "../ui.ts";

export interface Section {
	id: string;
	label: string;
	/** The heading it is listed under, with the sections that share it. */
	group?: string;
	/** How many things in it wait for an answer. */
	waiting?(): number;
	panes(): Pane[];
	/** Puts the selection on one of its items. */
	select(item: string): void;
}

export interface ListSpec<T> {
	title(): string;
	load(): { data: readonly T[] | undefined; error: string | null; loading: boolean };
	key(item: T): string;
	/** Two lines. */
	row(item: T): readonly Line[];
	/** Items that only say what follows. */
	heading?(item: T): boolean;
	empty: string;
	/** Lines above the list, for the width they are drawn at. */
	header?(width: number): readonly Line[];
	/** What is read beside the list about the selected item. */
	detail?(doc: DocBuilder, item: T): void;
	detailTitle?: string;
	actions(item: T | undefined): Action[];
}

export class ItemsPane<T> extends Pane {
	override min = 34;
	override grow = 2;
	readonly list: ListBox<T>;
	/** The item a link named, to be selected once it is listed. */
	want: string | null = null;
	#header = 0;
	constructor(readonly spec: ListSpec<T>) {
		super();
		this.list = new ListBox<T>(2, spec.key);
		if (spec.heading !== undefined) this.list.heading = spec.heading;
	}

	title(): string {
		return this.spec.title();
	}

	render(c: Canvas, focused: boolean): void {
		const loaded = this.spec.load();
		const header = this.spec.header?.(c.w - 2) ?? [];
		this.#header = header.length;
		header.forEach((line, y) => c.line(y, line, 0, 1));
		this.list.set(loaded.data ?? []);
		if (this.want !== null && this.list.select(this.want)) this.want = null;
		const failed = loaded.error !== null && loaded.data !== undefined ? 1 : 0;
		this.list.render(c.sub(0, header.length, c.w, c.h - header.length - failed), focused, item => this.spec.row(item), loaded.error ?? (loaded.loading ? "Loading…" : this.spec.empty));
		if (failed === 1) c.line(c.h - 1, [seg(loaded.error ?? "", st.bad)], 0, 1);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		if (y >= this.#header) this.list.click(y - this.#header);
	}

	override actions(): Action[] {
		return this.spec.actions(this.list.selected);
	}
}

class ItemPane<T> extends Pane {
	override min = 44;
	override grow = 3;
	readonly #doc = new Doc();
	constructor(
		readonly items: ItemsPane<T>,
		readonly build: (doc: DocBuilder, item: T) => void,
	) {
		super();
	}

	title(): string {
		return this.items.spec.detailTitle ?? "Details";
	}

	render(c: Canvas, focused: boolean): void {
		const item = this.items.list.selected;
		this.#doc.set(
			docFor(c.w - 2, doc => {
				if (item === undefined || this.items.spec.heading?.(item) === true) doc.note("Nothing is selected.");
				else this.build(doc, item);
			}),
		);
		this.#doc.render(c, focused);
	}

	override key(event: KeyEvent): boolean {
		return this.#doc.key(event);
	}

	override click(_x: number, y: number): void {
		this.#doc.click(y);
	}

	override actions(): Action[] {
		return this.items.actions();
	}
}

/** The panes of a section that is a list, with what is read beside it when the spec says what. */
export function listPanes<T>(spec: ListSpec<T>): { items: ItemsPane<T>; panes: Pane[] } {
	const items = new ItemsPane(spec);
	return { items, panes: spec.detail === undefined ? [items] : [items, new ItemPane(items, spec.detail)] };
}
