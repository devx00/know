import type { RequestInput } from "@know/protocol";
import type { Place } from "../tui/app.ts";

/** The same graph, served by this daemon. Keep the filters in the fragment, not the HTTP request. */
export function graphUrl(daemon: string, request: Extract<RequestInput, { op: "entry.graph" }>, group: "type" | "topic"): URL {
	const { protocol, host } = new URL(daemon);
	const url = new URL(`${protocol === "wss:" ? "https:" : "http:"}//${host}/`);
	const params = new URLSearchParams({ group });
	if (request.limit !== undefined) params.set("nodes", String(request.limit));
	if (request.topic) params.set("topic", request.topic);
	if (request.text) params.set("q", request.text);
	if (request.min_confidence !== undefined) params.set("min", String(request.min_confidence));
	if (request.include_retired) params.set("retired", "1");
	if (request.notes) params.set("notes", request.notes);
	// The web UI reads each set of alternatives as a comma-separated list.
	const lists = { scope: request.scopes, owner: request.owner, agent: request.by, project: request.project, type: request.type, tags: request.tags };
	for (const [name, values] of Object.entries(lists)) if (values !== undefined) params.set(name, String(values));
	url.hash = `/knowledge/graph?${params}`;
	return url;
}

/** A page link navigates this workspace. It must never choose the server or pair an instance. */
export function destination(text: string, daemon: string): Place | null {
	if (!/^(?:#\/|https?:\/\/)/i.test(text)) return null;
	const base = new URL("/", daemon);
	base.protocol = base.protocol === "wss:" ? "https:" : "http:";
	const url = URL.parse(text, base.href);
	if (!url || url.origin !== base.origin || url.username || url.password || !url.hash.startsWith("#/")) return null;
	const [path, query] = url.hash.slice(2).split("?");
	if (!path) return null;
	let parts: string[];
	try {
		parts = path.split("/").map(decodeURIComponent);
	} catch {
		return null;
	}
	const [view, first, second] = parts;
	const params = new URLSearchParams(query);
	const textFilter = params.get("q") ?? undefined;
	const agent = params.get("agent") ?? undefined;
	switch (view) {
		case "knowledge": {
			const id = params.get("entry");
			const revision = Number(params.get("rev"));
			const notes = params.get("notes");
			const list = (name: string): string[] => [...new Set((params.get(name) ?? "").split(/[,\s]+/).filter(Boolean))];
			const close = params.get("close");
			const limit = Number(params.get("limit"));
			const nodes = Number(params.get("nodes"));
			const order = params.get("order");
			const instances = list("in");
			return {
				view, mode: first === "wiki" || first === "tree" || first === "graph" ? first : "list",
				topic: params.get("topic") ?? "",
				// Canonical graph links omit the web defaults. They must not inherit an earlier graph's settings.
				group: params.get("group") === "topic" ? "topic" : first === "graph" || params.get("group") === "type" ? "type" : undefined,
				nodes: nodes === 100 || nodes === 200 || nodes === 500 ? nodes : first === "graph" ? 200 : undefined,
				find: {
					q: textFilter ?? "", meaning: params.get("meaning") === "1", min: params.get("min") ?? "",
					close: close === "loose" || close === "strict" ? close : "normal",
					order: order === "newest" || order === "top" ? order : "default", limit: limit === 20 || limit === 100 ? limit : 50,
					type: list("type"), tags: list("tags"), scope: list("scope"), owner: list("owner"), agent: list("agent"), project: list("project"),
					retired: params.get("retired") === "1", instances: !params.has("in") ? ["here", "mine"] : instances.length ? instances : ["here"],
				},
				notes: notes === "only" || notes === "include" ? notes : undefined,
				entry: id ? { id, instance: params.get("at") || null, revision: Number.isSafeInteger(revision) && revision > 0 ? revision : undefined } : undefined,
			};
		}
		case "channels": {
			const kind = params.get("kind");
			const create = params.get("new");
			return {
				view, channel: first, kind: kind === "direct" || kind === "topic" ? kind : "all",
				involving: params.get("with") ?? "", create: create === "direct" || create === "topic" ? create : undefined,
				search: textFilter || (params.get("search") === "1" ? "" : undefined), here: params.get("here") === "1",
			};
		}
		case "tasks": return { view, task: first, agent };
		case "activity": return { view, agent };
		case "inbox": return { view, item: first, all: params.get("state") === "all" };
		case "config": return { view, section: first, item: second };
		case "agents": return { view, text: textFilter ?? agent ?? params.get("owner") ?? undefined };
		case "people": return { view, text: textFilter, person: first === "person" ? second : undefined, instance: first === "instance" ? second : undefined };
		default: return null;
	}
}
