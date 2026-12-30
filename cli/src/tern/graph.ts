/**
 * The entries the filters match as a node-link diagram, native in Tern: nodes are entries, edges the
 * references between them, sized, tinted and gathered as the web UI's graph is
 * (`web/src/views/knowledge/graph.tsx`). The layout is the web UI's own (`layout.ts`); the drawing is
 * its canvas (`scene.ts`) restated as SVG, since that file is bound to the DOM and TSP has no canvas.
 *
 * The picture is one `image` node showing an `image/svg+xml` blob, which Tern mounts as live SVG: it
 * stays sharp at any size and follows the pane's theme through `var(--fg)`, `var(--muted)`,
 * `var(--surface)`, `var(--accent)` and `var(--error)`. For that it carries no `<style>` element and
 * no `style` attribute, and stays under the 256 KiB Tern takes: what is out of view is left out, and
 * past that the arrowheads and then the references themselves, which is said beside the picture.
 *
 * `ctx.blob(bytes, mime)` is counted on for this, as `Session.blob` of `@stencil-hq/tern` does it:
 * it is synchronous, takes the bytes as they are with their MIME type (`image/svg+xml` here),
 * writes them to Tern before the frame that names them, and returns the id an `image` node's `blob`
 * prop takes, the lowercase hex SHA-256 of the bytes. The same bytes give the same id and are sent
 * once a session. It is called only when what the picture shows has changed, never per frame.
 *
 * Nodes take their own clicks in the grid above the image. A background click clears selection;
 * only the context menu opens the static image. TSP has no pointer-move or wheel events, so
 * the interactive view uses the web canvas for direct manipulation.
 */
import type { EntryEdge, EntryResult } from "@know/protocol";
import { node as build, type Node, type Span, span, ui } from "@stencil-hq/tern";
import { Layout, type LayoutNode } from "../../../web/src/views/knowledge/layout.ts";
import { count } from "../format.ts";
import type { View } from "../tui/app.ts";
import { entryLabel, scoreText, weight } from "../tui/show.ts";
import type { KeyEvent } from "../tui/term/input.ts";
import type { Native } from "./ui.ts";

// How the web UI sizes and tints a node (graph.tsx).
/** How many of the most connected entries the panel lists. */
const HUBS = 8;
const ZOOM_STEP = 1.4;
/** The radius of an entry that nothing shown refers to. */
const RADIUS_MIN = 5;
/** Added per square root of the references to an entry, so a hub stands out without dwarfing the rest. */
const RADIUS_STEP = 3.2;
const RADIUS_MAX = 22;
/** How solid the least weighty entry is drawn: pale, but plainly there. */
const OPACITY_MIN = 0.35;
/** The least an entry can weigh, and the weight from which it is drawn solid. */
const WEIGHT_MIN = 0.5;
const WEIGHT_SOLID = 3;

// How its canvas draws them (scene.ts).
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 8;
/** As far in as fitting goes: a handful of nodes should not fill the picture. */
const FIT_ZOOM_MAX = 1.6;
const FIT_MARGIN = 48;
/** From this zoom on, label every node that has room. */
const LABEL_ZOOM = 1.1;
/** Zoomed out, prioritise the largest nodes; among nodes of one size, the most solid. */
const PROMINENT = 14;
const LABEL_MAX = 34;
/** How much is left of what does not belong to the highlighted node, group or search. */
const FADED = 0.14;
const KEY_PAN = 60;
const KEY_ZOOM = 1.25;
/** Below this many references every one gets an arrowhead; above, only the highlighted ones. */
const ARROWS_MAX = 1500;

// What only the native picture needs.
/** A terminal cell in the picture's units, which are CSS pixels when a cell is this size. Only the picture's shape hangs on it. */
const CELL_W = 8;
const CELL_H = 17;
/** How much of the width the picture takes beside its panel. */
const WIDE = 0.66;
/** Leave room for the workspace header, controls and the filter bar. */
const LINES_MIN = 18;
const LINES_MAX = 32;
/** The side of a cell of the grid that takes clicks, about; and how many cells a side at the most. */
const HIT = 14;
const HIT_COLS = 64;
const HIT_ROWS = 40;
/** The bytes a picture may come to: Tern takes an SVG of 256 KiB. */
const SVG_MAX = 240_000;
/** Time a changed graph may spend settling before it is shown, and per turn of the event loop after that. */
const WARM_MS = 80;
const SETTLE_MS = 40;
/** How far a press on Move takes the node, in the picture's units, and how many steps its neighbours get to follow. */
const MOVE = 40;
const MOVE_STEPS = 30;
/** How many matches the search lists, and up to how many it names in the picture. */
const FOUND = 8;
const NAMED = 24;
/** How many groups the legend lists before it asks. */
const LEGEND = 24;

const HELP =
	"Select a node to see its connections, then select it again to read the entry. Focus centers it and zooms in. Move repositions it in the layout. Larger nodes have more incoming references; more solid nodes carry more weight. An arrow points to the entry referred to. A dashed outline marks an entry outside your scope and a strike marks a retired one.";

type Grouping = "type" | "topic";

interface Group {
	key: string;
	color: string;
	entries: number;
}

interface Item {
	entry: EntryResult;
	label: string;
	/** What a search is matched against. */
	hay: string;
	/** Index into the groups. */
	group: number;
	/** How solid it is drawn, from 0 to 1. */
	opacity: number;
	at: LayoutNode;
	/** Where it was last drawn, in the picture's units. */
	sx: number;
	sy: number;
	sr: number;
}

interface Edge {
	source: Item;
	target: Item;
	via: string;
}

interface Picture {
	/** Everything the picture shows, to tell when it has to be drawn again. */
	key: string;
	blob: string;
	/** The cells over it that take the clicks. */
	hits: Node;
	/** References in view that did not fit into it. */
	skipped: number;
}

