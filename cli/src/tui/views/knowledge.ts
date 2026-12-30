/**
 * Knowledge: the entries four ways under one set of filters. List, Tree and Wiki are the web
 * UI's; its Graph is "References" here, which says in rows what the drawing says in shapes.
 */
import type { EntryGraph, EntryResult, InstanceAnswer, PeerInfo, RequestInput, SearchStatus, TopicCount } from "@know/protocol";
import { node as build, type Children, type Node, span, ui } from "@stencil-hq/tern";
import { count, elapsed } from "../../format.ts";
import { deselectGraph, graph as drawGraph, graphKey } from "../../tern/graph.ts";
import { answers, banner, entryRow, findTopic, heading, isWithin, keyFor, link, muted, Paged, pageItem, topicRail, topicTree, type TopicNode } from "../../tern/knowledge.ts";
import { graphUrl } from "../../tern/route.ts";
import { Search } from "../../tern/tasks.ts";
import type { Native } from "../../tern/ui.ts";
import { type App, docFor, type Place, View, WAITING_POLL_MS } from "../app.ts";
import type { Choice, Field } from "../forms.ts";
import type { Res } from "../store.ts";
import { entryLabel, entryMarks, narrowed, NOTE_TYPE, noWho, scoreText, type Who, weight, whoFields, whoFrom, whoParts, whoRequest } from "../show.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, truncate } from "../term/text.ts";
import { type Action, Doc, ListBox, Pane, seg, st } from "../ui.ts";
import { EntryPane, leaveNote, type NarrowBy, type Open } from "./entry.ts";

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
/** The modes as the native screen names them: there References is the web UI's Graph, drawn. */
const NATIVE_LABELS: Record<Mode, string> = { ...MODE_LABELS, refs: "Graph" };

function canEmbedGraph(ctx: Native): boolean {
	return ctx.session.caps.kinds.includes("web") && ctx.session.caps.features.includes("styles");
}

const ORDERS = [
	{ value: "default", label: "Auto", detail: "Best match for a search, otherwise newest" },
	{ value: "newest", label: "Newest" },
	{ value: "top", label: "Highest weight" },
];
/** The next looser closeness, or null from the loosest. */
const LOOSER: Record<string, string | null> = { strict: "normal", normal: "loose", loose: null };
/** The most `entry.search` returns: what the wiki asks for, to share out among its topics. */
const QUERY_MAX = 100;
/** How many pages a wiki index shows under each topic. */
const SECTION_PAGES = 6;
/** How many results or pages the native screen shows at a time. */
const PAGE = 20;
// `Topic` from @know/protocol, with the limit the field is cut to.
const TOPIC = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;
const TOPIC_MAX = 120;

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

/** The filters before anything is set: a search looks here and on the person's other instances. */
function noFind(): Find {
	return { who: noWho(), meaning: false, closeness: "normal", topic: "", type: [], tags: [], min: "", order: "default", limit: 50, retired: false, notes: "exclude", instances: ["here", "mine"] };
}

function usualSources(instances: readonly string[]): boolean {
	return instances.length === 2 && instances.includes("here") && instances.includes("mine");
}

/** Which instances a search asks: whether this one, and which linked ones. */
interface Where {
	local: boolean;
	instances: "mine" | "all" | string[];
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
		return [{ key: "enter", label: "its entries", help: "Go to the entries of the topic and everything below it.", run: () => { } }];
	}

	/** The keys move through the topics that are counted, from the one that is open. */
	#follow(counts: readonly TopicCount[]): void {
		this.list.set(topicRows(counts));
		this.list.select(this.view.find.topic);
	}

	/** The topic tree: of this instance under the Tree, of every instance the Wiki reads under the Wiki. */
	native(ctx: Native): Node {
		const view = this.view;
		const pick = (topic: string): void => {
			view.narrowBy({ topic });
			view.focus = 1;
		};
		if (view.mode !== "wiki") {
			const topics = view.topics();
			const roots = topicTree(topics.data ?? []);
			this.#follow(topics.data ?? []);
			const toggleAll = (expanded: boolean): void => {
				const visit = (nodes: readonly TopicNode[]): void => {
					for (const node of nodes) {
						if (!node.children.length) continue;
						view.toggled.set(node.topic, expanded);
						visit(node.children);
					}
				};
				visit(roots);
			};
			return ui.col(
				{ gap: "xs" },
				topics.error === null ? null : ui.text({ key: "error" }, span(topics.error, "error")),
				topics.data === undefined && topics.error === null ? ui.text({ key: "loading" }, span("Loading the topics…", "muted")) : null,
				topics.data !== undefined && roots.length === 0 ? ui.text({ key: "none" }, span("No entries match, so there are no topics.", "muted")) : null,
				roots.some(root => root.children.length) && ui.row({ key: "branches", gap: "xs", wrap: true },
					ctx.button("Expand all", () => toggleAll(true), "quiet"),
					ctx.button("Collapse all", () => toggleAll(false), "quiet"),
				),
				roots.length === 0 ? null : ui.col({ key: "tree" }, topicRail(ctx, roots, view.find.topic, view.toggled, pick)),
			);
		}
		const wiki = view.wiki();
		const roots = topicTree(wiki.counts);
		this.#follow(wiki.counts);
		// While a page is open its own topic is the one marked, wherever the reader came from.
		const page = view.entry.open === null ? null : view.entry.entry;
		const said: Node[] = [];
		if (wiki.peers !== null) said.push(ui.text(span(`The linked instances could not be listed: ${wiki.peers}`, "error")));
		if (wiki.ready && wiki.origins.length === 0) said.push(muted("No selected instance is linked. This instance is excluded."));
		wiki.topics.forEach((answer, at) => {
			const where = wiki.origins[at] ?? "this instance";
			if (answer.error !== null) said.push(ui.text(span(`Topics on ${where}: ${answer.error}`, "error")));
			else if (answer.data === undefined) said.push(muted(`Loading the topics on ${where}…`));
		});
		if (wiki.counted && !wiki.complete) said.push(ui.text(span("Topic counts are partial or out of date.", "warning")));
		if (wiki.complete && wiki.origins.length > 0 && roots.length === 0) said.push(muted("No matching topics."));
		return ui.col({ gap: "xs" }, ui.col({ key: "said", gap: "xs" }, said), roots.length === 0 ? null : ui.col({ key: "tree" }, topicRail(ctx, roots, page?.topic ?? view.find.topic, view.toggled, pick)));
	}
}

class ResultsPane extends Pane {
	override min = 34;
	override grow = 2;
	readonly list = new ListBox<EntryResult>(2, entry => `${entry.id}@${entry.home ?? ""}`);
	readonly #paged = new Paged(PAGE);
	constructor(readonly view: KnowledgeView) {
		super();
	}

