/** The current view and selection, kept in the URL hash so reload, back/forward and plain links all work. */
import { useMemo, useSyncExternalStore } from "react";

export type Order = "default" | "newest" | "top";

/** The Knowledge query form, as typed. */
export interface KnowledgeFilter {
	text: string;
	topic: string;
	type: string;
	/** Separated by commas or spaces. */
	tags: string;
	/** Minimum confidence; empty for none. */
	min: string;
	order: Order;
	limit: number;
}

export const LIMITS = [20, 50, 100];
export const NO_FILTER: KnowledgeFilter = { text: "", topic: "", type: "", tags: "", min: "", order: "default", limit: 50 };

export type Route =
	| { view: "knowledge"; filter: KnowledgeFilter; entry: string | null }
	| { view: "activity" }
	| {
			view: "channels";
			channel: string | null;
			/** Message search text; empty when not searching. */
			search: string;
			/** Search only the selected channel. */
			here: boolean;
	  }
	| {
			view: "dms";
			/** Thread id. */
			thread: string | null;
			/** Message search text; empty when not searching. */
			search: string;
			/** Principal id: list only the threads it takes part in. */
			involving: string | null;
	  }
	| {
			view: "agents";
			/** Filter on the principal id; empty for the whole directory. */
			text: string;
	  }
	| {
			view: "access";
			/** Resolved requests too, not only the pending ones. */
			all: boolean;
			/** The request to point out, e.g. the one a direct message is about. */
			request: string | null;
	  }
	| {
			view: "groups";
			group: string | null;
			/** The form for a new group is open. */
			create: boolean;
	  }
	| {
			view: "types";
			type: string | null;
			/** Null for the latest. */
			version: number | null;
	  };

export type View = Route["view"];

export const HOME: Record<View, Route> = {
	knowledge: { view: "knowledge", filter: NO_FILTER, entry: null },
	activity: { view: "activity" },
	channels: { view: "channels", channel: null, search: "", here: false },
	dms: { view: "dms", thread: null, search: "", involving: null },
	agents: { view: "agents", text: "" },
	access: { view: "access", all: false, request: null },
	groups: { view: "groups", group: null, create: false },
	types: { view: "types", type: null, version: null },
};

function decode(segment: string | undefined): string | null {
	if (!segment) return null;
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

export function parseRoute(hash: string): Route {
	const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
	const [view, segment] = path.split("/");
	const params = new URLSearchParams(query);
	const selected = decode(segment);
	switch (view) {
		case "activity":
			return HOME.activity;
		case "channels":
			return {
				view: "channels",
				channel: selected,
				search: params.get("q") ?? "",
				here: selected !== null && params.get("in") === "channel",
			};
		case "dms":
			return { view: "dms", thread: selected, search: params.get("q") ?? "", involving: params.get("with") };
		case "agents":
			return { view: "agents", text: params.get("q") ?? "" };
		case "access":
			return { view: "access", all: params.get("show") === "all", request: selected };
		case "groups":
			return { view: "groups", group: selected, create: selected === null && params.has("new") };
		case "types": {
			const version = Number(params.get("v"));
			return {
				view: "types",
				type: selected,
				version: selected !== null && Number.isInteger(version) && version > 0 ? version : null,
			};
		}
		default: {
			const order = params.get("order");
			const limit = Number(params.get("limit"));
			return {
				view: "knowledge",
				filter: {
					text: params.get("text") ?? "",
					topic: params.get("topic") ?? "",
					type: params.get("type") ?? "",
					tags: params.get("tags") ?? "",
					min: params.get("min") ?? "",
					order: order === "newest" || order === "top" ? order : "default",
					limit: LIMITS.includes(limit) ? limit : NO_FILTER.limit,
				},
				entry: params.get("entry"),
			};
		}
	}
}

/** The `#...` link for a route; defaults are left out so equal routes give equal links. */
export function href(route: Route): string {
	const params = new URLSearchParams();
	let path: string = route.view;
	switch (route.view) {
		case "knowledge": {
			const { filter } = route;
			for (const key of ["text", "topic", "type", "tags", "min"] as const) {
				if (filter[key] !== "") params.set(key, filter[key]);
			}
			if (filter.order !== "default") params.set("order", filter.order);
			if (filter.limit !== NO_FILTER.limit) params.set("limit", String(filter.limit));
			if (route.entry !== null) params.set("entry", route.entry);
			break;
		}
		case "channels":
			if (route.channel !== null) path += `/${encodeURIComponent(route.channel)}`;
			if (route.search !== "") params.set("q", route.search);
			if (route.here && route.channel !== null) params.set("in", "channel");
			break;
		case "dms":
			if (route.thread !== null) path += `/${encodeURIComponent(route.thread)}`;
			if (route.search !== "") params.set("q", route.search);
			if (route.involving !== null) params.set("with", route.involving);
			break;
		case "agents":
			if (route.text !== "") params.set("q", route.text);
			break;
		case "access":
			if (route.request !== null) path += `/${encodeURIComponent(route.request)}`;
			if (route.all) params.set("show", "all");
			break;
		case "groups":
			if (route.group !== null) path += `/${encodeURIComponent(route.group)}`;
			else if (route.create) params.set("new", "1");
			break;
		case "types":
			if (route.type !== null) {
				path += `/${encodeURIComponent(route.type)}`;
				if (route.version !== null) params.set("v", String(route.version));
			}
			break;
		case "activity":
			break;
	}
	const query = params.toString();
	return `#/${path}${query && `?${query}`}`;
}

export function navigate(route: Route): void {
	location.hash = href(route);
}

function onHashChange(listener: () => void): () => void {
	window.addEventListener("hashchange", listener);
	return () => window.removeEventListener("hashchange", listener);
}

export function useRoute(): Route {
	const hash = useSyncExternalStore(onHashChange, () => location.hash);
	return useMemo(() => parseRoute(hash), [hash]);
}
