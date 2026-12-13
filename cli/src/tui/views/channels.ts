/** Channels, laid out like a messaging app: conversations on the left, the open one on the right. */
import { type ChannelSummary, type Delivery, deliveryOf, delivers, type EntryDetail, type EntryStub, type Message, stoppedAsParty } from "@know/protocol";
import { count, elsewhereLine, partyNames, removedLine, when, yaml } from "../../format.ts";
import { type App, type Committed, docFor, type Place, SCOPE_HINT, scopeOf, scopeProblem, View } from "../app.ts";
import { Feed } from "../feed.ts";
import { clock, day, entryLabel, NOTE_TYPE } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, oneLine, padEnd, truncate, width } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st, TextInput } from "../ui.ts";
import { entrySearch } from "./entry.ts";

const HISTORY_PAGE = 50;
const SEARCH_LIMIT = 50;
/** How many pages back a message that a link names is looked for. */
const SEEK_PAGES = 20;
const COMPOSE_ROWS = 4;
const KINDS = ["all", "topic", "direct"] as const;
/**
 * What "stopped" means, by whether the reader is a party to the conversation: one who takes part
 * is still addressed by what is said there, and one who only reads along is not — the single
 * sentence this replaces told the second that it was still a party to it, which it is not.
 */
export const STOPPED: Record<"party" | "reading", string> = {
	party: "You stopped this conversation: you read it and nothing in it reaches you, though you are still a party to it. o takes it up again.",
	reading: "You stopped this conversation of your agents: you read every word of it and nothing in it reaches you. o takes it up again.",
};
/** What a conversation is marked with in the list, by what it delivers to the reader. */
const ALONG: Record<Delivery, string> = { party: "", observing: "observing · ", stopped: "stopped · ", reading: "your agents' · " };
/** What the header says about it; nothing for a conversation that is simply the reader's own. */
const SAYS: Record<Delivery, string | null> = {
	party: null,
	observing: "You are observing this conversation of your agents: what is posted here reaches you. o stops it.",
	// Split by whether the reader takes part; see STOPPED.
	stopped: "",
	reading: "A conversation of your agents: you read it and are no party to it. Writing in it makes you observe it.",
};

/** What a conversation is called: a topic channel by its name, a direct one by who is in it besides the reader. */
function channelName(channel: ChannelSummary, me: string | undefined): string {
	if (channel.kind === "topic") return `#${channel.name}`;
	return partyNames(channel.participants, me).join(", ");
}

class ListPane extends Pane {
	override min = 30;
	override grow = 1;
	readonly list = new ListBox<ChannelSummary>(2, channel => channel.name);
	constructor(readonly view: ChannelsView) {
		super();
	}

	title(): string {
		const { kind, text } = this.view;
		return `Conversations${kind === "all" ? "" : `: ${kind}`}${text === "" ? "" : ` matching “${text}”`}`;
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const channels = view.app.channels();
		const me = view.app.me?.id;
		const wanted = view.text.toLowerCase();
		this.list.set(
			(channels.data ?? []).filter(
				channel =>
					(view.kind === "all" || channel.kind === view.kind) &&
					(wanted === "" || `${channel.name} ${channel.description} ${channel.participants.map(participant => participant.handle).join(" ")}`.toLowerCase().includes(wanted)),
			),
		);
		this.list.render(
			c,
			focused,
			(channel, _selected, room) => {
				const last = channel.last_message;
				const right = `${channel.unread > 0 ? `●${channel.unread} ` : ""}${last === null ? "" : clock(last.created_at)}`;
				const name = `${channel.name === view.open ? "▸ " : ""}${channelName(channel, me)}`;
				const preview = channel.restricted ? "restricted: not readable by you" : last === null ? "no messages yet" : `${last.created_by.handle}: ${last.removed != null ? removedLine(last) : last.body === "" && last.entry !== null ? "(shared an entry)" : oneLine(last.body)}`;
				// What the daemon says is delivered, not who takes part: a conversation stopped by a
				// party to it says so rather than passing for one that is simply theirs.
				const along = channel.kind === "direct" ? ALONG[deliveryOf(channel)] : "";
				return [
					[seg(padEnd(truncate(name, room - width(right) - 1), room - width(right)), channel.unread > 0 ? st.bold : st.plain), seg(right, channel.unread > 0 ? st.warn : st.dim)],
					[seg(`  ${along}${preview}`, st.dim)],
				];
			},
			channels.error ?? (channels.loading ? "Loading…" : "No conversation matches. n starts one."),
		);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		this.list.click(y);
		this.view.openSelected();
	}

