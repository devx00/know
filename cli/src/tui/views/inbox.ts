/**
 * Inbox: what arrived for the person and waits for them, one item per conversation. Answer it,
 * set it aside (and block who wrote), or hand it to an agent — an existing one, or a new session
 * with an instruction.
 */
import { asksPerson, type InboxItem, isKnowdPrincipal, type Message, noticeTitle } from "@know/protocol";
import { count, elapsed, removedLine, when } from "../../format.ts";
import { type App, type Committed, docFor, type Place, View } from "../app.ts";
import { clock, day } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, oneLine } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st, TextInput } from "../ui.ts";

/** How long a conversation an item gathers is read back. */
const HISTORY = 50;
const REPLY_ROWS = 4;
const BLOCK_FOR = [
	{ value: "3600", label: "an hour" },
	{ value: "86400", label: "a day" },
	{ value: "604800", label: "a week" },
	{ value: "2592000", label: "30 days" },
	{ value: "", label: "until it is lifted" },
];

/** What an item's state is called. An open item knowd only shows, rather than asks, is named apart from one that waits. */
const STATE_WORDS: Record<InboxItem["state"], string> = {
	new: "waiting for you",
	answered: "answered",
	dismissed: "set aside",
	handed: "handed to an agent",
};

/** Whether the item waits for the person, which is what the ● and the tab's count are of. */
function waits(item: InboxItem): boolean {
	return item.state === "new" && asksPerson(item);
}

/**
 * Whether the item is a notice of this instance's own: knowd writes it, nothing reads an answer
 * to it, and it is named by what it says rather than by who wrote it.
 */
function isNotice(item: InboxItem): boolean {
	return isKnowdPrincipal(item.from);
}

/** The items the person has not dealt with: what the Inbox tab counts. */
export function openInbox(app: App): InboxItem[] {
	return app.use("inbox|open", () => app.request({ op: "inbox.list", state: "open" })).data ?? [];
}

class ItemsPane extends Pane {
	override min = 34;
	override grow = 2;
	readonly list = new ListBox<InboxItem>(2, item => item.id);
	constructor(readonly view: InboxView) {
		super();
	}

	title(): string {
		return this.view.state === "open" ? "Waiting for you" : "Everything that arrived";
	}

	render(c: Canvas, focused: boolean): void {
		const loaded = this.view.items();
		this.list.set(loaded.data ?? []);
		this.list.render(
			c,
			focused,
			(item): Line[] => [
				[seg(waits(item) ? "● " : "  ", st.warn), seg(isNotice(item) ? noticeTitle(item.last.body) : item.from.handle, st.who | st.bold), seg(`  ${elapsed(item.last.created_at)} ago`, st.dim)],
				[seg(`  ${item.last.removed != null ? removedLine(item.last) : oneLine(item.last.body) || "(shared an entry)"}`, waits(item) ? st.plain : st.dim)],
			],
			loaded.error ?? (loaded.loading ? "Loading…" : this.view.state === "open" ? "Nothing waits for you. t shows what was answered, set aside or handed on." : "Nothing has arrived for you yet."),
		);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		if (this.list.click(y)) this.view.focus = 1;
	}

	override actions(): Action[] {
		return [{ key: "enter", label: "open", help: "Read the conversation beside the list.", run: () => (this.view.focus = 1) }, ...this.view.itemActions(this.list.selected)];
	}
}

class ItemPane extends Pane {
	override min = 46;
	override grow = 3;
	readonly #doc = new Doc();
	readonly #reply = new TextInput(true);
	#typing = false;
	#sending = false;
	constructor(readonly view: InboxView) {
		super();
		this.#doc.follow = true;
	}

	get item(): InboxItem | undefined {
		return this.view.selected;
	}

	title(): string {
		const item = this.item;
		if (item === undefined) return "Item";
		return isNotice(item) ? "A notice of this instance" : `From ${item.from.handle}`;
	}

