/**
 * The program around the views: the terminal, the connection, what is drawn where, and which
 * keys go to whom. A view is one page of the web UI; it is made of panes, of which as many are
 * shown side by side as the terminal has room for.
 */
import type { ActivityPush, ChannelSummary, Message, NoteStatus, PeerInfo, Principal, PrincipalInfo, RequestInput, Results, ServerPush, TypeSummary } from "@know/protocol";
import type { Node } from "@stencil-hq/tern";
import type { Native } from "../tern/ui.ts";
import type { ConnectOptions } from "../client.ts";
import { Connection } from "./conn.ts";
import { type Choice, Form, type FormSpec, type Host, type Modal, Picker, type PickerSpec, Reader } from "./forms.ts";
import { writeRemembered } from "./remember.ts";
import { type Res, Store } from "./store.ts";
import type { InputEvent, KeyEvent } from "./term/input.ts";
import { Canvas, Screen } from "./term/screen.ts";
import { Terminal } from "./term/terminal.ts";
import { type Line, type Seg, truncate, width } from "./term/text.ts";
import { type Action, DocBuilder, type DocLine, type Pane, seg, st } from "./ui.ts";

export type ViewId = "knowledge" | "inbox" | "channels" | "tasks" | "activity" | "agents" | "people" | "config";

/** Somewhere a view can be asked to show: what a link in the web UI leads to. */
export type Place =
	| {
		view: "knowledge";
		entry?: { id: string; instance: string | null; revision?: number };
		mode?: "list" | "tree" | "wiki" | "graph";
		topic?: string;
		group?: "type" | "topic";
		nodes?: number;
		find?: {
			q?: string; meaning?: boolean; close?: "loose" | "normal" | "strict";
			type?: string[]; tags?: string[]; scope?: string[]; owner?: string[]; agent?: string[]; project?: string[];
			min?: string; retired?: boolean; instances?: string[]; order?: "default" | "newest" | "top"; limit?: 20 | 50 | 100;
		};
		notes?: "include" | "only";
	}
	| { view: "channels"; channel?: string; seq?: number; text?: string; kind?: "all" | "topic" | "direct"; involving?: string; create?: "topic" | "direct"; search?: string; here?: boolean }
	| { view: "tasks"; task?: string; agent?: string }
	| { view: "activity"; agent?: string }
	| { view: "agents"; text?: string }
	| { view: "people"; instance?: string; person?: string; text?: string }
	| { view: "inbox"; item?: string; all?: boolean }
	| { view: "config"; section?: string; item?: string };

/** Something committed, as `watch` pushes it. */
export type Committed = Exclude<ActivityPush, { kind: "presence" }>;

export abstract class View {
	/** Which of `panes()` has the keys. */
	focus = 0;
	constructor(readonly app: App) { }
	/** The view's columns as they are now, left to right. */
	abstract panes(): Pane[];
	abstract native(ctx: Native): Node;
	/** What keys do in the view whichever pane has them. */
	actions(): Action[] {
		return [];
	}
	/** A line under the panes: what narrows the view, or what it wants said. */
	status(): Line | null {
		return null;
	}
	/** Something was committed while the view exists. */
	live(_push: Committed): void { }
	/** A message changed in place: it was removed here, or the other instance removed its copy. */
	removed(_message: Message): void { }
	/** A connection was made: whatever was pushed before it was missed. */
	fresh(): void { }
	/**
	 * What the view wants kept between runs (filters, the mode it was in), and taking it back on
	 * the next run. A view that keeps nothing says nothing.
	 */
	remember(): unknown {
		return undefined;
	}
	restore(_state: unknown): void { }
	/** Escape: closes the innermost thing that is open. False when nothing was. */
	back(): boolean {
		return false;
	}
	go(_place: Place): void { }
}

/**
 * One page of the program. A new page (the inbox of the messaging plan, say) is one more of these
 * in `views/index.ts`: it gets a number key and a tab, and `badge` puts a count on the tab.
 */
export interface ViewDef {
	id: ViewId;
	label: string;
	make(app: App): View;
	/** How many things wait in it, and what they are. */
	badge?(app: App): number;
}

