/**
 * Knowledge: the entries four ways under one set of filters. List, Tree and Wiki are the web
 * UI's; its Graph is "References" here, which says in rows what the drawing says in shapes.
 */
import type { EntryGraph, EntryResult, InstanceAnswer, RequestInput, SearchStatus, TopicCount } from "@know/protocol";
import { count, elapsed } from "../../format.ts";
import { type App, docFor, type Place, View } from "../app.ts";
import type { Choice, Field } from "../forms.ts";
import type { Res } from "../store.ts";
import { entryLabel, entryMarks, narrowed, noWho, scoreText, type Who, weight, whoFields, whoFrom, whoParts, whoRequest } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import type { Line } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st } from "../ui.ts";
import { EntryPane, leaveNote, type Open } from "./entry.ts";

type QueryRequest = Extract<RequestInput, { op: "entry.query" }>;
type SearchRequest = Extract<RequestInput, { op: "entry.search" }>;
/** The filters `entry.query`, `entry.topics` and `entry.graph` share. */
type Narrowing = Omit<Extract<RequestInput, { op: "entry.topics" }>, "op" | "instance">;

const MODES = ["list", "tree", "wiki", "refs"] as const;
type Mode = (typeof MODES)[number];
const MODE_LABELS: Record<Mode, string> = { list: "List", tree: "Tree", wiki: "Wiki", refs: "References" };
/** The similarity floors of a search by meaning: unrelated text still scores around 0.45. */
const CLOSENESS: Record<string, number> = { loose: 0.5, normal: 0.55, strict: 0.65 };
const NOTES = ["exclude", "include", "only"] as const;
const NOTES_LABELS: Record<(typeof NOTES)[number], string> = { exclude: "hidden", include: "shown with entries", only: "only notes" };
const GRAPH_LIMITS = [100, 200, 500];
const TEXT_MAX = 500;
const SEMANTIC_MAX = 1000;

/** `defaults` with each flat field replaced by `kept`'s when that has the default's shape; nested objects are the caller's. */
function overDefaults<T extends object>(defaults: T, kept: Record<string, unknown>): T {
	const out = { ...defaults };
	for (const key of Object.keys(defaults) as (keyof T & string)[]) {
		const base = defaults[key];
		const value = kept[key];
		if (Array.isArray(base)) {
			if (Array.isArray(value) && value.every(item => typeof item === "string")) out[key] = value as T[typeof key];
		} else if (typeof base !== "object" && typeof value === typeof base) out[key] = value as T[typeof key];
	}
	return out;
}

interface Find {
	who: Who;
	meaning: boolean;
	closeness: string;
	topic: string;
	type: string[];
	tags: string[];
	min: string;
	order: "default" | "newest" | "top";
	limit: number;
	retired: boolean;
	notes: (typeof NOTES)[number];
	/** Where the list searches: `here`, `mine` (the person's other instances), `all`, or instances by name. */
	instances: string[];
}

interface TopicRow {
	path: string;
	name: string;
	depth: number;
	/** Entries at or below the topic. */
	total: number;
}

function topicRows(counts: readonly TopicCount[]): TopicRow[] {
	const totals = new Map<string, number>();
	for (const { topic, entries } of counts) {
		const segments = topic.split(".");
		for (let depth = 1; depth <= segments.length; depth++) {
			const path = segments.slice(0, depth).join(".");
			totals.set(path, (totals.get(path) ?? 0) + entries);
		}
	}
	// Segment by segment, so that a topic is followed by the topics below it and by nothing else first.
	const paths = [...totals.keys()].map(path => path.split(".")).sort((a, b) => {
		for (let at = 0; at < Math.min(a.length, b.length); at++) {
			const order = (a[at] ?? "").localeCompare(b[at] ?? "");
			if (order !== 0) return order;
		}
		return a.length - b.length;
	});
	const all = counts.reduce((sum, topic) => sum + topic.entries, 0);
	return [
		{ path: "", name: "All topics", depth: 0, total: all },
		...paths.map(segments => ({ path: segments.join("."), name: segments.at(-1) ?? "", depth: segments.length, total: totals.get(segments.join(".")) ?? 0 })),
	];
}

class TopicsPane extends Pane {
	override min = 24;
	override grow = 1;
	readonly list = new ListBox<TopicRow>(1, row => row.path);
	constructor(readonly view: KnowledgeView) {
		super();
	}