	override typing(): boolean {
		return this.#typing;
	}

	override paste(text: string): void {
		if (this.#typing) this.#reply.paste(text);
	}

	render(c: Canvas, focused: boolean): void {
		const app = this.view.app;
		const item = this.item;
		if (item === undefined) {
			c.line(0, [seg("Select what arrived to read it here.", st.dim)], 0, 1);
			return;
		}
		const messages = app.use(`inbox|history|${item.channel}`, () => app.request({ op: "channel.history", channel: item.channel, limit: HISTORY }));
		// Nothing reads an answer to a notice, so no answer is asked for and the box is left out.
		const box = !isNotice(item) && (item.state === "new" || item.state === "answered") ? Math.max(1, Math.min(REPLY_ROWS, this.#reply.rows(c.w - 4))) : 1;
		const body = c.sub(0, 0, c.w, c.h - box - 1);
		this.#doc.set(
			docFor(body.w - 2, doc => {
				doc.line([
					seg(isNotice(item) ? noticeTitle(item.last.body) : item.from.handle, st.who | st.bold),
					seg(`  ${item.state === "new" && !asksPerson(item) ? "shown, not waiting" : STATE_WORDS[item.state]}`, waits(item) ? st.warn : st.dim),
				]);
				const owner = app.handleOf(item.from.owner);
				const where = item.from.home === null ? null : app.peerName(item.from.home);
				doc.line([seg(`${owner === null ? "" : `an agent of ${owner} · `}${where === null ? "" : `on ${where} · `}${count(item.messages, "message")} · arrived ${when(item.created_at)}`, st.dim)]);
				if (item.state === "handed") {
					doc.line([seg(item.handed_to === null ? "Handed to a new session; it has not started yet." : `Handed to ${item.handed_to.handle}.`, st.accent)]);
					if (item.prompt !== null) doc.field("With", item.prompt);
				}
				doc.blank();
				let shownDay = "";
				for (const message of messages.data ?? []) {
					const on = day(message.created_at);
					if (on !== shownDay) {
						doc.line([seg(`── ${on}`, st.dim)]);
						shownDay = on;
					}
					doc.line([seg(`${clock(message.created_at)} `, st.dim), seg(message.created_by.handle, st.who)], undefined, `m:${message.id}`);
					if (message.removed != null) doc.text(removedLine(message), st.dim, 2);
					else if (message.body !== "") doc.text(message.body, st.plain, 2);
					if (message.entry !== null) {
						const entry = message.entry;
						doc.link("The entry it shares", () => app.go({ view: "knowledge", entry: { id: entry, instance: null } }), `e:${message.id}`);
					}
				}
				if (messages.data === undefined) doc.note(messages.error ?? "Loading the conversation…");
				doc.blank().link("Open it under Channels", () => app.go({ view: "channels", channel: item.channel }), "channel");
			}),
		);
		this.#doc.render(body, focused && !this.#typing);
		let y = c.h - box - 1;
		c.line(y++, [seg("─".repeat(c.w), st.dim)]);
		if (box === 1) {
			const said = isNotice(item)
				? "This instance wrote it; nothing reads an answer. d sets it aside."
				: `${STATE_WORDS[item.state]}: nothing more is asked of you.`;
			c.line(y, [seg(said, st.dim)], 0, 1);
			return;
		}
		c.text(1, y, this.#sending ? "…" : ">", this.#typing ? st.accent | st.bold : st.dim);
		this.#reply.render(c.sub(3, y, c.w - 4, box), focused && this.#typing, this.#typing ? "Type your answer" : "r answers; d sets aside; h hands it to an agent");
	}

	#respond(): void {
		const app = this.view.app;
		const item = this.item;
		const body = this.#reply.value.trim();
		if (item === undefined || body === "" || this.#sending) return;
		this.#sending = true;
		app.request({ op: "inbox.respond", id: item.id, body }).then(
			() => {
				this.#sending = false;
				this.#typing = false;
				this.#reply.value = "";
				app.store.invalidate("inbox|");
				app.store.invalidate("ch|");
				app.say("Answered.");
			},
			(err: unknown) => {
				this.#sending = false;
				app.fail(err);
			},
		);
	}

	override key(event: KeyEvent): boolean {
		if (this.#typing) {
			if (event.name === "esc") this.#typing = false;
			else if (event.name === "enter") this.#respond();
			else this.#reply.key(event);
			return true;
		}
		return this.#doc.key(event);
	}

	override click(_x: number, y: number): void {
		const item = this.item;
		const area = this.area;
		if (area !== null && y >= area.h - REPLY_ROWS - 1) this.#typing = item !== undefined && !isNotice(item);
		else this.#doc.click(y);
	}

	override actions(): Action[] {
		const item = this.item;
		if (item === undefined) return [];
		const answerable = !isNotice(item) && (item.state === "new" || item.state === "answered");
		return [
			...(answerable ? [{ key: "r", label: "answer", help: "Write an answer: Enter sends it into the conversation, Esc leaves the box.", run: () => (this.#typing = true) }] : []),
			...this.view.itemActions(item),
		];
	}
}

export class InboxView extends View {
	state: "open" | "all" = "open";
	readonly #items = new ItemsPane(this);
	readonly #item = new ItemPane(this);

	panes(): Pane[] {
		return [this.#items, this.#item];
	}

	get selected(): InboxItem | undefined {
		return this.#items.list.selected;
	}

	items() {
		return this.app.use(`inbox|${this.state}`, () => this.app.request({ op: "inbox.list", state: this.state }));
	}

	override live(push: Committed): void {
		// A person is sent direct messages as activity: what arrives is a new item or a longer one.
		if (push.kind === "message") this.app.store.invalidate("inbox|");
	}

	override fresh(): void {
		this.app.store.invalidate("inbox|");
	}

	override go(place: Place): void {
		if (place.view === "inbox" && place.item !== undefined) this.#items.list.select(place.item);
	}

	override status(): Line | null {
		const open = openInbox(this.app).length;
		return [seg(open === 0 ? "Nothing waits for you." : `${count(open, "conversation")} ${open === 1 ? "waits" : "wait"} for you.`, open === 0 ? st.dim : st.warn), seg("  An item is one conversation: answering it closes it until the next message.", st.dim)];
	}

	#done(item: InboxItem, said: string): string {
		this.app.store.invalidate("inbox|");
		this.app.store.invalidate("ch|");
		this.#items.list.select(item.id);
		return said;
	}

	#dismiss(item: InboxItem): void {
		const app = this.app;
		// A notice is this instance's own word: there is no sender to refuse, so nothing is offered
		// but setting it aside.
		const notice = isNotice(item);
		app.form({
			title: notice ? "Set aside this instance's notice" : `Set aside what ${item.from.handle} wrote`,
			intro: notice
				? "The notice is set aside. What it says happened stands; this only takes it off what waits for you."
				: "The item is set aside without an answer. Blocking also refuses what the sender asks of this instance from now on: it is refused at the door and logged.",
			fields: notice
				? []
				: [
						{ kind: "toggle", id: "block", label: "Block the sender", value: false },
						{
							kind: "choice",
							id: "what",
							label: "Block",
							options: [
								{ value: "principal", label: `${item.from.handle} alone` },
								{ value: "person", label: "the person, and the agents that work for them" },
								{ value: "instance", label: "their whole instance" },
							],
							when: values => values.on("block"),
						},
						{ kind: "choice", id: "for", label: "For", options: BLOCK_FOR, when: values => values.on("block") },
						{ kind: "text", id: "reason", label: "Reason", when: values => values.on("block"), hint: "Kept with the block; not told to the sender." },
					],
			submit: "Set aside",
			check: values => (values.on("block") && item.from.home === null && values.text("what") === "instance" ? "That principal is of this instance: there is no instance to block." : null),
			run: async values => {
				const seconds = Number(values.text("for"));
				const what = values.text("what");
				const reason = values.text("reason");
				await app.request({
					op: "inbox.dismiss",
					id: item.id,
					...(values.on("block")
						? { block: { what: what === "person" || what === "instance" ? what : "principal", ...(seconds > 0 ? { for_seconds: seconds } : {}), ...(reason === "" ? {} : { reason }) } }
						: {}),
				});
				app.store.invalidate("blocks|");
				return this.#done(item, values.on("block") ? `Set aside, and ${what === "instance" ? "their instance is" : what === "person" ? "the person is" : `${item.from.handle} is`} blocked.` : "Set aside.");
			},
		});
	}

	#hand(item: InboxItem): void {
		const app = this.app;
		app.form({
			title: `Hand what ${item.from.handle} wrote to an agent`,
			intro: "An agent you name is sent the conversation and your instruction by direct message. A new session is started on the host instead, with the instruction as its first task.",
			fields: [
				{ kind: "choice", id: "where", label: "Hand to", options: [{ value: "agent", label: "an agent that is running or known" }, { value: "session", label: "a new session" }] },
				{ kind: "pick", id: "to", label: "Agent", options: app.principalChoices("agents"), when: values => values.text("where") === "agent" },
				{ kind: "text", id: "project", label: "Project", when: values => values.text("where") === "session", hint: "Which project the new session works in. Empty: the host decides." },
				{ kind: "text", id: "cwd", label: "Directory", when: values => values.text("where") === "session", hint: "Where on the host to start it. Empty: the host decides." },
				{ kind: "area", id: "prompt", label: "Instruction", hint: "What the agent is to do about it. Optional." },
			],
			submit: "Hand it over",
			check: values => (values.text("where") === "agent" && values.text("to") === "" ? "Choose the agent." : null),
			run: async values => {
				const prompt = values.text("prompt");
				const project = values.text("project");
				const cwd = values.text("cwd");
				const handed = await app.request({
					op: "inbox.hand",
					id: item.id,
					...(values.text("where") === "agent"
						? { to: values.text("to") }
						: { session: { ...(project === "" ? {} : { project }), ...(cwd === "" ? {} : { cwd }) } }),
					...(prompt === "" ? {} : { prompt }),
				});
				return this.#done(item, handed.handed_to === null ? "Handed over: a session is to be started for it on the host." : `Handed to ${handed.handed_to.handle}.`);
			},
		});
	}

	/** What can be done to an item, from either pane. */
	itemActions(item: InboxItem | undefined): Action[] {
		const app = this.app;
		const actions: Action[] = [];
		if (item !== undefined) {
			if (item.state === "new" || item.state === "answered") {
				actions.push({
					key: "d",
					label: "set aside",
					help: isNotice(item) ? "Set the notice aside: it stops waiting for you." : "Set the item aside without answering, and optionally block who wrote.",
					run: () => this.#dismiss(item),
				});
				// Handing a notice over would ask an agent to answer this instance; what the notice names
				// is what an agent is given, under Tasks or by writing to it.
				if (!isNotice(item)) {
					actions.push({ key: "h", label: "hand over", help: "Hand it to an agent: an existing one, or a new session, with an instruction.", run: () => this.#hand(item) });
				}
			}
			actions.push(
				{ key: "m", label: "in channels", help: "Open the conversation under Channels.", quiet: true, run: () => app.go({ view: "channels", channel: item.channel }) },
				{ key: "w", label: "who wrote", help: "Find the sender in the directory.", quiet: true, run: () => app.go({ view: "agents", text: item.from.handle }) },
			);
		}
		actions.push({ key: "t", label: this.state === "open" ? "show all" : "only waiting", help: "List everything that arrived, or only what waits for you.", run: () => (this.state = this.state === "open" ? "all" : "open") });
		return actions;
	}
}