/** What the view showing the graph is asked: the references `entry.graph` answered with, and what gathers the nodes. */
interface Source {
	graph(): { data: { edges: readonly EntryEdge[] } | undefined };
	groupBy: Grouping;
}

function isSource(view: object): view is Source {
	return "graph" in view && typeof view.graph === "function" && "groupBy" in view && (view.groupBy === "type" || view.groupBy === "topic");
}

const encoder = new TextEncoder();

/**
 * What groups the nodes. By topic it is one level below what all of them share: under `know` the
 * groups are `know.daemon`, `know.web` and so on, whatever depth the entries themselves sit at.
 */
function groupKeys(entries: readonly EntryResult[], grouping: Grouping): string[] {
	if (grouping === "type") return entries.map(entry => entry.type);
	const paths = entries.map(entry => entry.topic.split("."));
	const first = paths[0] ?? [];
	let shared = 0;
	while (shared < first.length && paths.every(path => path[shared] === first[shared])) shared += 1;
	return paths.map(path => path.slice(0, shared + 1).join("."));
}

/** The web UI's `hsl(h 58% 52%)`, hues a golden angle apart, as the hex any SVG reader takes. */
function hue(index: number): string {
	const h = Math.round((index * 137.508 + 215) % 360);
	const l = 0.52;
	const a = 0.58 * Math.min(l, 1 - l);
	const part = (n: number): string => {
		const k = (n + h / 30) % 12;
		return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
			.toString(16)
			.padStart(2, "0");
	};
	return `#${part(0)}${part(8)}${part(4)}`;
}

/**
 * The references among `entries` as their data holds them, for a view that has no `entry.graph`
 * answer to give: a field, at any depth, holding the id of another entry shown. An entry that
 * cannot be read shows none of its own.
 */
function derived(entries: readonly EntryResult[], shown: ReadonlySet<string>): EntryEdge[] {
	const edges = new Map<string, EntryEdge>();
	const walk = (from: string, value: unknown, via: string): void => {
		if (typeof value === "string") {
			if (via === "" || value.length !== 36) return;
			const to = value.toLowerCase();
			if (shown.has(to)) edges.set(`${from}\n${via}\n${to}`, { from, to, via });
		} else if (Array.isArray(value)) {
			for (const each of value) walk(from, each, via);
		} else if (typeof value === "object" && value !== null) {
			for (const [name, child] of Object.entries(value)) walk(from, child, via === "" ? name : `${via}.${name}`);
		}
	};
	for (const entry of entries) if (!entry.restricted) walk(entry.id, entry.data, "");
	return [...edges.values()];
}

/** Whether two answers hold the same entry as far as the graph shows it. */
function sameEntry(a: EntryResult, b: EntryResult | undefined): boolean {
	if (a === b) return true;
	return b !== undefined && a.id === b.id && a.revision === b.revision && a.retired === b.retired && a.restricted === b.restricted && a.upvotes === b.upvotes && a.confidence === b.confidence;
}

function sameEdges(a: readonly EntryEdge[] | null, b: readonly EntryEdge[] | null): boolean {
	if (a === b) return true;
	if (a === null || b === null || a.length !== b.length) return false;
	return a.every((edge, index) => {
		const other = b[index];
		return other !== undefined && edge.from === other.from && edge.to === other.to && edge.via === other.via;
	});
}