	title(): string {
		return "Topics";
	}

	render(c: Canvas, focused: boolean): void {
		const topics = this.view.topics();
		this.list.set(topicRows(topics.data ?? []));
		this.list.select(this.view.find.topic);
		this.list.render(c, focused, row => [[seg(`${"  ".repeat(Math.max(0, row.depth - 1))}${row.name}`, row.path === this.view.find.topic ? st.bold : st.plain), seg(`  ${row.total}`, st.dim)]], topics.error ?? "Loading…");
	}

	override key(event: KeyEvent): boolean {
		if (event.name === "enter") {
			this.view.focus = 1;
			return true;
		}
		if (!this.list.key(event)) return false;
		this.view.setTopic(this.list.selected?.path ?? "");
		return true;
	}

	override click(_x: number, y: number): void {
		this.list.click(y);
		this.view.setTopic(this.list.selected?.path ?? "");
	}

	override actions(): Action[] {
		return [{ key: "enter", label: "its entries", help: "Go to the entries of the topic and everything below it.", run: () => {} }];
	}
}

class ResultsPane extends Pane {
	override min = 34;
	override grow = 2;
	readonly list = new ListBox<EntryResult>(2, entry => `${entry.id}@${entry.home ?? ""}`);
	constructor(readonly view: KnowledgeView) {
		super();
	}

	title(): string {
		const { find } = this.view;
		return find.topic === "" ? "Entries" : `Entries in ${find.topic}`;
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const result = view.results();
		const header = view.header(result);
		header.forEach((line, y) => c.line(y, line, 0, 1));
		this.list.set(result.entries);
		const open = view.entry.open;
		this.list.render(
			c.sub(0, header.length, c.w, c.h - header.length),
			focused,
			entry => {
				const shown = open !== null && open.id === entry.id && (open.instance ?? null) === entry.home;
				return [
					[seg(shown ? "▸ " : "", st.accent), ...entryMarks(view.app, entry), seg(entryLabel(entry), st.bold)],
					[seg(`  ${entry.similarity === undefined ? "" : `sim ${entry.similarity.toFixed(2)} · `}${entry.type} · ${entry.topic} · ${scoreText(entry)} · ${elapsed(entry.revised_at)} ago`, st.dim)],
				];
			},
			result.blocked ?? result.error ?? (result.loading ? "Loading…" : "No entry matches. f changes the filters, X clears them."),
		);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		// The filters' lines sit above the list.
		const offset = this.view.header(this.view.results()).length;
		if (y >= offset && this.list.click(y - offset)) this.view.openSelected();
	}

	override actions(): Action[] {
		return [{ key: "enter", label: "open", help: "Read the selected entry beside the list.", run: () => this.view.openSelected() }];
	}
}

/** The wiki's page: the index of the open topic, or the entry that was opened from it. */
class WikiPane extends Pane {
	override min = 50;
	override grow = 4;
	readonly #doc = new Doc();
	constructor(readonly view: KnowledgeView) {
		super();
	}

	title(): string {
		const { find, entry } = this.view;
		const crumbs = find.topic === "" ? "Wiki" : `Wiki › ${find.topic.split(".").join(" › ")}`;
		const page = entry.entry;
		return entry.open === null ? crumbs : `${crumbs} › ${page === null ? "…" : entryLabel(page)}`;
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		if (view.entry.open !== null) {
			view.entry.render(c, focused);
			return;
		}
		const result = view.results();
		const rows = topicRows(view.topics().data ?? []);
		const here = view.find.topic;
		const depth = here === "" ? 0 : here.split(".").length;
		const below = rows.filter(row => row.depth === depth + 1 && (here === "" || row.path.startsWith(`${here}.`)));
		this.#doc.set(
			docFor(c.w - 2, doc => {
				doc.text(here === "" ? "All topics" : here, st.bold);
				for (const line of view.header(result)) doc.line(line);
				if (here !== "") doc.link("Up one topic", () => view.setTopic(here.split(".").slice(0, -1).join(".")), "up");
				if (below.length > 0) doc.heading("Topics below");
				for (const row of below) doc.link([seg(row.name, st.link), seg(`  ${count(row.total, "page")}`, st.dim)], () => view.setTopic(row.path), `topic:${row.path}`);
				doc.heading(`Pages (${result.entries.length}${result.entries.length >= view.find.limit ? "+" : ""})`);
				if (result.entries.length === 0) doc.note(result.blocked ?? result.error ?? (result.loading ? "Loading…" : "No page here matches the filters."));
				for (const entry of result.entries) {
					doc.link(
						[...entryMarks(view.app, entry), seg(entryLabel(entry), st.link), seg(`  ${entry.type}${entry.topic === here ? "" : ` · ${entry.topic}`}`, st.dim)],
						() => view.openEntry({ id: entry.id, instance: entry.home, revision: null }),
						`page:${entry.id}`,
					);
				}
			}),
		);
		this.#doc.render(c, focused);
	}

	override key(event: KeyEvent): boolean {
		return this.view.entry.open !== null ? this.view.entry.key(event) : this.#doc.key(event);
	}

	override click(x: number, y: number): void {
		if (this.view.entry.open !== null) this.view.entry.click(x, y);
		else this.#doc.click(y);
	}

	override actions(): Action[] {
		if (this.view.entry.open === null) return [{ key: "enter", label: "follow", help: "Open the topic or page on the line marked ›.", run: () => {} }];
		return [{ key: "backspace", label: "index", help: "Back from the page to the index of its topic.", run: () => this.view.back() }, ...this.view.entry.actions()];
	}
}