export interface AppOptions {
	connect: ConnectOptions;
	/** A graphical client can settle the instance owner before its first hello. */
	identify?(app: App): Promise<{ user: string; claim: boolean }>;
	views: readonly ViewDef[];
	start: ViewId;
	/** What the last run kept, per view id; see `remember.ts`. */
	remembered?: Record<string, unknown>;
	sidebarCollapsed?: boolean;
	colors: boolean;
	mouse: boolean;
}

const MIN_COLUMNS = 60;
const MIN_ROWS = 14;
/** How long a line that reports success stays. */
const SAID_MS = 8000;
/** How often what counts time ("for 12m") is drawn again. */
const CLOCK_MS = 15_000;
/** Nothing announces a request for a scope, a proposal or a request from another instance: they are asked for again this often. */
export const WAITING_POLL_MS = 15_000;

const KEY_NAMES: Record<string, string> = { enter: "Enter", esc: "Esc", tab: "Tab", backtab: "Shift-Tab", space: "Space", backspace: "Bksp", left: "←", right: "→", up: "↑", down: "↓" };

export function keyName(key: string): string {
	return KEY_NAMES[key] ?? (key.startsWith("ctrl-") ? `^${key.slice(5).toUpperCase()}` : key);
}

const SELECTOR = /^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*))$/;
export const SCOPE_HINT = "Selectors separated by spaces: * (everyone), <project>/*, <project>/<name> or @<group>.";

/** The selectors a scope field holds. */
export function scopeOf(text: string): string[] {
	return text.split(/[\s,]+/).filter(part => part !== "");
}

/** Why `text` is not a scope, or null. `empty`: whether leaving it out is allowed. */
export function scopeProblem(text: string, empty: boolean): string | null {
	const selectors = scopeOf(text);
	if (selectors.length === 0) return empty ? null : "Name at least one selector for the scope.";
	const wrong = selectors.find(selector => !SELECTOR.test(selector));
	return wrong === undefined ? null : `\`${wrong}\` is not a selector: write *, <project>/*, <project>/<name> or @<group>.`;
}

export class App implements Host {
	readonly conn: Connection;
	readonly store: Store;
	sidebarCollapsed: boolean;
	/** The pending notes the person may read, as knowd last said. */
	notes: NoteStatus = { pending: 0, oldest: null };
	readonly #term: Terminal;
	readonly #screen: Screen;
	readonly #defs: readonly ViewDef[];
	readonly #views = new Map<ViewId, View>();
	readonly #modals: Modal[] = [];
	readonly #done = Promise.withResolvers<void>();
	#current: ViewId;
	#present?: () => void;
	readonly #past: Place[] = [];
	readonly #future: Place[] = [];
	#place: Place;
	#said: { text: string; bad: boolean; at: number } | null = null;
	#scheduled = false;
	#clock: Timer | undefined;
	#stopped = false;
	/** Where the tabs were drawn, for the mouse. */
	#tabs: { id: ViewId; from: number; to: number }[] = [];
	#shown: Pane[] = [];
	/** What the last run remembered, per view, until each view is first opened. */
	readonly #kept: Record<string, unknown>;