	title(): string {
		if (this.view.app.native) return "Entries";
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

	/** The entries the filters match, a page of them at a time; one that is clicked is read beside them. */
	native(ctx: Native): Node {
		const view = this.view;
		const { find } = view;
		const result = view.results();
		const entries = result.entries;
		this.list.set(entries);
		const from = this.#paged.start(entries.length, this.list.index);
		return ui.col(
			{ gap: "sm" },
			view.mode === "tree" ? view.topicHead() : null,
			ui.col({ key: "said", gap: "xs" }, view.findings(ctx, result, "entry", true)),
			ui.col(
				{ key: "rows", gap: "xs" },
				entries.slice(from, from + PAGE).map((entry, at) =>
					entryRow(ctx, entry, from + at === this.list.index, () => {
						this.list.index = from + at;
						view.openEntry({ id: entry.id, instance: entry.home, revision: null });
					}),
				),
			),
			ui.col({ key: "foot", gap: "xs" }, entries.length >= find.limit ? muted(`Showing the first ${find.limit}. Narrow the filters or raise the limit to see more.`) : null, this.#paged.node(ctx, entries.length, find.notes === "only" ? "notes" : "entries")),
		);
	}
}

/** The wiki's page: the index of the open topic, or the entry that was opened from it. */
class WikiPane extends Pane {
	override min = 50;
	override grow = 4;
	readonly #doc = new Doc();
	readonly #paged = new Paged(PAGE);
	constructor(readonly view: KnowledgeView) {
		super();
	}

	title(): string {
		if (this.view.app.native) return "Wiki";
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
		if (this.view.entry.open === null) return [{ key: "enter", label: "follow", help: "Open the topic or page on the line marked ›.", run: () => { } }];
		return [{ key: "backspace", label: "index", help: "Back from the page to the index of its topic.", run: () => this.view.back() }, ...this.view.entry.actions()];
	}

	/** The trail from the index of everything to the open topic, and to the page read under it. */
	#crumbs(topic: string, page: string | null): Node {
		const view = this.view;
		const segments = topic === "" ? [] : topic.split(".");
		return ui.breadcrumb({
			key: "crumbs",
			max: 6,
			items: [{ id: "#index", label: "Index" }, ...segments.map((name, at) => ({ id: segments.slice(0, at + 1).join("."), label: name })), ...(page === null ? [] : [{ id: "#page", label: page }])],
			onSelect: ({ item }) => {
				view.narrowBy({ topic: item === "#index" ? "" : item });
				view.app.redraw();
			},
		});
	}

	/**
	 * The page that is open, or the index of the open topic: the topics directly below it, each with
	 * its first pages in the order asked for, then the pages filed under the topic itself. A search
	 * by meaning gets its pages in one list instead, closest first: the topic counts know nothing of
	 * closeness.
	 */
	native(ctx: Native): Node {
		const view = this.view;
		const { find } = view;
		if (view.entry.open !== null) {
			const page = view.entry.entry;
			return ui.col({ gap: "sm" }, this.#crumbs(page?.topic ?? find.topic, page === null ? "…" : entryLabel(page)), view.entry.native(ctx, "page", { label: "Back to the index", run: () => void view.back() }));
		}
		const wiki = view.wiki();
		const pages = wiki.pages;
		const entries = pages.entries;
		const topic = find.topic;
		const roots = topicTree(wiki.counts);
		const node = topic === "" ? null : findTopic(roots, topic);
		const below = topic === "" ? roots : (node?.children ?? []);
		const total = topic === "" ? roots.reduce((sum, root) => sum + root.total, 0) : (node?.total ?? 0);
		const searched = find.meaning && find.who.q.trim() !== "";
		const to = (next: string): (() => void) => () => view.narrowBy({ topic: next });
		const open = (entry: EntryResult): void => view.openEntry({ id: entry.id, instance: entry.home, revision: null });
		const said = ui.col(
			{ key: "said", gap: "xs" },
			view.findings(ctx, pages, "page", searched),
			// A refused, missing or unreachable source is not an empty successful search.
			pages.blocked === null && wiki.ready && !pages.loading && !wiki.searched ? ui.text(span("Search results are partial, out of date or unavailable.", "warning")) : null,
		);
		const paged = (list: readonly EntryResult[]): Children => {
			const from = this.#paged.start(list.length);
			return [list.slice(from, from + PAGE).map(entry => pageItem(ctx, entry, open)), this.#paged.node(ctx, list.length, "pages")];
		};
		if (searched) {
			return ui.col(
				{ gap: "md" },
				this.#crumbs(topic, null),
				said,
				ui.col({ key: "pages", gap: "xs" }, paged(entries)),
				entries.length >= QUERY_MAX ? ui.text({ key: "cap" }, span(`These are the ${QUERY_MAX} closest. Tighten the closeness or the filters to see fewer.`, "muted")) : null,
			);
		}
		const here = entries.filter(entry => entry.topic === topic);
		const uncounted = entries.filter(entry => entry.topic !== topic && !below.some(child => isWithin(entry.topic, child.topic)));
		const ranked = find.order === "top" ? "highest weight first" : find.order === "default" && find.who.q.trim() !== "" ? "best match first" : "most recent first";
		return ui.col(
			{ gap: "md" },
			this.#crumbs(topic, null),
			wiki.counted ? ui.row({ key: "counts", gap: "md", align: "baseline", wrap: true }, muted(`${count(total, "page")}${wiki.complete ? "" : " (partial or out of date)"}`), below.length === 0 ? null : muted(`${count(below.length, "topic")} below`), muted(ranked)) : null,
			said,
			wiki.complete && wiki.searched && total === 0 && entries.length === 0 ? ui.empty({ key: "none", variant: "inline", title: topic === "" ? "No pages match" : "No pages match at or below this topic", text: "Change or clear the filters to see more." }) : null,
			below.length === 0
				? null
				: ui.row(
					{ key: "below", gap: "md", align: "stretch", wrap: true },
					below.map(child => {
						const first = entries.filter(entry => isWithin(entry.topic, child.topic)).slice(0, SECTION_PAGES);
						return ui.card(
							{ key: keyFor(child.topic), grow: 1, min: { w: "36ch" } },
							ui.row({ gap: "xs", align: "baseline" }, link(ctx, child.name, to(child.topic), child.topic), muted(String(child.total))),
							child.children.length === 0
								? null
								: ui.row(
									{ gap: "sm", wrap: true },
									child.children.map(grandchild => link(ctx, grandchild.name, to(grandchild.topic), grandchild.topic)),
								),
							first.map(entry => pageItem(ctx, entry, open)),
							child.total > first.length ? link(ctx, `All ${count(child.total, "page")}`, to(child.topic)) : null,
						);
					}),
				),
			here.length === 0 ? null : ui.col({ key: "here", gap: "xs" }, heading(below.length > 0 ? "Pages filed under this topic itself" : "Pages"), paged(here)),
			uncounted.length === 0
				? null
				: ui.col(
					{ key: "uncounted", gap: "xs" },
					heading("Pages with unavailable topic counts"),
					uncounted.map(entry => pageItem(ctx, entry, open)),
				),
			entries.length >= QUERY_MAX ? ui.text({ key: "cap" }, span(`Only the first ${QUERY_MAX} matching pages are shared out here. Open a topic to see more of its own.`, "muted")) : null,
		);
	}
}

interface RefNode {
	entry: EntryResult;
	/** How many of the shown entries refer to it: the size of its node in the web UI's graph. */
	incoming: number;
	outgoing: number;
}

type NodeRow = RefNode | { heading: string };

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

	get selected(): RefNode | null {
		const row = this.list.selected;
		return row === undefined || "heading" in row ? null : row;
	}

	render(c: Canvas, focused: boolean): void {
		const view = this.view;
		const graph = view.graph();
		const data = graph.data;
		const rows: NodeRow[] = [];
		if (data !== undefined) {
			const nodes = data.nodes.map((entry): RefNode => ({ entry, incoming: data.edges.filter(edge => edge.to === entry.id).length, outgoing: data.edges.filter(edge => edge.from === entry.id).length }));
			const groupOf = (node: RefNode): string => (view.groupBy === "type" ? node.entry.type : (node.entry.topic.split(".")[0] ?? ""));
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
		// Tern sends a focused web page its own keys. Keys delivered here also serve the
		// native fallback: the window can reveal it without sending us a failure event.
		return graphKey(this.view, event) || this.list.key(event);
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
		return [{ key: "enter", label: "follow", help: "Move to the entry a reference names, or open the entry.", run: () => { } }];
	}
}

/** What the list shows and what is said above it. */
interface Results {
	entries: EntryResult[];
	/** What each linked instance asked did; empty when only this one was asked. */
	instances: InstanceAnswer[];
	/** Whether this instance was asked too; null when no other was. */
	local: boolean | null;
	error: string | null;
	loading: boolean;
	/** Why nothing was asked: a search by meaning that cannot be made. */
	blocked: string | null;
}

/** The wiki's sources and what they answered: the topics of each, and the pages of all of them together. */
interface Wiki {
	/** The instances read, by the name this one has for each; null is this instance. */
	origins: (string | null)[];
	/** The linked instances are known, or the sources need none of them named. */
	ready: boolean;
	/** Why the linked instances could not be listed, when the sources are named by them. */
	peers: string | null;
	/** What each of `origins` answered about its topics. */
	topics: Res<TopicCount[]>[];
	/** Exact-topic counts: shared topics add, while identical entry ids at different sources remain pages. */
	counts: TopicCount[];
	/** Every source's topics are in and current. */
	complete: boolean;
	/** At least one source's topics are in. */
	counted: boolean;
	pages: Results;
	/** Every source answered the search, and that answer is the current one. */
	searched: boolean;
}

export class KnowledgeView extends View {
	find: Find = noFind();
	mode: Mode = "list";
	groupBy: "type" | "topic" = "type";
	graphLimit = 100;
	readonly entry: EntryPane;
	readonly nodes = new NodesPane(this);
	/** The topics the reader opened (true) or closed (false) by hand on the native screen. */
	readonly toggled = new Map<string, boolean>();
	#preferNative = false;
	#webKey = 0;
	readonly #topics = new TopicsPane(this);
	readonly #results = new ResultsPane(this);
	readonly #wiki = new WikiPane(this);
	readonly #around = new AroundPane(this);
	readonly #search = new Search(
		"kn-q", "Search knowledge", () => this.find.who.q,
		text => {
			this.find.who.q = text;
			if (this.mode === "wiki" && !this.app.modal) this.entry.show(null);
		},
		SEMANTIC_MAX,
	);

	constructor(app: App) {
		super(app);
		this.entry = new EntryPane(
			app,
			open => this.openEntry(open),
			by => this.narrowBy(by),
		);
	}

	/**
	 * The filters and the way they are shown are what a person sets up and does not want to set up
	 * again after every quit. The entry that was open is not kept: it may be retired or out of
	 * scope by the next run, and opening it would be a request before anything is on screen. The
	 * search text is not kept either: it is what was looked for once, not a setting, and it would
	 * sit in a file.
	 */
	override remember(): unknown {
		return { find: { ...this.find, who: { ...this.find.who, q: "" } }, mode: this.mode, groupBy: this.groupBy, graphLimit: this.graphLimit, nativeGraph: this.#preferNative };
	}

	override restore(state: unknown): void {
		if (typeof state !== "object" || state === null) return;
		const kept = state as { find?: unknown; mode?: Mode; groupBy?: "type" | "topic"; graphLimit?: number; nativeGraph?: boolean };
		this.#preferNative = kept.nativeGraph === true;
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

	/** The panes the native screen draws: every mode's but the graph's, which is drawn whole. */
	#drawn(): (TopicsPane | ResultsPane | WikiPane | EntryPane)[] {
		const reading = this.entry.open === null ? [] : [this.entry];
		return this.mode === "list" ? [this.#results, ...reading] : this.mode === "tree" ? [this.#topics, this.#results, ...reading] : [this.#topics, this.#wiki];
	}

	panes(): Pane[] {
		return this.mode === "refs" ? [this.nodes, this.#around, ...(this.entry.open === null ? [] : [this.entry])] : this.#drawn();
	}

	setMode(mode: string | undefined): void {
		this.mode = MODES.find(candidate => candidate === mode) ?? "list";
		this.entry.reading = false;
		this.focus = 0;
		if (this.mode === "wiki" || (this.app.native && this.mode === "refs")) this.entry.show(null);
		if (this.mode === "refs" && !this.#preferNative) deselectGraph(this);
	}

	setTopic(topic: string): void {
		this.find.topic = topic;
		if (this.mode === "wiki") this.entry.show(null);
	}

	/**
	 * Narrows by what an entry or the topic tree names. The wiki leaves the open page for the
	 * matching index, and goes on reading the instance that page is kept on.
	 */
	narrowBy(by: NarrowBy): void {
		const find = this.find;
		const home = this.entry.open?.instance ?? null;
		if (this.mode === "wiki" && home !== null) {
			const source = this.app.peers().find(peer => peer.id === home || peer.name === home)?.name ?? home;
			if (!this.wiki().origins.includes(source)) find.instances = [...find.instances, source];
		}
		if (by.topic !== undefined) find.topic = by.topic;
		if (by.tags !== undefined) find.tags = by.tags;
		if (by.scope !== undefined) find.who.scope = by.scope;
		if (this.mode === "wiki") this.entry.show(null);
	}

	/** The native search box is separate from the filters. Keep its words and the view's sort and size. */
	clear(): void {
		const find = this.find;
		if (!this.app.native) {
			this.find = { ...find, who: noWho(), topic: "", type: [], tags: [], min: "", retired: false, notes: "exclude", meaning: false };
			return;
		}
		const defaults = noFind();
		defaults.who.q = find.who.q;
		defaults.order = find.order;
		defaults.limit = find.limit;
		if (this.mode !== "list" && this.mode !== "wiki") defaults.instances = find.instances;
		if (this.mode === "refs") {
			defaults.meaning = find.meaning;
			defaults.closeness = find.closeness;
		}
		this.find = defaults;
		if (this.mode === "wiki") this.entry.show(null);
	}

	openEntry(open: Open): void {
		if (this.mode === "wiki") this.#search.commit();
		this.entry.show(open);
		this.focus = this.mode === "wiki" ? 1 : this.panes().indexOf(this.entry);
		this.app.redraw();
	}

	openSelected(): void {
		const entry = this.mode === "refs" ? this.nodes.selected?.entry : this.#results.list.selected;
		if (entry !== undefined) this.openEntry({ id: entry.id, instance: entry.home, revision: null });
	}

	override back(): boolean {
		if (this.entry.reading) {
			this.entry.reading = false;
			return true;
		}
		if (this.entry.open === null) return false;
		this.entry.show(null);
		this.focus = Math.max(0, this.panes().length - 1);
		return true;
	}

	override go(place: Place): void {
		if (place.view !== "knowledge") return;
		if (place.mode !== undefined) this.setMode(place.mode === "graph" ? "refs" : place.mode);
		if (place.group !== undefined) this.groupBy = place.group;
		if (place.nodes !== undefined) this.graphLimit = place.nodes;
		const given = place.find;
		if (given === undefined) {
			if (place.topic !== undefined) this.find.topic = place.topic;
			if (place.notes !== undefined) this.find.notes = place.notes;
		} else {
			// A link says everything that narrows: what it leaves out is as it is before anything is set.
			this.#search.drop();
			this.find = {
				...noFind(),
				who: { scope: given.scope ?? [], owner: given.owner ?? [], agent: given.agent ?? [], project: given.project ?? [], q: given.q ?? "" },
				meaning: given.meaning ?? false,
				closeness: given.close ?? "normal",
				topic: place.topic ?? "",
				type: given.type ?? [],
				tags: given.tags ?? [],
				min: given.min ?? "",
				order: given.order ?? "default",
				limit: given.limit ?? 50,
				retired: given.retired ?? false,
				notes: place.notes ?? "exclude",
				// Nothing named would search nowhere, so that reads as this instance alone.
				...(given.instances === undefined ? {} : { instances: given.instances.length === 0 ? ["here"] : given.instances }),
			};
		}
		if (place.entry !== undefined) this.openEntry({ id: place.entry.id, instance: place.entry.instance, revision: place.entry.revision ?? null });
		// A link to a mode or to what narrows it, and to no entry, is a link to the list or the index itself.
		else if (given !== undefined || place.mode !== undefined) {
			this.entry.show(null);
			if (this.mode === "wiki") this.focus = 1;
		}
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
		if (text !== "" && (!find.meaning || this.mode === "refs")) req.text = text.slice(0, TEXT_MAX);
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
		return this.mode !== "refs" && this.find.meaning && text !== "" ? text.slice(0, SEMANTIC_MAX) : null;
	}

	#status(): Res<SearchStatus> {
		// While it is not ready or entries wait to be indexed, it is asked for again.
		const known = this.app.store.peek<SearchStatus>("e|status");
		return this.app.use("e|status", () => this.app.request({ op: "search.status" }), known === undefined || !known.available || known.pending > 0 ? 3000 : 0);
	}

	searchStatus(): SearchStatus | undefined {
		return this.#status().data;
	}

	/** Where the filters send a search besides this instance, or null when it stays here. `linked`: the instances that are linked. */
	#searchWhere(linked: readonly PeerInfo[], chosen: readonly string[] = this.find.instances): Where | null {
		if (linked.length === 0) return null;
		const local = chosen.includes("here");
		if (chosen.includes("all")) return { local, instances: "all" };
		const named = chosen.filter(where => where !== "here" && where !== "mine");
		const mine = chosen.includes("mine");
		if (named.length === 0) return mine && (!local || linked.some(peer => peer.tier === "mine")) ? { local, instances: "mine" } : null;
		// A list replaces "mine" in the request, so the person's own instances are named with the rest.
		const own = mine ? linked.filter(peer => peer.tier === "mine").map(peer => peer.name) : [];
		return { local, instances: [...new Set([...own, ...named])] };
	}

	/** Where the list searches besides this instance, or null when it stays here. The Tree and the graph are of this instance alone. */
	#where(): Where | null {
		return this.mode === "list" ? this.#searchWhere(this.app.peers().filter(peer => peer.status === "accepted")) : null;
	}

	/** Why a search by meaning cannot be made, or null. One that cannot be made shows nothing rather than everything. */
	#blocked(): string | null {
		if (!this.find.meaning) return null;
		const status = this.searchStatus();
		if (this.#semantic() === null) return "Searching by meaning needs a text to go by: / sets it.";
		return status !== undefined && !status.available ? `Search by meaning is unavailable${status.problem === null ? "" : ` (${status.problem})`}, so nothing is shown. m searches for the words instead.` : null;
	}

	/** By meaning the close ones, closest first; else in the order asked for. */
	#ranking(): Pick<QueryRequest, "semantic" | "min_similarity" | "order"> {
		const semantic = this.#semantic();
		// Without a floor every entry comes back, merely reordered.
		if (semantic !== null) return { semantic, min_similarity: CLOSENESS[this.find.closeness] ?? 0.55 };
		return this.find.order === "default" ? {} : { order: this.find.order };
	}

	results(): Results {
		const app = this.app;
		const find = this.find;
		const blocked = this.#blocked();
		if (blocked !== null) return { entries: [], instances: [], local: null, error: null, loading: false, blocked };
		const where = this.#where();
		if (where === null) {
			const req: QueryRequest = { op: "entry.query", ...this.#narrowing(true), ...this.#ranking(), limit: find.limit };
			const list = app.use(`e|query|${JSON.stringify(req)}`, () => app.request(req));
			return { entries: list.data ?? [], instances: [], local: null, error: list.error, loading: list.loading, blocked: null };
		}
		const req: SearchRequest = { op: "entry.search", ...this.#narrowing(true), ...this.#ranking(), limit: find.limit, ...where };
		const found = app.use(`e|search|${JSON.stringify(req)}`, () => app.request(req));
		return { entries: found.data?.entries ?? [], instances: found.data?.instances ?? [], local: where.local, error: found.error, loading: found.loading, blocked: null };
	}

	/**
	 * What the Wiki reads: the instances the filters name, the topics of each, and the first pages
	 * of all of them in one search. A group (`mine`, `all`) stays a group in the search, which is not
	 * capped at the instances a list of names may hold, and is resolved to names for the topics.
	 */
	wiki(): Wiki {
		const app = this.app;
		const find = this.find;
		const needsPeers = find.instances.some(source => source !== "here");
		// The key and the fetch of `App.peers`, read here with what went wrong.
		const peers = app.use("inst|peers", () => app.request({ op: "peer.list" }), WAITING_POLL_MS);
		const ready = !needsPeers || peers.data !== undefined;
		const linked = (peers.data ?? []).filter(peer => peer.status === "accepted");
		const where = this.#searchWhere(linked);
		// No linked instance never means "search here": nothing ticked but instances that are gone reads none.
		const named = where === null ? (find.instances.includes("all") ? [] : find.instances.filter(source => source !== "here" && source !== "mine")) : typeof where.instances === "string" ? linked.filter(peer => where.instances === "all" || peer.tier === "mine").map(peer => peer.name) : where.instances;
		const instances = [...new Set(named.map(source => linked.find(peer => peer.id === source || peer.name === source)?.name ?? source))];
		const local = find.instances.length === 0 || find.instances.includes("here");
		const origins: (string | null)[] = [...(local ? [null] : []), ...instances];
		const sound = app.conn.state.status === "online" && ready && (!needsPeers || peers.error === null);
		const topics: Res<TopicCount[]>[] = !ready
			? []
			: origins.map(instance => {
				const req = { op: "entry.topics" as const, ...this.#narrowing(false), ...(instance === null ? {} : { instance }) };
				return app.use(`e|topics|${JSON.stringify(req)}`, () => app.request(req));
			});
		const counts = new Map<string, number>();
		for (const answer of topics) for (const { topic, entries } of answer.data ?? []) counts.set(topic, (counts.get(topic) ?? 0) + entries);
		const blocked = this.#blocked();
		let pages: Results = { entries: [], instances: [], local, error: ready ? null : peers.error, loading: !ready && peers.error === null, blocked };
		let searched = false;
		if (blocked === null && ready) {
			const req: SearchRequest = { op: "entry.search", ...this.#narrowing(true), ...this.#ranking(), limit: QUERY_MAX, ...(where ?? { local, instances }) };
			const found = app.use(`e|search|${JSON.stringify(req)}`, () => app.request(req));
			const answered = found.data?.instances ?? [];
			pages = { entries: found.data?.entries ?? [], instances: answered, local, error: found.error, loading: found.loading, blocked: null };
			searched = sound && found.data !== undefined && found.error === null && !found.loading && origins.length > 0 && answered.every(answer => answer.status === "answered") && instances.every(source => answered.some(answer => answer.name === source || answer.instance === source));
		}
		return {
			origins,
			ready,
			peers: needsPeers ? peers.error : null,
			topics,
			counts: [...counts].map(([topic, entries]) => ({ topic, entries })),
			complete: sound && topics.every(answer => answer.data !== undefined && answer.error === null && !answer.loading),
			counted: topics.some(answer => answer.data !== undefined),
			pages,
			searched,
		};
	}

	topics(): Res<TopicCount[]> {
		const req = { op: "entry.topics" as const, ...this.#narrowing(false) };
		return this.app.use(`e|topics|${JSON.stringify(req)}`, () => this.app.request(req));
	}

	#graphRequest() {
		return { op: "entry.graph" as const, ...this.#narrowing(true), limit: this.graphLimit };
	}

	graph(): Res<EntryGraph> {
		const req = this.#graphRequest();
		return this.app.use(`e|graph|${JSON.stringify(req)}`, () => this.app.request(req));
	}

	/** How many pending notes the filters also match while notes are left out; none is hidden while they are shown. */
	hiddenNotes(result: Results): number {
		if (this.find.notes !== "exclude" || result.blocked !== null) return 0;
		const semantic = this.#semantic();
		const req = { op: "note.matching" as const, ...this.#narrowing(true), ...(semantic === null ? {} : { semantic, min_similarity: CLOSENESS[this.find.closeness] ?? 0.55 }) };
		return this.app.use(`e|matching|${JSON.stringify(req)}`, () => this.app.request(req)).data?.count ?? 0;
	}

	/** The order a result list is in, in words. */
	#order(): string {
		const find = this.find;
		return find.meaning ? "closest in meaning first" : find.order === "top" ? "highest weight first" : find.order === "newest" || find.who.q.trim() === "" ? "newest first" : "best match first";
	}

	/** The lines above a result list: what the search could and could not see. */
	header(result: Results): Line[] {
		const app = this.app;
		const find = this.find;
		const lines: Line[] = [];
		const order = this.#order();
		const found = find.notes === "only" ? count(result.entries.length, "note") : count(result.entries.length, "entry", "entries");
		lines.push([seg(`${found}${result.entries.length >= find.limit ? "+" : ""}, ${order}${find.retired ? ", retired too" : ""}${result.loading ? " …" : ""}`, st.dim)]);
		if (find.meaning && result.blocked === null) {
			const status = this.searchStatus();
			const covers = status === undefined ? "" : ` · ${count(status.embedded, "entry", "entries")} indexed${status.pending > 0 ? `, ${status.pending} still being indexed and not findable yet` : ""}`;
			lines.push([seg(`By meaning, ${find.closeness} (similarity ≥ ${(CLOSENESS[find.closeness] ?? 0.55).toFixed(2)})${covers}`, st.accent)]);
		}
		const hidden = this.hiddenNotes(result);
		if (hidden > 0) lines.push([seg(`${count(hidden, "note")} not shown also ${hidden === 1 ? "matches" : "match"}`, st.warn), seg(" · n shows them", st.dim)]);
		if (this.mode !== "list" && app.peers().some(peer => peer.status === "accepted")) lines.push([seg("This instance only: a list is the one thing several instances can put together.", st.dim)]);
		for (const answer of result.instances) {
			const did = answer.status === "answered" ? count(answer.entries, "entry", "entries") : answer.status === "refused" ? `refused${answer.error === null ? "" : `: ${answer.error}`}` : answer.status === "skipped" ? "skipped: it could not be reached a moment ago" : answer.status === "timeout" ? "did not answer in time" : "could not be reached";
			lines.push([seg(`${answer.name}: `, st.accent), seg(did, answer.status === "answered" ? st.plain : st.warn)]);
		}
		if (result.error !== null && result.entries.length > 0) lines.push([seg(result.error, st.bad)]);
		return lines;
	}

	/** What narrows the view besides the shared filters, in words. */
	#words(): string[] {
		const find = this.find;
		const parts: string[] = [];
		if (find.topic !== "" && (this.mode === "list" || this.mode === "refs")) parts.push(`topic ${find.topic}`);
		if (find.type.length > 0) parts.push(`type ${find.type.join(", ")}`);
		if (find.tags.length > 0) parts.push(`tags ${find.tags.map(tag => `#${tag}`).join(" ")}`);
		if (find.min.trim() !== "") parts.push(`confidence ≥ ${find.min.trim()}`);
		if (find.notes !== "exclude") parts.push(`notes ${NOTES_LABELS[find.notes]}`);
		if (find.retired) parts.push("retired too");
		if (this.mode !== "refs" && find.meaning) parts.push("by meaning");
		return parts;
	}

	override status(): Line | null {
		const pending = this.app.notes.pending;
		if (this.app.native) return pending ? [seg(`${count(pending, "note")} awaiting review`, st.warn)] : null;
		return narrowed([...whoParts(this.app, this.find.who), ...this.#words()]) ?? (pending > 0 ? [seg(`${count(pending, "note")} ${pending === 1 ? "waits" : "wait"} for review`, st.warn), seg(" · n shows notes", st.dim)] : null);
	}

	/** Where a search can be sent: this instance, the groups of linked ones, and each of them by name. */
	#instanceChoices(linked: readonly PeerInfo[]): Choice[] {
		return [
			{ value: "here", label: "This instance" },
			{ value: "mine", label: "My other instances", hint: "those linked as your own" },
			{ value: "all", label: "Every linked instance", hint: "each answers as far as it lets you read" },
			...linked.map(peer => ({ value: peer.name, label: peer.name, hint: peer.tier === "mine" ? "yours" : "a peer", group: "One instance" })),
		];
	}

	#filters(): void {
		const app = this.app;
		const find = this.find;
		const native = app.native;
		const graph = this.mode === "refs";
		const across = this.mode === "list" || this.mode === "wiki";
		const who = whoFields(app, find.who);
		const fields: Field[] = [
			{ section: "Content", kind: "text", id: "topic", label: "Topic", value: find.topic, placeholder: "project.area", hint: "Includes every topic below it." },
			{ section: "Content", kind: "multi", id: "type", label: "Type", value: find.type, options: () => app.types().filter(type => type.name !== NOTE_TYPE).map(type => ({ value: type.name, hint: type.description })), hint: "Any of the selected types." },
			{ section: "Content", kind: "multi", id: "tags", label: "Tags", value: find.tags, options: () => (app.use("e|tags", () => app.request({ op: "entry.tags" })).data ?? []).map(tag => ({ value: tag.tag, hint: count(tag.entries, "entry", "entries") })), hint: "All of the selected tags." },
			...who.filter(field => !native || field.id !== "q").map(field => ({ ...field, section: "Author & scope" })),
		];
		const sources = across && (app.peers().some(peer => peer.status === "accepted") || !usualSources(find.instances));
		if (sources) fields.push({
			section: "Author & scope", kind: "multi", id: "instances", label: "Instances", value: find.instances,
			options: () => this.#instanceChoices(app.peers().filter(peer => peer.status === "accepted")),
			hint: "Search this instance or linked instances. An empty choice searches here only.",
		});
		fields.push(
			{ section: "Options", kind: "text", id: "min", label: "Min. confidence", value: find.min, placeholder: "0 to 1", hint: "An unchecked entry counts by its writer's stated confidence." },
			{ section: "Options", kind: "choice", id: "notes", label: "Notes", value: find.notes, options: NOTES.map(value => ({ value, label: NOTES_LABELS[value] })), hint: "Notes are unreviewed free text." },
			{ section: "Options", kind: "toggle", id: "retired", label: "Retired too", value: find.retired },
		);
		if (!graph) fields.push(
			{ section: "Options", kind: "toggle", id: "meaning", label: "By meaning", value: find.meaning, hint: "Search for entries close in meaning to the search text." },
			{ section: "Options", kind: "choice", id: "closeness", label: "Closeness", value: find.closeness, options: Object.entries(CLOSENESS).map(([value, floor]) => ({ value, label: `${value} (${floor.toFixed(2)})` })), when: values => values.on("meaning") },
		);
		if (!native || this.mode === "wiki") fields.push({ section: "Options", kind: "choice", id: "order", label: "Order", value: find.order, options: ORDERS, when: values => !values.on("meaning") });
		if (!native) fields.push({ kind: "choice", id: "limit", label: "Result size", value: String(find.limit), options: [{ value: "20" }, { value: "50" }, { value: "100" }] });
		app.form({
			title: native ? "Filters" : "Filters: Knowledge",
			fields, popup: true, submit: "Apply",
			reset: { label: "Reset filters", values: { notes: "exclude", closeness: "normal", order: "default", instances: ["here", "mine"] } },
			check: values => {
				const topic = values.text("topic");
				if (topic && (topic.length > TOPIC_MAX || !TOPIC.test(topic))) return "Use a dot-separated topic such as api.retries (up to 120 characters).";
				for (const field of fields) {
					if (field.kind !== "multi") continue;
					const chosen = values.list(field.id);
					if (field.id === "instances") {
						// Only explicit remote names are capped. "here" is a flag; "mine" mixed with names expands to a list.
						const remote = this.#searchWhere(app.peers().filter(peer => peer.status === "accepted"), chosen)?.instances;
						if (Array.isArray(remote) && remote.length > 20) return "Choose at most 20 linked instances, or use a group on its own.";
					} else if (chosen.length > 20) return `Choose at most 20 values for ${field.label}.`;
				}
				const min = values.text("min");
				return min !== "" && !(Number(min) >= 0 && Number(min) <= 1) ? "Min. confidence is a number from 0 to 1, or empty." : null;
			},
			run: async values => {
				const order = values.text("order") || find.order;
				const notes = values.text("notes");
				const instances = sources ? values.list("instances") : find.instances;
				const selected = whoFrom(values);
				if (native) selected.q = find.who.q;
				this.find = {
					who: selected,
					meaning: graph ? find.meaning : values.on("meaning"),
					closeness: graph ? find.closeness : values.text("closeness") || "normal",
					topic: values.text("topic"),
					type: values.list("type"),
					tags: values.list("tags"),
					min: values.text("min"),
					order: order === "newest" || order === "top" ? order : "default",
					limit: native ? find.limit : Number(values.text("limit")) || 50,
					retired: values.on("retired"),
					notes: notes === "include" || notes === "only" ? notes : "exclude",
					instances: instances.length ? instances : ["here"],
				};
				if (native && this.mode === "wiki") this.entry.show(null);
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
				help: this.mode === "refs" ? "Search the graph by words." : "Set the search text: words to match, or with m what to be close to in meaning.",
				run: () =>
					app.form({
						title: find.meaning && this.mode !== "refs" ? "Search by meaning" : "Search",
						fields: [{ kind: "text", id: "q", label: "Search", value: find.who.q, hint: "Empty: no narrowing by text." }],
						submit: "Search",
						run: async values => {
							this.#search.drop();
							find.who.q = values.text("q");
							return undefined;
						},
					}),
			},
			{ key: "f", label: "filters", help: "Every filter: scope, user, agent, project, type, tags, topic, confidence, order, size, retired, notes, instances.", run: () => this.#filters() },
			...(this.mode === "refs" ? [] : [{ key: "m", label: find.meaning ? "by words" : "by meaning", help: "Switch between matching the words of the search text and searching by meaning.", run: () => { find.meaning = !find.meaning; } }]),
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
						done: ([mode]) => this.setMode(mode),
					}),
			},
			{ key: "N", label: "leave a note", help: "Leave a note about nothing in particular.", run: () => leaveNote(app, null) },
			{
				key: "X",
				label: "clear filters",
				quiet: true,
				run: () => this.clear(),
			},
		];
	}

	/** Applied filters and view-specific controls share one strip below the search. */
	native(ctx: Native): Node {
		if (this.entry.reading) {
			this.focus = this.mode === "wiki" ? 1 : this.panes().indexOf(this.entry);
			return this.entry.native(ctx, this.mode === "wiki" ? "page" : "pane");
		}
		const close = { label: "Close", run: () => void this.back() };
		const chips = this.#chips(ctx);
		const controls = this.#controls(ctx);
		return ui.col(
			{ gap: "md" },
			this.#bar(ctx, chips.length),
			(chips.length > 0 || controls.length > 0) && ui.row(
				{ key: "options", gap: "sm", align: "center", wrap: true },
				chips,
				chips.length > 0 && ctx.button("Clear all", () => this.clear(), "quiet", "Remove all active filters (X)"),
				ui.spacer({ grow: 1 }), controls,
			),
			this.#meaning(ctx),
			ui.col({ key: "body", gap: "sm" }, this.mode === "refs" ? this.#graph(ctx) : ctx.panes(this.#drawn().map(pane => ({ title: pane.title(), grow: pane.grow, body: pane instanceof EntryPane ? pane.native(ctx, "pane", close) : pane.native(ctx) })), this)),
		);
	}

	#bar(ctx: Native, applied: number): Node {
		const app = this.app;
		return ui.row(
			{ key: "bar", gap: "sm", align: "center", wrap: true },
			ui.tabs({
				variant: "segmented",
				items: MODES.map(mode => ({ id: mode, label: NATIVE_LABELS[mode] })),
				active: this.mode,
				onSelect: ({ item }) => {
					ctx.blur();
					this.setMode(item);
				},
			}),
			ui.col({ grow: 1, min: { w: "24ch" } }, this.#search.node(ctx)),
			this.find.who.q !== "" && ui.button({ key: "clear-search", icon: "x", size: "sm", variant: "quiet", title: "Clear search", onClick: () => {
				this.#search.drop();
				this.find.who.q = "";
				ctx.blur();
			} }),
			ui.button({ key: "filters", icon: "funnel", text: applied ? `Filters · ${applied}` : "Filters", title: "Edit filters (f)", on: applied > 0, onClick: () => this.#filters() }),
			ctx.button("Leave a note", () => leaveNote(app, null), "default", "Leave a note (N)"),
		);
	}

	#chips(ctx: Native): Node[] {
		const find = this.find;
		const chips: Node[] = [];
		const chip = (text: string, remove: () => void): void => {
			chips.push(ui.button({
				text: truncate(text, ctx.compact ? 29 : 56), icon: "x", title: `Remove ${text}`, aria: `Remove ${text}`, size: "sm",
				onClick: () => {
					remove();
					if (this.mode === "wiki") this.entry.show(null);
					ctx.blur();
				},
			}));
		};
		if (find.topic) chip(`Topic: ${find.topic}`, () => { find.topic = ""; });
		for (const type of find.type) chip(`Type: ${type}`, () => { find.type = find.type.filter(value => value !== type); });
		for (const tag of find.tags) chip(`#${tag}`, () => { find.tags = find.tags.filter(value => value !== tag); });
		for (const [key, name] of [["scope", "Scope"], ["owner", "User"], ["agent", "Agent"], ["project", "Project"]] as const) {
			for (const value of find.who[key]) {
				const label = key === "owner" || key === "agent" ? this.app.handleOf(value) ?? value : value;
				chip(`${name}: ${label}`, () => { find.who[key] = find.who[key].filter(item => item !== value); });
			}
		}
		if ((this.mode === "list" || this.mode === "wiki") && !usualSources(find.instances)) {
			chip(`Instances: ${find.instances.join(", ")}`, () => { find.instances = ["here", "mine"]; });
		}
		if (find.min) chip(`Confidence ≥ ${find.min}`, () => { find.min = ""; });
		if (find.notes !== "exclude") chip(find.notes === "only" ? "Only notes" : "With notes", () => { find.notes = "exclude"; });
		if (find.retired) chip("Retired too", () => { find.retired = false; });
		if (this.mode !== "refs" && find.meaning) chip(`By meaning: ${find.closeness}`, () => { find.meaning = false; });
		return chips;
	}

	#controls(ctx: Native): Node[] {
		const { app, find, mode } = this;
		const one = (key: string, label: string, value: string, options: readonly (string | { value: string; label: string })[], set: (value: string) => void): Node =>
			ui.select({
				key,
				label,
				variant: "quiet",
				size: "sm",
				value,
				options,
				onChange: event => {
					if (typeof event.value === "string") set(event.value);
					app.redraw();
				},
			});
		if (mode === "wiki") return [];
		if (mode === "refs") {
			if (this.entry.open) return [];
			return [
				one("group", "Group by", this.groupBy, [{ value: "type", label: "Type" }, { value: "topic", label: "Topic" }], value => {
					this.groupBy = value === "topic" ? "topic" : "type";
				}),
				one("nodes", "Nodes", String(this.graphLimit), GRAPH_LIMITS.map(String), value => {
					this.graphLimit = GRAPH_LIMITS.find(limit => String(limit) === value) ?? 100;
				}),
				this.#renderer(ctx),
			];
		}
		const controls = [];
		if (!find.meaning) controls.push(one("order", "Sort", find.order, ORDERS, value => {
			find.order = value === "newest" || value === "top" ? value : "default";
		}));
		controls.push(one("limit", "Results", String(find.limit), ["20", "50", "100"], value => {
			find.limit = Number(value) || 50;
		}));
		return controls;
	}

	/**
	 * Under the search box while it searches by meaning: whether the daemon can do that right now,
	 * how much of the knowledge base it covers, and what this mode does with it. A search by meaning
	 * never looks as if nothing happened.
	 */
	#meaning(ctx: Native): Node | null {
		if (this.mode === "refs" || !this.find.meaning) return null;
		const status = this.#status();
		const data = status.data;
		if (data?.available && !data.pending && !data.excluded && !status.error && this.#semantic() !== null) return null;
		const said =
			data === undefined
				? status.error === null
					? "Checking whether search by meaning is ready."
					: `Whether search by meaning is ready could not be asked: ${status.error}`
				: !data.available
					? `Search by meaning is not available right now: ${data.problem ?? "the daemon gave no reason"}. Nothing is listed rather than everything; searching for words still works.`
					: data.pending > 0
						? `${count(data.pending, "entry is", "entries are")} still being indexed and cannot be found by meaning yet; ${data.embedded} can.`
						: `Search by meaning is ready: ${count(data.embedded, "entry", "entries")} can be found by it.`;
		return banner(
			"meaning",
			status.error !== null || (data !== undefined && (!data.available || data.pending > 0)) ? "warning" : "neutral",
			ui.row(
				{ gap: "sm", align: "center", wrap: true },
				ui.text({ grow: 1 }, said),
				ctx.button(
					"Search for words instead",
					() => {
						this.find.meaning = false;
					},
					"quiet",
				),
			),
			data !== undefined && data.available && data.excluded > 0 ? ui.text({ title: "Types can turn embedding off, e.g. for bulk inventory data. Such entries are found by words, type, topic and tags." }, span(`${count(data.excluded, "entry is", "entries are")} of types left out of it.`, "muted")) : null,
			this.#semantic() === null ? heading("Type a search to find entries by meaning.") : null,
		);
	}

	/** The heading over the entries of the Tree's open topic: how many it holds, itself and below. */
	topicHead(): Node {
		const topic = this.find.topic;
		const topics = this.topics().data;
		const roots = topicTree(topics ?? []);
		const node = topic === "" ? null : findTopic(roots, topic);
		const total = topic === "" ? roots.reduce((sum, root) => sum + root.total, 0) : (node?.total ?? 0);
		return ui.row(
			{ key: "topic", gap: "sm", align: "baseline", wrap: true },
			topic === "" ? heading("All topics") : null,
			topics === undefined ? null : muted(`${count(total, "entry", "entries")}${node !== null && node.children.length > 0 ? `, ${node.own} here and ${node.total - node.own} below` : ""}`),
		);
	}

	/**
	 * What a result list says above itself on the native screen: what each instance asked did, why
	 * nothing is listed when a search by meaning cannot be made or found nothing, and which notes
	 * were left out. `counted`: also how many were found and in which order, where nothing else says.
	 */
	findings(ctx: Native, result: Results, what: "entry" | "page", counted: boolean): Children {
		const find = this.find;
		const found = result.entries.length;
		const text = this.#semantic();
		const many = what === "entry" ? "entries" : "pages";
		const said: Children[] = [];
		if (result.local !== null) said.push(answers(ctx, result.instances, result.local));
		if (result.error !== null) said.push(ui.text(span(result.error, "error")));
		if (result.blocked !== null) said.push(muted(`No ${what} is listed while the search by meaning cannot be made.`));
		else if (text !== null) {
			if (result.loading) said.push(muted(`Searching by meaning for “${text}”.`));
			else if (found > 0) said.push(muted(`${count(found, what, many)} close in meaning to “${text}”, closest first.`));
			else if (result.error === null) {
				const looser = LOOSER[find.closeness] ?? null;
				said.push(
					ui.text(`Nothing is close enough in meaning to “${text}”.`),
					ui.row(
						{ gap: "sm", wrap: true },
						looser === null
							? null
							: ctx.button(
								"Loosen",
								() => {
									this.find.closeness = looser;
								},
								"default",
								`Also list what is at least ${(CLOSENESS[looser] ?? 0.5).toFixed(2)} close instead of ${(CLOSENESS[find.closeness] ?? 0.55).toFixed(2)}`,
							),
						ctx.button("Search for these words instead", () => {
							this.find.meaning = false;
						}),
					),
				);
			}
		} else if (found === 0 && result.error === null) {
			if (result.loading) said.push(muted("Loading…"));
			else if (counted) said.push(ui.empty({ variant: "inline", title: `No ${many} match`, text: "Change or clear the filters to see more." }));
		} else if (counted && found > 0) {
			said.push(muted(`${find.notes === "only" ? count(found, "note") : count(found, what, many)}${found >= find.limit ? "+" : ""}${result.loading ? " · updating…" : ""}`));
		}
		const hidden = this.hiddenNotes(result);
		if (hidden > 0) {
			said.push(
				ui.row(
					{ gap: "sm", align: "center", wrap: true },
					ui.text(span(`${count(hidden, "note")} not shown also ${hidden === 1 ? "matches" : "match"}.`, "warning")),
					ctx.button(
						"Show them",
						() => {
							this.find.notes = "include";
						},
						"quiet",
						"List notes with the entries",
					),
				),
			);
		}
		return said;
	}

	#startInteractive(): void {
		deselectGraph(this);
		this.#preferNative = false;
		this.#webKey++;
	}

	#renderer(ctx: Native): Node {
		if (!canEmbedGraph(ctx)) {
			const url = graphUrl(this.app.conn.url, this.#graphRequest(), this.groupBy);
			return ui.button({ text: "Open web graph", size: "sm", href: url.href, actions: { click: "open" } });
		}
		return ctx.button(this.#preferNative ? "Interactive graph" : "Native graph", () => {
			if (this.#preferNative) this.#startInteractive();
			else this.#preferNative = true;
		}, "quiet", this.#preferNative ? "Switch to drag, pinch and trackpad zoom" : "Use the native graph without a web engine");
	}

	/** The graph of the newest matching entries, or the entry that was opened from it. What is drawn, and what a node is beside, is the graph's own. */
	#graph(ctx: Native): Children {
		if (this.entry.open !== null) {
			if (!this.#preferNative && canEmbedGraph(ctx)) deselectGraph(this);
			return this.entry.native(ctx, "pane", { label: "Back to the graph", run: () => void this.back() });
		}
		// The drawn graph is one surface: the keys are its own, whichever of the terminal's panes had them.
		this.focus = 0;
		if (this.#preferNative || !canEmbedGraph(ctx)) return this.#nativeGraph(ctx);
		const url = graphUrl(this.app.conn.url, this.#graphRequest(), this.groupBy);
		url.searchParams.set("embed", "graph");
		// A Tern window can lose its web process without notifying the host. Keep the
		// native rendering ready for the window that reports .sf-web.failed.
		return [
			build("web", { key: `web-graph-${this.#webKey}`, role: "graph-web", url: url.href, title: "Know graph", w: "100%", h: "60vh" }),
			ui.col({ key: "fallback", role: "graph-fallback", gap: "sm" },
				ui.row({ key: "recovery", gap: "md", align: "center", wrap: true },
					ui.text(span("Interactive view unavailable. Showing the native graph.", "warning")),
					ctx.button("Retry", () => this.#startInteractive(), "default", "Start a fresh interactive view"),
					ctx.button("Keep native", () => { this.#preferNative = true; }, "quiet", "Use the native graph next time too"),
				),
				this.#nativeGraph(ctx),
			),
		];
	}

	#nativeGraph(ctx: Native): Children {
		const answer = this.graph();
		const data = answer.data;
		if (!data?.nodes.length) deselectGraph(this);
		return [
			answer.error === null ? null : ui.text({ key: "error" }, span(answer.error, "error")),
			data === undefined && answer.error === null ? ui.shimmer({ key: "loading" }, "Loading the graph") : null,
			data?.truncated === true ? ui.text({ key: "more" }, span(`More entries match than the newest ${this.graphLimit} that are shown. Raise Nodes, or narrow the filters.`, "warning")) : null,
			data === undefined
				? null
				: data.nodes.length === 0
					? ui.empty({ key: "none", variant: "inline", title: "No entries match", text: "Change or clear the filters to see more." })
					: ui.col(
						{ key: "graph" },
						drawGraph(ctx, data.nodes, entry => this.openEntry({ id: entry.id, instance: entry.home, revision: null })),
					),
		];
	}
}