interface Node {
	entry: EntryResult;
	/** How many of the shown entries refer to it: the size of its node in the web UI's graph. */
	incoming: number;
	outgoing: number;
}

type NodeRow = Node | { heading: string };

/** How solid a node is drawn in the web UI, as a glyph: the more an entry weighs (upvotes and confidence), the fuller. */
function solidity(entry: EntryResult): string {
	const heavy = weight(entry);
	return heavy >= 1.6 ? "█" : heavy >= 1.3 ? "▓" : heavy >= 1.0 ? "▒" : "░";
}

class NodesPane extends Pane {
	override min = 34;
	override grow = 2;
	readonly list = new ListBox<NodeRow>(1, row => ("heading" in row ? `#${row.heading}` : row.entry.id));
	constructor(readonly view: KnowledgeView) {
		super();
		this.list.heading = row => "heading" in row;
	}

	title(): string {
		return `References, by ${this.view.groupBy}`;
	}

	get selected(): Node | null {
		const row = this.list.selected;
		return row === undefined || "heading" in row ? null : row;
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const graph = view.graph();
		const data = graph.data;
		const rows: NodeRow[] = [];
		if (data !== undefined) {
			const nodes = data.nodes.map((entry): Node => ({ entry, incoming: data.edges.filter(edge => edge.to === entry.id).length, outgoing: data.edges.filter(edge => edge.from === entry.id).length }));
			const groupOf = (node: Node): string => (view.groupBy === "type" ? node.entry.type : (node.entry.topic.split(".")[0] ?? ""));
			for (const group of [...new Set(nodes.map(groupOf))].sort()) {
				const members = nodes.filter(node => groupOf(node) === group).sort((a, b) => b.incoming - a.incoming || weight(b.entry) - weight(a.entry));
				rows.push({ heading: `${group} (${members.length})` }, ...members);
			}
		}
		this.list.set(rows);
		const header: Line[] = [
			[
				seg(data === undefined ? (graph.error ?? "Loading…") : `${count(data.nodes.length, "newest matching entry", "newest matching entries")}, ${count(data.edges.length, "reference")} between them`, graph.error === null ? st.plain : st.bad),
				seg(data?.truncated === true ? `; more match than ${view.graphLimit} (+ shows more)` : "", st.warn),
			],
			[seg("←n referred to by n · →n refers to n · ░▒▓█ weight", st.dim)],
		];
		header.forEach((line, y) => c.line(y, line, 0, 1));
		this.list.render(
			c.sub(0, header.length, c.w, c.h - header.length),
			focused,
			row =>
				"heading" in row
					? [[seg(row.heading, st.accent | st.bold)]]
					: [[seg(`←${String(row.incoming).padEnd(3)}→${String(row.outgoing).padEnd(3)}`, row.incoming > 0 ? st.plain : st.dim), seg(`${solidity(row.entry)} `), ...entryMarks(view.app, row.entry), seg(entryLabel(row.entry))]],
			graph.loading ? "Loading…" : "No entry matches the filters.",
		);
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		if (y >= 2 && this.list.click(y - 2)) this.view.openSelected();
	}

