/** The current view and selection, kept in the URL hash so reload, back/forward and plain links all work. */
import { useMemo, useSyncExternalStore } from "react";

export type Order = "default" | "newest" | "top";

/** The Knowledge query form, as typed. */
export interface KnowledgeFilter {
	text: string;
	/** Meaning-based search; empty for none. */
	semantic: string;
	topic: string;
	type: string;
	/** Separated by commas or spaces. */
	tags: string;
	/** Minimum confidence; empty for none. */
	min: string;
	order: Order;
	limit: number;
	/** Retired entries too. */
	retired: boolean;
	/** The selectors to search, separated by commas or spaces; empty for everything a person can read. */
	scopes: string;
}

export const LIMITS = [20, 50, 100];
export const NO_FILTER: KnowledgeFilter = {
	text: "",
	semantic: "",
	topic: "",
	type: "",
	tags: "",
	min: "",
	order: "default",
	limit: 50,
	retired: false,
	scopes: "",
};

/** What `task.list` can be asked for; `active` is open and claimed. */
export const TASK_STATUSES = ["active", "open", "claimed", "done", "cancelled", "all"] as const;
export type TaskStatusFilter = (typeof TASK_STATUSES)[number];

export interface TaskFilter {
	status: TaskStatusFilter;
	/** Principal id: only the tasks assigned to it. */
	assignee: string | null;
	/** Search text; empty for none. */
	text: string;
}

export const NO_TASK_FILTER: TaskFilter = { status: "active", assignee: null, text: "" };

/** Which channels the Channels view lists: both kinds, or one. */
export const CHANNEL_KINDS = ["all", "topic", "direct"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export type Route =
	| {
			view: "knowledge";
			filter: KnowledgeFilter;
			entry: string | null;
			/** Which revision of the entry to show; null for the current one. */
			revision: number | null;
	  }
	| {
			view: "tasks";
			filter: TaskFilter;
			task: string | null;
			/** The form for a new task is open. */
			create: boolean;
	  }
	| { view: "activity" }
	| {
			view: "channels";
			channel: string | null;
			/** Message search text; empty when not searching. */
			search: string;
			/** Search only the selected channel. */
			here: boolean;
			/** Which channels are listed. */
			kind: ChannelKind;
			/** Principal id: list only the direct channels it takes part in. */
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
	| { view: "scopes" }
	| {
			view: "branches";
			/** The project whose branches are listed. */
			project: string | null;
	  }
	| {
			view: "types";
			type: string | null;
			/** Null for the latest. */
			version: number | null;
	  };

export type View = Route["view"];

export const HOME: Record<View, Route> = {
	knowledge: { view: "knowledge", filter: NO_FILTER, entry: null, revision: null },
	tasks: { view: "tasks", filter: NO_TASK_FILTER, task: null, create: false },
	activity: { view: "activity" },
	channels: { view: "channels", channel: null, search: "", here: false, kind: "all", involving: null },
	agents: { view: "agents", text: "" },
	access: { view: "access", all: false, request: null },
	groups: { view: "groups", group: null, create: false },
	scopes: { view: "scopes" },
	branches: { view: "branches", project: null },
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
		case "tasks":
			return {
				view: "tasks",
				filter: {
					status: TASK_STATUSES.find(status => status === params.get("status")) ?? NO_TASK_FILTER.status,
					assignee: params.get("assignee"),
					text: params.get("q") ?? "",
				},
				task: selected,
				create: selected === null && params.has("new"),
			};
		case "activity":
			return HOME.activity;
		case "channels": {
			const involving = params.get("with");
			return {
				view: "channels",
				channel: selected,
				search: params.get("q") ?? "",
				here: selected !== null && params.get("in") === "channel",
				// Only direct channels have participants.
				kind: involving !== null ? "direct" : (CHANNEL_KINDS.find(kind => kind === params.get("kind")) ?? "all"),
				involving,
			};
		}
		case "agents":
			return { view: "agents", text: params.get("q") ?? "" };
		case "access":
			return { view: "access", all: params.get("show") === "all", request: selected };
		case "groups":
			return { view: "groups", group: selected, create: selected === null && params.has("new") };
		case "scopes":
			return HOME.scopes;
		case "branches":
			return { view: "branches", project: selected };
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
			const entry = params.get("entry");
			const revision = Number(params.get("rev"));
			return {
				view: "knowledge",
				filter: {
					text: params.get("text") ?? "",
					semantic: params.get("semantic") ?? "",
					topic: params.get("topic") ?? "",
					type: params.get("type") ?? "",
					tags: params.get("tags") ?? "",
					min: params.get("min") ?? "",
					order: order === "newest" || order === "top" ? order : "default",
					limit: LIMITS.includes(limit) ? limit : NO_FILTER.limit,
					retired: params.get("retired") === "1",
					scopes: params.get("scopes") ?? "",
				},
				entry,
				revision: entry !== null && Number.isInteger(revision) && revision > 0 ? revision : null,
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
			for (const key of ["text", "semantic", "topic", "type", "tags", "min", "scopes"] as const) {
				if (filter[key] !== "") params.set(key, filter[key]);
			}
			if (filter.order !== "default") params.set("order", filter.order);
			if (filter.limit !== NO_FILTER.limit) params.set("limit", String(filter.limit));
			if (filter.retired) params.set("retired", "1");
			if (route.entry !== null) {
				params.set("entry", route.entry);
				if (route.revision !== null) params.set("rev", String(route.revision));
			}
			break;
		}
		case "channels":
			if (route.channel !== null) path += `/${encodeURIComponent(route.channel)}`;
			if (route.search !== "") params.set("q", route.search);
			if (route.here && route.channel !== null) params.set("in", "channel");
			if (route.involving !== null) params.set("with", route.involving);
			else if (route.kind !== "all") params.set("kind", route.kind);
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
		case "scopes":
			break;
		case "branches":
			if (route.project !== null) path += `/${encodeURIComponent(route.project)}`;
			break;
		case "types":
			if (route.type !== null) {
				path += `/${encodeURIComponent(route.type)}`;
				if (route.version !== null) params.set("v", String(route.version));
			}
			break;
		case "tasks":
			if (route.task !== null) path += `/${encodeURIComponent(route.task)}`;
			else if (route.create) params.set("new", "1");
			if (route.filter.status !== NO_TASK_FILTER.status) params.set("status", route.filter.status);
			if (route.filter.assignee !== null) params.set("assignee", route.filter.assignee);
			if (route.filter.text !== "") params.set("q", route.filter.text);
			break;
		case "activity":
			break;
	}
	const query = params.toString();
	return `#/${path}${query && `?${query}`}`;
}

/** The link to one channel, topic or direct. */
export function channelHref(name: string): string {
	return href({ view: "channels", channel: name, search: "", here: false, kind: "all", involving: null });
}

/** The link to one task. Every status is listed, so the task is in the list beside it whatever became of it. */
export function taskHref(id: string): string {
	return href({ view: "tasks", filter: { ...NO_TASK_FILTER, status: "all" }, task: id, create: false });
}

/** The link to one entry, at one of its revisions or (null) the current one. */
export function entryHref(id: string, revision: number | null = null): string {
	return href({ view: "knowledge", filter: NO_FILTER, entry: id, revision });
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
