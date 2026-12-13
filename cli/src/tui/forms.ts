/** What opens over a view: a form to fill in, a list to pick from, and text to read. */
import type { KeyEvent } from "./term/input.ts";
import type { Canvas } from "./term/screen.ts";
import { truncate, width, wrap } from "./term/text.ts";
import { Doc, type DocLine, ListBox, seg, st, TextInput } from "./ui.ts";

/** What a modal needs of the program around it. */
export interface Host {
	open(modal: Modal): void;
	close(modal: Modal): void;
	redraw(): void;
	/** A line for the person, shown below the view. */
	say(text: string): void;
}

export interface Modal {
	title(): string;
	/** Wider than a form: it shows text to read. */
	readonly wide: boolean;
	/** The rows it would like when it is `width` columns wide. */
	rows(width: number): number;
	render(c: Canvas): void;
	key(event: KeyEvent): void;
	paste(text: string): void;
	/** The keys that matter in it, for the bottom line. */
	legend(): string;
}

/** One thing a list offers. */
export interface Choice {
	value: string;
	/** What stands for the value; the value itself when left out. */
	label?: string;
	/** A few words after the label. */
	hint?: string;
	/** The heading the choice is listed under. Choices of one group follow each other. */
	group?: string;
}

export function labelOf(choice: Choice): string {
	return choice.label ?? choice.value;
}

/**
 * Where a list to choose from gets what it offers: a list, a list read afresh whenever the picker
 * draws (for choices that come from knowd and may not have arrived yet), or a search of knowd.
 */
type Source = { options: readonly Choice[] | (() => readonly Choice[]) } | { search(text: string): Promise<readonly Choice[]> };

interface Common {
	id: string;
	label: string;
	/** Shown under the field while it has the keys. */
	hint?: string;
	/** The field is offered only while this holds. */
	when?(values: Values): boolean;
}

export type Field =
	| (Common & { kind: "text"; value?: string; placeholder?: string })
	| (Common & { kind: "area"; value?: string; placeholder?: string })
	| (Common & { kind: "choice"; options: readonly Choice[]; value?: string })
	| (Common & { kind: "toggle"; value?: boolean })
	| (Common & { kind: "multi"; value?: readonly string[]; labels?: ReadonlyMap<string, string> } & Source)
	| (Common & { kind: "pick"; value?: string; labels?: ReadonlyMap<string, string> } & Source);

type Value = string | boolean | readonly string[];

/** What a form holds, by field id. */
export class Values {
	readonly #all: ReadonlyMap<string, Value>;

	constructor(all: ReadonlyMap<string, Value>) {
		this.#all = all;
	}

	/** A text, choice or pick field, trimmed; "" when it is empty. */
	text(id: string): string {
		const value = this.#all.get(id);
		return typeof value === "string" ? value.trim() : "";
	}

	/**
	 * A text or area field exactly as it stands, spaces and all. For a field whose text is kept
	 * rather than read as a name: a form that tidies what the person never opened changes it.
	 */
	raw(id: string): string {
		const value = this.#all.get(id);
		return typeof value === "string" ? value : "";
	}

	on(id: string): boolean {
		return this.#all.get(id) === true;
	}

	list(id: string): string[] {
		const value = this.#all.get(id);
		return typeof value === "object" ? [...value] : [];
	}
}

export interface FormSpec {
	title: string;
	/** What the form is for and what follows from it. */
	intro?: string;
	fields: readonly Field[];
	/** The button's label. */
	submit: string;
	/** Why the form cannot be sent as it is, or null. */
	check?(values: Values): string | null;
	/** Sends it. What it resolves with is told to the person; a rejection is shown in the form, which stays open. */
	run(values: Values): Promise<string | undefined>;
}

interface Slot {
	field: Field;
	input: TextInput | null;
	value: Value;
	labels: Map<string, string>;
}

const LABEL_MAX = 18;
const AREA_MIN = 3;
const AREA_MAX = 6;

