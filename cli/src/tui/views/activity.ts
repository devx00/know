/** Activity: everything committed, newest first, with what happens added at the top as it happens. */
import type { Activity, ChannelSummary, RequestInput } from "@know/protocol";
import { type Node, span, ui } from "@stencil-hq/tern";
import { partyNames, removedLine, when } from "../../format.ts";
import { appliedCount, narrowedBy, Search, whoButtons } from "../../tern/tasks.ts";
import type { Native } from "../../tern/ui.ts";
import { type App, type Committed, type Place, View } from "../app.ts";
import { Feed } from "../feed.ts";
import { entryLabel, entryMarks, narrowed, noWho, type Who, whoFields, whoFrom, whoParts, whoRequest } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, oneLine } from "../term/text.ts";
import { type Action, ListBox, Pane, seg, st } from "../ui.ts";

type ActivityRequest = Extract<RequestInput, { op: "activity.list" }>;
type Kind = Activity["kind"];

const PAGE = 50;
const KINDS = ["entry", "message", "task"] as const satisfies readonly Kind[];
const KIND_LABELS: Record<Kind, string> = { entry: "Entries", message: "Messages", task: "Tasks" };
/** How long live items that only the daemon can place are collected before it is asked: one question for a burst. */
const ASK_WAIT_MS = 400;

function keyOf(item: Activity): string {
	switch (item.kind) {
		case "entry":
			return `entry:${item.entry.id}:${item.entry.revision}`;
		case "message":
			return `message:${item.message.id}`;
		// A task is listed once, by its latest change.
		case "task":
			return `task:${item.task.id}`;
	}
}

function itemOf(push: Committed): Activity {
	switch (push.kind) {
		case "entry":
			return { kind: "entry", at: push.entry.revised_at, entry: push.entry };
		case "message":
			return { kind: "message", at: push.message.created_at, message: push.message };
		case "task":
			return { kind: "task", at: push.task.updated_at, task: push.task };
	}
}

/**
 * A row of the native stream, worded as the web UI words it: who did what and where on the first
 * line, what it is called on the second. `channels` tell a direct channel's message from a topic channel's.
 */
function nativeRow(app: App, item: Activity, channels: readonly ChannelSummary[] | undefined): Line[] {
	const at = seg(`  ${when(item.at)}`, st.dim);
	switch (item.kind) {
		case "entry": {
			const { entry } = item;
			const deed = entry.retired ? "retired an entry" : entry.revision === 1 ? "recorded an entry" : `made revision ${entry.revision} of an entry`;
			return [
				[seg(entry.revised_by.handle, st.who), seg(` ${deed} · ${entry.topic} · ${entry.type}`, st.dim), at],
				[...entryMarks(app, entry), seg(entryLabel(entry), st.bold)],
			];
		}
		case "message": {
			const { message } = item;
			const channel = channels?.find(candidate => candidate.name === message.channel);
			const place = channel?.kind === "direct" ? `to ${partyNames(channel.participants, message.created_by.id).join(", ")}` : `in #${message.channel}`;
			const about = message.request !== null ? " about an access request" : message.task !== null ? " about a task" : message.entry !== null ? " sharing an entry" : "";
			return [
				[seg(message.created_by.handle, st.who), seg(` ${place}${about}`, st.dim), at],
				[seg(message.removed != null ? removedLine(message) : message.body === "" && message.entry !== null ? "(shared an entry)" : oneLine(message.body))],
			];
		}
		case "task": {
			const { task } = item;
			return [
				[seg(`task ${task.status}`, st.accent), seg(` · ${task.assignee === null ? "unassigned" : `assigned to ${task.assignee.handle}`} · created by ${task.created_by.handle}`, st.dim), at],
				[seg(task.title, st.bold)],
			];
		}
	}
}

class StreamPane extends Pane {
	override min = 60;
	readonly list = new ListBox<Activity>(2, keyOf);
	constructor(readonly view: ActivityView) {
		super();
	}