function clip(label: string): string {
	return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

/** Text as XML takes it: the characters it reserves escaped, those it forbids dropped. */
function xml(text: string): string {
	return text
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/** A coordinate, to a tenth of a unit. */
function n(value: number): string {
	return String(Math.round(value * 10) / 10);
}

/** A reference as path data, from rim to rim, with an arrowhead of `head` units at the referenced end (0: none). */
function trace({ source, target }: Edge, head: number): string {
	const dx = target.sx - source.sx;
	const dy = target.sy - source.sy;
	const length = Math.hypot(dx, dy);
	if (length <= source.sr + target.sr) return "";
	const ux = dx / length;
	const uy = dy / length;
	const endX = target.sx - ux * target.sr;
	const endY = target.sy - uy * target.sr;
	const line = `M${n(source.sx + ux * source.sr)} ${n(source.sy + uy * source.sr)}L${n(endX)} ${n(endY)}`;
	if (head === 0 || length < source.sr + target.sr + head * 2) return line;
	const backX = endX - ux * head;
	const backY = endY - uy * head;
	return `${line}M${n(endX)} ${n(endY)}L${n(backX - uy * head * 0.45)} ${n(backY + ux * head * 0.45)}L${n(backX + uy * head * 0.45)} ${n(backY - ux * head * 0.45)}Z`;
}

/** One view's graph: what it shows, where its nodes lie, how it is looked at and what is selected in it. */
class Graph {
	readonly #layout = new Layout();
	readonly #redraw: () => void;
	#entries: readonly EntryResult[] = [];
	/** The references as they were given; null when they were read out of the entries. */
	#given: readonly EntryEdge[] | null = null;
	#grouping: Grouping | null = null;
	#items: Item[] = [];
	#byId = new Map<string, Item>();
	/** The references between two entries shown, one to itself among them. */
	#refs: EntryEdge[] = [];
	#edges: Edge[] = [];
	#linked = new Map<Item, Set<Item>>();
	#prominent = new Set<Item>();
	#groups: Group[] = [];
	#hubs: { item: Item; references: number }[] = [];
	#selected: string | null = null;
	/** The group picked in the legend, by key: the others fade. */
	#focused: string | null = null;
	#query = "";
	/** The node Move has taken out of the layout's hands. */
	#held: string | null = null;
	#legendAll = false;
	#open: (entry: EntryResult) => void = () => { };
	#width = 0;
	#height = 0;
	#zoom = 1;
	#tx = 0;
	#ty = 0;
	/** The view follows the graph until the user pans, zooms or moves a node. */
	#fitting = true;
	/** Counts what changes the picture other than how it is looked at: the graph, and where its nodes lie. */
	#version = 0;
	#timer: Timer | undefined;
	/** The surface the blobs below were sent to: another one has none of them. */
	#ctx: Native | null = null;
	#picture: Picture | null = null;
	readonly #swatches = new Map<string, string>();

	constructor(redraw: () => void) {
		this.#redraw = redraw;
	}

	deselect(): boolean {
		if (this.#selected === null) return false;
		this.#pick(null);
		return true;
	}

	/** The web canvas's keys. False for a key that is not the graph's, and while there is no graph to look at. */
	key(name: string): boolean {
		if (this.#items.length === 0) return false;
		switch (name) {
			case "left":
				this.#pan(KEY_PAN, 0);
				return true;
			case "right":
				this.#pan(-KEY_PAN, 0);
				return true;
			case "up":
				this.#pan(0, KEY_PAN);
				return true;
			case "down":
				this.#pan(0, -KEY_PAN);
				return true;
			case "enter": {
				const item = this.#item();
				if (!item) return false;
				this.#open(item.entry);
				return true;
			}
			case "+":
			case "=":
				this.#zoomBy(KEY_ZOOM);
				return true;
			case "-":
				this.#zoomBy(1 / KEY_ZOOM);
				return true;
			case "0":
				this.#fitting = true;
				return true;
			case "esc":
				return this.deselect();
			default:
				return false;
		}
	}

	render(ctx: Native, entries: readonly EntryResult[], given: readonly EntryEdge[] | null, grouping: Grouping, open: (entry: EntryResult) => void): Node {
		this.#open = open;
		if (ctx !== this.#ctx) {
			this.#ctx = ctx;
			this.#picture = null;
			this.#swatches.clear();
		}
		this.#sync(entries, given, grouping);
		if (this.#items.length === 0) return ui.text(span("No entries match.", "muted"));
		const wide = !ctx.compact;
		const width = Math.max(30, wide ? Math.round(ctx.cols * WIDE) : ctx.cols) * CELL_W;
		this.#frame(width, Math.min(Math.max(LINES_MIN, Math.min(LINES_MAX, ctx.rows - 19)) * CELL_H, Math.max(width, 320)));
		const picture = this.#paint(ctx);
		const nodes = this.#items.length;
		const edges = this.#refs.length;
		const drawing = ui.col(
			{ key: "drawing", gap: "sm", ...(wide ? { grow: 1, basis: WIDE } : {}) },
			ui.row(
				{ gap: "md", wrap: true, align: "baseline" },
				ui.text(span(`${count(nodes, "entry", "entries")}, ${count(edges, "reference")}`, "muted")),
				picture.skipped > 0 && ui.text(span(`${count(picture.skipped, "reference")} in view did not fit into the picture: zoom in or narrow the filters to see them.`, "warning")),
				this.#layout.active && ui.text(span("Arranging…", "muted")),
			),
			this.#controls(),
			// Twice the size it is drawn for, so that Tern always shrinks it to the width there is: the cells over it then cover it exactly.
			build(
				"image",
				{
					key: "picture",
					role: "graph",
					blob: picture.blob,
					title: "Select a node, or click the background to deselect. Arrows pan, + / − zoom, 0 fits.",
					onClick: this.#tap(() => this.#pick(null)),
					actions: { menu: [{ id: "zoom", label: "View as image" }] },
					alt: `Graph of ${count(nodes, "entry", "entries")} and ${count(edges, "reference")}. The panel ${wide ? "beside" : "under"} it lists the groups and the most connected entries.`,
					w: this.#width * 2,
					h: this.#height * 2,
				},
				picture.hits,
			),
		);
		const about = ui.col({ key: "about", gap: "md", ...(wide ? { basis: 0.3 } : {}) }, this.#chosen(ctx), this.#find(ctx), this.#legend(ctx, grouping), this.#connected());
		return wide ? ui.row({ gap: "lg", align: "start" }, drawing, about) : ui.col({ gap: "md" }, drawing, about);
	}

	/** Takes the graph to show. One that is the same as before leaves everything as it is. */
	#sync(entries: readonly EntryResult[], given: readonly EntryEdge[] | null, grouping: Grouping): void {
		const before = this.#entries;
		if (grouping === this.#grouping && entries.length === before.length && entries.every((entry, index) => sameEntry(entry, before[index])) && sameEdges(given, this.#given)) return;
		const regrouped = this.#grouping !== null && grouping !== this.#grouping;
		this.#entries = entries;
		this.#given = given;
		this.#grouping = grouping;
		const shown = new Set(entries.map(entry => entry.id));
		this.#refs = given === null ? derived(entries, shown) : given.filter(edge => shown.has(edge.from) && shown.has(edge.to));
		const keys = groupKeys(entries, grouping);
		const sizes = new Map<string, number>();
		for (const key of keys) sizes.set(key, (sizes.get(key) ?? 0) + 1);
		// Biggest first: it gets the middle of the layout and the first colour.
		this.#groups = [...sizes].sort(([a, sizeA], [b, sizeB]) => sizeB - sizeA || a.localeCompare(b)).map(([key, size], index) => ({ key, color: hue(index), entries: size }));
		const indexOf = new Map(this.#groups.map((group, index) => [group.key, index]));
		const degree = new Map<string, number>();
		// References to an entry from the others shown: what its node is sized by.
		const referrers = new Map<string, number>();
		for (const edge of this.#refs) {
			degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
			degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
			if (edge.from !== edge.to) referrers.set(edge.to, (referrers.get(edge.to) ?? 0) + 1);
		}
		this.#layout.set(
			entries.map((entry, index) => ({
				id: entry.id,
				group: indexOf.get(keys[index] ?? "") ?? 0,
				r: Math.min(RADIUS_MAX, RADIUS_MIN + RADIUS_STEP * Math.sqrt(referrers.get(entry.id) ?? 0)),
			})),
			this.#refs,
			this.#groups.length,
		);
		// The layout keeps the order it was given.
		this.#items = entries.flatMap((entry, index) => {
			const at = this.#layout.nodes[index];
			if (!at) return [];
			const label = entryLabel(entry);
			return [
				{
					entry,
					label,
					hay: `${label}\n${entry.type}\n${entry.topic}`.toLowerCase(),
					group: at.group,
					// An entry nobody upvoted that only its writer vouches for stays pale; upvotes and confidence together make it solid.
					opacity: OPACITY_MIN + (1 - OPACITY_MIN) * Math.min(1, Math.max(0, (weight(entry) - WEIGHT_MIN) / (WEIGHT_SOLID - WEIGHT_MIN))),
					at,
					sx: 0,
					sy: 0,
					sr: 0,
				},
			];
		});
		this.#byId = new Map(this.#items.map(item => [item.entry.id, item]));
		this.#edges = [];
		this.#linked = new Map();
		for (const edge of this.#refs) {
			const source = this.#byId.get(edge.from);
			const target = this.#byId.get(edge.to);
			if (!source || !target || source === target) continue;
			this.#edges.push({ source, target, via: edge.via });
			this.#link(source, target);
			this.#link(target, source);
		}
		this.#prominent = new Set([...this.#items].sort((a, b) => b.at.r - a.at.r || b.opacity - a.opacity).slice(0, PROMINENT));
		this.#hubs = [...degree]
			.sort(([, a], [, b]) => b - a)
			.slice(0, HUBS)
			.flatMap(([id, references]) => {
				const item = this.#byId.get(id);
				return item ? [{ item, references }] : [];
			});
		if (this.#selected !== null && !this.#byId.has(this.#selected)) this.#selected = null;
		if (this.#held !== null && !this.#byId.has(this.#held)) this.#held = null;
		// Gathering the nodes afresh rearranges them, so what was in view no longer is: show all of it again.
		if (regrouped) this.#fitting = true;
		this.#arrange();
	}

	#link(from: Item, to: Item): void {
		const known = this.#linked.get(from);
		if (known) known.add(to);
		else this.#linked.set(from, new Set([to]));
	}

	/**
	 * Lets the layout settle. The web UI shows that frame by frame; a frame here is a picture sent to
	 * Tern, so the layout is given a moment at once and the rest of what it needs between other work,
	 * and the picture is drawn again only when it rests.
	 */
	#arrange(): void {
		this.#layout.warm(WARM_MS);
		this.#version += 1;
		if (this.#layout.active && this.#timer === undefined) this.#timer = setTimeout(this.#settle, 0);
	}

	readonly #settle = (): void => {
		this.#timer = undefined;
		this.#layout.warm(SETTLE_MS);
		if (this.#layout.active) {
			this.#timer = setTimeout(this.#settle, 0);
			return;
		}
		this.#version += 1;
		this.#redraw();
	};

	/** The size the picture is drawn for. */
	#frame(width: number, height: number): void {
		if (!this.#fitting) {
			// What was in the middle stays in the middle.
			this.#tx += (width - this.#width) / 2;
			this.#ty += (height - this.#height) / 2;
		}
		this.#width = width;
		this.#height = height;
	}

	/** Moves the view to show every node. */
	#follow(): void {
		let left = Number.POSITIVE_INFINITY;
		let top = Number.POSITIVE_INFINITY;
		let right = Number.NEGATIVE_INFINITY;
		let bottom = Number.NEGATIVE_INFINITY;
		for (const { at } of this.#items) {
			left = Math.min(left, at.x - at.r);
			top = Math.min(top, at.y - at.r);
			right = Math.max(right, at.x + at.r);
			bottom = Math.max(bottom, at.y + at.r);
		}
		this.#zoom = Math.min(FIT_ZOOM_MAX, Math.max(ZOOM_MIN, Math.min((this.#width - 2 * FIT_MARGIN) / (right - left || 1), (this.#height - 2 * FIT_MARGIN) / (bottom - top || 1))));
		this.#tx = this.#width / 2 - ((left + right) / 2) * this.#zoom;
		this.#ty = this.#height / 2 - ((top + bottom) / 2) * this.#zoom;
	}

	/** Keep the selected node under the same point as the zoom changes. */
	#zoomBy(factor: number): void {
		const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, this.#zoom * factor));
		const scale = zoom / this.#zoom;
		const item = this.#item();
		const x = item ? item.at.x * this.#zoom + this.#tx : this.#width / 2;
		const y = item ? item.at.y * this.#zoom + this.#ty : this.#height / 2;
		const visible = x >= 0 && x <= this.#width && y >= 0 && y <= this.#height;
		this.#tx += ((visible ? x : this.#width / 2) - this.#tx) * (1 - scale);
		this.#ty += ((visible ? y : this.#height / 2) - this.#ty) * (1 - scale);
		this.#zoom = zoom;
		this.#fitting = false;
	}

	#pan(dx: number, dy: number): void {
		this.#tx += dx;
		this.#ty += dy;
		this.#fitting = false;
	}

	#centerOn(item: Item): void {
		this.#zoom = Math.max(this.#zoom, 2);
		this.#tx = this.#width / 2 - item.at.x * this.#zoom;
		this.#ty = this.#height / 2 - item.at.y * this.#zoom;
		this.#fitting = false;
	}

	/** `id`: the entry whose node and neighbours stand out, or null for none. */
	#pick(id: string | null): void {
		if (id === this.#selected) return;
		this.#letGo();
		this.#selected = id;
		const item = this.#item();
		if (!item || this.#fitting) return;
		// Selected from the panel, perhaps: bring it into view if it is not.
		const x = item.at.x * this.#zoom + this.#tx;
		const y = item.at.y * this.#zoom + this.#ty;
		if (x < FIT_MARGIN || y < FIT_MARGIN || x > this.#width - FIT_MARGIN || y > this.#height - FIT_MARGIN) {
			this.#tx += this.#width / 2 - x;
			this.#ty += this.#height / 2 - y;
		}
	}

	/** The selected node. */
	#item(): Item | null {
		return this.#selected === null ? null : (this.#byId.get(this.#selected) ?? null);
	}

	/**
	 * Takes the selected node `dx`, `dy` across the picture, as a drag in the web UI does: its
	 * neighbours follow, and it stays where it was put until it is let go.
	 */
	#nudge(dx: number, dy: number): void {
		const item = this.#item();
		if (!item) return;
		this.#held = item.entry.id;
		item.at.pinned = true;
		item.at.x += dx / this.#zoom;
		item.at.y += dy / this.#zoom;
		this.#layout.hold(true);
		for (let step = 0; step < MOVE_STEPS; step++) this.#layout.step();
		this.#layout.hold(false);
		// The user has taken the view over.
		this.#fitting = false;
		this.#arrange();
	}

	/** Gives a moved node back to the layout, stirred as at the end of a drag, so it finds its place again. */
	#letGo(): void {
		const item = this.#held === null ? undefined : this.#byId.get(this.#held);
		this.#held = null;
		if (!item) return;
		item.at.pinned = false;
		this.#layout.hold(true);
		this.#layout.hold(false);
		this.#arrange();
	}

	/** The group that stands out, as an index, or null for all. */
	#focus(): number | null {
		const at = this.#focused === null ? -1 : this.#groups.findIndex(group => group.key === this.#focused);
		return at < 0 ? null : at;
	}

	/** The picture as it is now: the one already sent while nothing it shows has changed. */
	#paint(ctx: Native): Picture {
		const focus = this.#focus();
		const needle = this.#query.trim().toLowerCase();
		const key = JSON.stringify([this.#version, this.#width, this.#height, this.#fitting || [this.#zoom, this.#tx, this.#ty], this.#selected, focus, needle]);
		const last = this.#picture;
		if (last?.key === key) return last;
		if (this.#fitting) this.#follow();
		const { svg, skipped } = this.#draw(focus, needle);
		const picture = { key, blob: ctx.blob(svg, "image/svg+xml"), hits: this.#hits(), skipped };
		this.#picture = picture;
		return picture;
	}

	/** The scene as `scene.ts` paints it, without what only a pointer resting on it would show. */
	#draw(focus: number | null, needle: string): { svg: Uint8Array; skipped: number } {
		const width = this.#width;
		const height = this.#height;
		const zoom = this.#zoom;
		for (const item of this.#items) {
			item.sx = item.at.x * zoom + this.#tx;
			item.sy = item.at.y * zoom + this.#ty;
			item.sr = Math.max(item.at.r * zoom, 2.5);
		}
		const centre = this.#item();
		// The nodes that stand out: the selected one with its neighbours. Null: none does.
		const lit = centre ? new Set([centre, ...(this.#linked.get(centre) ?? [])]) : null;
		const found = needle === "" ? null : new Set(this.#items.filter(item => item.hay.includes(needle)));
		const faded = (item: Item): boolean => (lit ? !lit.has(item) : (focus !== null && item.group !== focus) || (found !== null && !found.has(item)));

		const under: string[] = [];
		const filled = this.#groups.map((): string[] => []);
		const outlined = this.#groups.map((): string[] => []);
		const struck: string[] = [];
		const struckPale: string[] = [];
		let ring = "";
		for (const item of this.#items) {
			const reach = item.sr + 4;
			if (item.sx < -reach || item.sy < -reach || item.sx > width + reach || item.sy > height + reach) continue;
			const dim = faded(item);
			const circle = `<circle cx="${n(item.sx)}" cy="${n(item.sy)}" r="${n(item.sr)}"`;
			// The background first, at full strength: a pale node is a tint, not a window onto the references behind it.
			if (!dim) under.push(`${circle}/>`);
			const alpha = dim ? FADED : item.opacity;
			// Outside the reader's scope: an outline with nothing in it.
			(item.entry.restricted ? outlined : filled)[item.group]?.push(`${circle}${alpha < 1 ? ` opacity="${Math.round(alpha * 100) / 100}"` : ""}/>`);
			if (item.entry.retired) {
				// Struck through at full strength: retired is not the same as little trusted, and paleness says only the latter.
				const across = (item.sr + 2.5) * Math.SQRT1_2;
				(dim ? struckPale : struck).push(`M${n(item.sx - across)} ${n(item.sy + across)}L${n(item.sx + across)} ${n(item.sy - across)}`);
			}
			if (item === centre) ring = `<circle cx="${n(item.sx)}" cy="${n(item.sy)}" r="${n(item.sr + 3)}" fill="none" stroke="var(--accent)" stroke-width="2"/>`;
		}

		// Reserve the selection first, then groups, entries and finally reference names. Dense
		// clusters keep all their hit targets and the panel lists the names we cannot fit here.
		const occupied: { left: number; right: number; y: number }[] = [];
		const text = (label: string, x: number, y: number, size: number): string => {
			const half = label.length * size * 0.32 + 4;
			if (x - half < 0 || x + half > width || y < 8 || y > height - 8) return "";
			if (occupied.some(box => Math.abs(box.y - y) < 16 && box.left < x + half && box.right > x - half)) return "";
			if (this.#items.some(item => Math.abs(item.sy - y) < item.sr + 8 && Math.abs(item.sx - x) < item.sr + half)) return "";
			occupied.push({ left: x - half, right: x + half, y });
			return `<rect x="${n(x - half)}" y="${n(y - 8)}" width="${n(half * 2)}" height="16" rx="3" fill="var(--surface)"/><text x="${n(x)}" y="${n(y + size * 0.35)}">${xml(label)}</text>`;
		};
		const chosen = centre && text(clip(centre.label), centre.sx, centre.sy + centre.sr + 11, 12);
		const groupNames: string[] = [];
		if (!lit && zoom < LABEL_ZOOM) {
			// Each group named above its nodes, when the groups are few or big enough for that to help.
			const tops = this.#groups.map(() => ({ x: 0, top: Number.POSITIVE_INFINITY, n: 0 }));
			for (const item of this.#items) {
				const top = tops[item.group];
				if (!top) continue;
				top.x += item.sx;
				top.top = Math.min(top.top, item.sy - item.sr);
				top.n += 1;
			}
			tops.forEach((top, index) => {
				const group = this.#groups[index];
				if (!group || top.n === 0 || (top.n < 3 && this.#groups.length > 12)) return;
				if (focus !== null && focus !== index) return;
				const x = top.x / top.n;
				const y = top.top - 12;
				if (x >= -80 && y >= -20 && x <= width + 80 && y <= height + 20) groupNames.push(text(clip(group.key), x, y, 12));
			});
		}
		const names: string[] = [];
		for (const item of this.#items) {
			if (item === centre || faded(item)) continue;
			if (!(lit?.has(item) || zoom >= LABEL_ZOOM || this.#prominent.has(item) || (found !== null && found.size <= NAMED))) continue;
			if (item.sx < -80 || item.sy < -20 || item.sx > width + 80 || item.sy > height + 20) continue;
			names.push(text(clip(item.label), item.sx, item.sy + item.sr + 9, 11));
		}

		// Name references on small selections only. The panel always lists every field.
		const ordinary: Edge[] = [];
		const vias: string[] = [];
		let litPath = "";
		for (const edge of this.#edges) {
			const { source: a, target: b } = edge;
			if ((a.sx < 0 && b.sx < 0) || (a.sy < 0 && b.sy < 0) || (a.sx > width && b.sx > width) || (a.sy > height && b.sy > height)) continue;
			if (a === centre || b === centre) {
				litPath += trace(edge, 7);
				if (lit && lit.size <= HUBS) vias.push(text(clip(edge.via), (a.sx + b.sx) / 2, (a.sy + b.sy) / 2, 10));
			} else ordinary.push(edge);
		}

		const nodes = [
			`<g fill="var(--surface)">${under.join("")}</g>`,
			...this.#groups.map((group, index) => {
				const fill = filled[index]?.join("") ?? "";
				const outline = outlined[index]?.join("") ?? "";
				return `${fill && `<g fill="${group.color}" stroke="var(--surface)">${fill}</g>`}${outline && `<g fill="none" stroke="${group.color}" stroke-width="1.5" stroke-dasharray="3 2">${outline}</g>`}`;
			}),
			struck.length > 0 && `<path d="${struck.join("")}" fill="none" stroke="var(--error)" stroke-width="1.75"/>`,
			struckPale.length > 0 && `<path d="${struckPale.join("")}" fill="none" stroke="var(--error)" stroke-width="1.75" opacity="${FADED}"/>`,
			ring,
			`<g text-anchor="middle">`,
			`<g font-size="12" font-weight="600" fill="var(--muted)">${groupNames.join("")}</g>`,
			`<g font-size="11" fill="var(--fg)">${names.join("")}</g>`,
			`<g font-size="10" fill="var(--accent)">${vias.join("")}</g>`,
			chosen && `<g font-size="12" font-weight="600" fill="var(--fg)">${chosen}</g>`,
			"</g>",
		]
			.filter(Boolean)
			.join("");

		// What is left of the size Tern takes goes to the ordinary references: without arrowheads when there are too many, and no further than fits.
		const room = SVG_MAX - Buffer.byteLength(nodes) - litPath.length - 600;
		const head = this.#edges.length <= ARROWS_MAX && zoom >= 0.5 && ordinary.length * 80 <= room ? 5 : 0;
		let path = "";
		let skipped = 0;
		for (const edge of ordinary) {
			const piece = trace(edge, head);
			if (path.length + piece.length > room) skipped += 1;
			else path += piece;
		}
		const svg = [
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">`,
			`<rect width="${width}" height="${height}" fill="var(--surface)"/>`,
			path && `<path d="${path}" fill="var(--muted)" stroke="var(--muted)" opacity="${lit ? 0.12 : 0.4}"/>`,
			litPath && `<path d="${litPath}" fill="var(--accent)" stroke="var(--accent)" stroke-width="1.6"/>`,
			nodes,
			"</svg>",
		]
			.filter(Boolean)
			.join("");
		return { svg: encoder.encode(svg), skipped };
	}

	/**
	 * The cells drawn over the picture that take its clicks: a grid, each cell the node nearest to
	 * it within that node's reach, and the cells of one node or of none in a row run together. A
	 * click on a node selects it, on the selected one opens it. Empty cells pass through to the image.
	 */
	#hits(): Node {
		const cols = Math.max(8, Math.min(HIT_COLS, Math.round(this.#width / HIT)));
		const rows = Math.max(6, Math.min(HIT_ROWS, Math.round(this.#height / HIT)));
		const cellW = this.#width / cols;
		const cellH = this.#height / rows;
		const owner = new Int32Array(cols * rows).fill(-1);
		const nearest = new Float64Array(cols * rows).fill(Number.POSITIVE_INFINITY);
		this.#items.forEach((item, index) => {
			const reach = Math.max(item.sr, 6) + 2;
			if (item.sx < -reach || item.sy < -reach || item.sx > this.#width + reach || item.sy > this.#height + reach) return;
			const homeX = Math.floor(item.sx / cellW);
			const homeY = Math.floor(item.sy / cellH);
			const toX = Math.min(cols - 1, Math.floor((item.sx + reach) / cellW));
			const toY = Math.min(rows - 1, Math.floor((item.sy + reach) / cellH));
			for (let y = Math.max(0, Math.floor((item.sy - reach) / cellH)); y <= toY; y++) {
				for (let x = Math.max(0, Math.floor((item.sx - reach) / cellW)); x <= toX; x++) {
					const distance = Math.hypot((x + 0.5) * cellW - item.sx, (y + 0.5) * cellH - item.sy);
					// A node smaller than a cell still has the cell it lies in.
					if (distance > reach && !(x === homeX && y === homeY)) continue;
					const cell = y * cols + x;
					if (distance >= (nearest[cell] ?? 0)) continue;
					nearest[cell] = distance;
					owner[cell] = index;
				}
			}
		});
		const bands: Node[] = [];
		let empty = 0;
		for (let y = 0; y <= rows; y++) {
			const from = y * cols;
			const taken = y < rows && owner.subarray(from, from + cols).some(index => index >= 0);
			if (y < rows && !taken) {
				empty += 1;
				continue;
			}
			if (empty > 0) bands.push(ui.col({ key: `e${y}`, grow: empty }));
			empty = 0;
			if (y === rows) break;
			const cells: Node[] = [];
			for (let x = 0; x < cols;) {
				const index = owner[from + x] ?? -1;
				let end = x + 1;
				while (end < cols && owner[from + end] === index) end += 1;
				const item = this.#items[index];
				cells.push(
					item
						? ui.col({
							key: `x${x}`,
							grow: end - x,
							title: `${item.label} · ${item.entry.type}`,
							aria: item.label,
							onClick: this.#tap(() => (item.entry.id === this.#selected ? this.#open(item.entry) : this.#pick(item.entry.id))),
						})
						: ui.col({ key: `x${x}`, grow: end - x }),
				);
				x = end;
			}
			bands.push(ui.row({ key: `y${y}`, grow: 1, gap: "none", align: "stretch" }, cells));
		}
		return ui.col({ key: "hits", grow: 1, gap: "none" }, bands);
	}

	/** A handler given to a node directly: nothing else draws the screen again after it. */
	#tap(run: () => void): () => void {
		return () => {
			run();
			this.#ctx?.blur();
		};
	}

	/** An entry's name, with what is said about it, that selects its node. */
	#name(item: Item, parts: readonly (Span | string)[], key?: string): Node {
		return ui.text({ key, title: "Select it in the graph", onClick: this.#tap(() => this.#pick(item.entry.id)) }, parts);
	}

	#arrows(label: string, run: (dx: number, dy: number) => void): Node {
		const arrow = (key: string, icon: string, title: string, dx: number, dy: number): Node => ui.button({ key, icon, title, aria: title, size: "sm", onClick: this.#tap(() => run(dx, dy)) });
		return ui.buttons({ size: "sm", label }, arrow("l", "arrow-left", `${label} left`, -1, 0), arrow("u", "arrow-up", `${label} up`, 0, -1), arrow("d", "arrow-down", `${label} down`, 0, 1), arrow("r", "arrow-right", `${label} right`, 1, 0));
	}

	/** What a wheel, a drag of the background and the canvas's own buttons do in the web UI. */
	#controls(): Node {
		return ui.row(
			{ key: "controls", gap: "md", align: "center", wrap: true },
			ui.buttons(
				{ size: "sm", label: "Zoom" },
				ui.button({ key: "out", icon: "zoom-out", title: "Zoom out", aria: "Zoom out", size: "sm", onClick: this.#tap(() => this.#zoomBy(1 / ZOOM_STEP)) }),
				ui.button({ key: "in", icon: "zoom-in", title: "Zoom in", aria: "Zoom in", size: "sm", onClick: this.#tap(() => this.#zoomBy(ZOOM_STEP)) }),
				ui.button({ key: "fit", text: "Fit", title: "Show the whole graph", size: "sm", on: this.#fitting, onClick: this.#tap(() => (this.#fitting = true)) }),
			),
			// The view moves the way the arrow points, so the picture slides the other way: as the arrow keys do on the web canvas.
			this.#arrows("Pan", (dx, dy) => this.#pan(-dx * KEY_PAN, -dy * KEY_PAN)),
			build("slider", {
				key: "graph-zoom", aria: "Graph zoom", label: "Zoom", unit: "%", grow: 1,
				min: ZOOM_MIN * 100, max: ZOOM_MAX * 100, step: 1, value: Math.round(this.#zoom * 100), input: true,
				onChange: ({ value }: { value?: unknown }) => {
					if (typeof value !== "number" || value === Math.round(this.#zoom * 100)) return;
					this.#zoomBy(value / (100 * this.#zoom));
					this.#ctx?.blur();
				},
			}),
		);
	}

	/** The selected entry, the way to it, and its references among the entries shown, with the field each goes through. */
	#chosen(ctx: Native): Node | null {
		const item = this.#item();
		if (!item) return null;
		const { entry } = item;
		const rows = [
			...this.#refs
				.filter(edge => edge.from === entry.id)
				.flatMap(edge => {
					const to = this.#byId.get(edge.to);
					return to ? [this.#name(to, [span(edge.via, "mono"), " ", span("refers to", "muted"), " ", span(to.label, "link")])] : [];
				}),
			...this.#refs
				.filter(edge => edge.to === entry.id)
				.flatMap(edge => {
					const from = this.#byId.get(edge.from);
					return from ? [this.#name(from, [span(from.label, "link"), " ", span("refers here through", "muted"), " ", span(edge.via, "mono")])] : [];
				}),
		];
		return ui.card(
			{ key: "chosen", head: item.label, meta: entry.type, selected: true },
			ui.text(span(`${entry.topic} · ${scoreText(entry)} · weight ${weight(entry).toFixed(2)}`, "muted")),
			(entry.restricted || entry.retired) && ui.text(span([entry.restricted && "Outside your scope", entry.retired && "Retired"].filter(Boolean).join(" · "), "warning")),
			ui.row(
				{ gap: "xs", align: "center", wrap: true },
				ctx.button("Open", () => this.#open(entry), "primary", "Read this entry"),
				ctx.button("Focus", () => this.#centerOn(item), "default", "Center this node and zoom in to at least 200%"),
				ctx.button("Deselect", () => this.#pick(null), "quiet", "Let every entry stand out alike again"),
			),
			ui.row(
				{ gap: "sm", align: "center", wrap: true },
				ui.text(span("Move node", "muted")),
				this.#arrows("Move", (dx, dy) => this.#nudge(dx * MOVE, dy * MOVE)),
				this.#held !== null && ctx.button("Let go", () => this.#letGo(), "quiet", "Give the node back to the layout, as the end of a drag does"),
			),
			rows.length === 0 ? ui.text(span("No reference connects this entry to another one shown.", "muted")) : rows.length > 12 ? ui.scroll({ gap: "xs", max: { h: "14lines" } }, rows) : ui.col({ gap: "xs" }, rows),
		);
	}

	/** Narrows what stands out to the entries a text is found in, and leads to them. */
	#find(ctx: Native): Node {
		const needle = this.#query.trim().toLowerCase();
		const found = needle === "" ? [] : this.#items.filter(item => item.hay.includes(needle));
		return ui.col(
			{ key: "find", gap: "xs" },
			ctx.input("graph-find", this.#query, next => (this.#query = next), { placeholder: "Find among these entries: title, type or topic" }),
			needle !== "" && ui.text(span(found.length === 0 ? "None of the entries shown matches." : `${found.length} of ${count(this.#items.length, "entry", "entries")} ${found.length === 1 ? "matches" : "match"}; the others fade.`, "muted")),
			found.slice(0, FOUND).map(item => this.#name(item, [span(item.label, "link"), " ", span(item.entry.type, "muted")], item.entry.id)),
			found.length > FOUND && ui.text(span(`and ${found.length - FOUND} more`, "muted")),
		);
	}

	/** The groups behind the colours. Picking one fades the others. */
	#legend(ctx: Native, grouping: Grouping): Node {
		const focus = this.#focus();
		return ui.col(
			{ key: "legend", gap: "xs" },
			ui.text({ title: HELP }, span(`Grouped by ${grouping}`, "strong")),
			(this.#legendAll ? this.#groups : this.#groups.slice(0, LEGEND)).map((group, index) => {
				const pressed = index === focus;
				const title = pressed ? "Show every group again" : "Fade the other groups";
				const onClick = this.#tap(() => (this.#focused = pressed ? null : group.key));
				return ui.row(
					{ key: `g${index}`, gap: "sm", align: "center" },
					ui.image({ blob: this.#swatch(ctx, group.color), alt: group.key, w: 10, h: 10, shrink: 0, title, onClick }),
					ui.text({ grow: 1, truncate: "end", title, onClick }, span(group.key, pressed ? "mono strong accent" : "mono")),
					ui.text(span(String(group.entries), "muted num")),
				);
			}),
			this.#groups.length > LEGEND && ctx.button(this.#legendAll ? "Show fewer groups" : `Show all ${this.#groups.length} groups`, () => (this.#legendAll = !this.#legendAll), "quiet"),
		);
	}

	/** A dot of a group's colour, as the nodes are: sent once a surface. */
	#swatch(ctx: Native, color: string): string {
		let blob = this.#swatches.get(color);
		if (blob === undefined) {
			blob = ctx.blob(encoder.encode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="${color}"/></svg>`), "image/svg+xml");
			this.#swatches.set(color, blob);
		}
		return blob;
	}

	/** Where to start: the entries that take part in the most references. */
	#connected(): Node | null {
		if (this.#hubs.length === 0) return null;
		return ui.col(
			{ key: "hubs", gap: "xs" },
			ui.text(span("Most connected", "strong")),
			this.#hubs.map(({ item, references }) => this.#name(item, [span(item.label, "link"), " ", span(`${item.entry.type} · ${count(references, "reference")}`, "muted")], item.entry.id)),
		);
	}
}

/** Each view's graph, for as long as the view lives. */
const graphs = new WeakMap<View, Graph>();

/**
 * The graph of `entries` for the view now shown: the picture with its controls, and the legend,
 * search, most connected entries and selected entry beside it (under it where the pane is narrow).
 * `open` reads an entry: the selected node's, on its Open button or a second click on the node.
 *
 * The references and what gathers the nodes are the view's, where it has them as `KnowledgeView`
 * does (`graph()`, `groupBy`); the references of any other view are read out of the entries' data.
 */
export function graph(ctx: Native, entries: readonly EntryResult[], open: (entry: EntryResult) => void): Node {
	const { app } = ctx;
	const view = app.view;
	let state = graphs.get(view);
	if (state === undefined) {
		state = new Graph(() => app.redraw());
		graphs.set(view, state);
	}
	const source = isSource(view) ? view : null;
	return state.render(ctx, entries, source?.graph().data?.edges ?? null, source?.groupBy ?? "type", open);
}

/** A hidden fallback must not let Enter open its previous selection. Keep its layout and camera. */
export function deselectGraph(view: View): void {
	graphs.get(view)?.deselect();
}

/**
 * A key for `view`'s graph, as the web canvas takes them: the arrows pan, `+` and `-` zoom, `0`
 * fits, Escape deselects. False when the key is not the graph's, or the view has shown none.
 */
export function graphKey(view: View, event: KeyEvent): boolean {
	return graphs.get(view)?.key(event.name) ?? false;
}