export class Form implements Modal {
	readonly wide = false;
	readonly #host: Host;
	readonly #spec: FormSpec;
	readonly #slots: Slot[];
	/** The id of the field that has the keys; null: the button. */
	#focus: string | null;
	#busy = false;
	#problem: string | null = null;
	#top = 0;

	constructor(host: Host, spec: FormSpec) {
		this.#host = host;
		this.#spec = spec;
		this.#slots = spec.fields.map(field => {
			const labels = new Map("labels" in field ? field.labels : undefined);
			// A list that is read afresh fills in its labels as it is drawn; what is given is known now.
			if ("options" in field && typeof field.options !== "function") for (const option of field.options) labels.set(option.value, labelOf(option));
			switch (field.kind) {
				case "text":
				case "area": {
					const input = new TextInput(field.kind === "area");
					input.value = field.value ?? "";
					return { field, input, value: "", labels };
				}
				case "choice":
					return { field, input: null, value: field.value ?? field.options[0]?.value ?? "", labels };
				case "toggle":
					return { field, input: null, value: field.value ?? false, labels };
				case "multi":
					return { field, input: null, value: field.value ?? [], labels };
				case "pick":
					return { field, input: null, value: field.value ?? "", labels };
			}
		});
		this.#focus = this.#visible()[0]?.field.id ?? null;
	}

	title(): string {
		return this.#spec.title;
	}

	legend(): string {
		return this.#busy ? "Esc close (what was sent is not taken back)" : "Tab next · Shift-Tab back · Ctrl-S send · Esc cancel";
	}

	#values(): Values {
		return new Values(new Map(this.#slots.map(slot => [slot.field.id, slot.input?.value ?? slot.value])));
	}

	#visible(): Slot[] {
		const values = this.#values();
		return this.#slots.filter(slot => slot.field.when?.(values) ?? true);
	}

	#labelWidth(): number {
		return Math.min(LABEL_MAX, Math.max(...this.#slots.map(slot => width(slot.field.label)), 4)) + 2;
	}

	#shown(slot: Slot): string {
		const { field, value } = slot;
		switch (field.kind) {
			case "choice":
				return `‹ ${slot.labels.get(String(value)) ?? String(value)} ›`;
			case "toggle":
				return value === true ? "[x] yes" : "[ ] no";
			case "multi": {
				const chosen = typeof value === "object" ? value : [];
				return chosen.length === 0 ? "(none)  ▾" : `${chosen.map(one => slot.labels.get(one) ?? one).join(", ")}  ▾`;
			}
			case "pick":
				return value === "" ? "(none)  ▾" : `${slot.labels.get(String(value)) ?? String(value)}  ▾`;
			default:
				return "";
		}
	}

	/** What is drawn, top to bottom: each block with its height and whether it holds the focus. */
	#blocks(inner: number): { rows: number; focused: boolean; draw(c: Canvas): void }[] {
		const label = this.#labelWidth();
		const room = Math.max(8, inner - label - 2);
		const blocks: { rows: number; focused: boolean; draw(c: Canvas): void }[] = [];
		const text = (content: string, style: number, indent = 1): void => {
			const rows = wrap(content, inner - indent - 1);
			blocks.push({ rows: rows.length, focused: false, draw: c => rows.forEach((row, y) => c.line(y, [seg(row, style)], 0, indent)) });
		};
		if (this.#spec.intro !== undefined) {
			text(this.#spec.intro, st.plain);
			blocks.push({ rows: 1, focused: false, draw: () => {} });
		}
		for (const slot of this.#visible()) {
			const focused = slot.field.id === this.#focus;
			const input = slot.input;
			const rows = input?.multiline === true ? Math.max(AREA_MIN, Math.min(AREA_MAX, input.rows(room - 1))) : 1;
			blocks.push({
				rows,
				focused,
				draw: c => {
					c.line(0, [seg(focused ? "▸" : " ", st.accent), seg(truncate(slot.field.label, label - 1), focused ? st.bold : st.dim)]);
					const area = c.sub(label + 1, 0, room, rows);
					if (input !== null) input.render(area, focused && !this.#busy, "placeholder" in slot.field ? (slot.field.placeholder ?? "") : "");
					else area.line(0, [seg(this.#shown(slot), focused ? st.selected : st.plain)]);
				},
			});
			if (focused && slot.field.hint !== undefined) text(slot.field.hint, st.dim, label + 1);
		}
		blocks.push({ rows: 1, focused: false, draw: () => {} });
		if (this.#problem !== null) text(this.#problem, st.bad);
		const onButton = this.#focus === null;
		blocks.push({
			rows: 1,
			focused: onButton,
			draw: c => c.line(0, [seg(this.#busy ? " Sending… " : `[ ${this.#spec.submit} ]`, onButton ? st.selected : st.bold)], 0, 1),
		});
		return blocks;
	}

	rows(inner: number): number {
		return this.#blocks(inner).reduce((sum, block) => sum + block.rows, 0);
	}

	render(c: Canvas): void {
		const blocks = this.#blocks(c.w);
		let y = 0;
		let from = 0;
		let to = 0;
		for (const block of blocks) {
			if (block.focused) {
				from = y;
				to = y + block.rows;
			}
			y += block.rows;
		}
		// The hint and a problem sit right under what has the keys, and are worth seeing with it.
		if (to + 2 > this.#top + c.h) this.#top = Math.min(to + 2, y) - c.h;
		if (from < this.#top) this.#top = from;
		this.#top = Math.max(0, Math.min(this.#top, Math.max(0, y - c.h)));
		y = -this.#top;
		for (const block of blocks) {
			if (y + block.rows > 0 && y < c.h) block.draw(c.sub(0, y, c.w, block.rows));
			y += block.rows;
		}
	}

	paste(text: string): void {
		this.#slots.find(slot => slot.field.id === this.#focus)?.input?.paste(text);
	}

	#move(by: number): void {
		const order: (string | null)[] = [...this.#visible().map(slot => slot.field.id), null];
		const at = order.indexOf(this.#focus);
		this.#focus = order[(at + by + order.length) % order.length] ?? null;
	}

	#submit(): void {
		const values = this.#values();
		this.#problem = this.#spec.check?.(values) ?? null;
		if (this.#problem !== null) return;
		this.#busy = true;
		this.#spec.run(values).then(
			said => {
				this.#host.close(this);
				if (said !== undefined) this.#host.say(said);
			},
			(err: unknown) => {
				this.#busy = false;
				this.#problem = err instanceof Error ? err.message : String(err);
				this.#host.redraw();
			},
		);
	}

	#pick(slot: Slot, source: Source, multi: boolean): void {
		const value = slot.value;
		this.#host.open(
			new Picker(this.#host, {
				title: slot.field.label,
				multi,
				source,
				chosen: typeof value === "object" ? value : typeof value === "string" && value !== "" ? [value] : [],
				done: (values, labels) => {
					for (const [key, label] of labels) slot.labels.set(key, label);
					slot.value = multi ? values : (values[0] ?? "");
				},
			}),
		);
	}

	key(event: KeyEvent): void {
		if (event.name === "esc") {
			this.#host.close(this);
			return;
		}
		if (this.#busy) return;
		if (event.name === "ctrl-s") {
			this.#submit();
			return;
		}
		if (event.name === "tab" || event.name === "backtab") {
			this.#move(event.name === "tab" ? 1 : -1);
			return;
		}
		const slot = this.#slots.find(candidate => candidate.field.id === this.#focus);
		if (slot === undefined) {
			if (event.name === "enter" || event.name === "space") this.#submit();
			else if (event.name === "up" || event.name === "down") this.#move(event.name === "up" ? -1 : 1);
			return;
		}
		const { field, input } = slot;
		if (input !== null) {
			if (event.name === "enter" && input.multiline) input.paste("\n");
			else if (event.name === "enter") {
				// A form of one line is sent from it, like a prompt.
				if (this.#visible().at(-1) === slot) this.#submit();
				else this.#move(1);
			} else if (!input.key(event) && (event.name === "up" || event.name === "down")) this.#move(event.name === "up" ? -1 : 1);
			this.#problem = null;
			return;
		}
		if (event.name === "up" || event.name === "down") {
			this.#move(event.name === "up" ? -1 : 1);
			return;
		}
		const act = event.name === "enter" || event.name === "space";
		switch (field.kind) {
			case "choice": {
				if (!act && event.name !== "left" && event.name !== "right") return;
				const at = field.options.findIndex(option => option.value === slot.value);
				const next = (at + (event.name === "left" ? -1 : 1) + field.options.length) % field.options.length;
				slot.value = field.options[next]?.value ?? "";
				return;
			}
			case "toggle":
				if (act) slot.value = slot.value !== true;
				return;
			case "multi":
			case "pick":
				if (act) this.#pick(slot, field, field.kind === "multi");
				return;
		}
	}
}

export interface PickerSpec {
	title: string;
	/** Several can be ticked; otherwise choosing one closes the list. */
	multi: boolean;
	source: Source;
	chosen: readonly string[];
	done(values: string[], labels: ReadonlyMap<string, string>): void;
}

type Row = Choice | { heading: string };

/** How long typing is left to finish before a search is asked of knowd. */
const SEARCH_WAIT_MS = 250;
const PICKER_ROWS = 14;

export class Picker implements Modal {
	readonly wide = false;
	readonly #host: Host;
	readonly #spec: PickerSpec;
	readonly #filter = new TextInput();
	readonly #list = new ListBox<Row>(1, row => ("heading" in row ? `#${row.heading}` : row.value));
	readonly #ticked: Set<string>;
	readonly #labels = new Map<string, string>();
	#options: readonly Choice[] = [];
	#state: "ready" | "searching" | string = "ready";
	#timer: Timer | undefined;
	#asked = 0;

	constructor(host: Host, spec: PickerSpec) {
		this.#host = host;
		this.#spec = spec;
		this.#ticked = new Set(spec.chosen);
		this.#list.heading = row => "heading" in row;
		if ("options" in spec.source) this.#options = typeof spec.source.options === "function" ? spec.source.options() : spec.source.options;
		this.#refresh();
		if (!spec.multi && spec.chosen[0] !== undefined) this.#list.select(spec.chosen[0]);
	}

	title(): string {
		return this.#spec.title;
	}

	legend(): string {
		return this.#spec.multi ? "type to narrow · ↑↓ move · Tab tick · Enter done · Esc cancel" : "type to narrow · ↑↓ move · Enter choose · Esc cancel";
	}

	rows(): number {
		// A list that is searched changes length as it is typed in; one that is given does not.
		return ("options" in this.#spec.source ? Math.min(PICKER_ROWS, this.#options.length + this.#options.filter((option, at) => option.group !== undefined && option.group !== this.#options[at - 1]?.group).length) : PICKER_ROWS) + 2;
	}

	#refresh(): void {
		const source = this.#spec.source;
		const text = this.#filter.value.trim();
		if ("search" in source) {
			clearTimeout(this.#timer);
			this.#state = "searching";
			const asked = ++this.#asked;
			this.#timer = setTimeout(() => {
				source.search(text).then(
					options => {
						if (asked !== this.#asked) return;
						this.#options = options;
						this.#state = "ready";
						this.#show(options);
					},
					(err: unknown) => {
						if (asked !== this.#asked) return;
						this.#state = err instanceof Error ? err.message : String(err);
						this.#host.redraw();
					},
				);
			}, SEARCH_WAIT_MS);
			return;
		}
		const wanted = text.toLowerCase();
		this.#show(wanted === "" ? this.#options : this.#options.filter(option => `${labelOf(option)} ${option.value} ${option.hint ?? ""}`.toLowerCase().includes(wanted)), false);
	}

	/** `redraw`: ask for a frame, which a call from inside one must not. */
	#show(options: readonly Choice[], redraw = true): void {
		const rows: Row[] = [];
		let group: string | undefined;
		for (const option of options) {
			this.#labels.set(option.value, labelOf(option));
			if (option.group !== group && option.group !== undefined) rows.push({ heading: option.group });
			group = option.group;
			rows.push(option);
		}
		this.#list.set(rows);
		if (redraw) this.#host.redraw();
	}

	render(c: Canvas): void {
		const source = this.#spec.source;
		// Choices that come from knowd may not have arrived when the list was opened.
		if ("options" in source && typeof source.options === "function") {
			const now = source.options();
			if (now.length !== this.#options.length || now.some((option, at) => option.value !== this.#options[at]?.value)) {
				this.#options = now;
				this.#refresh();
			}
		}
		c.line(0, [seg("/ ", st.accent)]);
		this.#filter.render(c.sub(2, 0, c.w - 3, 1), true, "type to narrow the list");
		const empty = this.#state === "searching" ? "Searching…" : this.#state !== "ready" ? this.#state : "Nothing matches.";
		this.#list.render(c.sub(0, 2, c.w, c.h - 2), true, (row, _selected, room) => {
			if ("heading" in row) return [[seg(row.heading, st.dim)]];
			const mark = this.#spec.multi ? (this.#ticked.has(row.value) ? "[x] " : "[ ] ") : this.#ticked.has(row.value) ? "● " : "  ";
			const label = truncate(labelOf(row), Math.max(8, room - 4 - Math.min(30, width(row.hint ?? ""))));
			return [[seg(mark), seg(label), seg(row.hint === undefined ? "" : `  ${row.hint}`, st.dim)]];
		}, empty);
	}

	paste(text: string): void {
		this.#filter.paste(text);
		this.#refresh();
	}

	#finish(values: string[]): void {
		clearTimeout(this.#timer);
		this.#asked++;
		this.#host.close(this);
		this.#spec.done(values, this.#labels);
	}

	key(event: KeyEvent): void {
		const row = this.#list.selected;
		const choice = row !== undefined && !("heading" in row) ? row : null;
		switch (event.name) {
			case "esc":
				clearTimeout(this.#timer);
				this.#asked++;
				this.#host.close(this);
				return;
			case "enter":
				if (this.#spec.multi) this.#finish([...this.#ticked]);
				else if (choice !== null) this.#finish([choice.value]);
				return;
			case "tab":
				if (!this.#spec.multi || choice === null) return;
				if (!this.#ticked.delete(choice.value)) this.#ticked.add(choice.value);
				return;
			case "up":
			case "down":
			case "pgup":
			case "pgdn":
			case "ctrl-p":
			case "ctrl-n":
				this.#list.key(event);
				return;
			default:
				if (this.#filter.key(event)) this.#refresh();
		}
	}
}

/** Text to read and move through; a line may act on Enter. Escape or `q` closes it. */
export class Reader implements Modal {
	readonly wide = true;
	readonly #host: Host;
	readonly #title: string;
	readonly #build: (width: number) => readonly DocLine[];
	readonly #doc = new Doc();

	constructor(host: Host, title: string, build: (width: number) => readonly DocLine[]) {
		this.#host = host;
		this.#title = title;
		this.#build = build;
	}

	title(): string {
		return this.#title;
	}

	legend(): string {
		return "↑↓ PgUp PgDn move · Enter act on a › line · Esc close";
	}

	rows(inner: number): number {
		return this.#build(inner - 2).length;
	}

	render(c: Canvas): void {
		this.#doc.set(this.#build(c.w - 2));
		this.#doc.render(c, true);
	}

	paste(): void {}

	key(event: KeyEvent): void {
		if (event.name === "esc" || event.name === "q") {
			this.#host.close(this);
			return;
		}
		const acts = event.name === "enter" && this.#doc.lines[this.#doc.cursor]?.action !== undefined;
		// What a line does may open something else in this one's place.
		if (acts) this.#host.close(this);
		this.#doc.key(event);
	}
}
