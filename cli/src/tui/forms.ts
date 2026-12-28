/** What opens over a view: a form to fill in, a list to pick from, and text to read. */
import { node as build, type Node, span, ui } from "@stencil-hq/tern";
import type { Native } from "../tern/ui.ts";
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
	/** In Tern, a popup supplies an overlay for the layer; other dialogs supply the page body. */
	readonly popup?: boolean;
	native(ctx: Native): Node;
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
type Source = { options: readonly Choice[] | (() => readonly Choice[]); resolve?(text: string): Promise<readonly Choice[]> } | { search(text: string): Promise<readonly Choice[]>; placeholder?: string };

interface Common {
	id: string;
	label: string;
	/** Consecutive fields in a named section share a wrapping row in native forms. */
	section?: string;
	/** Shown under the field while it has the keys. */
	hint?: string;
	/** The field is offered only while this holds. */
	when?(values: Values): boolean;
}

export type Field =
	| (Common & { kind: "text"; value?: string; placeholder?: string; secret?: boolean })
	| (Common & { kind: "area"; value?: string; placeholder?: string })
	| (Common & { kind: "choice"; options: readonly Choice[]; value?: string })
	| (Common & { kind: "toggle"; value?: boolean })
	| (Common & { kind: "multi"; value?: readonly string[]; labels?: ReadonlyMap<string, string> } & Source)
	| (Common & { kind: "pick"; value?: string; labels?: ReadonlyMap<string, string> } & Source);

type Value = string | boolean | readonly string[];

/** What a multi or pick field holds, as a list. */
function chosenOf(value: Value): readonly string[] {
	return typeof value === "object" ? value : typeof value === "string" && value !== "" ? [value] : [];
}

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
	/** Short actions open over the native view. Longer forms and secret fields get a page. */
	popup?: boolean;
	/** What the form is for and what follows from it. */
	intro?: string;
	fields: readonly Field[];
	/** Reset the draft without submitting it. Unspecified fields are cleared. */
	reset?: { label: string; values: Readonly<Record<string, Value>> };
	/** The button's label. */
	submit: string;
	/** Why the form cannot be sent as it is, or null. */
	check?(values: Values): string | null;
	/** Sends it. What it resolves with is told to the person; a rejection is shown in the form, which stays open. */
	run(values: Values): Promise<string | undefined>;
	/** The form was closed unsent. Not called once it is being sent: what was sent is not taken back. */
	cancel?(): void;
}

interface Slot {
	field: Field;
	/** The field's id as part of a native node's: letters, digits, `_` and `-` only. */
	key: string;
	input: TextInput | null;
	value: Value;
	labels: Map<string, string>;
	/** A choice field's options as the native menu takes them, made when it is first drawn. */
	menu?: { value: string; label: string; detail?: string; group?: string }[];
}

const LABEL_MAX = 18;
const AREA_MIN = 3;
const AREA_MAX = 6;
/** The widest native forms and lists grow: fields that fill a whole pane are hard to read across. */
const NATIVE_MAX = { w: "80ch" } as const;
const SHORT_FORM_FIELDS = 3;

/** The native sheet scrolls its body, keeping the actions in view. Only dismissible sheets
 * register a backdrop action: pressing outside an editor must never discard its draft. */
function overlay(key: string, head: string, body: Node, foot: Node, dismiss?: () => void, size: "md" | "lg" = "md"): Node {
	// SDK 0.2 does not yet type actions.outside.
	return build("overlay", {
		key, anchor: "center", modal: true, size, head, foot,
		...(dismiss && { actions: { outside: "cancel" }, onAction: { cancel: dismiss } }),
	}, body);
}

export class Form implements Modal {
	readonly wide = false;
	readonly popup: boolean;
	readonly #host: Host;
	readonly #spec: FormSpec;
	readonly #slots: Slot[];
	/** The id of the field that has the keys; null: the button. */
	#focus: string | null;
	#busy = false;
	#problem: string | null = null;
	#top = 0;
	/** Drawn natively: text fields are Tern's, which edit them and hand over only the keys they leave. */
	#native = false;
	/** The focus Tern was last told of; undefined: it is to be told again. */
	#synced: string | null | undefined;

