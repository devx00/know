/** The Knowledge view's part of the URL: `#/knowledge[/<mode>]?<filters>&entry=<id>[&rev=<n>]`. */
import type { NotesMode } from "@know/protocol";
import { createContext, useContext } from "react";
import { readList, readWho, type Who, whoParams } from "../../filters.tsx";
import { type Place, placeHref } from "../../route.ts";

export const MODES = ["list", "tree", "wiki", "graph"] as const;
export type Mode = (typeof MODES)[number];

export const MODE_LABELS: Record<Mode, string> = { list: "List", tree: "Tree", wiki: "Wiki", graph: "Graph" };

export const ORDERS = {
	default: "Best match, else newest",
	newest: "Newest first",
	top: "Highest weight first",
} as const;
export type Order = keyof typeof ORDERS;

/** How many entries a result list asks for. */
export const LIMITS: readonly number[] = [20, 50, 100];
const DEFAULT_LIMIT = 50;
/** How many nodes the graph asks for; the last is the most `entry.graph` returns. */
export const GRAPH_LIMITS: readonly number[] = [100, 200, 500];
const DEFAULT_NODES = 200;

/**
 * How close in meaning an entry must be to be found: the least similarity a search by meaning
 * lets through. Unrelated text still scores about 0.45, so much below "loose" everything matches.
 */
export const CLOSENESS = { loose: 0.5, normal: 0.55, strict: 0.65 } as const;
export type Closeness = keyof typeof CLOSENESS;
export const CLOSENESS_LEVELS = ["loose", "normal", "strict"] as const satisfies readonly Closeness[];
export const CLOSENESS_LABELS: Record<Closeness, string> = { loose: "Loose", normal: "Normal", strict: "Strict" };

/** What the graph's nodes are coloured and gathered by. */
export type Grouping = "type" | "topic";

/** What narrows the entries, in every mode; "" is "not set". */
export interface Find {
	who: Who;
	/** The search text is an idea to find what is close to, not words to match. */
	meaning: boolean;
	/** How close an entry must be to that idea. */
	closeness: Closeness;
	/** This topic and everything below it. In the tree and the wiki it is the topic that is open. */
	topic: string;
	/** Any of these types. */
	type: string[];
	/** All of these tags must be present. */
	tags: string[];
	/** Minimum confidence, as typed. */
	min: string;
	order: Order;
	limit: number;
	/** Retired entries too. */
	retired: boolean;
	/** What is done with notes, which are unreviewed: left out, listed with the entries, or listed alone. */
	notes: NotesMode;
	/**
	 * Where List and Wiki search: `here` (this instance), `mine` (the linked instances that are the
	 * person's own), `all` (every linked instance), or the name of one. Never empty.
	 */
	instances: string[];
}

/** Where a search looks unless said otherwise: here and on the person's other instances. */
export const DEFAULT_INSTANCES: readonly string[] = ["here", "mine"];

export interface Spot {
	mode: Mode;
	find: Find;
	entry: string | null;
	/** Which revision of the entry to show; null for the current one. */
	revision: number | null;
	/** The linked instance that holds the entry, by the name this instance has for it; null for an entry of this instance. */
	at: string | null;
	group: Grouping;
	nodes: number;
}

function positive(value: string | null): number | null {
	const number = Number(value);
	return value !== null && Number.isInteger(number) && number > 0 ? number : null;
}

