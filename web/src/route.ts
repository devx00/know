/** Where the page is, kept in the URL hash so reload, back/forward and plain links all work. Each view reads its own part. */
import { useMemo, useSyncExternalStore } from "react";

export type View = "knowledge" | "channels" | "inbox" | "tasks" | "activity" | "agents" | "people" | "config";

const VIEWS: readonly View[] = ["knowledge", "channels", "inbox", "tasks", "activity", "agents", "people", "config"];
/** Views of their own before Config held them; their links are still about, in messages and bookmarks. */
const FORMER_CONFIG_VIEWS: readonly string[] = ["access", "groups", "scopes", "branches", "types"];
/** Sections Config held before the People page took them over: a link to one goes where its content now is. */
const MOVED_CONFIG_SECTIONS: Readonly<Record<string, readonly [View, ...string[]]>> = { blocks: ["people", "blocks"] };

/** Where the page is: `#/<view>/<path...>?<params>`. Path segments are decoded. */
export interface Place {
	view: View;
	path: readonly string[];
	params: URLSearchParams;
}

/** Values that are `""`, `null`, `undefined` or `false` are left out; `true` is written as `1`. */
export type Params = Record<string, string | number | boolean | null | undefined>;

function decode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

function parsePlace(hash: string): Place {
	const [route = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
	const [first = "", ...rest] = route.split("/").filter(segment => segment !== "");
	const path = rest.map(decode);
	const params = new URLSearchParams(query);
	const view = VIEWS.find(known => known === first);
	if (view === "config") {
		const moved = path[0] === undefined ? undefined : MOVED_CONFIG_SECTIONS[path[0]];
		if (moved) {
			const [to, ...where] = moved;
			return { view: to, path: [...where, ...path.slice(1)], params };
		}
	}
	if (view) return { view, path, params };
	if (FORMER_CONFIG_VIEWS.includes(first)) return { view: "config", path: [first, ...path], params };
	// Direct messages became channels. A thread id names no channel, but `with` still says whose to list.
	if (first === "dms") return { view: "channels", path: [], params: new URLSearchParams(placeQuery({ with: params.get("with") })) };
	return { view: "knowledge", path: [], params: new URLSearchParams() };
}

function onHashChange(listener: () => void): () => void {
	window.addEventListener("hashchange", listener);
	return () => window.removeEventListener("hashchange", listener);
}

export function usePlace(): Place {
	const hash = useSyncExternalStore(onHashChange, () => location.hash);
	return useMemo(() => parsePlace(hash), [hash]);
}

function placeQuery(params: Params): string {
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === "" || value === null || value === undefined || value === false) continue;
		query.set(key, value === true ? "1" : String(value));
	}
	return query.toString();
}

/** The `#...` link to a place. Segments are encoded; parameters are written in the order given. */
export function placeHref(view: View, path: readonly string[] = [], params: Params = {}): string {
	const query = placeQuery(params);
	return `#/${[view, ...path.map(encodeURIComponent)].join("/")}${query && `?${query}`}`;
}

/** Goes to a `#...` link; `replace` does not add a history entry (use it while the user types in a filter). */
export function go(href: string, options: { replace?: boolean } = {}): void {
	// Replacing only the fragment does not load anything, and reports the change like any other.
	if (options.replace) location.replace(href);
	else location.hash = href;
}

/**
 * The link to one entry, at one of its revisions or (null) the current one. `at`: the linked
 * instance that holds it, by the name this instance has for it; null for an entry of this instance.
 */
export function entryHref(id: string, revision: number | null = null, at: string | null = null): string {
	return placeHref("knowledge", [], { entry: id, rev: revision, at });
}

/** The link to a topic in the knowledge tree. */
export function topicHref(topic: string): string {
	return placeHref("knowledge", ["tree"], { topic });
}

export function taskHref(id: string): string {
	return placeHref("tasks", [id]);
}

/** The link to one channel, topic or direct. */
export function channelHref(name: string): string {
	return placeHref("channels", [name]);
}

/** The link to the direct channels a principal takes part in, by its id: a handle would stop meaning it at the next rename. */
export function directHref(principal: string): string {
	return placeHref("channels", [], { with: principal });
}

/** The link to a principal in the directory, by its id. */
export function agentHref(principal: string): string {
	return placeHref("agents", [], { agent: principal });
}

/** The link to the access requests, or to one of them. */
export function accessHref(request: string | null = null): string {
	return placeHref("config", request === null ? ["access"] : ["access", request]);
}

/** The link to a type, at one of its versions or (null) the latest. */
export function typeHref(name: string, version: number | null = null): string {
	return placeHref("config", ["types", name], { v: version });
}

export function scopesHref(): string {
	return placeHref("config", ["scopes"]);
}

/** The link to the unmerged branches, or to those of one project. */
export function branchesHref(project: string | null = null): string {
	return placeHref("config", project === null ? ["branches"] : ["branches", project]);
}

/** The link to the groups, or to one of them. */
export function groupHref(name: string | null = null): string {
	return placeHref("config", name === null ? ["groups"] : ["groups", name]);
}