	title(): string {
		const feed = this.view.feed;
		return `Activity: ${feed.items.length}${feed.more ? "+" : ""} items, newest first${feed.loading ? " …" : ""}`;
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const feed = view.feed;
		this.list.set(feed.items);
		const foot = feed.more ? 1 : 0;
		this.list.render(
			c.sub(0, 0, c.w, c.h - foot),
			focused,
			(item): Line[] => {
				const at = seg(`${when(item.at)}  `, st.dim);
				switch (item.kind) {
					case "entry":
						return [
							[at, seg("entry    ", st.accent), ...entryMarks(view.app, item.entry), seg(entryLabel(item.entry), st.bold)],
							[seg(`  ${item.entry.revision === 1 ? "recorded" : item.entry.retired ? "retired" : `revised (r${item.entry.revision})`} by `, st.dim), seg(item.entry.revised_by.handle, st.who), seg(` · ${item.entry.type} · ${item.entry.topic}`, st.dim)],
						];
					case "message":
						return [
							[at, seg("message  ", st.accent), seg(item.message.created_by.handle, st.who), seg(` in ${item.message.channel}`, st.dim)],
							[seg(`  ${item.message.removed != null ? removedLine(item.message) : item.message.body === "" && item.message.entry !== null ? "(shared an entry)" : oneLine(item.message.body)}`)],
						];
					case "task":
						return [
							[at, seg("task     ", st.accent), seg(item.task.title, st.bold)],
							[seg(`  ${item.task.status} · ${item.task.assignee === null ? "unassigned" : `assigned to ${item.task.assignee.handle}`} · created by ${item.task.created_by.handle}`, st.dim)],
						];
				}
			},
			feed.error ?? (feed.loaded ? "Nothing matches. f changes the filters, X clears them." : "Loading…"),
		);
		if (foot === 1) c.line(c.h - 1, [seg(feed.loading ? "Loading older activity…" : "↓ older activity: keep going down, or o", st.dim)], 0, 1);
		if (feed.error !== null && feed.items.length > 0) c.line(c.h - 1, [seg(feed.error, st.bad)], 0, 1);
	}

	override key(event: KeyEvent): boolean {
		const end = this.list.atEnd;
		if (!this.list.key(event)) return false;
		// Going down from the last item asks for the page before it.
		if (end && this.list.atEnd) this.view.feed.older();
		return true;
	}

	override click(_x: number, y: number): void {
		if (this.list.click(y)) this.open();
	}

	open(): void {
		const app = this.view.app;
		const item = this.list.selected;
		if (item === undefined) return;
		if (item.kind === "entry") app.go({ view: "knowledge", entry: { id: item.entry.id, instance: item.entry.home } });
		else if (item.kind === "message") app.go({ view: "channels", channel: item.message.channel, seq: item.message.seq });
		else app.go({ view: "tasks", task: item.task.id });
	}

	override actions(): Action[] {
		return [
			{ key: "enter", label: "open", help: "Open the entry, the conversation at the message, or the task.", run: () => this.open() },
			{ key: "o", label: "older", help: "Load the page of activity before the oldest shown.", run: () => this.view.feed.older() },
		];
	}
}

