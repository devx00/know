import { type ButtonVariant, type EditEvent, type Node, type Session, type SpanData, type Surface, span, ui } from "@stencil-hq/tern";
import { type App, keyName, type View } from "../tui/app.ts";
import type { KeyEvent } from "../tui/term/input.ts";
import { BOLD, DIM, UNDER } from "../tui/term/screen.ts";
import type { Line } from "../tui/term/text.ts";
import { type Action, type DocLine, type ListBox, st } from "../tui/ui.ts";
import { Field, type FieldOptions } from "./input.ts";
import { markdown } from "./markdown.ts";

function token(style: number): string {
	const color = style & ~31;
	const tone = color === st.good ? "success" : color === st.warn ? "warning" : color === (st.bad & ~31) ? "error" : color === st.who ? "info" : color === st.accent ? "accent" : "";
	return [tone, style & BOLD && "strong", style & DIM && "muted", style & UNDER && "link"].filter(Boolean).join(" ");
}

export function spans(line: Line): SpanData[] {
	return typeof line === "string" ? [{ t: line }] : line.map(([t, style]) => ({ t, s: token(style) }));
}

interface Part {
	title: string;
	body: Node;
	grow?: number;
	actions?: readonly Action[];
	target?: string;
}

interface Mounted {
	field: Field;
	node: Node;
}

class Inputs {
	readonly fields = new Map<string, Mounted>();
	focus: string | null = null;
}

interface Dropdown {
	key: string;
	anchor: string;
	target?: string;
	actions: readonly Action[];
	index: number;
}

/** The SDK derives a wire id from the parent and the child's key (or sibling index). */
function address(node: Node, target: Node | string, id: string): string | null {
	if (node === target || node.props.key === target) return id;
	for (const [i, child] of node.children.entries()) {
		const found = address(child, target, `${id}.${child.props.key ?? i}`);
		if (found) return found;
	}
	return null;
}

/** Controls shared by Know's pages. The controllers own the data, the surface owns layout and selection. */
export class Native {
	readonly #body = new Inputs();
	readonly #popups = new WeakMap<object, Inputs>();
	#inputs = this.#body;
	readonly #mounted = new Set<string>();
	readonly #expanded = new Set<string>();
	readonly #source = new Set<string>();
	#menu: Dropdown | null = null;
	#nextMenu = 0;
	#sent: string | null = null;
	#owner: object | null = null;
	#page: object | null = null;
	#reveal: string | null = null;

	constructor(readonly app: App, readonly session: Session, readonly surface: Surface) { }

	get sidebarCols(): number {
		if (this.app.dialog || this.session.caps.cols < 116) return 0;
		return this.app.sidebarCollapsed ? 7 : 21;
	}
	get cols(): number {
		const sidebar = this.sidebarCols;
		return this.session.caps.cols - 2 - (sidebar ? sidebar + 1 : 0);
	}
	get rows(): number { return process.stdout.rows ?? 32; }
	get compact(): boolean { return this.cols < 90; }

	blob(bytes: Uint8Array, mime: string): string { return this.session.blob(bytes, mime); }