	override actions(): Action[] {
		const view = this.view;
		return [
			{ key: "enter", label: "open", help: "Read the selected entry.", run: () => view.openSelected() },
			{ key: "c", label: "group by", help: "Gather the entries by type or by topic, as the graph colours them.", run: () => (view.groupBy = view.groupBy === "type" ? "topic" : "type") },
			{
				key: "+",
				label: "more",
				help: "Show the newest 100, 200 or 500 matching entries.",
				run: () => (view.graphLimit = GRAPH_LIMITS[(GRAPH_LIMITS.indexOf(view.graphLimit) + 1) % GRAPH_LIMITS.length] ?? 100),
			},
		];
	}
}

/** What the graph draws around one node: the references it makes and those made to it, among the shown entries. */
class AroundPane extends Pane {
	override min = 34;
	override grow = 2;
	readonly #doc = new Doc();
	constructor(readonly view: KnowledgeView) {
		super();
	}

	title(): string {
		return "Its references";
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const node = view.nodes.selected;
		const graph: EntryGraph | undefined = view.graph().data;
		this.#doc.set(
			docFor(c.w - 2, doc => {
				if (node === null || graph === undefined) {
					doc.note("Select an entry on the left to see what it refers to and what refers to it.");
					return;
				}
				const { entry } = node;
				const byId = new Map(graph.nodes.map(one => [one.id, one]));
				doc.line([...entryMarks(view.app, entry), seg(entryLabel(entry), st.bold)]);
				doc.text(`${entry.type} · ${entry.topic} · ${scoreText(entry)} · weight ${weight(entry).toFixed(2)}`, st.dim);
				const side = (title: string, ids: readonly { id: string; via: string }[], none: string): void => {
					doc.heading(`${title} (${ids.length})`);
					if (ids.length === 0) doc.note(none);
					for (const { id, via } of ids) {
						const other = byId.get(id);
						if (other === undefined) continue;
						doc.link([seg(`${via}: `, st.dim), ...entryMarks(view.app, other), seg(entryLabel(other), st.link), seg(`  ${other.type}`, st.dim)], () => view.nodes.list.select(id), `${title}:${via}:${id}`);
					}
				};
				side("Refers to", graph.edges.filter(edge => edge.from === entry.id).map(edge => ({ id: edge.to, via: edge.via })), "It refers to none of the shown entries.");
				side("Referred to by", graph.edges.filter(edge => edge.to === entry.id).map(edge => ({ id: edge.from, via: edge.via })), "None of the shown entries refers to it.");
				doc.blank().link("Open the entry", () => view.openEntry({ id: entry.id, instance: null, revision: null }), "open");
				doc.note("Enter on a reference moves to that entry in the list: that is how the graph is walked.");
			}),
		);
		this.#doc.render(c, focused);
	}

	override key(event: KeyEvent): boolean {
		return this.#doc.key(event);
	}

	override click(_x: number, y: number): void {
		this.#doc.click(y);
	}

	override actions(): Action[] {
		return [{ key: "enter", label: "follow", help: "Move to the entry a reference names, or open the entry.", run: () => {} }];
	}
}

/** What the list shows and what is said above it. */
interface Results {
	entries: EntryResult[];
	/** What each linked instance asked did; empty when only this one was asked. */
	instances: InstanceAnswer[];
	error: string | null;
	loading: boolean;
	/** Why nothing was asked: a search by meaning that cannot be made. */
	blocked: string | null;
}

export class KnowledgeView extends View {
	find: Find = { who: noWho(), meaning: false, closeness: "normal", topic: "", type: [], tags: [], min: "", order: "default", limit: 50, retired: false, notes: "exclude", instances: ["here", "mine"] };
	mode: Mode = "list";
	groupBy: "type" | "topic" = "type";
	graphLimit = 100;
	readonly entry: EntryPane;
	readonly nodes = new NodesPane(this);
	readonly #topics = new TopicsPane(this);
	readonly #results = new ResultsPane(this);
	readonly #wiki = new WikiPane(this);
	readonly #around = new AroundPane(this);

	constructor(app: App) {
		super(app);
		this.entry = new EntryPane(app, open => this.openEntry(open));
	}

