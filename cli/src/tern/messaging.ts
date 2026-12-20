/** What Channels and the Inbox share on a native Tern screen: how a principal, a message and the entry it shares are drawn. */
import { type EntryDetail, type EntryStub, type Message, type Party, parties, type Principal } from "@know/protocol";
import { type Node, span, ui } from "@stencil-hq/tern";
import { when } from "../format.ts";
import type { App } from "../tui/app.ts";
import { clock, day, entryLabel, NOTE_TYPE } from "../tui/show.ts";
import type { Native } from "./ui.ts";

/** Messages from one sender further apart than this are not shown as one run. */
const RUN_GAP_MS = 10 * 60_000;
/** How much of an entry's text a card starts with. */
const EXCERPT_MAX = 280;
const USER_PREFIX = "user/";
const REMOVE_TITLE = "Remove this message on this instance: its text goes and who removed it is shown in its place. The other party is told and keeps its own copy until someone there removes it.";

/** What a principal is to the reader: a person, or whose agent, and for one of a linked instance where it is. */
export function roleOf(app: App, principal: Principal): string {
	const me = app.me?.id;
	const where = principal.home === null ? "" : ` on ${app.peerName(principal.home)}`;
	if (principal.kind === "user") return principal.id === me ? "you" : `person${where}`;
	if (principal.owner === null) return `agent${where}`;
	if (principal.owner === me) return "your agent";
	const owner = app.handleOf(principal.owner);
	// A remote owner's handle names the instance already.
	return owner === null ? `agent${where}` : `agent of ${owner.startsWith(USER_PREFIX) ? owner.slice(USER_PREFIX.length) : owner}`;
}

/** Who a direct conversation is with, as parties: the reader left out, their own other instances with them; everyone when that would leave nobody. */
export function counterparts(participants: readonly Principal[], me: string | undefined): Party[] {
	const all = parties(participants);
	const others = all.filter(party => party.instances.every(principal => principal.id !== me));
	return others.length > 0 ? others : all;
}

export function avatarOf(principal: Principal): Node {
	return ui.avatar({ text: principal.kind === "user" ? principal.name : principal.handle, seed: principal.id, size: "sm", title: principal.handle });
}

function entryOf(app: App, id: string): EntryDetail | EntryStub | undefined {
	return app.use(`e|get|${id}||`, () => app.request({ op: "entry.get", id })).data;
}

/** What stands for a message that shares an entry and says nothing itself. */
export function sharedTitle(app: App, id: string): string {
	const entry = entryOf(app, id);
	return entry === undefined ? "Shared an entry" : `Shared: ${entryLabel(entry)}`;
}

/** The entry a message shares, inside the message. A reader outside the entry's scope sees what its stub allows. */
function entryCard(ctx: Native, id: string): Node {
	const app = ctx.app;
	const entry = entryOf(app, id);
	const open = ctx.button("Open the entry", () => app.go({ view: "knowledge", entry: { id, instance: null } }), "quiet");
	if (entry === undefined) return ui.card({ key: "entry", icon: "note", head: "Knowledge entry", meta: id }, open);
	const kind = entry.type === NOTE_TYPE ? (entry.retired ? "note, resolved" : "note, unreviewed") : `${entry.type}${entry.retired ? ", retired" : ""}`;
	let text = entry.summary;
	if (text === null && !entry.restricted) {
		const said = Object.values(entry.data)
			.filter((value): value is string => typeof value === "string" && value.trim() !== "")
			.join(" · ");
		text = said.length > EXCERPT_MAX ? `${said.slice(0, EXCERPT_MAX).trimEnd()}…` : said;
	}
	return ui.card(
		{ key: "entry", icon: "note", head: entryLabel(entry), meta: `${kind} · ${entry.topic}${entry.restricted ? " · outside your scope" : ""}` },
		text === null || text === "" ? null : ui.text({ lines: 4 }, text),
		open,
	);
}

export interface ChainOptions {
	/** The first message the reader had not read when the conversation was opened: the divider goes above it. */
	unreadFrom?: string | null;
	/** The message the keys are on. */
	picked?: string | null;
	/** Removes a message, having asked first. Left out where messages are only read. */
	remove?: (id: string) => void;
}

/**
 * A conversation as messages: split by day and by the read position, the messages one sender
 * wrote in a row under one name, the reader's own on their side. Each carries what it shares and
 * names: the entry as a card, the task and the access request as what opens them.
 */
export function chain(ctx: Native, messages: readonly Message[], options: ChainOptions = {}): Node[] {
	const app = ctx.app;
	const me = app.me?.id;
	const remove = options.remove;
	const nodes: Node[] = [];
	let shownDay = "";
	let previous: Message | undefined;
	for (const message of messages) {
		const on = day(message.created_at);
		let broken = on !== shownDay;
		if (broken) {
			nodes.push(ui.rule({ key: `d-${message.id}`, label: on }));
			shownDay = on;
		}
		if (message.id === options.unreadFrom) {
			nodes.push(ui.rule({ key: "unread", variant: "pin", tone: "accent", label: "New messages" }));
			broken = true;
		}
		const by = message.created_by;
		const mine = by.id === me;
		const continued = !broken && previous !== undefined && previous.created_by.id === by.id && Date.parse(message.created_at) - Date.parse(previous.created_at) < RUN_GAP_MS;
		const { task, request } = message;
		nodes.push(
			ui.message(
				{
					key: `m-${message.id}`,
					variant: "bubble",
					side: mine ? "end" : "start",
					time: clock(message.created_at),
					title: when(message.created_at),
					continued,
					...(mine || continued ? {} : { author: `${by.handle} · ${roleOf(app, by)}`, avatar: avatarOf(by) }),
					...(remove === undefined || message.removed != null ? {} : { actions: [{ act: "remove", icon: "trash", title: REMOVE_TITLE }], onAction: { remove: () => remove(message.id) } }),
					...(message.id === options.picked ? { mark: "pick", status: remove === undefined || message.removed != null ? "Selected" : "Selected: x removes it" } : {}),
				},
				message.removed != null ? ui.text(span(`Removed by ${message.removed.by.handle}`, "muted em")) : message.body === "" ? null : ctx.markdown(message.body, `m-${message.id}`),
				// The other instance removed its copy; this one keeps the text and says so.
				message.removed_elsewhere == null ? null : ui.text(span(`Removed on their instance by ${message.removed_elsewhere.by.handle}`, "muted em")),
				message.entry === null ? null : entryCard(ctx, message.entry),
				task === null ? null : ctx.button("Open the task", () => app.go({ view: "tasks", task }), "quiet"),
				request === null ? null : ctx.button("Open the access request", () => app.go({ view: "config", section: "access", item: request }), "quiet"),
			),
		);
		previous = message;
	}
	return nodes;
}
