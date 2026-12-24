/**
 * What the native Knowledge screen is drawn with: the pieces its page and the entry beside it
 * share, after the web UI's (web/src/views/knowledge). Nothing here knows the page's state but
 * `Typed` and `Paged`, which hold what is typed and which page of a list shows.
 */
import { isRecord } from "@know/config";
import type { EntryResult, InstanceAnswer, TopicCount } from "@know/protocol";
import { type Children, type Node, span, type Tone, ui } from "@stencil-hq/tern";
import { count, elapsed, when } from "../format.ts";
import type { App } from "../tui/app.ts";
import { entryLabel, NOTE_TYPE, scoreText } from "../tui/show.ts";
import { oneLine } from "../tui/term/text.ts";
import type { Native } from "./ui.ts";

/** How long after the last keystroke what is typed in a filter is applied. */
const COMMIT_AFTER_MS = 350;
/** With this many top-level topics or fewer, they start out open. */
const OPEN_ROOTS = 8;
/** Text longer than this gets lines of its own. */
const LONG_TEXT = 90;
const URL_ONLY = /^https?:\/\/\S+$/;

/** A key is one level of a node's dotted id: a topic or a field path takes no dot along. */
export function keyFor(text: string): string {
	return text.replaceAll(".", "/");
}

/** An imported copy has the id of its original, so the two can be in one list: where it is kept tells them apart. */
function entryKey(entry: Pick<EntryResult, "id" | "home">): string {
	return keyFor(`${entry.home ?? ""} ${entry.id}`);
}

export function muted(text: string): Node {
	return ui.text(span(text, "muted"));
}

export function heading(text: string): Node {
	return ui.text(span(text, "strong"));
}

/** What the reader has to know before reading on, in the tone of what it says. */
export function banner(key: string, tone: Tone, ...children: Children[]): Node {
	return ui.card({ key, tone }, ui.col({ gap: "xs" }, ...children));
}

/** Words that go somewhere in the program: drawn as a link, though no address stands behind them. */
export function link(ctx: Native, label: string, run: () => void, title?: string): Node {
	return ui.text(
		{
			title,
			onClick: () => {
				run();
				ctx.app.redraw();
			},
		},
		span(label, "link"),
	);
}

/** `label  value`, the labels of facts that follow each other in one column. */
export function fact(label: string, value: Children, hint?: string): Node {
	return ui.row({ gap: "sm", align: "baseline" }, ui.text({ min: { w: "16ch" }, max: { w: "16ch" }, shrink: 0, title: hint }, span(label, "muted")), ui.row({ gap: "xs", align: "center", wrap: true, grow: 1 }, value));
}

/** The scope of something not everyone may read, a badge per selector; nothing for what everyone may. */
export function scopeBadges(scope: readonly string[], always = false): Node[] {
	return !always && scope.length === 1 && scope[0] === "*" ? [] : scope.map(selector => ui.badge({ tone: selector === "*" ? "neutral" : "info" }, selector));
}

/** What has to be known about an entry before its title is believed: that it is a note, retired, out of scope, kept elsewhere or a copy. */
export function entryBadges(app: App, entry: EntryResult): Node[] {
	const marks: Node[] = [];
	if (entry.type === NOTE_TYPE) marks.push(ui.badge({ tone: entry.retired ? "muted" : "warning", title: "A note is what someone thought worth knowing, before anyone reviewed it" }, entry.retired ? "note, resolved" : "note, unreviewed"));
	else if (entry.retired) marks.push(ui.badge({ tone: "warning", title: "What it describes no longer exists or holds" }, "retired"));
	if (entry.restricted) marks.push(ui.badge({ tone: "warning", title: "Outside your scope: it can be found, not read" }, "restricted"));
	if (entry.home !== null) {
		const name = app.peerName(entry.home);
		marks.push(ui.badge({ tone: "accent", title: `Kept on the linked instance ${name} and read there` }, `on ${name}`));
	}
	if (entry.imported !== null) marks.push(ui.badge({ tone: "muted", title: "A copy of an entry of a linked instance, imported here" }, "imported"));
	if (entry.branch !== null) marks.push(ui.badge({ tone: "pending", title: `Written on branch ${entry.branch.branch} of ${entry.branch.project}, which is not merged` }, `branch ${entry.branch.branch}`));
	return marks;
}