	/**
	 * The filters and the way they are shown are what a person sets up and does not want to set up
	 * again after every quit. The entry that was open is not kept: it may be retired or out of
	 * scope by the next run, and opening it would be a request before anything is on screen. The
	 * search text is not kept either: it is what was looked for once, not a setting, and it would
	 * sit in a file.
	 */
	override remember(): unknown {
		return { find: { ...this.find, who: { ...this.find.who, q: "" } }, mode: this.mode, groupBy: this.groupBy, graphLimit: this.graphLimit };
	}

	override restore(state: unknown): void {
		if (typeof state !== "object" || state === null) return;
		const kept = state as { find?: unknown; mode?: Mode; groupBy?: "type" | "topic"; graphLimit?: number };
		// Field by field, over the defaults: a file from an older build is missing whatever has
		// been added since, and a hand-edited one may hold anything. A value is taken only when it
		// has the shape of the default it replaces, since the rest of the view reads these unchecked.
		if (typeof kept.find === "object" && kept.find !== null) {
			const found = kept.find as Record<string, unknown>;
			const who = typeof found.who === "object" && found.who !== null ? (found.who as Record<string, unknown>) : {};
			const find = { ...overDefaults(this.find, found), who: overDefaults(this.find.who, who) };
			this.find = { ...find, notes: NOTES.includes(find.notes) ? find.notes : this.find.notes };
		}
		if (kept.mode !== undefined && MODES.includes(kept.mode)) this.mode = kept.mode;
		if (kept.groupBy === "type" || kept.groupBy === "topic") this.groupBy = kept.groupBy;
		if (typeof kept.graphLimit === "number" && GRAPH_LIMITS.includes(kept.graphLimit)) this.graphLimit = kept.graphLimit;
	}