	constructor(host: Host, spec: FormSpec) {
		this.#host = host;
		this.#spec = spec;
		this.popup = spec.popup ?? (spec.fields.length <= SHORT_FORM_FIELDS && !spec.fields.some(field => field.kind === "text" && field.secret));
		this.#slots = spec.fields.map(field => {
			const labels = new Map("labels" in field ? field.labels : undefined);
			const key = field.id.replace(/[^\w-]/g, "_");
			// A list that is read afresh fills in its labels as it is drawn; what is given is known now.
			if ("options" in field && typeof field.options !== "function") for (const option of field.options) labels.set(option.value, labelOf(option));
			switch (field.kind) {
				case "text":
				case "area": {
					const input = new TextInput(field.kind === "area");
					input.value = field.value ?? "";
					return { field, key, input, value: "", labels };
				}
				case "choice":
					return { field, key, input: null, value: field.value ?? field.options[0]?.value ?? "", labels };
				case "toggle":
					return { field, key, input: null, value: field.value ?? false, labels };
				case "multi":
					return { field, key, input: null, value: field.value ?? [], labels };
				case "pick":
					return { field, key, input: null, value: field.value ?? "", labels };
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
			blocks.push({ rows: 1, focused: false, draw: () => { } });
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
		blocks.push({ rows: 1, focused: false, draw: () => { } });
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

	/** A field's control. Null for a text field, which `native` gives Tern's own. */
	#control(slot: Slot): Node | null {
		const { field } = slot;
		const busy = this.#busy;
		// A click gives the control the form's keys, and takes them from a text field.
		const take = (): void => {
			this.#focus = field.id;
			this.#host.redraw();
		};
		switch (field.kind) {
			case "choice":
				slot.menu ??= field.options.map(option => ({ value: option.value, label: labelOf(option), detail: option.hint, group: option.group }));
				return ui.select({
					key: "control",
					value: String(slot.value),
					options: slot.menu,
					disabled: busy,
					onToggle: take,
					onChange: event => {
						if (typeof event.value === "string") slot.value = event.value;
						take();
					},
				});
			case "toggle":
				return ui.switch({
					key: "control",
					on: slot.value === true,
					disabled: busy,
					onChange: event => {
						slot.value = typeof event.value === "boolean" ? event.value : slot.value !== true;
						take();
					},
				});
			case "multi":
			case "pick": {
				const chosen = chosenOf(slot.value);
				// Choices that come from knowd name what was chosen before once they arrive.
				if ("options" in field && typeof field.options === "function" && chosen.some(one => !slot.labels.has(one))) {
					for (const option of field.options()) slot.labels.set(option.value, labelOf(option));
				}
				if (field.section) {
					const names = chosen.map(one => slot.labels.get(one) ?? one).join(", ");
					return ui.button({
						key: "choose", text: names ? `${field.label} · ${truncate(names, 24)}` : field.label,
						title: names || field.hint, icon: "chev", on: chosen.length > 0, disabled: busy,
						onClick: () => this.#pick(slot, field, field.kind === "multi"),
					});
				}
				return ui.row(
					{ key: "control", gap: "xs", align: "center", wrap: true },
					chosen.length === 0 ? ui.text(span("None", "muted")) : chosen.map(one => ui.badge(slot.labels.get(one) ?? one)),
					ui.button({
						key: "choose",
						size: "sm",
						text: chosen.length === 0 ? "Choose…" : "Change…",
						disabled: busy,
						onClick: () => this.#pick(slot, field, field.kind === "multi"),
					}),
				);
			}
			default:
				return null;
		}
	}

	native(ctx: Native): Node {
		const first = !this.#native;
		this.#native = true;
		const busy = this.#busy;
		const visible = this.#visible();
		const at = visible.find(slot => slot.field.id === this.#focus);
		// Tern's keys follow the form's: into a text field, or out of one onto a control that takes none.
		// A page can remain mounted behind its child picker. Only the top dialog owns the keys.
		if (ctx.app.modal === this) {
			if (first) this.#synced = this.#focus;
			else if (this.#synced !== this.#focus) {
				this.#synced = this.#focus;
				if (at !== undefined && at.input !== null) ctx.focus(`form-${at.key}`);
				else ctx.blur();
			}
		}
		const problem = this.#problem === null ? null : ui.text({ key: "problem" }, span(this.#problem, "error"));
		const submit = ui.button({
			key: "submit",
			variant: "primary",
			text: busy ? "Sending…" : this.#spec.submit,
			busy,
			keys: busy ? undefined : this.#focus === null ? ["enter"] : ["ctrl", "S"],
			onClick: () => {
				this.#focus = null;
				this.#submit();
				this.#host.redraw();
			},
		});
		const cancel = ui.button({
			key: "cancel",
			variant: "quiet",
			text: busy ? "Close" : "Cancel",
			title: busy ? "What was sent is not taken back." : undefined,
			keys: ["esc"],
			onClick: () => this.#cancel(),
		});
		const fields: Node[] = [];
		let section: string | undefined;
		let row: Node[] = [];
		const flush = (): void => {
			if (section && row.length) fields.push(ui.col({ key: section, gap: "sm" },
				ui.text(span(section, "strong accent")),
				ui.row({ gap: "md", align: "end", wrap: true }, row),
			));
			row = [];
		};
		for (const slot of visible) {
			const { field, input } = slot;
			if (field.section !== section) {
				flush();
				section = field.section;
			}
			const here = slot === at;
			const taken = (): void => {
				this.#focus = this.#synced = field.id;
			};
			const control = input === null ? this.#control(slot) : ctx.input(
				`form-${slot.key}`,
				input.value,
				next => {
					if (this.#busy) return;
					input.value = next;
					this.#problem = null;
					taken();
				},
				{
					placeholder: "placeholder" in field ? field.placeholder : undefined,
					secret: field.kind === "text" && field.secret,
					multiline: input.multiline,
					submit: input.multiline ? undefined : () => this.#enter(slot),
					focus: first && here && ctx.app.modal === this,
					onFocus: taken,
				},
			);
			const active = here && input === null;
			const label = active ? [span("▸ ", "accent"), field.label] : field.label;
			const key = `f-${slot.key}`;
			if (!section) fields.push(ui.field({ key, label, hint: field.hint }, control));
			else if (field.kind === "multi" || field.kind === "pick") {
				row.push(ui.row({ key, gap: "xs", align: "center" }, active && ui.text(span("▸", "accent")), control));
			} else {
				row.push(ui.field({ key, label, title: field.hint, grow: input ? 1 : undefined, min: input ? { w: "16ch" } : undefined }, control));
			}
		}
		flush();
		const reset = this.#spec.reset;
		const body = ui.col(
			{ gap: "md", max: reset ? undefined : NATIVE_MAX },
			this.#spec.intro === undefined ? null : ui.text({ key: "intro", measure: "prose" }, this.#spec.intro),
			fields,
			this.popup ? null : problem,
			this.popup ? null : ui.row({ key: "buttons", gap: "sm", align: "center" }, submit, cancel),
		);
		if (!this.popup) return body;
		const buttons = ui.row({ gap: "sm", align: "center", wrap: true, justify: "end" },
			reset && ui.button({ key: "reset", text: reset.label, variant: "quiet", disabled: busy, onClick: () => {
				for (const slot of this.#slots) {
					const value = reset.values[slot.field.id];
					if (slot.input) slot.input.value = typeof value === "string" ? value : "";
					else slot.value = value ?? (slot.field.kind === "multi" ? [] : slot.field.kind === "toggle" ? false : "");
				}
				this.#problem = null;
				this.#focus = this.#visible()[0]?.field.id ?? null;
				this.#host.redraw();
			} }),
			reset && ui.spacer({ grow: 1 }), cancel, submit,
		);
		return overlay(
			"form", this.title(), body,
			problem ? ui.col({ gap: "sm" }, ui.scroll({ max: { h: "4lines" } }, problem), buttons) : buttons,
			!busy && (reset || this.#slots.length === 0) ? () => this.#cancel() : undefined,
			reset ? "lg" : "md",
		);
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
		if (this.#busy) return;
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

	/** Closes the form. Unsent, that cancels it; while it is being sent it only stops watching. */
	#cancel(): void {
		const sending = this.#busy;
		this.#host.close(this);
		if (!sending) this.#spec.cancel?.();
	}

	/** Enter in a field of one line. */
	#enter(slot: Slot): void {
		if (this.#busy) return;
		// A form of one line is sent from it, like a prompt.
		if (this.#visible().at(-1) === slot) this.#submit();
		else this.#move(1);
	}

	#pick(slot: Slot, source: Source, multi: boolean): void {
		this.#focus = slot.field.id;
		this.#host.open(
			new Picker(this.#host, {
				title: slot.field.label,
				multi,
				source: this.#native && "options" in source && source.resolve ? { search: source.resolve, placeholder: "Search by handle, @address or id" } : source,
				chosen: chosenOf(slot.value),
				labels: slot.labels,
				done: (values, labels) => {
					for (const [key, label] of labels) slot.labels.set(key, label);
					slot.value = multi ? values : (values[0] ?? "");
				},
			}),
		);
	}

	key(event: KeyEvent): void {
		if (event.name === "esc") {
			this.#cancel();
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
			// Tern's field moves within itself before it hands an arrow over: here it leaves the field.
			if (this.#native && (event.name === "up" || event.name === "down")) this.#move(event.name === "up" ? -1 : 1);
			else if (event.name === "enter" && input.multiline) input.paste("\n");
			else if (event.name === "enter") this.#enter(slot);
			else if (!input.key(event) && (event.name === "up" || event.name === "down")) this.#move(event.name === "up" ? -1 : 1);
			this.#problem = null;
			// A key Tern's field would have taken found it without the keys: it gets them back.
			if (this.#native) this.#synced = undefined;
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
	/** In Tern, set false to give the picker its own page instead of an overlay. */
	popup?: boolean;
	/** Several can be ticked; otherwise choosing one closes the list. */
	multi: boolean;
	source: Source;
	chosen: readonly string[];
	/** What stands for the values that are chosen already, as far as it is known. */
	labels?: ReadonlyMap<string, string>;
	done(values: string[], labels: ReadonlyMap<string, string>): void;
}

type Row = Choice | { heading: string };

/** How long typing is left to finish before a search is asked of knowd. */
const SEARCH_WAIT_MS = 250;
const PICKER_ROWS = 14;
/** The native field a list is narrowed in. */
const FILTER = "picker-filter";

export class Picker implements Modal {
	readonly wide = false;
	readonly popup: boolean;
	readonly #host: Host;
	readonly #spec: PickerSpec;
	readonly #filter = new TextInput();
	readonly #list = new ListBox<Row>(1, row => ("heading" in row ? `#${row.heading}` : row.value));
	readonly #ticked: Set<string>;
	readonly #labels: Map<string, string>;
	#options: readonly Choice[] = [];
	#state: "ready" | "searching" | string = "ready";
	#timer: Timer | undefined;
	#asked = 0;
	/** The choice the list opens on, until there is a list to find it in. */
	#place: string | undefined;
	/** Drawn natively: the field that narrows the list is Tern's. */
	#native = false;
	/** Tern's field is to be given the keys again. */
	#refocus = false;

	constructor(host: Host, spec: PickerSpec) {
		this.#host = host;
		this.#spec = spec;
		this.popup = spec.popup ?? true;
		this.#ticked = new Set(spec.chosen);
		this.#labels = new Map(spec.labels);
		this.#place = spec.multi ? undefined : spec.chosen[0];
		this.#list.heading = row => "heading" in row;
		if ("options" in spec.source) this.#options = typeof spec.source.options === "function" ? spec.source.options() : spec.source.options;
		this.#refresh();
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
			// Do not let Enter choose a recipient or result from a previous query.
			this.#list.set([]);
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
		// The list opens on what is chosen, which a list that arrives late has only now.
		if (this.#place !== undefined && rows.length > 0) {
			this.#list.select(this.#place);
			this.#place = undefined;
		}
		if (redraw) this.#host.redraw();
	}

	/** Choices that come from knowd may not have arrived when the list was opened. What is ticked stays ticked. */
	#arrived(): void {
		const source = this.#spec.source;
		if (!("options" in source) || typeof source.options !== "function") return;
		const now = source.options();
		if (now.length !== this.#options.length || now.some((option, at) => option.value !== this.#options[at]?.value)) {
			this.#options = now;
			this.#refresh();
		}
	}

	#empty(): string {
		return this.#state === "searching" ? "Searching…" : this.#state !== "ready" ? this.#state : "Nothing matches.";
	}

	render(c: Canvas): void {
		this.#arrived();
		c.line(0, [seg("/ ", st.accent)]);
		this.#filter.render(c.sub(2, 0, c.w - 3, 1), true, "type to narrow the list");
		this.#list.render(c.sub(0, 2, c.w, c.h - 2), true, (row, _selected, room) => {
			if ("heading" in row) return [[seg(row.heading, st.dim)]];
			const mark = this.#spec.multi ? (this.#ticked.has(row.value) ? "[x] " : "[ ] ") : this.#ticked.has(row.value) ? "● " : "  ";
			const label = truncate(labelOf(row), Math.max(8, room - 4 - Math.min(30, width(row.hint ?? ""))));
			return [[seg(mark), seg(label), seg(row.hint === undefined ? "" : `  ${row.hint}`, st.dim)]];
		}, this.#empty());
	}

	native(ctx: Native): Node {
		const first = !this.#native;
		this.#native = true;
		this.#arrived();
		if (this.#refocus) {
			this.#refocus = false;
			ctx.focus(FILTER);
		}
		const { multi, source } = this.#spec;
		const ticked = this.#ticked;
		const listed = this.#list.items.length > 0;
		const searching = this.#state === "searching";
		const done = (multi || this.popup) && ui.button({
			key: "done", variant: "primary", text: multi ? "Done" : "Choose", keys: ["enter"],
			disabled: !multi && this.#choice() === null, onClick: () => this.#enter(),
		});
		const cancel = ui.button({ key: "cancel", variant: "quiet", text: "Cancel", keys: ["esc"], onClick: () => this.#cancel() });
		const busy = searching && listed && ui.spinner({ key: "busy", label: "Searching…" });
		const buttons = this.popup
			? ui.row({ gap: "sm", align: "center", wrap: true, justify: "end" }, busy, cancel, done)
			: ui.row({ key: "buttons", gap: "sm", align: "center" }, done, cancel, busy);
		const body = ui.col(
			{ gap: "sm", max: NATIVE_MAX },
			ctx.input(
				FILTER,
				this.#filter.value,
				next => {
					this.#filter.value = next;
					this.#refresh();
				},
				{ placeholder: "search" in source ? source.placeholder ?? "Type to search" : "Type to narrow the list", submit: () => this.#enter(), focus: first },
			),
			this.popup ? null : buttons,
			// What is ticked shows whether or not the list has it just now: a search narrows the list, not the choice.
			multi
				? ui.row(
					{ key: "chosen", gap: "xs", align: "center", wrap: true },
					ui.text(span(ticked.size === 0 ? "Nothing chosen yet." : `${ticked.size} chosen:`, "muted")),
					Array.from(ticked, value =>
						ui.button({
							size: "sm",
							icon: "x",
							text: this.#labels.get(value) ?? value,
							title: "Take it off",
							onClick: () => {
								ticked.delete(value);
								this.#refocus = true;
								this.#host.redraw();
							},
						}),
					),
				)
				: null,
			// The list says so itself when it is empty.
			!searching && this.#state !== "ready" && listed ? ui.text({ key: "failed" }, span(this.#state, "error")) : null,
			ctx.list(
				this.#list,
				row => {
					if ("heading" in row) return [[seg(row.heading, st.dim)]];
					const on = ticked.has(row.value);
					const mark = multi ? (on ? "☑ " : "☐ ") : on ? "● " : "○ ";
					return [[seg(mark, on ? st.accent : st.dim), seg(labelOf(row)), seg(row.hint === undefined ? "" : `  ${row.hint}`, st.dim)]];
				},
				this.#empty(),
				row => {
					if ("heading" in row) return;
					if (multi) {
						this.#tick(row.value);
						this.#refocus = true;
					} else this.#finish([row.value]);
				},
			),
		);
		if (!this.popup) return body;
		return overlay("filter", this.title(), body, buttons, () => this.#cancel());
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

	#cancel(): void {
		clearTimeout(this.#timer);
		this.#asked++;
		this.#host.close(this);
	}

	#tick(value: string): void {
		if (!this.#ticked.delete(value)) this.#ticked.add(value);
	}

	#choice(): Choice | null {
		const row = this.#list.selected;
		return row !== undefined && !("heading" in row) ? row : null;
	}

	#enter(): void {
		const choice = this.#choice();
		if (this.#spec.multi) this.#finish([...this.#ticked]);
		else if (choice !== null) this.#finish([choice.value]);
	}

	key(event: KeyEvent): void {
		switch (event.name) {
			case "esc":
				this.#cancel();
				return;
			case "enter":
				this.#enter();
				return;
			case "tab": {
				const choice = this.#choice();
				if (this.#spec.multi && choice !== null) this.#tick(choice.value);
				// Tab takes the keys from Tern's field on its way here; typing goes on narrowing the list.
				if (this.#native) this.#refocus = true;
				return;
			}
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
				// A key Tern's field would have taken found it without the keys: it gets them back.
				if (this.#native) this.#refocus = true;
		}
	}
}

/** Text Tern wraps is built as wide as it comes. */
const NATIVE_WIDTH = 10000;
/** A text of more lines than this has a way out at its end as well as at its start. */
const READER_LONG = 40;
const READER_SCROLL: Readonly<Record<string, Parameters<Native["surface"]["scroll"]>[1]>> = {
	up: "line-up", k: "line-up", down: "line-down", j: "line-down",
	pgup: "page-up", "ctrl-b": "page-up", pgdn: "page-down", space: "page-down", "ctrl-f": "page-down",
	home: "start", g: "start", end: "end", G: "end",
};

/** Text to read and move through; a line may act on Enter. Escape or `q` closes it. */
export class Reader implements Modal {
	readonly wide = true;
	readonly popup: boolean;
	readonly #host: Host;
	readonly #title: string;
	readonly #build: (width: number) => readonly DocLine[];
	readonly #doc = new Doc();
	/** Drawn natively: Tern scrolls the text and a line acts on a click, so there is no cursor to move. */
	#native: Native | null = null;

	constructor(host: Host, title: string, build: (width: number) => readonly DocLine[], popup = false) {
		this.#host = host;
		this.#title = title;
		this.#build = build;
		this.popup = popup;
	}

	title(): string {
		return this.#title;
	}

	legend(): string {
		if (this.#native && this.popup) return "↑↓ PgUp PgDn scroll · Esc close";
		return "↑↓ PgUp PgDn move · Enter act on a › line · Esc close";
	}

	rows(inner: number): number {
		return this.#build(inner - 2).length;
	}

	render(c: Canvas): void {
		this.#doc.set(this.#build(c.w - 2));
		this.#doc.render(c, true);
	}

	native(ctx: Native): Node {
		this.#native = ctx;
		const close = (): void => this.#host.close(this);
		const lines = this.#build(NATIVE_WIDTH).map(line => {
			const { action } = line;
			if (action === undefined) return line;
			// What a line does may open something else in this one's place.
			return {
				...line,
				action: () => {
					close();
					action();
				},
			};
		});
		const button = ui.button({ key: "close", text: "Close", keys: ["esc"], onClick: close });
		if (this.popup) {
			const body = ui.col({ key: "body" }, ctx.doc(lines));
			return overlay("reader", this.title(), body, ui.row({ justify: "end" }, button), close, "lg");
		}
		return ui.col(
			{ gap: "sm" },
			ui.row({ key: "buttons", gap: "sm" }, button),
			ctx.doc(lines),
			lines.length > READER_LONG ? ui.row({ key: "end", gap: "sm" }, ui.button({ key: "close", text: "Close", onClick: close })) : null,
		);
	}

	paste(): void { }

	key(event: KeyEvent): void {
		if (event.name === "esc" || event.name === "q") {
			this.#host.close(this);
			return;
		}
		if (this.#native) {
			const to = READER_SCROLL[event.name];
			if (this.popup && to && this.#native.session.caps.features.includes("scroll")) this.#native.surface.scroll("layer.reader.body", to);
			return;
		}
		const acts = event.name === "enter" && this.#doc.lines[this.#doc.cursor]?.action !== undefined;
		// What a line does may open something else in this one's place.
		if (acts) this.#host.close(this);
		this.#doc.key(event);
	}
}