/** How close a result is in meaning to what was searched for. */
function similarity(entry: EntryResult): Node | null {
	return entry.similarity === undefined ? null : ui.badge({ tone: "neutral", title: "How close this entry is in meaning to the search text: 1 is the same, and unrelated text still scores about 0.45" }, `closeness ${entry.similarity.toFixed(2)}`);
}

/** An entry in a result list: what it is, where it is filed, who recorded it and how far it is believed. */
export function entryRow(ctx: Native, entry: EntryResult, selected: boolean, open: () => void): Node {
	const note = entry.type === NOTE_TYPE;
	return ui.col(
		{
			key: entryKey(entry),
			role: selected ? "selected" : "result",
			gap: "xs",
			onClick: () => {
				ctx.blur();
				open();
			},
		},
		ui.row({ gap: "sm", align: "start", justify: "between" }, ui.text({ grow: 1 }, span(entry.restricted ? "Restricted entry" : entry.title, "strong")), ui.row({ gap: "xs", align: "center", shrink: 0 }, similarity(entry), muted(`${elapsed(entry.revised_at)} ago`))),
		entry.summary === null ? null : ui.text({ lines: 2 }, span(oneLine(entry.summary), "muted")),
		ui.row(
			{ gap: "xs", align: "center", wrap: true },
			entryBadges(ctx.app, entry),
			ui.text(span(entry.topic, "mono muted")),
			note ? null : muted(entry.type),
			entry.revision > 1 && !note ? ui.text({ title: `Last revised by ${entry.revised_by.handle}` }, span(`revision ${entry.revision}`, "muted")) : null,
			entry.tags.map(tag => ui.badge({ tone: "neutral" }, `#${tag}`)),
		),
		// A note's confidence is nobody's judgement yet.
		ui.row({ gap: "xs", align: "center", wrap: true }, muted(entry.created_by.handle), scopeBadges(entry.scope), note ? null : muted(scoreText(entry))),
	);
}

/** A page in a wiki index: its title is the way to it. */
export function pageItem(ctx: Native, entry: EntryResult, open: (entry: EntryResult) => void): Node {
	return ui.col(
		{
			key: entryKey(entry),
			role: "result",
			gap: "none",
			onClick: () => {
				ctx.blur();
				open(entry);
			},
		},
		ui.row({ gap: "xs", align: "center", wrap: true }, ui.text(span(entry.restricted ? "Restricted entry" : entry.title, "link")), entryBadges(ctx.app, entry), entry.type === NOTE_TYPE ? null : muted(entry.type), similarity(entry), muted(`${elapsed(entry.revised_at)} ago`)),
		entry.summary === null ? null : ui.text({ lines: 2 }, span(oneLine(entry.summary), "muted")),
	);
}

const ANSWER_WORDS: Record<Exclude<InstanceAnswer["status"], "answered">, string> = {
	refused: "refused",
	unreachable: "could not be reached",
	timeout: "did not answer in time",
	skipped: "was not asked, because it could not be reached a moment ago",
};

/**
 * Above the results of a search that went to other instances: what each of them did. One that
 * did not answer is said as plainly as one that did: its entries are missing from the list.
 */
export function answers(ctx: Native, list: readonly InstanceAnswer[], local: boolean): Node {
	return ui.row(
		{ key: "answers", gap: "sm", align: "center", wrap: true },
		muted(local ? "This instance and" : "Not this instance, only"),
		list.length === 0 ? muted("no other: none of the instances asked for is linked.") : null,
		list.map(answer =>
			ui.row(
				{ gap: "xs", align: "center" },
				ui.badge({ tone: "accent", title: answer.status === "answered" ? `Answered in ${answer.ms} ms` : (answer.error ?? undefined) }, answer.name),
				answer.status === "answered" ? muted(count(answer.entries, "entry", "entries")) : ui.text(span(`${ANSWER_WORDS[answer.status]}${answer.status === "refused" && answer.error !== null ? `: ${answer.error}` : ""}`, "warning")),
			),
		),
		link(ctx, "Linked instances", () => ctx.app.go({ view: "people" }), "Who this instance is linked with"),
	);
}

export interface TopicNode {
	/** The whole topic, e.g. `know.daemon`. */
	topic: string;
	/** Its last segment. */
	name: string;
	/** Entries filed under exactly this topic. */
	own: number;
	/** Its own entries and those of every topic below it. */
	total: number;
	children: TopicNode[];
}