	panes(): Pane[] {
		const reading = this.entry.open === null ? [] : [this.entry];
		switch (this.mode) {
			case "list":
				return [this.#results, ...reading];
			case "tree":
				return [this.#topics, this.#results, ...reading];
			case "wiki":
				return [this.#topics, this.#wiki];
			case "refs":
				return [this.nodes, this.#around, ...reading];
		}
	}

	setTopic(topic: string): void {
		this.find.topic = topic;
		if (this.mode === "wiki") this.entry.show(null);
	}

	openEntry(open: Open): void {
		this.entry.show(open);
		this.focus = this.mode === "wiki" ? 1 : this.panes().indexOf(this.entry);
		this.app.redraw();
	}

	openSelected(): void {
		const entry = this.mode === "refs" ? this.nodes.selected?.entry : this.#results.list.selected;
		if (entry !== undefined) this.openEntry({ id: entry.id, instance: entry.home, revision: null });
	}

	override back(): boolean {
		if (this.entry.open === null) return false;
		this.entry.show(null);
		this.focus = Math.max(0, this.panes().length - 1);
		return true;
	}

	override go(place: Place): void {
		if (place.view !== "knowledge") return;
		if (place.notes !== undefined) this.find.notes = place.notes;
		if (place.entry !== undefined) this.openEntry({ ...place.entry, revision: null });
	}

	/** `topic: false` leaves the topic out: what a topic tree is counted from. */
	#narrowing(topic: boolean): Narrowing {
		const find = this.find;
		const req: Narrowing = whoRequest(find.who);
		const text = find.who.q.trim();
		const min = find.min.trim() === "" ? Number.NaN : Number(find.min);
		// Without `scopes` a person's request looks everywhere.
		if (find.who.scope.length > 0) req.scopes = find.who.scope;
		// Closeness in meaning is worked out by `entry.query` alone: counts and the graph cannot narrow by it.
		if (text !== "" && !find.meaning) req.text = text.slice(0, TEXT_MAX);
		if (topic && find.topic !== "") req.topic = find.topic;
		if (find.type.length > 0) req.type = find.type;
		if (find.tags.length > 0) req.tags = find.tags;
		if (min >= 0 && min <= 1) req.min_confidence = min;
		if (find.retired) req.include_retired = true;
		if (find.notes !== "exclude") req.notes = find.notes;
		return req;
	}

	/** What a search by meaning looks for, or null when the filters ask for none. */
	#semantic(): string | null {
		const text = this.find.who.q.trim();
		return this.find.meaning && text !== "" ? text.slice(0, SEMANTIC_MAX) : null;
	}

	searchStatus(): SearchStatus | undefined {
		// While it is not ready or entries wait to be indexed, it is asked for again.
		const known = this.app.store.peek<SearchStatus>("e|status");
		return this.app.use("e|status", () => this.app.request({ op: "search.status" }), known === undefined || !known.available || known.pending > 0 ? 3000 : 0).data;
	}

	/** Where the list searches besides this instance, or null when it stays here. Only the list can be put together from several instances. */
	#where(): { local: boolean; instances: "mine" | "all" | string[] } | null {
		if (this.mode !== "list") return null;
		const linked = this.app.peers().filter(peer => peer.status === "accepted");
		if (linked.length === 0) return null;
		const chosen = this.find.instances;
		const local = chosen.includes("here");
		if (chosen.includes("all")) return { local, instances: "all" };
		const named = chosen.filter(where => where !== "here" && where !== "mine");
		const mine = chosen.includes("mine");
		if (named.length === 0) return mine && (!local || linked.some(peer => peer.tier === "mine")) ? { local, instances: "mine" } : null;
		// A list replaces "mine" in the request, so the person's own instances are named with the rest.
		const own = mine ? linked.filter(peer => peer.tier === "mine").map(peer => peer.name) : [];
		return { local, instances: [...new Set([...own, ...named])] };
	}

	results(): Results {
		const app = this.app;
		const find = this.find;
		const semantic = this.#semantic();
		if (find.meaning) {
			const status = this.searchStatus();
			// A search by meaning that cannot be made shows nothing rather than everything.
			if (semantic === null) return { entries: [], instances: [], error: null, loading: false, blocked: "Searching by meaning needs a text to go by: / sets it." };
			if (status !== undefined && !status.available) {
				return { entries: [], instances: [], error: null, loading: false, blocked: `Search by meaning is unavailable${status.problem === null ? "" : ` (${status.problem})`}, so nothing is shown. m searches for the words instead.` };
			}
		}
		const ranking: Pick<QueryRequest, "semantic" | "min_similarity" | "order"> = {};
		if (semantic !== null) {
			ranking.semantic = semantic;
			// Without a floor every entry comes back, merely reordered.
			ranking.min_similarity = CLOSENESS[find.closeness] ?? 0.55;
		} else if (find.order !== "default") ranking.order = find.order;
		const where = this.#where();
		if (where === null) {
			const req: QueryRequest = { op: "entry.query", ...this.#narrowing(true), ...ranking, limit: find.limit };
			const list = app.use(`e|query|${JSON.stringify(req)}`, () => app.request(req));
			return { entries: list.data ?? [], instances: [], error: list.error, loading: list.loading, blocked: null };
		}
		const req: SearchRequest = { op: "entry.search", ...this.#narrowing(true), ...ranking, limit: find.limit, ...where };
		const found = app.use(`e|search|${JSON.stringify(req)}`, () => app.request(req));
		return { entries: found.data?.entries ?? [], instances: found.data?.instances ?? [], error: found.error, loading: found.loading, blocked: null };
	}

	topics(): Res<TopicCount[]> {
		const req = { op: "entry.topics" as const, ...this.#narrowing(false) };
		return this.app.use(`e|topics|${JSON.stringify(req)}`, () => this.app.request(req));
	}

	graph(): Res<EntryGraph> {
		const req = { op: "entry.graph" as const, ...this.#narrowing(true), limit: this.graphLimit };
		return this.app.use(`e|graph|${JSON.stringify(req)}`, () => this.app.request(req));
	}

	/** The lines above a result list: what the search could and could not see. */
	header(result: Results): Line[] {
		const app = this.app;
		const find = this.find;
		const lines: Line[] = [];
		const order = find.meaning ? "closest in meaning first" : find.order === "top" ? "highest weight first" : find.order === "newest" || find.who.q.trim() === "" ? "newest first" : "best match first";
		const found = find.notes === "only" ? count(result.entries.length, "note") : count(result.entries.length, "entry", "entries");
		lines.push([seg(`${found}${result.entries.length >= find.limit ? "+" : ""}, ${order}${find.retired ? ", retired too" : ""}${result.loading ? " …" : ""}`, st.dim)]);
		if (find.meaning && result.blocked === null) {
			const status = this.searchStatus();
			const covers = status === undefined ? "" : ` · ${count(status.embedded, "entry", "entries")} indexed${status.pending > 0 ? `, ${status.pending} still being indexed and not findable yet` : ""}`;
			lines.push([seg(`By meaning, ${find.closeness} (similarity ≥ ${(CLOSENESS[find.closeness] ?? 0.55).toFixed(2)})${covers}`, st.accent)]);
		}
		if (find.notes === "exclude" && result.blocked === null) {
			const semantic = this.#semantic();
			const req = { op: "note.matching" as const, ...this.#narrowing(true), ...(semantic === null ? {} : { semantic, min_similarity: CLOSENESS[find.closeness] ?? 0.55 }) };
			const hidden = app.use(`e|matching|${JSON.stringify(req)}`, () => app.request(req)).data?.count ?? 0;
			if (hidden > 0) lines.push([seg(`${count(hidden, "note")} not shown also ${hidden === 1 ? "matches" : "match"}`, st.warn), seg(" · n shows them", st.dim)]);
		}
		if (this.mode !== "list" && app.peers().some(peer => peer.status === "accepted")) lines.push([seg("This instance only: a list is the one thing several instances can put together.", st.dim)]);
		for (const answer of result.instances) {
			const did = answer.status === "answered" ? count(answer.entries, "entry", "entries") : answer.status === "refused" ? `refused${answer.error === null ? "" : `: ${answer.error}`}` : answer.status === "skipped" ? "skipped: it could not be reached a moment ago" : answer.status === "timeout" ? "did not answer in time" : "could not be reached";
			lines.push([seg(`${answer.name}: `, st.accent), seg(did, answer.status === "answered" ? st.plain : st.warn)]);
		}
		if (result.error !== null && result.entries.length > 0) lines.push([seg(result.error, st.bad)]);
		return lines;
	}

	override status(): Line | null {
		const find = this.find;
		const parts = whoParts(this.app, find.who);
		if (find.topic !== "" && (this.mode === "list" || this.mode === "refs")) parts.push(`topic ${find.topic}`);
		if (find.type.length > 0) parts.push(`type ${find.type.join(", ")}`);
		if (find.tags.length > 0) parts.push(`tags ${find.tags.map(tag => `#${tag}`).join(" ")}`);
		if (find.min.trim() !== "") parts.push(`confidence ≥ ${find.min.trim()}`);
		if (find.notes !== "exclude") parts.push(`notes ${NOTES_LABELS[find.notes]}`);
		if (find.retired) parts.push("retired too");
		if (find.meaning) parts.push("by meaning");
		const pending = this.app.notes.pending;
		return narrowed(parts) ?? (pending > 0 ? [seg(`${count(pending, "note")} ${pending === 1 ? "waits" : "wait"} for review`, st.warn), seg(" · n shows notes", st.dim)] : null);
	}

	#filters(): void {
		const app = this.app;
		const find = this.find;
		const linked = app.peers().filter(peer => peer.status === "accepted");
		const where: Choice[] = [
			{ value: "here", label: "This instance" },
			{ value: "mine", label: "My other instances", hint: "those linked as your own" },
			{ value: "all", label: "Every linked instance", hint: "each answers as far as it lets you read" },
			...linked.map(peer => ({ value: peer.name, label: peer.name, hint: peer.tier === "mine" ? "yours" : "a peer", group: "One instance" })),
		];
		const fields: Field[] = [
			...whoFields(app, find.who),
			{ kind: "toggle", id: "meaning", label: "By meaning", value: find.meaning, hint: "Search for entries close in meaning to the search text instead of matching its words." },
			{ kind: "choice", id: "closeness", label: "Closeness", value: find.closeness, options: Object.entries(CLOSENESS).map(([value, floor]) => ({ value, label: `${value} (${floor.toFixed(2)})` })), when: values => values.on("meaning") },
			{ kind: "text", id: "topic", label: "Topic", value: find.topic, hint: "A topic and everything below it, e.g. api.auth." },
			{ kind: "multi", id: "type", label: "Type", value: find.type, options: () => app.types().map(type => ({ value: type.name, hint: type.description })), hint: "Any of the ticked types." },
			{ kind: "multi", id: "tags", label: "Tags", value: find.tags, options: () => (app.use("e|tags", () => app.request({ op: "entry.tags" })).data ?? []).map(tag => ({ value: tag.tag, hint: count(tag.entries, "entry", "entries") })), hint: "All of the ticked tags." },
			{ kind: "text", id: "min", label: "Min. confidence", value: find.min, placeholder: "0 to 1" },
			{ kind: "choice", id: "order", label: "Order", value: find.order, options: [{ value: "default", label: "best match, else newest" }, { value: "newest", label: "newest first" }, { value: "top", label: "highest weight first" }] },
			{ kind: "choice", id: "limit", label: "Result size", value: String(find.limit), options: [{ value: "20" }, { value: "50" }, { value: "100" }] },
			{ kind: "toggle", id: "retired", label: "Retired too", value: find.retired },
			{ kind: "choice", id: "notes", label: "Notes", value: find.notes, options: NOTES.map(value => ({ value, label: NOTES_LABELS[value] })), hint: "Notes are unreviewed free text; searches leave them out unless asked." },
		];
		if (linked.length > 0) fields.push({ kind: "multi", id: "instances", label: "Instances", value: find.instances, options: where, hint: "Where the list searches. Tree, Wiki and References show this instance only." });
		app.form({
			title: "Filters: Knowledge",
			fields,
			submit: "Apply",
			check: values => {
				const min = values.text("min");
				return min !== "" && !(Number(min) >= 0 && Number(min) <= 1) ? "Min. confidence is a number from 0 to 1, or empty." : null;
			},
			run: async values => {
				const order = values.text("order");
				const notes = values.text("notes");
				this.find = {
					who: whoFrom(values),
					meaning: values.on("meaning"),
					closeness: values.text("closeness") || "normal",
					topic: values.text("topic"),
					type: values.list("type"),
					tags: values.list("tags"),
					min: values.text("min"),
					order: order === "newest" || order === "top" ? order : "default",
					limit: Number(values.text("limit")) || 50,
					retired: values.on("retired"),
					notes: notes === "include" || notes === "only" ? notes : "exclude",
					instances: linked.length > 0 ? values.list("instances") : find.instances,
				};
				return undefined;
			},
		});
	}

	override actions(): Action[] {
		const app = this.app;
		const find = this.find;
		return [
			{
				key: "/",
				label: "search",
				help: "Set the search text: words to match, or with m what to be close to in meaning.",
				run: () =>
					app.form({
						title: find.meaning ? "Search by meaning" : "Search",
						fields: [{ kind: "text", id: "q", label: "Search", value: find.who.q, hint: "Empty: no narrowing by text." }],
						submit: "Search",
						run: async values => {
							find.who.q = values.text("q");
							return undefined;
						},
					}),
			},
			{ key: "f", label: "filters", help: "Every filter: scope, user, agent, project, type, tags, topic, confidence, order, size, retired, notes, instances.", run: () => this.#filters() },
			{ key: "m", label: find.meaning ? "by words" : "by meaning", help: "Switch between matching the words of the search text and searching by meaning.", run: () => (find.meaning = !find.meaning) },
			{ key: "n", label: "notes", help: `Notes: hidden, shown with entries, or only notes. Now: ${NOTES_LABELS[find.notes]}.`, run: () => (find.notes = NOTES[(NOTES.indexOf(find.notes) + 1) % NOTES.length] ?? "exclude") },
			{
				key: "v",
				label: "view",
				help: "Show the knowledge base as a List, a topic Tree, a Wiki to read, or its References (the graph).",
				run: () =>
					app.pick({
						title: "Show the knowledge base as",
						multi: false,
						chosen: [this.mode],
						source: {
							options: [
								{ value: "list", label: "List", hint: "the matching entries, and the selected one beside them" },
								{ value: "tree", label: "Tree", hint: "the topic tree, the entries of a topic, the entry" },
								{ value: "wiki", label: "Wiki", hint: "reading: a topic is an index, an entry a page" },
								{ value: "refs", label: "References", hint: "the graph: which entries refer to which" },
							],
						},
						done: ([mode]) => {
							this.mode = MODES.find(candidate => candidate === mode) ?? "list";
							this.focus = 0;
							if (this.mode === "wiki") this.entry.show(null);
						},
					}),
			},
			{ key: "N", label: "leave a note", help: "Leave a note about nothing in particular.", run: () => leaveNote(app, null) },
			{
				key: "X",
				label: "clear filters",
				quiet: true,
				run: () => {
					this.find = { ...this.find, who: noWho(), topic: "", type: [], tags: [], min: "", retired: false, notes: "exclude", meaning: false };
				},
			},
		];
	}
}
