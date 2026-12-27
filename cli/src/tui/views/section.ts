/**
 * What a section of Config is made of: a list, and what is read beside it about the selected
 * item. A section is declared by saying how its items are loaded, shown and acted on.
 */
import { type Node, ui } from "@stencil-hq/tern";
import type { Native } from "../../tern/ui.ts";
import { docFor, type View } from "../app.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import type { Line } from "../term/text.ts";
import { type Action, Doc, type DocBuilder, type DocLine, ListBox, Pane, seg, st } from "../ui.ts";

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

/** A pane as Tern lays it out beside the others. */
export interface Part {
	title: string;
	body: Node;
	grow?: number;
	actions?: readonly Action[];
	target?: string;
}

/** The width a document is built for where Tern wraps it. */
const UNWRAPPED = 10_000;

/** The items of a section as they are known right now. */
export interface Loaded<T> {
	data: readonly T[] | undefined;
	error: string | null;
	loading: boolean;
}

export interface ListSpec<T> {
	title(): string;
	load(): Loaded<T>;
	key(item: T): string;
	/** Two lines. */
	row(item: T): readonly Line[];
	/** Items that only say what follows. */
	heading?(item: T): boolean;
	empty: string;
	/** Lines above the list, for the width they are drawn at. */
	header?(width: number): readonly Line[];
	/** What is read above the list where Tern draws it: what the section is about. */
	about?(doc: DocBuilder): void;
	/** Asks again after a failure; left out, everything on screen is asked for again. */
	retry?(): void;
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
	/** What is read beside the list, when the spec says what. */
	detail: ItemPane<T> | null = null;
	#header = 0;
	constructor(readonly spec: ListSpec<T>) {
		super();
		this.list = new ListBox<T>(2, spec.key);
		if (spec.heading !== undefined) this.list.heading = spec.heading;
	}

	title(): string {
		return this.spec.title();
	}

	/** Reads the items in and puts the selection where it was asked for: what a frame starts with, however it is drawn. */
	#sync(): Loaded<T> {
		const loaded = this.spec.load();
		this.list.set(loaded.data ?? []);
		if (this.want !== null && this.list.select(this.want)) this.want = null;
		return loaded;
	}

	render(c: Canvas, focused: boolean): void {
		const loaded = this.#sync();
		const header = this.spec.header?.(c.w - 2) ?? [];
		this.#header = header.length;
		header.forEach((line, y) => c.line(y, line, 0, 1));
		const failed = loaded.error !== null && loaded.data !== undefined ? 1 : 0;
		this.list.render(c.sub(0, header.length, c.w, c.h - header.length - failed), focused, item => this.spec.row(item), loaded.error ?? (loaded.loading ? "Loading…" : this.spec.empty));
		if (failed === 1) c.line(c.h - 1, [seg(loaded.error ?? "", st.bad)], 0, 1);
	}

	/**
	 * The section as Tern lays it out: the list and, when the spec says what, what is read beside
	 * it. `at`: where the list is among the view's panes. `key`: the section, so that one section's
	 * list is not taken for another's.
	 */
	parts(ctx: Native, view: View, at: number, key: string): Part[] {
		const { spec, list, detail } = this;
		const loaded = this.#sync();
		const actions = this.actions();
		// What needs no item is done from the list; the rest from beside what it is done to.
		const general = new Set(detail === null ? [] : spec.actions(undefined).map(action => action.key));
		const about = spec.about;
		const failed =
			loaded.error === null
				? null
				: ui.empty(
						{ key: "failed", variant: "inline", tone: "error", frame: true, title: "This could not be read", text: loaded.error },
						ctx.button("Ask again", () => (spec.retry === undefined ? ctx.app.store.invalidate() : spec.retry()), "quiet", "Ask knowd for it again."),
					);
		const body = ui.col(
			{ key, gap: "sm" },
			(spec.header?.(UNWRAPPED) ?? []).map(line => ctx.line(line)),
			about === undefined ? null : ctx.doc(docFor(UNWRAPPED, doc => about(doc))),
			list.items.length > 0 || (failed === null && !loaded.loading)
				? ctx.list(list, item => spec.row(item), spec.empty, () => {
						// Narrow, what is read about the item takes the list's place.
						view.focus = detail !== null && ctx.compact ? at + 1 : at;
					})
				: (failed ?? ui.spinner({ key: "loading", label: "Loading…" })),
			list.items.length > 0 ? failed : null,
		);
		const target = list.selected === undefined ? key : `${key}:${spec.key(list.selected)}`;
		const items: Part = { title: this.title(), grow: this.grow, body, target,
			actions: detail === null ? actions : actions.filter(action => general.has(action.key)) };
		return detail === null ? [items] : [items, detail.part(ctx, actions.filter(action => !general.has(action.key)), target)];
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

	#lines(width: number): readonly DocLine[] {
		const item = this.items.list.selected;
		return docFor(width, doc => {
			if (item === undefined || this.items.spec.heading?.(item) === true) doc.note("Nothing is selected.");
			else this.build(doc, item);
		});
	}

	render(c: Canvas, focused: boolean): void {
		this.#doc.set(this.#lines(c.w - 2));
		this.#doc.render(c, focused);
	}

	/** What is read about the selected item as Tern draws it, with what is done to that item. */
	part(ctx: Native, actions: readonly Action[], target: string): Part {
		return { title: this.title(), grow: this.grow, body: ctx.doc(this.#lines(UNWRAPPED)), actions, target };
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
	if (spec.detail === undefined) return { items, panes: [items] };
	items.detail = new ItemPane(items, spec.detail);
	return { items, panes: [items, items.detail] };
}