	begin(page: object): void {
		this.#nextMenu = 0;
		if (this.app.modal || page !== this.#page) this.#menu = null;
		this.#owner = page;
		this.#inputs = this.#body;
		if (page !== this.#page) {
			this.#page = page;
			this.#body.fields.clear();
			this.#body.focus = null;
			this.#expanded.clear();
			this.#source.clear();
		}
		this.#mounted.clear();
	}

	/** Only the top sheet owns the keyboard. Keep suspended forms' cursors and undo stacks with them. */
	popup(modal: NonNullable<App["modal"]>): Node {
		this.#unmount();
		this.#owner = modal;
		let inputs = this.#popups.get(modal);
		if (!inputs) {
			inputs = new Inputs();
			this.#popups.set(modal, inputs);
		}
		this.#inputs = inputs;
		return ui.col(modal.native(this));
	}

	#unmount(): void {
		const { fields, focus } = this.#inputs;
		for (const key of fields.keys()) if (!this.#mounted.has(key)) fields.delete(key);
		if (focus !== null && !fields.has(focus)) this.#inputs.focus = null;
		this.#mounted.clear();
	}

	/** Queue a jump after the frame containing the target, not before the new page has arrived. */
	reveal(key: string): void {
		this.#reveal = key;
	}

	render(main: Node, dock?: Node, layer?: Node): void {
		this.#unmount();
		const menu = this.#menu;
		if (menu) {
			if (address(main, menu.key, "main") === menu.anchor) layer = this.#dropdown(menu);
			else this.#menu = null;
		}
		this.surface.render({ main, dock, layer });
		const { focus, fields } = this.#inputs;
		const target = focus === null ? undefined : fields.get(focus);
		const id = target ? address(layer ?? main, target.node, layer ? "layer" : "main") : null;
		if (id === null) this.#inputs.focus = null;
		if (this.#sent !== id) {
			this.surface.focus(id);
			this.#sent = id;
		}
		if (this.#reveal !== null) {
			const jump = address(main, this.#reveal, "main");
			if (jump) this.surface.reveal(jump);
			this.#reveal = null;
		}
	}

	focus(key: string): void {
		if (this.#inputs.focus === key) return;
		this.#inputs.focus = key;
		this.#inputs.fields.get(key)?.field.options.onFocus?.();
		this.app.redraw();
	}

	blur(): void {
		this.#inputs.focus = null;
		this.app.redraw();
	}

	key(event: KeyEvent): boolean {
		if (this.#owner !== (this.app.modal ?? this.app.view)) return false;
		const menu = this.#menu;
		if (menu) {
			const { name } = event;
			const count = menu.actions.length;
			if (name === "up" || name === "down") menu.index = (menu.index + (name === "up" ? -1 : 1) + count) % count;
			else if (name === "home" || name === "end") menu.index = name === "home" ? 0 : count - 1;
			else {
				const chosen = name === "enter" ? menu.actions[menu.index] : menu.actions.find(action => action.key === name);
				this.#choose(menu, name === "esc" ? undefined : chosen);
				return name === "esc" || chosen !== undefined;
			}
			this.app.redraw();
			return true;
		}
		const { focus, fields } = this.#inputs;
		const field = focus === null ? undefined : fields.get(focus)?.field;
		if (!field) return false;
		this.app.redraw();
		if (event.name === "esc" || event.name === "tab" || event.name === "backtab") {
			this.blur();
			return !this.app.modal && event.name === "esc";
		}
		if (field.key(event)) return true;
		if (this.app.modal) return false;
		if (event.name === "enter") this.blur();
		return true;
	}

	input(key: string, value: string, change: (next: string) => void, options: FieldOptions = {}): Node {
		const inputs = this.#inputs;
		const last = inputs.fields.get(key)?.field;
		// A controller replacing the buffer (send, reset, different record) starts a new undo history.
		const field = last?.text === value ? last : new Field(value, change, options);
		field.change = change;
		field.options = options;
		const props = {
			key, text: value, placeholder: options.placeholder, cursor: field.cursor, grow: 1, variant: "field",
			onFocus: () => { if (this.#inputs === inputs) this.focus(key); },
			onEdit: (event: EditEvent) => {
				if (this.#inputs !== inputs || inputs.focus !== key) return;
				field.edit(event);
				this.app.redraw();
			},
			onUndo: () => {
				if (this.#inputs === inputs && inputs.focus === key) field.undo();
				this.app.redraw();
			},
		};
		const node = options.multiline ? ui.editor({ ...props, maxLines: 10 }) : ui.input({ ...props, secret: options.secret });
		this.#mounted.add(key);
		inputs.fields.set(key, { node, field });
		if (!last && options.focus && !inputs.focus) inputs.focus = key;
		return node;
	}

	#click(run: () => void): () => void {
		return () => {
			this.blur();
			run();
		};
	}

	button(label: string, run: () => void, variant: ButtonVariant = "default", title?: string): Node {
		return ui.button({ text: label, variant, title, size: "sm", onClick: this.#click(run) });
	}

	actions(actions: readonly Action[], options: { omit?: readonly string[]; primary?: string; target?: string } = {}): Node {
		const shown: Node[] = [];
		const rest: Action[] = [];
		for (const action of actions) {
			if (options.omit?.includes(action.key)) continue;
			const primary = action.key === options.primary;
			if (!primary && (action.quiet || shown.length >= 4)) rest.push(action);
			else shown.push(this.button(action.label, () => action.run(), primary ? "primary" : "default", `${action.help ?? action.label} (${keyName(action.key)})`));
		}
		if (rest.length) {
			// A live list can replace its selection without moving the trigger. Never retarget an open menu.
			const key = `more-actions-${this.#nextMenu++}`;
			const target = options.target;
			let menu = this.#menu?.key === key ? this.#menu : null;
			if (menu) {
				if (menu.target !== target || menu.actions.length !== rest.length ||
					menu.actions.some((action, i) => action.key !== rest[i]?.key || action.label !== rest[i]?.label)) {
					this.#menu = menu = null;
				} else menu.actions = rest;
			}
			// Outside belongs on the trigger: Tern counts presses in overlays as inside.
			const pointer = menu ? { click: "click", outside: "dismiss" } : undefined;
			shown.push(ui.button({
				key, text: "More…", title: "More actions", variant: "quiet", size: "sm", on: !!menu, actions: pointer,
				onAction: menu ? { dismiss: () => this.#choose(menu) } : undefined,
				onClick: ({ id }) => {
					this.blur();
					this.#menu = this.#menu?.anchor === id ? null : { key, anchor: id, target, actions: rest, index: 0 };
				},
			}));
		}
		return ui.row({ gap: "xs", wrap: true, hidden: !shown.length }, shown);
	}

	#choose(menu: Dropdown, action?: Action): void {
		if (this.#menu !== menu || this.app.modal) return;
		this.#menu = null;
		this.app.redraw();
		action?.run();
	}

	/** An inline ui.menu would be clipped by the enclosing detail scroller. */
	#dropdown(menu: Dropdown): Node {
		return ui.col(ui.overlay({ key: "more", anchor: { node: menu.anchor }, aria: "More actions" },
			ui.list({
				key: "actions", selected: `layer.more.actions.${menu.index}`, max: { lines: 10 },
				onSelect: ({ item }) => this.#choose(menu, menu.actions[Number(item.split(".").at(-1))]),
			}, menu.actions.map((action, index) => ui.item({
				key: String(index), label: action.label, detail: action.help, title: action.help ?? action.label, value: keyName(action.key),
			}))),
		));
	}

	line(line: Line): Node { return ui.text({ spans: spans(line) }); }

	doc(lines: readonly DocLine[]): Node {
		const body: Node[] = [];
		let paragraph: SpanData[] = [];
		const flush = (): void => {
			if (paragraph.length) body.push(ui.text({ spans: paragraph }));
			paragraph = [];
		};
		for (const { line, action } of lines) {
			if (action) {
				flush();
				body.push(ui.text({ tone: "accent", spans: spans(line), onClick: this.#click(action) }));
			} else if (!line.length) flush();
			else {
				if (paragraph.length) paragraph.push({ t: "\n" });
				paragraph.push(...spans(line));
			}
		}
		flush();
		return ui.col({ gap: "sm" }, body);
	}

	sourceButton(key: string): Node {
		const source = this.#source.has(key);
		return this.button(source ? "Rendered" : "View source", () => {
			if (source) this.#source.delete(key);
			else this.#source.add(key);
		}, "quiet");
	}

	/** An entry shares one source switch, but each block still expands independently. */
	markdown(text: string, key: string, sourceKey?: string): Node {
		const source = this.#source.has(sourceKey ?? key);
		const long = text.length > 2000 || text.split("\n", 21).length > 20;
		const expanded = this.#expanded.has(key);
		const clipped = long && !expanded;
		const visible = clipped ? text.slice(0, 2000).split("\n", 20).join("\n") : text;
		return ui.col({ key, gap: "xs" },
			source ? ui.text({ wrap: "char" }, span(visible, "mono")) : markdown(this.app, visible, { entry: sourceKey !== undefined, clipped }),
			(long || sourceKey === undefined) && ui.row({ gap: "sm" },
				clipped && ui.text(span("…", "muted")),
				long && this.button(expanded ? "Show less" : "Show more", () => {
					if (expanded) this.#expanded.delete(key);
					else this.#expanded.add(key);
				}, "quiet"),
				sourceKey === undefined && this.sourceButton(key),
			),
		);
	}

	list<T>(box: ListBox<T>, row: (item: T) => readonly Line[], empty: string, select?: (item: T) => void): Node {
		const items = box.items;
		if (items.length === 0) return ui.empty({ title: empty, variant: "inline" });
		const size = Math.max(6, Math.min(24, Math.floor((this.rows - 8) / (box.rowHeight + 1))));
		box.pageSize = size;
		const start = Math.floor(box.index / size) * size;
		const rows: Node[] = [];
		for (let index = start; index < Math.min(start + size, items.length); index++) {
			const item = items[index] as T;
			const lines = row(item);
			if (box.heading(item)) {
				rows.push(ui.rule({ label: spans(lines[0] ?? "") }));
				continue;
			}
			const selected = box.marked && index === box.index;
			rows.push(ui.col({
				role: selected ? "selected" : "result", gap: "none",
				onClick: this.#click(() => {
					box.index = index;
					select?.(item);
				}),
			}, lines.map((line, i) => ui.text({ spans: spans(line), lines: i === 0 ? 2 : 1 }))));
		}
		return ui.col({ gap: "xs" }, rows, items.length > size && ui.pager({
			page: Math.floor(start / size) + 1, total: items.length, size,
			onChange: ({ value }) => {
				if (typeof value !== "number") return;
				box.index = (value - 1) * size;
				this.app.redraw();
			},
		}));
	}

	panes(parts: readonly Part[], view: View): Node {
		const focus = Math.max(0, Math.min(view.focus, parts.length - 1));
		const narrow = this.compact;
		const body = (part: Part, at: number): Node => ui.col({ key: `pane${at}`, gap: "sm" },
			!narrow && ui.text({ onClick: this.#click(() => { view.focus = at; }) }, span(part.title, focus === at ? "strong accent" : "strong")),
			part.actions && this.actions(part.actions, { target: part.target }), part.body,
		);
		if (narrow || parts.length < 2) {
			const part = parts[focus];
			return ui.col({ gap: "sm" }, parts.length > 1 && ui.tabs({
				items: parts.map(({ title }, i) => ({ label: title, id: String(i) })), active: String(focus),
				onSelect: ({ item }) => { this.blur(); view.focus = Number(item); },
			}), part && body(part, focus));
		}
		return ui.split({ key: `panes-${this.app.current}`, sizes: parts.map(part => part.grow ?? 1), min: "20ch" }, parts.map(body));
	}
}