/** The tree the counts describe, by name at every level. A topic that only others lie below still gets a node. */
export function topicTree(counts: readonly TopicCount[]): TopicNode[] {
	const roots: TopicNode[] = [];
	const nodes = new Map<string, TopicNode>();
	const nodeFor = (topic: string): TopicNode => {
		const known = nodes.get(topic);
		if (known !== undefined) return known;
		const cut = topic.lastIndexOf(".");
		const node: TopicNode = { topic, name: topic.slice(cut + 1), own: 0, total: 0, children: [] };
		nodes.set(topic, node);
		(cut < 0 ? roots : nodeFor(topic.slice(0, cut)).children).push(node);
		return node;
	};
	for (const { topic, entries } of counts) nodeFor(topic).own += entries;
	const finish = (level: TopicNode[]): number => {
		level.sort((a, b) => a.name.localeCompare(b.name));
		let sum = 0;
		for (const node of level) {
			node.total = node.own + finish(node.children);
			sum += node.total;
		}
		return sum;
	};
	finish(roots);
	return roots;
}

/** The node of `topic`, if any entry lies at or below it. */
export function findTopic(roots: readonly TopicNode[], topic: string): TopicNode | null {
	let level = roots;
	let found: TopicNode | null = null;
	let prefix = "";
	for (const segment of topic.split(".")) {
		prefix = prefix === "" ? segment : `${prefix}.${segment}`;
		found = level.find(node => node.topic === prefix) ?? null;
		if (found === null) return null;
		level = found.children;
	}
	return found;
}

/** Whether `topic` is `ancestor` or lies below it. */
export function isWithin(topic: string, ancestor: string): boolean {
	return topic === ancestor || topic.startsWith(`${ancestor}.`);
}

/**
 * The visible part of a topic rail changes only when its data, selection or expansion changes.
 * Keeping it by the expansion map lets both rails for a view share the same traversal.
 */
interface VisibleTopics {
	roots: readonly TopicNode[];
	selected: string;
	rows: TopicNode[];
	selectedAt: number;
	expanded(node: TopicNode, depth: number): boolean;
}

const visibleTopics = new WeakMap<Map<string, boolean>, VisibleTopics>();

function topicsVisible(roots: readonly TopicNode[], selected: string, toggled: Map<string, boolean>): VisibleTopics {
	const cached = visibleTopics.get(toggled);
	if (cached?.roots === roots && cached.selected === selected) return cached;
	const rows: TopicNode[] = [{ name: "All topics", topic: "", total: roots.reduce((sum, node) => sum + node.total, 0), own: 0, children: [] }];
	let selectedAt = selected === "" ? 0 : -1;
	const expanded = (node: TopicNode, depth: number): boolean =>
		toggled.get(node.topic) ?? ((selected !== "" && isWithin(selected, node.topic)) || (depth === 0 && roots.length <= OPEN_ROOTS));
	const level = (nodes: readonly TopicNode[], depth: number): void => {
		for (const node of nodes) {
			if (node.topic === selected) selectedAt = rows.length;
			rows.push(node);
			if (node.children.length > 0 && expanded(node, depth)) level(node.children, depth + 1);
		}
	};
	level(roots, 0);
	const result = { roots, selected, rows, selectedAt, expanded };
	visibleTopics.set(toggled, result);
	return result;
}

/**
 * A topic hierarchy, with its visible rows paged so a broad tree does not mount one control per
 * topic. The selected topic remains on screen, including when it is deep in the hierarchy.
 */
export function topicRail(ctx: Native, roots: readonly TopicNode[], selected: string, toggled: Map<string, boolean>, pick: (topic: string) => void, paged: Paged): Node {
	const { rows: visible, selectedAt, expanded } = topicsVisible(roots, selected, toggled);
	const from = paged.start(visible.length, selectedAt < 0 ? 0 : selectedAt);
	const rows = visible.slice(from, from + paged.size).map(node => {
		const { topic, name, total } = node;
		const depth = topic === "" ? 0 : topic.split(".").length - 1;
		const open = node.children.length === 0 ? null : expanded(node, depth);
		return ui.row(
			{ key: topic === "" ? "#all" : keyFor(topic), role: topic === selected ? "selected" : "result", gap: "xs", align: "center" },
			ui.text("\u2003".repeat(depth) + (open === null ? "\u2003\u2002" : "")),
			open === null
				? null
				: ui.button({
					size: "sm",
					variant: "quiet",
					icon: open ? "chev" : "chev-r",
					aria: `${open ? "Close" : "Open"} ${topic}`,
					onClick: () => {
						toggled.set(topic, !open);
						visibleTopics.delete(toggled);
						ctx.app.redraw();
					},
				}),
			ui.text(
				{
					grow: 1,
					truncate: "end",
					title: topic === "" ? undefined : `${topic}: ${node.own} here, ${total - node.own} below`,
					onClick: () => {
						ctx.blur();
						pick(topic);
					},
				},
				span(name, topic === selected ? "strong" : undefined),
			),
			muted(String(total)),
		);
	});
	return ui.col({ gap: "none" }, rows, paged.node(ctx, visible.length, "topics"));
}