export function readSpot(place: Place): Spot {
	const { params } = place;
	const order = params.get("order");
	const limit = Number(params.get("limit"));
	const nodes = Number(params.get("nodes"));
	const entry = params.get("entry") || null;
	const close = params.get("close");
	const notes = params.get("notes");
	// Nothing ticked would search nowhere, so that reads as this instance alone.
	const instances = params.has("in") ? readList(params.get("in")) : [...DEFAULT_INSTANCES];
	return {
		mode: MODES.find(mode => mode === place.path[0]) ?? "list",
		find: {
			who: readWho(params),
			meaning: params.get("meaning") === "1",
			closeness: close === "loose" || close === "strict" ? close : "normal",
			topic: params.get("topic") ?? "",
			type: readList(params.get("type")),
			tags: readList(params.get("tags")),
			min: params.get("min") ?? "",
			order: order === "newest" || order === "top" ? order : "default",
			limit: LIMITS.includes(limit) ? limit : DEFAULT_LIMIT,
			retired: params.get("retired") === "1",
			notes: notes === "include" || notes === "only" ? notes : "exclude",
			instances: instances.length === 0 ? ["here"] : instances,
		},
		entry,
		revision: entry === null ? null : positive(params.get("rev")),
		at: entry === null ? null : params.get("at") || null,
		group: params.get("group") === "topic" ? "topic" : "type",
		nodes: GRAPH_LIMITS.includes(nodes) ? nodes : DEFAULT_NODES,
	};
}

/** The link to a spot; defaults are left out so equal spots give equal links. */
export function spotHref(spot: Spot): string {
	const { find } = spot;
	const usual = find.instances.length === DEFAULT_INSTANCES.length && DEFAULT_INSTANCES.every(where => find.instances.includes(where));
	return placeHref("knowledge", spot.mode === "list" ? [] : [spot.mode], {
		...whoParams(find.who),
		meaning: find.meaning,
		close: find.closeness === "normal" ? null : find.closeness,
		topic: find.topic.trim(),
		type: find.type.join(","),
		tags: find.tags.join(","),
		min: find.min.trim(),
		order: find.order === "default" ? null : find.order,
		limit: find.limit === DEFAULT_LIMIT ? null : find.limit,
		retired: find.retired,
		notes: find.notes === "exclude" ? null : find.notes,
		in: usual ? null : find.instances.join(",") || "here",
		group: spot.group === "type" ? null : spot.group,
		nodes: spot.nodes === DEFAULT_NODES ? null : spot.nodes,
		entry: spot.entry,
		rev: spot.entry === null ? null : spot.revision,
		at: spot.entry === null ? null : spot.at,
	});
}

/** Where the view is, and the links from there: everything not named in a change stays as it is. */
export interface Nav {
	spot: Spot;
	/** Tern owns the filters around an embedded graph, including while an entry is open. */
	embedded: boolean;
	/** The link to this spot with `change` applied. */
	to(change: Partial<Spot>): string;
	/** The link with its filters changed; Wiki leaves the open page for matching results. */
	narrowed(change: Partial<Find>): string;
	/**
	 * The link to an entry's current revision, in the same mode and with the same filters. `at`:
	 * the linked instance that holds it; left out, the instance this navigation is in (`home`).
	 */
	entry(id: string, at?: string | null): string;
	/** Null in the view itself; within an entry of a linked instance, that instance: what it refers to is there too. */
	home: string | null;
}

/** `home`: see `Nav.home`. */
export function navFrom(spot: Spot, home: string | null = null, embedded = false): Nav {
	return {
		// Graph always searches words. Preserve the user's semantic preference in links
		// so switching back to a list restores it, without silently dropping the query here.
		spot: spot.mode === "graph" && spot.find.meaning ? { ...spot, find: { ...spot.find, meaning: false } } : spot,
		home,
		embedded,
		to: change => spotHref({ ...spot, ...change }),
		narrowed: change => {
			if (spot.mode === "wiki") return indexHref(spot, change);
			const find = { ...spot.find, ...change };
			// Even Clear only changes filters available in this view.
			if (spot.mode === "graph") {
				find.meaning = spot.find.meaning;
				find.closeness = spot.find.closeness;
			}
			return spotHref({ ...spot, find });
		},
		entry: (id, at = home) => spotHref({ ...spot, entry: id, revision: null, at }),
	};
}

/** Leave a page for its index without carrying its origin or revision into the next page. */
export function indexHref(spot: Spot, change: Partial<Find> = {}): string {
	return spotHref({ ...spot, find: { ...spot.find, ...change }, entry: null, revision: null, at: null });
}

export const NavContext = createContext<Nav | null>(null);

export function useNav(): Nav {
	const nav = useContext(NavContext);
	if (!nav) throw new Error("useNav needs the Knowledge view above it");
	return nav;
}