	constructor(options: AppOptions) {
		this.#defs = options.views;
		this.#current = options.start;
		this.#place = { view: options.start };
		this.#kept = options.remembered ?? {};
		this.sidebarCollapsed = options.sidebarCollapsed === true;
		this.#screen = new Screen(options.colors);
		this.#term = new Terminal(options.mouse, {
			input: event => this.#input(event),
			redraw: () => {
				this.#screen.forget();
				this.redraw();
			},
		});
		this.conn = new Connection(options.connect, {
			identify: options.identify?.bind(undefined, this),
			changed: fresh => {
				if (fresh) {
					this.store.invalidate();
					for (const view of this.#views.values()) view.fresh();
				}
				this.redraw();
			},
			push: push => this.#push(push),
			notes: status => {
				this.notes = status;
				// A note is an entry that is not announced as activity: lists and counts that include notes are asked for again.
				this.store.invalidate("e|");
			},
		});
		this.store = new Store(
			() => this.conn.state.status === "online",
			() => this.redraw(),
		);
	}

	/** Runs until the person quits. */
	run(present?: () => void): Promise<void> {
		this.#present = present;
		if (!present) this.#term.start();
		this.store.start();
		this.conn.start();
		this.#clock = setInterval(() => this.redraw(), CLOCK_MS);
		this.redraw();
		return this.#done.promise;
	}

	quit(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#remember();
		clearInterval(this.#clock);
		this.store.stop();
		this.conn.stop();
		this.#term.stop();
		this.#done.resolve();
	}

	/**
	 * Keeps the page and what each view asked to keep. On quit only: a write per keystroke would
	 * put the filters on disc as they are typed, and nothing here is worth a file write that often.
	 */
	#remember(): void {
		const views = { ...this.#kept };
		for (const [id, view] of this.#views) {
			const kept = view.remember();
			if (kept !== undefined) views[id] = kept;
			else delete views[id];
		}
		writeRemembered({ view: this.#current, views, sidebarCollapsed: this.sidebarCollapsed });
	}

	get me(): Principal | null {
		return this.conn.me;
	}

	request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		return this.conn.request(req);
	}

	use<T>(key: string, fetch: () => Promise<T>, poll = 0): Res<T> {
		return this.store.use(key, fetch, poll);
	}

	redraw(): void {
		if (this.#scheduled || this.#stopped) return;
		this.#scheduled = true;
		setImmediate(() => {
			this.#scheduled = false;
			if (this.#stopped) return;
			if (!this.#present) return this.#render();
			this.store.frame();
			try {
				this.#present();
			} catch (error) {
				this.#done.reject(error);
			}
		});
	}

	say(text: string): void {
		this.#said = { text, bad: false, at: Date.now() };
		this.redraw();
	}

	/** Says why something did not happen. What does not fit on a line opens to be read. */
	fail(err: unknown): void {
		const text = err instanceof Error ? err.message : String(err);
		if (width(text) > this.#term.columns - 4 || text.includes("\n")) this.read("Refused", doc => doc.text(text));
		else this.#said = { text, bad: true, at: Date.now() };
		this.redraw();
	}

	/** Follows something that was sent without the screen waiting for it: what it resolves with is said, a refusal too. */
	act(work: Promise<string | undefined>): void {
		work.then(
			said => {
				if (said !== undefined) this.say(said);
			},
			(err: unknown) => this.fail(err),
		);
	}

	open(modal: Modal): void {
		this.#modals.push(modal);
		this.redraw();
	}

	close(modal: Modal): void {
		const at = this.#modals.indexOf(modal);
		if (at !== -1) this.#modals.splice(at, 1);
		this.redraw();
	}

	form(spec: FormSpec): void {
		this.open(new Form(this, spec));
	}

	/** Asks before something that cannot be taken back, saying what follows from it. */
	confirm(title: string, intro: string, submit: string, run: () => Promise<string | undefined>): void {
		this.form({ title, intro, fields: [], submit, run });
	}

	pick(spec: PickerSpec): void {
		this.open(new Picker(this, spec));
	}

	read(title: string, build: (doc: DocBuilder) => void, popup = false): void {
		this.open(
			new Reader(this, title, columns => {
				const doc = new DocBuilder(columns);
				build(doc);
				return doc.lines;
			}, popup),
		);
	}

	copy(text: string, what: string): void {
		this.#term.copy(text);
		this.say(`Copied ${what} to the clipboard, if this terminal lets programs do that (OSC 52).`);
	}

	get view(): View {
		let view = this.#views.get(this.#current);
		if (view === undefined) {
			const def = this.#defs.find(candidate => candidate.id === this.#current) ?? this.#defs[0];
			if (def === undefined) throw new Error("the TUI was started without a view");
			view = def.make(this);
			// What the last run left for it, if anything: a view takes it or ignores it.
			const kept = this.#kept[def.id];
			if (kept !== undefined) view.restore(kept);
			this.#views.set(def.id, view);
		}
		return view;
	}

	get current(): ViewId {
		return this.#current;
	}

	get modal(): Modal | undefined {
		return this.#modals.at(-1);
	}

	/** A picker over a full-page form must keep the form, not the workspace, underneath. */
	get dialog(): Modal | undefined {
		return this.#modals.findLast(modal => !modal.popup);
	}

	get native(): boolean {
		return this.#present !== undefined;
	}

	get notice(): { text: string; bad: boolean } | null {
		if (this.#said && !this.#said.bad && Date.now() - this.#said.at > SAID_MS) this.#said = null;
		return this.#said;
	}

	dismiss(): void {
		this.#said = null;
		this.redraw();
	}

	/** Keyboard events share the pane actions and modal stack in either presentation. */
	input(event: KeyEvent): void {
		this.#input(event);
	}

	back(): void {
		if (this.modal) this.modal.key({ kind: "key", name: "esc", text: "" });
		else if (!this.view.back()) {
			if (this.view.focus > 0) this.view.focus--;
			else this.history(-1);
		}
		this.redraw();
	}

	canMove(by: -1 | 1): boolean {
		return (by < 0 ? this.#past : this.#future).length > 0;
	}

	history(by: -1 | 1): void {
		const place = (by < 0 ? this.#past : this.#future).pop();
		if (!place) return;
		(by < 0 ? this.#future : this.#past).push(this.#place);
		this.#visit(place);
	}

	go(place: Place): void {
		if (this.#present && (place.view !== this.#current || Object.keys(place).length > 1)) {
			this.#past.push(this.#place);
			if (this.#past.length > 100) this.#past.shift();
			this.#future.length = 0;
		}
		this.#visit(place);
	}

	#visit(place: Place): void {
		this.#place = place;
		this.#current = place.view;
		this.view.go(place);
		this.redraw();
	}

	/** The directory: every principal knowd has seen. Kept current by presence pushes. */
	people(): PrincipalInfo[] {
		return this.use("people|all", () => this.request({ op: "principal.list" })).data ?? [];
	}

	/** The handle of the principal with this id, as far as the directory is loaded. */
	handleOf(id: string | null): string | null {
		return id === null ? null : (this.people().find(principal => principal.id === id)?.handle ?? null);
	}

	/** The linked instances. Nothing about them is pushed. */
	peers(): PeerInfo[] {
		return this.use("inst|peers", () => this.request({ op: "peer.list" }), WAITING_POLL_MS).data ?? [];
	}

	/** What an instance is called here; the start of its id when it is no longer linked. */
	peerName(id: string): string {
		return this.peers().find(peer => peer.id === id)?.name ?? `${id.slice(0, 10)}…`;
	}

	channels(): Res<ChannelSummary[]> {
		return this.use("ch|list", () => this.request({ op: "channel.list" }));
	}

	types(): TypeSummary[] {
		return this.use("types|list", () => this.request({ op: "type.list" })).data ?? [];
	}

	/** The principals a form offers, by id: people, agents, then those of each linked instance. */
	principalChoices(want: "all" | "agents" | "people" = "all"): Choice[] {
		const rank = (principal: PrincipalInfo): string => `${principal.home === null ? (principal.kind === "user" ? "0" : "1") : `2${principal.handle.slice(principal.handle.lastIndexOf("@"))}`}${principal.handle}`;
		return this.people()
			.filter(principal => want === "all" || (want === "people") === (principal.kind === "user"))
			.sort((a, b) => rank(a).localeCompare(rank(b)))
			.map(principal => ({
				value: principal.id,
				label: principal.handle,
				hint: principal.home !== null ? undefined : principal.online ? "online" : undefined,
				group: principal.home !== null ? `On ${principal.handle.slice(principal.handle.lastIndexOf("@") + 1)}` : principal.kind === "user" ? "People" : "Agents",
			}));
	}

	/** Keep the directory choices for forms, but also resolve typed addresses before choosing a recipient. */
	recipients(want: "all" | "others" | "agents" | "optional" = "all") {
		const options = (): Choice[] => {
			const choices = this.principalChoices(want === "agents" ? "agents" : "all");
			if (want === "others") return choices.filter(choice => choice.value !== this.me?.id);
			if (want === "optional") choices.unshift({ value: "", label: "(nobody: open for anyone in scope to claim)" });
			return choices;
		};
		const resolve = async (text: string): Promise<Choice[]> => {
			const address = text.toLowerCase();
			const matches = options().filter(choice => choice.label?.toLowerCase().includes(address) || choice.value.includes(address));
			if (!/^@?[a-z0-9][a-z0-9._:@/-]*$/.test(address)) return matches;
			try {
				const { principal, person, address: canonical } = await this.request({ op: "address.resolve", address });
				if ((want === "agents" && principal.kind !== "agent") || (want === "others" && principal.id === this.me?.id)) return matches;
				const reached = person?.instances.filter(one => !one.revoked && (one.here || one.linked)).map(one => one.here ? "here" : one.name ?? one.instance.slice(0, 10));
				const hint = reached ? `${canonical} · delivered to ${reached.join(", ") || "no linked instance"}` : canonical;
				return [{ value: principal.id, label: principal.handle, group: "Address", hint }, ...matches.filter(choice => choice.value !== principal.id)];
			} catch (error) {
				if (!matches.length || address.startsWith("@")) throw error;
				return matches;
			}
		};
		return { options, resolve };
	}

	#push(push: ServerPush): void {
		// A message of an open conversation was removed, here or on the other instance: what is
		// shown of it has to change, and nothing about it is a new item in any list.
		if (push.push === "removal") {
			for (const view of this.#views.values()) view.removed(push.message);
			this.store.invalidate("ch|");
			this.redraw();
			return;
		}
		if (push.push !== "activity") return;
		if (push.kind === "presence") {
			const known = this.people().find(principal => principal.id === push.principal.id);
			this.store.patch<PrincipalInfo[]>("people|", list => (list.some(one => one.id === push.principal.id) ? list.map(one => (one.id === push.principal.id ? push.principal : one)) : [...list, push.principal]));
			// A rename: whatever is shown anywhere about the principal still carries the old handle.
			if (known !== undefined && known.handle !== push.principal.handle) this.store.invalidate();
			return;
		}
		switch (push.kind) {
			case "entry":
				this.store.invalidate("e|");
				// Defining a type is not pushed; an entry of an unknown type or version is how it is learnt of.
				if (!this.types().some(type => type.name === push.entry.type && type.version >= push.entry.version)) this.store.invalidate("types|");
				this.store.invalidate("branches|");
				break;
			case "message":
				this.store.invalidate("ch|");
				// Access requests are not pushed themselves; the message announcing or answering one is.
				if (push.message.request !== null) this.store.invalidate("access|");
				if (push.message.request !== null || push.message.entry !== null) this.store.invalidate("e|");
				break;
			case "task":
				this.store.invalidate("task");
				break;
		}
		for (const view of this.#views.values()) view.live(push);
		this.redraw();
	}

	#globals(): Action[] {
		const view = this.view;
		const move = (by: number): void => {
			view.focus = Math.max(0, Math.min(view.panes().length - 1, view.focus + by));
		};
		return [
			...this.#defs.map((def, at): Action => ({ key: String(at + 1), label: def.label, help: `Go to ${def.label}.`, quiet: true, run: () => this.go({ view: def.id }) })),
			{ key: "tab", label: "next pane", help: "Give the keys to the next pane (→ and l do too, Shift-Tab, ← and h go back).", quiet: true, run: () => (view.focus = (view.focus + 1) % Math.max(1, view.panes().length)) },
			{ key: "backtab", label: "previous pane", quiet: true, run: () => move(-1) },
			{ key: "right", label: "next pane", quiet: true, run: () => move(1) },
			{ key: "l", label: "next pane", quiet: true, run: () => move(1) },
			{ key: "left", label: "previous pane", quiet: true, run: () => move(-1) },
			{ key: "h", label: "previous pane", quiet: true, run: () => move(-1) },
			{
				key: "esc",
				label: "back",
				help: "Close what is open, innermost first; then go back a pane.",
				quiet: true,
				run: () => {
					if (this.#present) this.back();
					else if (!view.back()) move(-1);
				},
			},
			{
				key: "R",
				label: "reload",
				help: "Ask knowd again for everything on screen, and reconnect now if the connection is down.",
				quiet: true,
				run: () => {
					this.conn.retry();
					this.store.invalidate();
					for (const one of this.#views.values()) one.fresh();
				},
			},
			{ key: "?", label: "help", help: "This list.", run: () => this.#help() },
			{ key: "q", label: "quit", help: "Leave (Ctrl-C does too, from anywhere).", run: () => this.quit() },
		];
	}

	#help(): void {
		const view = this.view;
		const pane = view.panes()[view.focus];
		const label = this.#defs.find(def => def.id === this.#current)?.label ?? "";
		this.read(`Keys: ${label}`, doc => {
			const list = (title: string, actions: readonly Action[]): void => {
				if (actions.length === 0) return;
				doc.heading(title);
				const seen = new Set<string>();
				for (const action of actions) {
					if (seen.has(action.key)) continue;
					seen.add(action.key);
					doc.field(keyName(action.key).padEnd(9), action.help ?? action.label);
				}
			};
			list(`In this pane (${pane?.title() ?? ""})`, pane?.actions() ?? []);
			list(`In ${label}`, view.actions());
			list("Everywhere", this.#globals());
			doc.heading("In lists and text to read");
			doc.field("↑ ↓ j k  ", "Move by a line.");
			doc.field("PgUp PgDn", "Move by a screen (Space and Ctrl-F, Ctrl-B do too); g and G go to the start and the end.");
			doc.field("Enter    ", "Open what is selected, or follow a line marked ›.");
			doc.heading("In text fields");
			doc.field("Enter    ", "Send a message or a one-line form; in a longer text of a form, a new line.");
			doc.field("Ctrl-J   ", "A new line where Enter sends (Alt-Enter does too).");
			doc.field("Ctrl-A/E ", "Start and end of the line; Ctrl-U, Ctrl-K and Ctrl-W delete to the start, to the end, and a word.");
			doc.field("Esc      ", "Leave the field; in a form, cancel it.");
			if (this.#present) {
				doc.heading("Tern");
				doc.field("Ctrl-K   ", "Search entries, tasks, channels, people and pages, or paste a Know page link.");
				doc.field("Alt-←/→  ", "Back and forward through places visited.");
				doc.field("Ctrl-C   ", "Quit from anywhere.");
				return;
			}
			doc.heading("The terminal");
			doc.field("Ctrl-L   ", "Draw the screen again.");
			doc.field("Ctrl-Z   ", "Suspend to the shell; `fg` returns.");
			doc.field("Ctrl-C   ", "Quit.");
			doc.blank().note("The mouse is off unless `know tui --mouse` is given: click a tab, a pane or a row, and scroll with the wheel. Colours are left out when NO_COLOR is set.");
		}, true);
	}

	#input(event: InputEvent): void {
		this.redraw();
		const modal = this.#modals.at(-1);
		const view = this.view;
		const panes = view.panes();
		view.focus = Math.max(0, Math.min(view.focus, panes.length - 1));
		const pane = panes[view.focus];
		if (event.kind === "paste") {
			if (modal !== undefined) modal.paste(event.text);
			else pane?.paste(event.text);
			return;
		}
		if (event.kind === "mouse") {
			if (modal === undefined) this.#mouse(event.what, event.x, event.y);
			return;
		}
		if (this.#said !== null && Date.now() - this.#said.at > 1500) this.#said = null;
		switch (event.name) {
			case "ctrl-c":
				this.quit();
				return;
			case "ctrl-z":
				if (!this.#present) this.#term.suspend();
				return;
			case "ctrl-l":
				this.#screen.forget();
				return;
		}
		if (modal !== undefined) {
			modal.key(event);
			return;
		}
		if (pane === undefined) return;
		if (pane.typing()) {
			pane.key(event);
			return;
		}
		if (pane.key(event)) return;
		[...pane.actions(), ...view.actions(), ...this.#globals()].find(action => action.key === event.name)?.run();
	}

	#mouse(what: "press" | "up" | "down", x: number, y: number): void {
		const view = this.view;
		if (what === "press" && y === 0) {
			const tab = this.#tabs.find(candidate => x >= candidate.from && x < candidate.to);
			if (tab !== undefined) this.go({ view: tab.id });
			return;
		}
		const pane = this.#shown.find(candidate => candidate.area?.contains(x, y));
		if (pane === undefined || pane.area === null) return;
		if (what === "press") {
			view.focus = Math.max(0, view.panes().indexOf(pane));
			pane.click(x - pane.area.x, y - pane.area.y);
			return;
		}
		const wheel: KeyEvent = { kind: "key", name: what, text: "" };
		for (let step = 0; step < 3; step++) pane.key(wheel);
	}

	#render(): void {
		const columns = this.#term.columns;
		const rows = this.#term.rows;
		if (columns !== this.#screen.width || rows !== this.#screen.height) this.#screen.resize(columns, rows);
		this.#screen.begin();
		this.store.frame();
		const root = new Canvas(this.#screen, 0, 0, columns, rows);
		if (columns < MIN_COLUMNS || rows < MIN_ROWS) {
			root.line(0, `know tui needs ${MIN_COLUMNS}x${MIN_ROWS}; this is ${columns}x${rows}.`);
			root.line(1, "Make the window larger, or q to quit.");
			this.#term.write(this.#screen.frame());
			return;
		}
		const view = this.view;
		const panes = view.panes();
		view.focus = Math.max(0, Math.min(view.focus, panes.length - 1));
		const modal = this.#modals.at(-1);
		this.#drawTabs(root.sub(0, 0, columns, 1));
		this.#drawPanes(root.sub(0, 1, columns, rows - 3), panes, view.focus, modal === undefined);
		this.#drawStatus(root.sub(0, rows - 2, columns, 1), view);
		const pane = panes[view.focus];
		if (modal !== undefined) {
			this.#drawModal(root, modal);
			root.line(rows - 1, [seg(` ${modal.legend()}`, st.dim)]);
		} else {
			this.#drawLegend(root.sub(0, rows - 1, columns, 1), pane?.typing() === true ? [] : [...(pane?.actions() ?? []), ...view.actions()], pane?.typing() === true);
		}
		this.#term.write(this.#screen.frame());
	}

	#drawTabs(c: Canvas): void {
		const link = this.conn.state;
		const state: Seg = link.status === "online" ? seg("● live", st.good) : link.status === "connecting" ? seg("◌ connecting", st.warn) : seg("✕ offline", st.bad);
		const who = this.me?.handle ?? `user/${this.conn.user}`;
		const busy = this.store.busy ? "… " : "";
		const online = link.status === "online";
		const badges = this.#defs.map(def => (online ? (def.badge?.(this) ?? 0) : 0));
		const tabs = (full: boolean): { id: ViewId; label: string; badge: string; current: boolean }[] =>
			this.#defs.map((def, at) => {
				const current = def.id === this.#current;
				return { id: def.id, label: full || current ? `${at + 1} ${def.label}` : `${at + 1}`, badge: (badges[at] ?? 0) > 0 ? ` ●${badges[at]}` : "", current };
			});
		const room = (row: readonly { label: string; badge: string }[]): number => row.reduce((sum, tab) => sum + width(tab.label) + width(tab.badge) + 1, 0);
		/**
		 * What gives way as the terminal narrows: who you are, then the name of the program, then the
		 * word for the connection's state, then the labels of the pages that are not open — their
		 * numbers stay, so every page can still be reached.
		 */
		const layouts: [brand: string, state: string, who: string, full: boolean][] = [
			[" Know ", state[0], `  ${who}`, true],
			[" Know ", state[0], "", true],
			["", state[0], "", true],
			["", state[0].slice(0, 1), "", true],
			["", state[0].slice(0, 1), "", false],
		];
		const [brand = "", word = "", name = "", full = false] = layouts.find(([first, second, third, whole]) => width(first) + room(tabs(whole)) + 1 + width(busy) + width(second) + width(third) + 1 <= c.w) ?? [];
		let x = c.text(0, 0, brand, st.bold);
		this.#tabs = [];
		for (const tab of tabs(full)) {
			const from = x;
			x = c.text(x, 0, tab.label, tab.current ? st.selected | st.bold : st.plain);
			x = c.text(x, 0, tab.badge, tab.current ? st.selected | st.bold : st.warn);
			x = c.text(x, 0, " ", tab.current ? st.selected : st.plain);
			this.#tabs.push({ id: tab.id, from, to: x });
		}
		const at = c.w - width(busy) - width(word) - width(name) - 1;
		c.text(c.text(c.text(at, 0, busy, st.dim), 0, word, state[1]), 0, name, st.who);
	}

	#drawPanes(c: Canvas, panes: readonly Pane[], focus: number, active: boolean): void {
		this.#shown = [];
		const focused = panes[focus];
		if (focused === undefined) return;
		// The pane with the keys is always shown; then what it leads to on its right, then what led to it.
		let from = focus;
		let to = focus;
		let used = Math.min(focused.min, c.w);
		for (let next = panes[to + 1]; next !== undefined && used + 1 + next.min <= c.w; next = panes[to + 1]) {
			used += 1 + next.min;
			to++;
		}
		for (let previous = panes[from - 1]; previous !== undefined && used + 1 + previous.min <= c.w; previous = panes[from - 1]) {
			used += 1 + previous.min;
			from--;
		}
		const shown = panes.slice(from, to + 1);
		const spare = c.w - (shown.length - 1) - shown.reduce((sum, pane) => sum + Math.min(pane.min, c.w), 0);
		const shares = shown.reduce((sum, pane) => sum + pane.grow, 0);
		let x = 0;
		shown.forEach((pane, at) => {
			const last = at === shown.length - 1;
			const wide = last ? c.w - x : Math.min(pane.min, c.w) + (shares === 0 ? 0 : Math.floor((spare * pane.grow) / shares));
			const here = pane === focused;
			const more = `${at === 0 && from > 0 ? "‹ " : ""}`;
			const title = c.sub(x, 0, wide, 1);
			title.line(0, [seg(here ? "▶ " : "  ", st.accent), seg(more, st.dim), seg(truncate(pane.title(), wide - 6), here ? st.bold : st.dim), seg(last && to < panes.length - 1 ? " ›" : "", st.dim)]);
			pane.area = c.sub(x, 1, wide, c.h - 1);
			pane.render(pane.area, here && active);
			this.#shown.push(pane);
			x += wide;
			if (!last) {
				for (let y = 0; y < c.h; y++) c.text(x, y, "│", st.dim);
				x += 1;
			}
		});
	}

	#drawStatus(c: Canvas, view: View): void {
		const link = this.conn.state;
		if (this.#said !== null && !this.#said.bad && Date.now() - this.#said.at > SAID_MS) this.#said = null;
		if (this.#said !== null) {
			c.line(0, [seg(` ${this.#said.text}`, this.#said.bad ? st.bad : st.good)]);
			return;
		}
		if (link.status !== "online") {
			const why = link.error === null ? "" : `: ${link.error}`;
			c.line(0, [seg(link.status === "connecting" ? ` Connecting to knowd at ${this.conn.url}${link.error === null ? "…" : ` again (${link.error})`}` : ` Offline, retrying${why}. R tries now.`, st.warn)]);
			return;
		}
		const status = view.status();
		if (status !== null) c.line(0, status, 0, 1);
	}

	#drawLegend(c: Canvas, actions: readonly Action[], typing: boolean): void {
		const tail = typing ? "" : "? help  q quit";
		const line: Seg[] = [seg(" ")];
		let used = 1;
		const seen = new Set<string>();
		for (const action of actions) {
			if (action.quiet === true || seen.has(action.key)) continue;
			seen.add(action.key);
			const key = keyName(action.key);
			const wide = width(key) + 1 + width(action.label) + 2;
			if (used + wide + width(tail) > c.w - 1) continue;
			line.push(seg(key, st.bold), seg(` ${action.label}  `, st.dim));
			used += wide;
		}
		if (typing) line.push(seg("Enter", st.bold), seg(" send  ", st.dim), seg("^J", st.bold), seg(" new line  ", st.dim), seg("Esc", st.bold), seg(" leave the field", st.dim));
		else line.push(seg("?", st.bold), seg(" help  ", st.dim), seg("q", st.bold), seg(" quit", st.dim));
		c.line(0, line);
	}

	#drawModal(root: Canvas, modal: Modal): void {
		const wide = Math.min(root.w - 4, modal.wide ? 96 : 72);
		const tall = Math.min(root.h - 4, modal.rows(wide - 4) + 2);
		const box = root.sub(Math.floor((root.w - wide) / 2), Math.max(1, Math.floor((root.h - tall) / 2)), wide, tall);
		box.fill();
		const bar = "─".repeat(Math.max(0, wide - 2));
		box.text(0, 0, `┌${bar}┐`, st.dim);
		box.text(0, tall - 1, `└${bar}┘`, st.dim);
		for (let y = 1; y < tall - 1; y++) {
			box.text(0, y, "│", st.dim);
			box.text(wide - 1, y, "│", st.dim);
		}
		box.text(2, 0, ` ${truncate(modal.title(), wide - 6)} `, st.bold);
		modal.render(box.sub(2, 1, wide - 4, tall - 2));
	}
}

/** A document for a pane: built for the width it is drawn at. */
export function docFor(width: number, build: (doc: DocBuilder) => void): readonly DocLine[] {
	const doc = new DocBuilder(Math.max(10, width));
	build(doc);
	return doc.lines;
}