/**
 * A filter that is typed: applied a moment after the typing stops and at once on Enter, and held
 * back while `problem` says it cannot be sent. A value applied from elsewhere (a topic that was
 * clicked, the filters cleared) replaces what is typed.
 */
export class Typed {
	#draft = "";
	#seen: string | null = null;
	#timer: Timer | undefined;

	constructor(
		readonly key: string,
		readonly placeholder: string,
		/** The text that is applied now. */
		readonly applied: () => string,
		readonly apply: (text: string) => void,
		readonly problem: (typed: string) => string | null = () => null,
	) { }

	/** Why what is typed is not applied, or null. Read after `node`, which takes in what was applied from elsewhere. */
	get wrong(): string | null {
		const typed = this.#draft.trim();
		return typed === "" ? null : this.problem(typed);
	}

	#commit(): void {
		clearTimeout(this.#timer);
		const typed = this.#draft.trim();
		if (this.wrong !== null || typed === this.applied().trim()) return;
		this.#seen = typed;
		this.apply(typed);
	}

	node(ctx: Native): Node {
		const applied = this.applied();
		if (this.#seen !== applied) {
			this.#seen = applied;
			this.#draft = applied;
		}
		return ctx.input(
			this.key,
			this.#draft,
			next => {
				this.#draft = next;
				clearTimeout(this.#timer);
				this.#timer = setTimeout(() => {
					this.#commit();
					ctx.app.redraw();
				}, COMMIT_AFTER_MS);
			},
			{ placeholder: this.placeholder, submit: () => this.#commit() },
		);
	}
}

/** A long list a page at a time: the page follows a selection that keys moved, and the pager turns it without selecting. */
export class Paged {
	#page = 0;
	#index = -1;

	constructor(readonly size: number) { }

	/** Where the page starts among `total` items, of which the one at `index` is selected. */
	start(total: number, index = 0): number {
		if (index !== this.#index) {
			this.#index = index;
			this.#page = Math.floor(index / this.size);
		}
		this.#page = Math.max(0, Math.min(this.#page, Math.ceil(total / this.size) - 1));
		return this.#page * this.size;
	}

	/** The pager under the list; nothing while one page holds it all. `label`: what the items are, plural. */
	node(ctx: Native, total: number, label: string): Node | null {
		if (total <= this.size) return null;
		return ui.pager({
			key: "pager",
			page: this.#page + 1,
			total,
			size: this.size,
			label,
			onChange: ({ value }) => {
				if (typeof value === "number") this.#page = value - 1;
				ctx.app.redraw();
			},
		});
	}
}

type Schema = Record<string, unknown>;

interface DataField {
	/** Dot-separated from the root of the data, arrays being transparent: how reference fields are named. */
	path: string;
	label: string;
	/** The schema's description of the field. */
	hint: string | null;
	value: unknown;
	schema: Schema | null;
}

/** What the references in an entry's data lead to. */
export interface Refs {
	/** The type each reference of the shown revision must have, by `<field path>\n<entry id>`. */
	types: ReadonlyMap<string, string>;
	/** The referenced entries, as far as they are known. */
	entries: ReadonlyMap<string, EntryResult>;
	open(id: string): void;
}

/** Whether a value needs lines of its own: long or multi-line text, a list, or a nested object. */
function isBlock(value: unknown): boolean {
	if (typeof value === "string") return value.length > LONG_TEXT || value.includes("\n");
	if (Array.isArray(value)) return value.length > 0;
	return isRecord(value) && Object.keys(value).length > 0;
}

function labelOf(key: string, schema: Schema | null): string {
	const title = schema?.title;
	if (typeof title === "string" && title.trim() !== "") return title;
	const words = key
		.replace(/[_-]+/g, " ")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.trim();
	return words === "" ? key : words.charAt(0).toUpperCase() + words.slice(1);
}