export class ActivityView extends View {
	who: Who = noWho();
	kinds: Kind[] = [];
	feed = this.#makeFeed();
	readonly #stream = new StreamPane(this);
	#ask: Timer | undefined;
	readonly #search = new Search(
		"activity-search",
		"Search titles, messages and tasks",
		() => this.who.q,
		text => {
			// Spaces around what is typed are kept while it is typed, and ask nothing new.
			if (text.trim() === this.who.q.trim()) this.who = { ...this.who, q: text };
			else this.#narrow({ ...this.who, q: text }, this.kinds);
		},
	);

	panes(): Pane[] {
		// Asked for here, so that the stream starts with the view and not with its constructor's place in the program.
		if (!this.feed.loaded && !this.feed.loading && this.feed.error === null) this.feed.refresh();
		return [this.#stream];
	}

	#makeFeed(): Feed<Activity> {
		const app = this.app;
		const filter: Omit<ActivityRequest, "op" | "before" | "limit"> = whoRequest(this.who);
		if (this.kinds.length > 0 && this.kinds.length < KINDS.length) filter.kinds = this.kinds;
		if (this.who.scope.length > 0) filter.scope = this.who.scope;
		if (this.who.q.trim() !== "") filter.text = this.who.q.trim();
		return new Feed<Activity>({
			page: PAGE,
			key: keyOf,
			order: (a, b) => Date.parse(b.at) - Date.parse(a.at),
			oldestFirst: false,
			fetch: before => app.request({ op: "activity.list", ...filter, limit: PAGE, ...(before === null ? {} : { before: before.at }) }),
			changed: () => app.redraw(),
		});
	}

	/** Takes new filters: another stream, asked for from its newest page. */
	#narrow(who: Who, kinds: Kind[]): void {
		this.who = who;
		this.kinds = kinds;
		this.feed = this.#makeFeed();
		this.feed.refresh();
	}

	override live(push: Committed): void {
		if (this.kinds.length > 0 && !this.kinds.includes(push.kind)) return;
		const narrowedBy = this.who;
		if (narrowedBy.q.trim() === "" && narrowedBy.scope.length === 0 && narrowedBy.owner.length === 0 && narrowedBy.agent.length === 0 && narrowedBy.project.length === 0) {
			this.feed.add(itemOf(push));
			return;
		}
		// Whether it passes the filters is the daemon's call: the latest page is asked for again.
		clearTimeout(this.#ask);
		this.#ask = setTimeout(() => this.feed.refresh(), ASK_WAIT_MS);
	}

	override fresh(): void {
		this.feed.refresh();
	}

	override go(place: Place): void {
		if (place.view !== "activity" || place.agent === undefined) return;
		this.#search.drop();
		this.#narrow({ ...noWho(), agent: [place.agent] }, this.kinds);
	}

	override status(): Line | null {
		const parts = whoParts(this.app, this.who);
		if (this.kinds.length > 0 && this.kinds.length < KINDS.length) parts.push(`kinds ${this.kinds.join(", ")}`);
		return narrowed(parts) ?? [seg("Live: what is recorded, posted or changed appears at the top as it happens.", st.dim)];
	}

	override actions(): Action[] {
		const app = this.app;
		return [
			{
				key: "f",
				label: "filters",
				help: "Filter by scope, user, agent, project and text, and choose which kinds to show: entries, messages, tasks.",
				run: () =>
					app.form({
						title: "Filters: Activity",
						fields: [
							...whoFields(app, this.who),
							{ kind: "multi", id: "kinds", label: "Kinds", value: this.kinds, options: [{ value: "entry", label: "entries" }, { value: "message", label: "messages" }, { value: "task", label: "tasks" }], hint: "None ticked: all of them. A scope filter leaves direct messages out." },
						],
						submit: "Apply",
						run: async values => {
							this.#search.drop();
							this.#narrow(whoFrom(values), KINDS.filter(kind => values.list("kinds").includes(kind)));
							return undefined;
						},
					}),
			},
			{
				key: "X",
				label: "clear filters",
				quiet: true,
				run: () => this.#clear(),
			},
		];
	}

	#clear(): void {
		this.#search.drop();
		this.#narrow(noWho(), []);
	}

	/** The stream as the web UI has it: the search and the filters over it, a row per thing committed, and the way to what came before. */
	native(ctx: Native): Node {
		const app = this.app;
		const feed = this.feed;
		// Asked for here, as `panes` does: the stream starts with the view.
		if (!feed.loaded && !feed.loading && feed.error === null) feed.refresh();
		const stream = this.#stream;
		stream.list.set(feed.items);
		const some = this.kinds.length > 0 && this.kinds.length < KINDS.length;
		const applied = appliedCount(this.who) + (some ? 1 : 0);
		const channels = app.channels().data;
		return ui.col(
			{ gap: "md" },
			ui.row(
				{ key: "bar", gap: "sm", align: "center", wrap: true },
				ui.col({ grow: 1, min: { w: "24ch" } }, this.#search.node(ctx)),
				ui.buttons(
					{ size: "sm", label: "Which of entries, messages and tasks are listed", title: "Which of entries, messages and tasks are listed; none pressed is everything" },
					KINDS.map(kind =>
						ui.button(
							{
								key: kind,
								on: this.kinds.includes(kind),
								onClick: () => {
									// In the order the view lists them, whatever order they were pressed in.
									this.#narrow(this.who, KINDS.filter(other => (other === kind) !== this.kinds.includes(other)));
									ctx.blur();
								},
							},
							KIND_LABELS[kind],
						),
					),
				),
				whoButtons(
					ctx,
					() => this.who,
					next => this.#narrow(next, this.kinds),
				),
			),
			narrowedBy(ctx, this.who, some ? [`kinds ${this.kinds.join(", ")}`] : [], applied, () => this.#clear()),
			ui.text(
				{ key: "about", measure: "prose" },
				span(
					"New entries and revisions, messages in topic and direct channels, and tasks by their latest change, newest first. What is committed while this is open appears at the top. User, agent and project narrow by who revised the entry, posted the message, or created or is assigned the task; a scope leaves out direct channels, which have none.",
					"muted",
				),
			),
			ui.text({ key: "count" }, span(`${feed.items.length}${feed.more ? "+" : ""} items, newest first${feed.loading ? " · loading…" : ""}`, "muted")),
			feed.error === null ? null : ui.text({ key: "error" }, span(feed.error, "error")),
			ctx.list(
				stream.list,
				item => nativeRow(app, item, channels),
				feed.loaded ? "Nothing matches these filters." : feed.error === null ? "Loading…" : "The stream could not be read.",
				() => stream.open(),
			),
			feed.more
				? ui.button(
						{
							key: "older",
							busy: feed.loading,
							title: "Load the page of activity before the oldest shown (o)",
							onClick: () => {
								feed.older();
								ctx.blur();
							},
						},
						"Load older",
					)
				: null,
		);
	}
}