	override actions(): Action[] {
		const view = this.view;
		return [
			{ key: "enter", label: "open", help: "Open the conversation; that marks it read.", run: () => view.openSelected() },
			{
				key: "/",
				label: "filter",
				help: "Narrow the list by text: names, descriptions and who takes part.",
				run: () =>
					view.app.form({
						title: "Filter the conversations",
						fields: [{ kind: "text", id: "text", label: "Text", value: view.text, hint: "Empty: all of them." }],
						submit: "Filter",
						run: async values => {
							view.text = values.text("text");
							return undefined;
						},
					}),
			},
			{ key: "t", label: `show: ${view.kind}`, help: "Show all conversations, only topic channels, or only direct ones.", run: () => (view.kind = KINDS[(KINDS.indexOf(view.kind) + 1) % KINDS.length] ?? "all") },
		];
	}
}

class ConversationPane extends Pane {
	override min = 48;
	override grow = 3;
	readonly #doc = new Doc();
	readonly #input = new TextInput(true);
	#feed: Feed<Message> | null = null;
	#channel: string | null = null;
	#typing = false;
	#sending = false;
	#attached: { id: string; title: string } | null = null;
	/** How far the person had read when the conversation was opened: where the marker goes. */
	#readTo = 0;
	#acked = 0;
	/** The message a link named, to be shown once it is loaded, and how many pages are still looked through for it. */
	#seek: { seq: number; pages: number } | null = null;
	/** Said under the box after a post: that nobody reads it, or that an instance did not get it yet. */
	#undelivered: string | null = null;

	constructor(readonly view: ChannelsView) {
		super();
		this.#doc.follow = true;
	}

	get typingNow(): boolean {
		return this.#typing;
	}

	show(channel: string | null, seq: number | null): void {
		if (channel !== this.#channel) {
			this.#channel = channel;
			this.#typing = false;
			// Message numbers run across all channels, so what was said read of one says nothing of the next.
			this.#acked = 0;
			this.#undelivered = null;
			this.#readTo = this.summary()?.read_seq ?? 0;
			this.#feed = channel === null ? null : this.#makeFeed(channel);
			this.#feed?.refresh();
			this.#doc.toEnd();
		}
		if (seq !== null) this.#seek = { seq, pages: SEEK_PAGES };
	}