function fieldsOf(data: Record<string, unknown>, schema: Schema | null, path: string): DataField[] {
	const declared = schema?.properties;
	const properties: Schema = isRecord(declared) ? declared : {};
	// The schema's order first: it is the order the type's author gave the fields.
	const keys = new Set([...Object.keys(properties).filter(key => Object.hasOwn(data, key)), ...Object.keys(data)]);
	return [...keys].map(key => {
		const node = properties[key];
		const child = isRecord(node) ? node : null;
		const description = child?.description;
		return { path: path === "" ? key : `${path}.${key}`, label: labelOf(key, child), hint: typeof description === "string" && description.trim() !== "" ? description : null, value: data[key], schema: child };
	});
}

/** A value the entry does not carry, or carries empty. */
function none(what: string): Node {
	return ui.text(span(what, "muted em"));
}

/** `key`: names the value among everything the view shows, for text that folds. */
function valueNode(ctx: Native, value: unknown, schema: Schema | null, path: string, refs: Refs, key: string): Node {
	if (value === null || value === undefined) return none("none");
	if (typeof value === "string") {
		const id = value.toLowerCase();
		const type = refs.types.get(`${path}\n${id}`);
		if (type !== undefined) {
			const target = refs.entries.get(id);
			return ui.row({ gap: "xs", align: "center", wrap: true }, link(ctx, target === undefined ? `${type} ${id.slice(0, 8)}` : entryLabel(target), () => refs.open(id)), target === undefined ? null : muted(type), target?.retired === true ? ui.badge({ tone: "warning" }, "retired") : null);
		}
		if (URL_ONLY.test(value)) return ui.text(span(value, "link", { href: value }));
		if (schema?.format === "date-time" && !Number.isNaN(Date.parse(value))) return ui.text(when(value));
		// A short field is a value, not prose: an underscore or a star in it is part of the value, so it is shown as written.
		if (!isBlock(value)) return value === "" ? none("empty") : ui.text(value);
		return ctx.markdown(value, key);
	}
	if (typeof value === "boolean") return ui.text(value ? "yes" : "no");
	if (Array.isArray(value)) {
		if (value.length === 0) return none("none");
		const declared = schema?.items;
		const items = isRecord(declared) ? declared : null;
		return ui.col(
			{ gap: "xs" },
			value.map((item: unknown, index) => ui.row({ gap: "xs", align: "baseline" }, muted("•"), ui.col({ grow: 1 }, valueNode(ctx, item, items, path, refs, `${key}/${index}`)))),
		);
	}
	if (isRecord(value)) {
		const fields = fieldsOf(value, schema, path);
		return fields.length === 0 ? none("none") : fieldsNode(ctx, fields, refs, key);
	}
	return ui.text(String(value));
}

function fieldsNode(ctx: Native, fields: readonly DataField[], refs: Refs, key: string): Node {
	return ui.col(
		{ gap: "xs" },
		fields.map(field => {
			const value = valueNode(ctx, field.value, field.schema, field.path, refs, `${key}/${keyFor(field.path)}`);
			return isBlock(field.value) ? ui.col({ gap: "xs" }, ui.text({ title: field.hint ?? undefined }, span(field.label, "muted strong")), value) : fact(field.label, value, field.hint ?? undefined);
		}),
	);
}

/**
 * An entry's data laid out by its type's schema: fields in the schema's order under the schema's
 * titles, long text as prose, lists as lists, nested objects as nested fields and references as
 * links to the entries they name. Without the schema the values alone decide. `facts`: every
 * field in one list, for a pane. `document`: the short fields first, then each long text, list or
 * nested object as a section of its own, for a page. `key`: names the entry and its revision.
 */
export function entryData(ctx: Native, key: string, data: Record<string, unknown>, schema: Schema | null, refs: Refs, layout: "facts" | "document"): Node {
	const fields = fieldsOf(data, schema, "");
	if (fields.length === 0) return muted("This entry holds no data besides its title.");
	const sections = layout === "document" ? fields.filter(field => isBlock(field.value)) : [];
	const facts = layout === "document" ? fields.filter(field => !isBlock(field.value)) : fields;
	return ui.col(
		{ gap: "md" },
		facts.length === 0 ? null : fieldsNode(ctx, facts, refs, key),
		sections.map(field => ui.col({ gap: "xs" }, heading(field.label), field.hint === null ? null : muted(field.hint), valueNode(ctx, field.value, field.schema, field.path, refs, `${key}/${keyFor(field.path)}`))),
	);
}
