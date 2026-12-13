/** Activity: everything committed, newest first, with what happens added at the top as it happens. */
import type { Activity, RequestInput } from "@know/protocol";
import { removedLine, when } from "../../format.ts";
import { type Committed, type Place, View } from "../app.ts";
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
							[seg(`  ${item.message.removed !== null ? removedLine(item.message) : item.message.body === "" && item.message.entry !== null ? "(shared an entry)" : oneLine(item.message.body)}`)],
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

	#refilter(): void {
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
		this.who = { ...noWho(), agent: [place.agent] };
		this.#refilter();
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
							this.who = whoFrom(values);
							this.kinds = KINDS.filter(kind => values.list("kinds").includes(kind));
							this.#refilter();
							return undefined;
						},
					}),
			},
			{
				key: "X",
				label: "clear filters",
				quiet: true,
				run: () => {
					this.who = noWho();
					this.kinds = [];
					this.#refilter();
				},
			},
		];
	}
}