	#makeFeed(channel: string): Feed<Message> {
		const app = this.view.app;
		return new Feed<Message>({
			page: HISTORY_PAGE,
			key: message => message.id,
			order: (a, b) => a.seq - b.seq,
			oldestFirst: true,
			fetch: before => app.request({ op: "channel.history", channel, limit: HISTORY_PAGE, ...(before === null ? {} : { before: before.seq }) }),
			changed: () => app.redraw(),
		});
	}

	refresh(): void {
		this.#feed?.refresh();
	}

	add(message: Message): void {
		if (message.channel === this.#channel) this.#feed?.add(message);
	}

	/** The same message as it stands now: a tombstone, or one whose copy elsewhere was removed. */
	replace(message: Message): void {
		if (message.channel === this.#channel) this.#feed?.refresh();
	}

	summary(): ChannelSummary | undefined {
		return this.view.app.channels().data?.find(channel => channel.name === this.#channel);
	}

	title(): string {
		const summary = this.summary();
		if (this.#channel === null) return "Conversation";
		return summary === undefined ? this.#channel : channelName(summary, this.view.app.me?.id);
	}

	override typing(): boolean {
		return this.#typing;
	}

	override paste(text: string): void {
		if (this.#typing) this.#input.paste(text);
	}

	/** The lines above the messages: what the channel is, and where what is posted goes. */
	#header(summary: ChannelSummary | undefined): Line[] {
		if (summary === undefined) return [];
		if (summary.kind === "topic") return [[seg(`${oneLine(summary.description)} · scope ${summary.scope.join(", ")} · ${count(summary.messages, "message")}`, st.dim)]];
		const lines: Line[] = [[seg(`Direct: ${partyNames(summary.participants).join(", ")}`, st.dim)]];
		const delivery = deliveryOf(summary);
		const says = delivery === "stopped" ? STOPPED[stoppedAsParty(summary) ? "party" : "reading"] : SAYS[delivery];
		if (says !== null && says !== "") lines.push([seg(says, st.accent)]);
		const homes = [...new Set(summary.participants.flatMap(participant => (participant.home === null ? [] : [participant.home])))];
		if (homes.length > 0) lines.push([seg(`Some take part from ${homes.map(home => this.view.app.peerName(home)).join(", ")}: what is posted is delivered there.`, st.accent)]);
		return lines;
	}

	#card(id: string): { line: Line; action: () => void } {
		const app = this.view.app;
		const entry: EntryDetail | EntryStub | undefined = app.use(`e|get|${id}||`, () => app.request({ op: "entry.get", id })).data;
		const action = (): void => app.go({ view: "knowledge", entry: { id, instance: null } });
		if (entry === undefined) return { line: [seg("┃ entry ", st.dim), seg(id, st.link)], action };
		const mark = entry.type === NOTE_TYPE ? (entry.retired ? "note, resolved" : "note, unreviewed") : `${entry.type}${entry.retired ? ", retired" : ""}`;
		const start = entry.restricted ? "outside your scope" : oneLine(yaml(entry.data)).slice(0, 80);
		return { line: [seg("┃ ", st.accent), seg(entryLabel(entry), st.link | st.bold), seg(`  ${mark}`, st.warn), seg(`  ${start}`, st.dim)], action };
	}

	render(c: Canvas, focused: boolean): void {
		const app = this.view.app;
		const feed = this.#feed;
		if (feed === null || this.#channel === null) {
			c.line(0, [seg("Open a conversation from the list, or start one with n.", st.dim)], 0, 1);
			return;
		}
		const summary = this.summary();
		const header = this.#header(summary);
		header.forEach((line, y) => c.line(y, line, 0, 1));
		const restricted = summary?.restricted === true;
		const box = restricted ? 1 : Math.max(1, Math.min(COMPOSE_ROWS, this.#input.rows(c.w - 4))) + (this.#attached === null ? 0 : 1) + (this.#undelivered === null ? 0 : 1);
		const body = c.sub(0, header.length, c.w, c.h - header.length - box - 1);
		const me = app.me?.id;
		const seek = this.#seek;
		this.#doc.set(
			docFor(body.w - 2, doc => {
				if (feed.more) doc.line([seg(feed.loading ? "Loading older messages…" : "↑ older messages: keep going up", st.dim)], undefined, "older");
				if (feed.error !== null) doc.text(feed.error, st.bad);
				else if (!feed.loaded) doc.note("Loading…");
				else if (feed.items.length === 0) doc.note("No messages yet.");
				let shownDay = "";
				let marked = false;
				for (const message of feed.items) {
					const on = day(message.created_at);
					if (on !== shownDay) {
						doc.blank().line([seg(`── ${on} ${"─".repeat(Math.max(0, doc.width - width(on) - 4))}`, st.dim)]);
						shownDay = on;
					}
					if (!marked && this.#readTo > 0 && message.seq > this.#readTo && message.created_by.id !== me) {
						doc.line([seg(`── new since you last read ${"─".repeat(Math.max(0, doc.width - 27))}`, st.warn)], undefined, "unread");
						marked = true;
					}
					doc.line([seg(`${clock(message.created_at)} `, st.dim), seg(message.created_by.handle, st.who | st.bold)], undefined, `m:${message.id}`);
					if (message.removed != null) doc.text(removedLine(message), st.dim, 2);
					else if (message.body !== "") doc.text(message.body, st.plain, 2);
					const elsewhere = elsewhereLine(message);
					if (elsewhere !== null) doc.text(elsewhere, st.dim, 2);
					if (message.entry !== null) {
						const card = this.#card(message.entry);
						doc.link(card.line, card.action, `e:${message.id}`);
					}
					const task = message.task;
					if (task !== null) doc.link("Open the task", () => app.go({ view: "tasks", task }), `t:${message.id}`);
					const request = message.request;
					if (request !== null) doc.link("Open the access request", () => app.go({ view: "config", section: "access", item: request }), `r:${message.id}`);
				}
			}),
		);
		if (seek !== null && feed.loaded) {
			const wanted = feed.items.find(message => message.seq === seek.seq);
			if (wanted !== undefined) {
				this.#doc.seek(`m:${wanted.id}`);
				this.#seek = null;
			} else if (feed.more && seek.pages > 0 && !feed.loading) {
				seek.pages--;
				feed.older();
			} else if (!feed.loading) this.#seek = null;
		}
		this.#doc.render(body, focused && !this.#typing);

		const latest = feed.items.at(-1)?.seq ?? 0;
		// Shown is read: the read position follows what is on screen, as opening a conversation does in the web UI.
		if (summary !== undefined && !restricted && latest > Math.max(summary.read_seq, this.#acked)) {
			this.#acked = latest;
			const channel = this.#channel;
			app.store.patch<ChannelSummary[]>("ch|list", list => list.map(one => (one.name === channel ? { ...one, read_seq: latest, unread: 0 } : one)));
			const again = (): void => app.store.invalidate("ch|");
			app.request({ op: "channel.ack", channel, seq: latest }).then(again, again);
		}

		let y = c.h - box - 1;
		c.line(y++, [seg("─".repeat(c.w), st.dim)]);
		if (restricted) {
			c.line(y, [seg("This channel is outside your scope: you cannot read or post in it.", st.warn)], 0, 1);
			return;
		}
		if (this.#attached !== null) c.line(y++, [seg("attached: ", st.dim), seg(this.#attached.title, st.link), seg("  (E removes it)", st.dim)], 0, 1);
		const rows = box - (this.#attached === null ? 0 : 1) - (this.#undelivered === null ? 0 : 1);
		c.text(1, y, this.#sending ? "…" : ">", this.#typing ? st.accent | st.bold : st.dim);
		this.#input.render(c.sub(3, y, c.w - 4, rows), focused && this.#typing, this.#typing ? "Type a message" : `i writes a message as ${app.me?.handle ?? "you"}`);
		if (this.#undelivered !== null) c.line(y + rows, [seg(this.#undelivered, st.warn)], 0, 1);
	}

	#send(): void {
		const app = this.view.app;
		const channel = this.#channel;
		const body = this.#input.value.trim();
		const attached = this.#attached;
		if (channel === null || this.#sending || (body === "" && attached === null)) return;
		this.#sending = true;
		// The message itself comes back as activity, like anyone's, and that is what adds it to the conversation.
		app.request({ op: "channel.post", channel, body, ...(attached === null ? {} : { entry: attached.id }) }).then(
			posted => {
				this.#sending = false;
				this.#input.value = "";
				this.#attached = null;
				// What a post is worth saying afterwards: nobody reading, and an instance that has not got it yet.
				const notes = [
					posted.warning,
					posted.undelivered === undefined ? undefined : `Posted here, but ${posted.undelivered.map(id => app.peerName(id)).join(", ")} could not be reached. It is delivered, in order, once that instance is back.`,
				].filter((note): note is string => note !== undefined);
				this.#undelivered = notes.length === 0 ? null : notes.join(" ");
				this.#doc.toEnd();
				app.redraw();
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
			else if (event.name === "enter") this.#send();
			else this.#input.key(event);
			return true;
		}
		const before = this.#doc.atStart;
		if (!this.#doc.key(event)) return false;
		// Going up from the top asks for the page before.
		if (before && this.#doc.atStart && event.name !== "enter") this.#feed?.older();
		return true;
	}

	/** The id of the message the cursor is on, if it is on one. */
	#under(): string | null {
		const id = this.#doc.lines[this.#doc.cursor]?.id;
		return typeof id === "string" && /^[a-z]:/.test(id) ? id.slice(2) : null;
	}

	/** Removes the message under the cursor, after the person has said so. */
	#remove(): void {
		const app = this.view.app;
		const id = this.#under();
		if (id === null) return;
		app.confirm(
			"Remove this message",
			"Its text goes on this instance and cannot be brought back; who removed it stays in its place. The other party is told and keeps its own copy until someone there removes it.",
			"Remove it",
			async () => {
				await app.request({ op: "message.remove", id });
				this.#feed?.refresh();
				app.store.invalidate("ch|");
				return "The message was removed here.";
			},
		);
	}

	override click(_x: number, y: number): void {
		const header = this.#header(this.summary()).length;
		const area = this.area;
		if (area !== null && y >= area.h - COMPOSE_ROWS - 1) this.#typing = this.#channel !== null;
		else this.#doc.click(y - header);
	}

	override actions(): Action[] {
		const app = this.view.app;
		const channel = this.#channel;
		const summary = this.summary();
		if (channel === null || summary?.restricted === true) return [];
		const actions: Action[] = [
			{ key: "i", label: "write", help: "Write a message: Enter sends it, Ctrl-J starts a new line, Esc leaves the box.", run: () => (this.#typing = true) },
			{
				key: "x",
				label: "remove message",
				help: "Remove the message the cursor is on: its text goes on this instance and who removed it is shown in its place. It asks first, and cannot be undone.",
				run: () => this.#remove(),
			},
			{ key: "enter", label: "write / follow", help: "On a line marked ›, open what it names; otherwise write a message.", run: () => (this.#typing = true) },
			{
				key: "e",
				label: "attach entry",
				help: "Attach a knowledge entry to your next message: search for it; it is shown as a card.",
				run: () =>
					app.pick({
						title: "Attach an entry to your message",
						multi: false,
						chosen: [],
						source: { search: entrySearch(app) },
						done: ([id], labels) => {
							if (id === undefined) return;
							this.#attached = { id, title: labels.get(id) ?? id };
							this.#typing = true;
						},
					}),
			},
			{ key: "s", label: "search", help: "Search the messages of this conversation, or of every one.", run: () => this.view.search(channel) },
		];
		// A conversation of one's agents: one read along in, or one they were made a party to before
		// people read along in them, which an agent of theirs is in and two others go on talking in.
		// Who takes part never changes either way.
		const mine = app.me?.id;
		const stoppable =
			summary?.kind === "direct" &&
			(!summary.joined ||
				(summary.participants.filter(party => party.id !== mine).length >= 2 &&
					summary.participants.some(party => party.kind === "agent" && party.owner === mine)));
		if (summary?.kind === "direct" && stoppable) {
			const reaches = delivers(summary);
			actions.push({
				key: "o",
				label: reaches ? "stop observing" : "observe",
				help: reaches
					? "Stop observing this conversation of your agents: you go on reading it, nothing in it is delivered to you, and writing in it starts observing again."
					: "Observe this conversation of your agents: what is posted here is delivered to you and counts as unread.",
				run: () => {
					app.request({ op: "channel.observe", channel, observing: !reaches }).then(() => {
						app.store.invalidate("ch|");
						app.say(
							reaches
								? "You no longer observe this conversation; you still read it."
								: "You are observing this conversation: what is posted here reaches you.",
						);
					}, app.fail.bind(app));
				},
			});
		}
		if (this.#attached !== null) actions.push({ key: "E", label: "detach", help: "Remove the attached entry from the message.", run: () => (this.#attached = null) });
		if (summary?.kind === "topic") {
			actions.push({
				key: "S",
				label: "scope",
				help: "Replace the topic channel's scope: who may join, read and search it.",
				run: () =>
					app.form({
						title: `Replace the scope of #${channel}`,
						intro: "Who may join, read and search the channel. Everyone can still see that it exists.",
						fields: [{ kind: "text", id: "scope", label: "Scope", value: summary.scope.join(" "), hint: SCOPE_HINT }],
						submit: "Replace",
						check: values => scopeProblem(values.text("scope"), false),
						run: async values => {
							const now = await app.request({ op: "channel.scope", channel, scope: scopeOf(values.text("scope")) });
							app.store.invalidate("ch|");
							return `The scope of #${channel} is now ${now.scope.join(", ")}.`;
						},
					}),
			});
		}
		return actions;
	}
}

class SearchPane extends Pane {
	override min = 40;
	override grow = 2;
	readonly list = new ListBox<Message>(2, message => message.id);
	constructor(readonly view: ChannelsView) {
		super();
	}

	title(): string {
		const found = this.view.found;
		return found === null ? "Search" : `Messages matching “${found.text}”${found.channel === null ? "" : ` in ${found.channel}`}`;
	}

	render(c: Canvas, focused: boolean): void {
		const app = this.view.app;
		const found = this.view.found;
		if (found === null) return;
		const result = app.use(`ch|search|${found.channel ?? ""}|${found.text}`, () => app.request({ op: "channel.search", text: found.text, limit: SEARCH_LIMIT, ...(found.channel === null ? {} : { channel: found.channel }) }));
		this.list.set(result.data ?? []);
		this.list.render(
			c,
			focused,
			message => [
				[seg(`${when(message.created_at)} `, st.dim), seg(message.created_by.handle, st.who), seg(` in ${message.channel}`, st.dim)],
				[seg(`  ${message.removed != null ? removedLine(message) : oneLine(message.body)}`)],
			],
			result.error ?? (result.loading ? "Searching…" : "No message matches."),
		);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		if (this.list.click(y)) this.#open();
	}

	#open(): void {
		const message = this.list.selected;
		if (message !== undefined) this.view.show(message.channel, message.seq);
	}

	override actions(): Action[] {
		return [
			{ key: "enter", label: "show in conversation", help: "Open the conversation at this message.", run: () => this.#open() },
			{ key: "esc", label: "close search", run: () => this.view.back() },
		];
	}
}

export class ChannelsView extends View {
	kind: (typeof KINDS)[number] = "all";
	text = "";
	open: string | null = null;
	found: { text: string; channel: string | null } | null = null;
	readonly #list = new ListPane(this);
	readonly #conversation = new ConversationPane(this);
	readonly #search = new SearchPane(this);

	panes(): Pane[] {
		return this.found === null ? [this.#list, this.#conversation] : [this.#list, this.#search, this.#conversation];
	}

	show(channel: string, seq: number | null = null): void {
		this.open = channel;
		this.#conversation.show(channel, seq);
		this.focus = this.panes().indexOf(this.#conversation);
		this.app.redraw();
	}

	openSelected(): void {
		const channel = this.#list.list.selected;
		if (channel !== undefined) this.show(channel.name);
	}

	search(channel: string | null): void {
		const app = this.app;
		app.form({
			title: "Search messages",
			fields: [
				{ kind: "text", id: "text", label: "Text", value: this.found?.text ?? "" },
				{ kind: "choice", id: "where", label: "In", value: channel === null ? "all" : "open", options: channel === null ? [{ value: "all", label: "every conversation" }] : [{ value: "open", label: "this conversation" }, { value: "all", label: "every conversation" }] },
			],
			submit: "Search",
			check: values => (values.text("text") === "" ? "Type what to look for." : null),
			run: async values => {
				this.found = { text: values.text("text"), channel: values.text("where") === "open" ? channel : null };
				this.focus = 1;
				return undefined;
			},
		});
	}

	#new(): void {
		const app = this.app;
		app.form({
			title: "New conversation",
			fields: [
				{ kind: "choice", id: "kind", label: "Kind", options: [{ value: "direct", label: "direct: with principals you choose" }, { value: "topic", label: "topic channel: a name and a purpose" }] },
				{ kind: "multi", id: "with", label: "With", options: app.principalChoices().filter(choice => choice.value !== app.me?.id), when: values => values.text("kind") === "direct", hint: "Up to 10. The person each agent works for takes part too. One of a linked instance is reached through that instance." },
				{ kind: "text", id: "addresses", label: "Or addresses", when: values => values.text("kind") === "direct", hint: "Names knowd resolves, separated by spaces: @pat (a person or a project's main agent, wherever they are), @pat:laptop, @pat:laptop/api, api/review." },
				{ kind: "text", id: "name", label: "Name", when: values => values.text("kind") === "topic", hint: "Lowercase letters, digits, `.`, `_` and `-`." },
				{ kind: "area", id: "description", label: "Description", when: values => values.text("kind") === "topic", hint: "What the channel is for." },
				{ kind: "text", id: "scope", label: "Scope", when: values => values.text("kind") === "topic", placeholder: "everyone", hint: `Who may join, read and search it. Empty: everyone. ${SCOPE_HINT}` },
			],
			submit: "Start",
			check: values => {
				if (values.text("kind") === "direct") {
					const whom = [...values.list("with"), ...values.text("addresses").split(/[\s,]+/).filter(part => part !== "")];
					return whom.length === 0 ? "Choose whom to talk to, or write an address." : whom.length > 10 ? "At most 10 principals." : null;
				}
				if (values.text("name") === "") return "Give the channel a name.";
				if (values.text("description") === "") return "Say what the channel is for.";
				return scopeProblem(values.text("scope"), true);
			},
			run: async values => {
				if (values.text("kind") === "direct") {
					const whom = [...values.list("with"), ...values.text("addresses").split(/[\s,]+/).filter(part => part !== "")];
					const channel = await app.request({ op: "channel.direct", with: whom });
					app.store.invalidate("ch|");
					this.show(channel.name);
					return undefined;
				}
				const scope = scopeOf(values.text("scope"));
				const made = await app.request({ op: "channel.create", name: values.text("name"), description: values.text("description"), ...(scope.length > 0 ? { scope } : {}) });
				app.store.invalidate("ch|");
				this.show(made.name);
				return made.created ? `#${made.name} was created.` : `#${made.name} exists already; nothing was changed.`;
			},
		});
	}

	override back(): boolean {
		if (this.#conversation.typingNow) return false;
		if (this.found !== null) {
			this.found = null;
			this.focus = 0;
			return true;
		}
		return false;
	}

	override removed(message: Message): void {
		this.#conversation.replace(message);
	}

	override live(push: Committed): void {
		if (push.kind === "message") this.#conversation.add(push.message);
	}

	override fresh(): void {
		this.#conversation.refresh();
	}

	override go(place: Place): void {
		if (place.view !== "channels") return;
		if (place.text !== undefined) this.text = place.text;
		if (place.channel !== undefined) this.show(place.channel, place.seq ?? null);
	}

	override actions(): Action[] {
		return [
			{ key: "n", label: "new", help: "Start a direct conversation, or create a topic channel.", run: () => this.#new() },
			{ key: "s", label: "search", help: "Search the messages of every conversation.", run: () => this.search(null) },
		];
	}
}

export function unreadChannels(app: App): number {
	return app.channels().data?.filter(channel => channel.unread > 0).length ?? 0;
}
