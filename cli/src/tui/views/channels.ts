/** Channels, laid out like a messaging app: conversations on the left, the open one on the right. */
import { type ChannelSummary, type Delivery, deliveryOf, delivers, type EntryDetail, type EntryStub, type Message, parties, partyLabel, stoppedAsParty } from "@know/protocol";
import { type ButtonVariant, type Node, span, ui } from "@stencil-hq/tern";
import { count, elsewhereLine, partyNames, removedLine, when, yaml } from "../../format.ts";
import { chain, counterparts, roleOf, sharedTitle } from "../../tern/messaging.ts";
import type { Native } from "../../tern/ui.ts";
import { type App, type Committed, docFor, type Place, SCOPE_HINT, scopeOf, scopeProblem, View } from "../app.ts";
import { Feed } from "../feed.ts";
import { clock, day, entryLabel, NOTE_TYPE } from "../show.ts";
import type { Res } from "../store.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, oneLine, padEnd, truncate, width } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st, TextInput } from "../ui.ts";
import { entrySearch } from "./entry.ts";
import { waitingInbox } from "./inbox.ts";

const HISTORY_PAGE = 50;
const SEARCH_LIMIT = 50;
/** How many pages back a message that a link names is looked for. */
const SEEK_PAGES = 20;
const COMPOSE_ROWS = 4;
const KINDS = ["all", "topic", "direct"] as const;
const KIND_LABELS: Record<(typeof KINDS)[number], string> = { all: "All", topic: "Topics", direct: "Direct" };
/** The text fields of the native screen, by the keys they are focused by. */
const FILTER = "channels-filter";
const COMPOSE = "channels-compose";
const QUERY = "channels-search";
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
/** What the badge beside that says of each state, where the header is drawn with one. */
const BADGE: Record<Delivery, string> = { party: "a party to it", observing: "observing", stopped: "stopped", reading: "your agents'" };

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

	/** The conversations of the kind shown that hold the text the list is narrowed by. */
	#shown(): ChannelSummary[] {
		const view = this.view;
		const words = view.text.toLowerCase().split(/\s+/).filter(Boolean);
		const active = (channel: ChannelSummary): string => channel.last_message?.created_at ?? channel.created_at;
		return (view.app.channels().data ?? []).filter(channel => {
			if (view.kind !== "all" && channel.kind !== view.kind) return false;
			if (view.involving && !channel.participants.some(person => person.id === view.involving)) return false;
			if (!words.length) return true;
			const names = channel.participants.flatMap(person => [person.handle, person.owner && view.app.handleOf(person.owner)]);
			const text = [channel.name, channel.description, ...names].join("\n").toLowerCase();
			return words.every(word => text.includes(word));
		}).sort((a, b) => active(b).localeCompare(active(a)));
	}

	/** What was last said in a conversation, on one line. `shared`: what stands for a message that only shares an entry. */
	#preview(channel: ChannelSummary, shared: (entry: string) => string = () => "(shared an entry)"): string {
		const last = channel.last_message;
		return channel.restricted ? "restricted: not readable by you" : last === null ? "no messages yet" : `${last.created_by.handle}: ${last.removed != null ? removedLine(last) : last.body === "" && last.entry !== null ? shared(last.entry) : oneLine(last.body)}`;
	}

	#empty(): string {
		const channels = this.view.app.channels();
		return channels.error ?? (channels.loading ? "Loading…" : "No conversation matches. n starts one.");
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const me = view.app.me?.id;
		this.list.set(this.#shown());
		this.list.render(
			c,
			focused,
			(channel, _selected, room) => {
				const last = channel.last_message;
				const right = `${channel.unread > 0 ? `●${channel.unread} ` : ""}${last === null ? "" : clock(last.created_at)}`;
				const name = `${channel.name === view.open ? "▸ " : ""}${channelName(channel, me)}`;
				// What the daemon says is delivered, not who takes part: a conversation stopped by a
				// party to it says so rather than passing for one that is simply theirs.
				const along = channel.kind === "direct" ? ALONG[deliveryOf(channel)] : "";
				return [
					[seg(padEnd(truncate(name, room - width(right) - 1), room - width(right)), channel.unread > 0 ? st.bold : st.plain), seg(right, channel.unread > 0 ? st.warn : st.dim)],
					[seg(`  ${along}${this.#preview(channel)}`, st.dim)],
				];
			},
			this.#empty(),
		);
	}

	/** A conversation in the native list: its name with what is unread and when it was last active, what was last said, and who it is with. */
	#lines(channel: ChannelSummary): Line[] {
		const app = this.view.app;
		const me = app.me?.id;
		const last = channel.last_message;
		const direct = channel.kind === "direct";
		const others = direct ? counterparts(channel.participants, me) : [];
		return [
			[
				seg(`${channel.name === this.view.open ? "▸ " : ""}${channelName(channel, me)}`, channel.unread > 0 ? st.bold : st.plain),
				seg(channel.unread > 0 ? `  ●${channel.unread}` : "", st.warn),
				seg(last === null ? "" : `  ${day(last.created_at) === "Today" ? clock(last.created_at) : when(last.created_at)}`, st.dim),
			],
			[seg(`${direct ? ALONG[deliveryOf(channel)] : ""}${this.#preview(channel, entry => sharedTitle(app, entry))}`, st.dim)],
			[
				seg(
					direct
						? others.map(party => `${others.length > 1 ? `${partyLabel(party)}: ` : ""}${roleOf(app, party.principal)}`).join(" · ")
						: `${count(channel.members, "member")}${channel.scope.length === 0 || channel.scope.includes("*") ? "" : ` · only for ${channel.scope.join(", ")}`}`,
					st.dim,
				),
			],
		];
	}

	/** The list as Tern draws it: the filter and the kinds above it, the inbox pinned over the conversations. */
	native(ctx: Native): Node {
		const view = this.view;
		const app = view.app;
		this.list.set(this.#shown());
		if (view.open && view.focus !== 0) this.list.select(view.open);
		const waiting = waitingInbox(app);
		return ui.col(
			{ gap: "sm" },
			ui.row({ gap: "sm", align: "center" }, ctx.input(FILTER, view.text, next => (view.text = next), { placeholder: "Filter conversations" }), ctx.actions(view.actions(), { omit: ["s"] })),
			ui.row(
				{ gap: "sm", align: "center", justify: "between", wrap: true },
				ui.tabs({
					variant: "segmented",
					items: KINDS.map(kind => ({ id: kind, label: KIND_LABELS[kind] })),
					active: view.kind,
					onSelect: ({ item }) => {
						view.kind = KINDS.find(kind => kind === item) ?? "all";
						app.redraw();
					},
				}),
				ctx.button("Search messages", () => view.find(null), "quiet", "Search the messages of every conversation"),
			),
			ui.button(
				{ icon: "inbox", variant: "quiet", size: "sm", title: "What arrived for you and waits for your answer", onClick: () => app.go({ view: "inbox" }) },
				waiting > 0 ? `Inbox · ${waiting} waiting` : "Inbox",
			),
			ctx.list(this.list, channel => this.#lines(channel), this.#empty(), () => view.openSelected()),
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

class Draft {
	readonly input = new TextInput(true);
	attached: { id: string; title: string } | null = null;
	sending = false;
}

class ConversationPane extends Pane {
	override min = 48;
	override grow = 3;
	readonly #doc = new Doc();
	readonly #drafts = new Map<string, Draft>();
	#draft = new Draft();
	#feed: Feed<Message> | null = null;
	#channel: string | null = null;
	#typing = false;
	#revealed: string | null = null;
	/** How far the person had read when the conversation was opened: where the marker goes. */
	#readTo = 0;
	#acked = 0;
	/** The message a link named, to be shown once it is loaded, and how many pages are still looked through for it. */
	#seek: { seq: number; pages: number } | null = null;
	/** Said under the box after a post: that nobody reads it, or that an instance did not get it yet. */
	#undelivered: string | null = null;
	/** Whether Tern draws the pane: the cursor is then a message rather than a line of the document. */
	#native = false;
	/** The message the keys are on, on a native screen. */
	#picked: string | null = null;
	/** How many conversations were opened: each gets a scroller of its own, which starts at its end. */
	#opened = 0;

	constructor(readonly view: ChannelsView) {
		super();
		this.#doc.follow = true;
	}

	get typingNow(): boolean {
		return this.#typing;
	}

	show(channel: string | null, seq: number | null): void {
		if (channel !== this.#channel) {
			// A late acknowledgement belongs to the original draft, not the new recipient.
			if (this.#channel && (this.#draft.attached || this.#draft.input.value || this.#draft.sending)) this.#drafts.set(this.#channel, this.#draft);
			this.#draft = (channel && this.#drafts.get(channel)) || new Draft();
			if (channel) this.#drafts.delete(channel);
			this.#seek = null;
			this.#revealed = null;
			this.#channel = channel;
			this.#typing = false;
			// Message numbers run across all channels, so what was said read of one says nothing of the next.
			this.#acked = 0;
			this.#undelivered = null;
			this.#picked = null;
			this.#opened++;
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
		if (this.#typing) this.#draft.input.paste(text);
	}

	/** What this instance calls the linked instances some of a conversation take part from. */
	#homes(summary: ChannelSummary): string[] {
		return [...new Set(summary.participants.flatMap(participant => (participant.home === null ? [] : [participant.home])))].map(home => this.view.app.peerName(home));
	}

	/** The lines above the messages: what the channel is, and where what is posted goes. */
	#header(summary: ChannelSummary | undefined): Line[] {
		if (summary === undefined) return [];
		if (summary.kind === "topic") return [[seg(`${oneLine(summary.description)} · scope ${summary.scope.join(", ")} · ${count(summary.messages, "message")}`, st.dim)]];
		const lines: Line[] = [[seg(`Direct: ${partyNames(summary.participants).join(", ")}`, st.dim)]];
		const delivery = deliveryOf(summary);
		const says = delivery === "stopped" ? STOPPED[stoppedAsParty(summary) ? "party" : "reading"] : SAYS[delivery];
		if (says !== null && says !== "") lines.push([seg(says, st.accent)]);
		const homes = this.#homes(summary);
		if (homes.length > 0) lines.push([seg(`Some take part from ${homes.join(", ")}: what is posted is delivered there.`, st.accent)]);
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

	/** Looks for the message a link named: `show` once it is loaded, and the page before while it is not. */
	#sought(feed: Feed<Message>, show: (id: string) => void): void {
		const seek = this.#seek;
		if (seek === null || !feed.loaded) return;
		const wanted = feed.items.find(message => message.seq === seek.seq);
		if (wanted !== undefined) {
			show(wanted.id);
			this.#seek = null;
		} else if (feed.more && seek.pages > 0 && !feed.loading) {
			seek.pages--;
			feed.older();
		} else if (!feed.loading) this.#seek = null;
	}

	/** Shown is read: the read position follows what is on screen, as opening a conversation does in the web UI. */
	#read(feed: Feed<Message>, summary: ChannelSummary | undefined): void {
		const app = this.view.app;
		// A conversation can be drawn behind a modal while the user is reading something else.
		if (app.modal) return;
		const channel = this.#channel;
		const latest = feed.items.at(-1)?.seq ?? 0;
		if (channel === null || summary === undefined || summary.restricted || latest <= Math.max(summary.read_seq, this.#acked)) return;
		this.#acked = latest;
		app.store.patch<ChannelSummary[]>("ch|list", list => list.map(one => (one.name === channel ? { ...one, read_seq: latest, unread: 0 } : one)));
		const again = (): void => app.store.invalidate("ch|");
		app.request({ op: "channel.ack", channel, seq: latest }).then(again, again);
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
		const { input, sending, attached } = this.#draft;
		const box = restricted ? 1 : Math.max(1, Math.min(COMPOSE_ROWS, input.rows(c.w - 4))) + (attached === null ? 0 : 1) + (this.#undelivered === null ? 0 : 1);
		const body = c.sub(0, header.length, c.w, c.h - header.length - box - 1);
		const me = app.me?.id;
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
		this.#sought(feed, id => this.#doc.seek(`m:${id}`));
		this.#doc.render(body, focused && !this.#typing);
		this.#read(feed, summary);

		let y = c.h - box - 1;
		c.line(y++, [seg("─".repeat(c.w), st.dim)]);
		if (restricted) {
			c.line(y, [seg("This channel is outside your scope: you cannot read or post in it.", st.warn)], 0, 1);
			return;
		}
		if (attached !== null) c.line(y++, [seg("attached: ", st.dim), seg(attached.title, st.link), seg("  (E removes it)", st.dim)], 0, 1);
		const rows = box - (attached === null ? 0 : 1) - (this.#undelivered === null ? 0 : 1);
		c.text(1, y, sending ? "…" : ">", this.#typing ? st.accent | st.bold : st.dim);
		input.render(c.sub(3, y, c.w - 4, rows), focused && this.#typing, this.#typing ? "Type a message" : `i writes a message as ${app.me?.handle ?? "you"}`);
		if (this.#undelivered !== null) c.line(y + rows, [seg(this.#undelivered, st.warn)], 0, 1);
	}

	/** What stands above the messages on a native screen: who the conversation is with or what it is for, and what the reader may change of it. */
	#head(ctx: Native, summary: ChannelSummary, button: (key: string, label: string, variant?: ButtonVariant) => Node | null): Node {
		const view = this.view;
		const app = view.app;
		const search = ctx.button("Search", () => view.find(summary.name), "quiet", "Search the messages of this conversation");
		if (summary.kind === "topic") {
			return ui.col(
				{ gap: "xs" },
				ui.text(span(summary.description, "muted")),
				ui.row(
					{ gap: "sm", align: "center", wrap: true },
					ui.text(span(`${count(summary.members, "member")} · ${count(summary.messages, "message")} · created by ${summary.created_by.handle} · scope`, "muted")),
					summary.scope.map(selector => ui.badge(selector)),
					button("S", "Change scope"),
					search,
				),
			);
		}
		const all = parties(summary.participants);
		const delivery = deliveryOf(summary);
		const says = delivery === "stopped" ? STOPPED[stoppedAsParty(summary) ? "party" : "reading"] : SAYS[delivery];
		const decide = button("o", delivers(summary) ? "Stop observing" : "Observe", "default");
		const homes = this.#homes(summary);
		return ui.col(
			{ gap: "xs" },
			ui.row(
				{ gap: "sm", align: "center", wrap: true },
				ui.text(span(count(all.length, "participant"), "muted")),
				all.map(party => ui.text({ key: party.principal.id }, span(partyLabel(party), "strong"), span(` ${roleOf(app, party.principal)}`, "muted"))),
				search,
			),
			// A conversation of the reader's agents: what it delivers to them, and the one control that decides it.
			decide === null && (says === null || says === "") ? null : ui.row({ gap: "sm", align: "center", wrap: true }, ui.badge({ tone: delivers(summary) ? "success" : "muted" }, BADGE[delivery]), decide),
			says === null || says === "" ? null : ui.text(span(says, "muted")),
			homes.length === 0
				? null
				: ui.row(
					{ gap: "sm", align: "center", wrap: true },
					ui.badge({ tone: "info" }, "across instances"),
					ui.text(span(`Some take part from ${homes.join(", ")}: what is posted here is delivered there, and what they post arrives here.`, "muted")),
					ctx.button("Linked instances", () => app.go({ view: "people" }), "quiet"),
				),
		);
	}

	/** The conversation as Tern draws it: what it is, its messages in a scroller that keeps to its end, and the box to post in it. */
	native(ctx: Native): Node {
		const app = this.view.app;
		const feed = this.#feed;
		this.#native = true;
		if (feed === null || this.#channel === null) return ui.empty({ icon: "message", title: "No conversation selected", text: "Pick one from the list, open the inbox, start a new one, or search the messages of all of them." });
		const composer = `${COMPOSE}-${this.#opened}`;
		if (this.#typing) {
			// A key asked for the box: here that is the field itself taking the keys.
			this.#typing = false;
			ctx.focus(composer);
		}
		const summary = this.summary();
		const actions = this.actions();
		const button = (key: string, label: string, variant: ButtonVariant = "quiet"): Node | null => {
			const action = actions.find(one => one.key === key);
			return action === undefined ? null : ctx.button(label, () => action.run(), variant, action.help);
		};
		this.#sought(feed, id => (this.#picked = id));
		if (this.#picked !== this.#revealed) {
			if (this.#picked !== null) ctx.reveal(`m-${this.#picked}`);
			this.#revealed = this.#picked;
		}
		this.#read(feed, summary);
		const me = app.me?.id;
		const readTo = this.#readTo;
		// With the read position in a page not loaded yet, the first loaded message is not where the unread ones start.
		const unreadFrom = readTo > 0 && !(feed.more && (feed.items[0]?.seq ?? 0) > readTo) ? feed.items.find(message => message.seq > readTo && message.created_by.id !== me)?.id : undefined;
		const { attached, input, sending } = this.#draft;
		return ui.col(
			{ gap: "sm" },
			summary === undefined ? null : this.#head(ctx, summary, button),
			ui.scroll(
				{ key: `chain-${this.#opened}`, stick: "end", max: { h: `${Math.max(8, ctx.rows - 18)}lines` } },
				feed.more ? ctx.button(feed.loading ? "Loading older messages…" : "Load older messages", () => feed.older(), "quiet") : feed.items.length > 0 ? ui.text(span("The conversation starts here.", "muted")) : null,
				feed.error !== null ? ui.text(span(feed.error, "error")) : !feed.loaded ? ui.text(span("Loading…", "muted")) : feed.items.length === 0 ? ui.text(span("No messages here yet. Say something.", "muted")) : null,
				chain(ctx, feed.items, { unreadFrom, picked: this.#picked, remove: id => this.#remove(id) }),
			),
			summary?.restricted === true
				? ui.text(span("This channel is outside your scope: you cannot read or post in it.", "warning"))
				: ui.col(
					{ gap: "xs" },
					attached === null ? ui.row({ gap: "sm" }, button("e", "Attach entry")) : ui.row({ gap: "sm", align: "center", wrap: true }, ui.badge({ tone: "accent" }, `Entry: ${attached.title}`), button("E", "Remove")),
					ui.row(
						{ gap: "sm", align: "end" },
						ui.col(
							{ grow: 1, basis: 0 },
							ctx.input(composer, input.value, next => (input.value = next), {
								placeholder: `Message as ${app.me?.handle ?? "you"}. Enter sends, Shift+Enter starts a new line.`,
								submit: () => this.#send(),
								multiline: true,
							}),
						),
						ctx.button(
							sending ? "Sending" : "Send",
							() => {
								this.#send();
								ctx.focus(composer);
							},
							"primary",
						),
					),
					this.#undelivered === null ? null : ui.text(span(this.#undelivered, "warning")),
				),
		);
	}

	#send(): void {
		const app = this.view.app;
		const channel = this.#channel;
		const draft = this.#draft;
		const { attached, input } = draft;
		const sent = input.value;
		const body = sent.trim();
		if (channel === null || draft.sending || (body === "" && attached === null)) return;
		draft.sending = true;
		// The message itself comes back as activity, like anyone's, and that is what adds it to the conversation.
		app.request({ op: "channel.post", channel, body, ...(attached === null ? {} : { entry: attached.id }) }).then(
			posted => {
				draft.sending = false;
				if (input.value === sent) input.value = "";
				if (draft.attached === attached) draft.attached = null;
				if (draft !== this.#draft && !input.value && !draft.attached) this.#drafts.delete(channel);
				// What a post is worth saying afterwards: nobody reading, and an instance that has not got it yet.
				const notes = [
					posted.warning,
					posted.undelivered === undefined ? undefined : `Posted here, but ${posted.undelivered.map(id => app.peerName(id)).join(", ")} could not be reached. It is delivered, in order, once that instance is back.`,
				].filter((note): note is string => note !== undefined);
				if (draft === this.#draft) {
					this.#undelivered = notes.length === 0 ? null : notes.join(" ");
					this.#doc.toEnd();
				} else if (notes.length) app.fail(new Error(`${channel}: ${notes.join(" ")}`));
				app.redraw();
			},
			(err: unknown) => {
				draft.sending = false;
				app.fail(err);
			},
		);
	}

	/**
	 * The keys of a native screen, where the cursor is a message: up and down move it (up from the
	 * first asks for the page before, down from the last lets go of it), and Enter on a message
	 * that names something opens that.
	 */
	#move(event: KeyEvent): boolean {
		const app = this.view.app;
		const items = this.#feed?.items ?? [];
		const at = items.findIndex(message => message.id === this.#picked);
		const to = (index: number): boolean => {
			this.#picked = items[index]?.id ?? null;
			return true;
		};
		switch (event.name) {
			case "up":
			case "k":
				if (at === 0) this.#feed?.older();
				return to(at === -1 ? items.length - 1 : Math.max(0, at - 1));
			case "down":
			case "j":
				return to(at === -1 ? -1 : at + 1);
			case "home":
			case "g":
				return to(0);
			case "end":
			case "G":
				return to(-1);
			case "enter": {
				const message = items[at];
				if (message === undefined) return false;
				const { entry, task, request } = message;
				if (entry !== null) app.go({ view: "knowledge", entry: { id: entry, instance: null } });
				else if (task !== null) app.go({ view: "tasks", task });
				else if (request !== null) app.go({ view: "config", section: "access", item: request });
				else return false;
				return true;
			}
			default:
				return false;
		}
	}

	override key(event: KeyEvent): boolean {
		if (this.#typing) {
			if (event.name === "esc") this.#typing = false;
			else if (event.name === "enter") this.#send();
			else this.#draft.input.key(event);
			return true;
		}
		if (this.#native) return this.#move(event);
		const before = this.#doc.atStart;
		if (!this.#doc.key(event)) return false;
		// Going up from the top asks for the page before.
		if (before && this.#doc.atStart && event.name !== "enter") this.#feed?.older();
		return true;
	}

	/** The id of the message the cursor is on, if it is on one. */
	#under(): string | null {
		if (this.#native) return this.#picked;
		const id = this.#doc.lines[this.#doc.cursor]?.id;
		return typeof id === "string" && /^[a-z]:/.test(id) ? id.slice(2) : null;
	}

	/** Removes a message, the one under the cursor unless another is named, after the person has said so. */
	#remove(id = this.#under()): void {
		const app = this.view.app;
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
							this.#draft.attached = { id, title: labels.get(id) ?? id };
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
		if (this.#draft.attached !== null) actions.push({ key: "E", label: "detach", help: "Remove the attached entry from the message.", run: () => (this.#draft.attached = null) });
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
	/** What is typed in the native search box, and the text in force it was last taken from. */
	#draft = "";
	#applied: string | null = null;
	constructor(readonly view: ChannelsView) {
		super();
	}

	title(): string {
		const found = this.view.found;
		return found === null ? "Search" : found.text === "" ? "Search messages" : `Messages matching “${found.text}”${found.channel === null ? "" : ` in ${found.channel}`}`;
	}

	#result(found: { text: string; channel: string | null }): Res<Message[]> {
		const app = this.view.app;
		return app.use(`ch|search|${found.channel ?? ""}|${found.text}`, () => app.request({ op: "channel.search", text: found.text, limit: SEARCH_LIMIT, ...(found.channel === null ? {} : { channel: found.channel }) }));
	}

	render(c: Canvas, focused: boolean): void {
		const found = this.view.found;
		if (found === null) return;
		const result = this.#result(found);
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

	/** The search as Tern draws it: the box to type in and where to look, then what was found, each with what it leads to. */
	native(ctx: Native): Node {
		const view = this.view;
		const app = view.app;
		const found = view.found;
		if (found === null) return ui.col();
		if (this.#applied !== found.text) {
			// Taken from what is in force, so a search started elsewhere shows in the box what its results are of.
			this.#applied = found.text;
			this.#draft = found.text;
		}
		const me = app.me?.id;
		const channels = app.channels().data ?? [];
		const titleOf = (name: string): string => {
			const summary = channels.find(channel => channel.name === name);
			return summary === undefined ? name : channelName(summary, me);
		};
		const here = found.channel ?? view.open;
		const submit = (): void => {
			const text = this.#draft.trim();
			if (text !== "") view.found = { text, channel: found.channel };
		};
		// Nothing is asked of knowd before something was typed.
		const result = found.text === "" ? null : this.#result(found);
		const messages = result?.data ?? [];
		this.list.set(messages);
		return ui.col(
			{ gap: "sm" },
			ui.row(
				{ gap: "sm", align: "center" },
				ctx.input(QUERY, this.#draft, next => (this.#draft = next), { placeholder: "Words in a message", submit, focus: true }),
				ctx.button("Search", submit),
				ctx.button("Close search", () => view.back(), "quiet"),
			),
			here === null
				? null
				: ui.tabs({
					variant: "segmented",
					items: [
						{ id: "all", label: "Every conversation" },
						{ id: "here", label: `Only ${titleOf(here)}` },
					],
					active: found.channel === null ? "all" : "here",
					onSelect: ({ item }) => {
						view.found = { text: found.text, channel: item === "here" ? here : null };
						app.redraw();
					},
				}),
			result === null
				? ui.text(span(`Search the messages of ${found.channel === null ? "every conversation, topic and direct" : titleOf(found.channel)}.`, "muted"))
				: messages.length === 0
					? ui.text(span(result.error ?? (result.loading ? "Searching…" : "No message matches."), result.error === null ? "muted" : "error"))
					: ui.text(span(`${count(messages.length, "message")}, best match first.`, "muted")),
			messages.map((message, index) => {
				const by = message.created_by;
				const { task, entry, request } = message;
				return ui.card(
					{ key: `r-${message.id}`, head: titleOf(message.channel), meta: when(message.created_at), selected: index === this.list.index },
					ui.text(span(by.id === me ? "You" : by.handle, "strong"), by.id === me ? null : span(` ${roleOf(app, by)}`, "muted")),
					ui.text({ lines: 6 }, message.removed != null ? removedLine(message) : message.body === "" && entry !== null ? sharedTitle(app, entry) : message.body),
					ui.row(
						{ gap: "sm", wrap: true },
						ctx.button("Open the conversation", () => view.show(message.channel, message.seq)),
						task === null ? null : ctx.button("Open the task", () => app.go({ view: "tasks", task }), "quiet"),
						entry === null ? null : ctx.button("Open the entry", () => app.go({ view: "knowledge", entry: { id: entry, instance: null } }), "quiet"),
						request === null ? null : ctx.button("Open the access request", () => app.go({ view: "config", section: "access", item: request }), "quiet"),
					),
				);
			}),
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
	involving = "";
	open: string | null = null;
	found: { text: string; channel: string | null } | null = null;
	readonly #list = new ListPane(this);
	readonly #conversation = new ConversationPane(this);
	readonly #search = new SearchPane(this);

	panes(): Pane[] {
		return this.found === null ? [this.#list, this.#conversation] : [this.#list, this.#search, this.#conversation];
	}

	/** The page as Tern draws it: the same panes side by side, or the one with the keys where there is no room for more. */
	native(ctx: Native): Node {
		const panes = this.panes();
		const focused = panes[Math.max(0, Math.min(this.focus, panes.length - 1))];
		// With room for one pane, a conversation that is not on screen is not drawn either: nobody is reading it, and it must not be marked read.
		const part = (pane: ListPane | SearchPane | ConversationPane, grow: number): { title: string; body: Node; grow: number } => ({
			title: pane.title(),
			body: ctx.compact && pane !== this.#list && pane !== focused ? ui.col() : pane.native(ctx),
			grow,
		});
		return ctx.panes(this.found === null ? [part(this.#list, 2), part(this.#conversation, 5)] : [part(this.#list, 2), part(this.#search, 3), part(this.#conversation, 4)], this);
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

	/** Opens the search pane on every conversation, or on one, with what was last looked for: a native screen types what to look for in the pane itself. */
	find(channel: string | null): void {
		this.found = { text: this.found?.text ?? "", channel };
		this.focus = 1;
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

	#new(kind: "topic" | "direct" = "direct"): void {
		const app = this.app;
		app.form({
			title: "New conversation",
			popup: true,
			fields: [
				{ kind: "choice", id: "kind", label: "Kind", value: kind, options: [{ value: "direct", label: "direct: with principals you choose" }, { value: "topic", label: "topic channel: a name and a purpose" }] },
				{ kind: "multi", id: "with", label: "With", ...app.recipients("others"), when: values => values.text("kind") === "direct", hint: "Up to 10. The person each agent works for takes part too. One of a linked instance is reached through that instance." },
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
		if (place.involving !== undefined) this.involving = place.involving;
		if (place.kind !== undefined) this.kind = place.kind;
		if (place.channel !== undefined) this.show(place.channel, place.seq ?? null);
		if (place.search !== undefined) {
			this.found = { text: place.search, channel: place.here ? place.channel ?? null : null };
			this.focus = 1;
		}
		if (place.create) this.#new(place.create);
	}

	override actions(): Action[] {
		return [
			...(this.involving ? [{ key: "X", label: `clear: ${this.app.handleOf(this.involving) ?? this.involving}`, run: () => { this.involving = ""; } }] : []),
			{ key: "n", label: "new", help: "Start a direct conversation, or create a topic channel.", run: () => this.#new() },
			{ key: "s", label: "search", help: "Search the messages of every conversation.", run: () => this.search(null) },
		];
	}
}

export function unreadChannels(app: App): number {
	return app.channels().data?.filter(channel => channel.unread > 0).length ?? 0;
}
