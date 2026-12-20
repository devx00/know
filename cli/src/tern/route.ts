import type { Place } from "../tui/app.ts";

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
			const order = params.get("order");
			const instances = list("in");
			return {
				view, mode: first === "wiki" || first === "tree" || first === "graph" ? first : "list",
				topic: params.get("topic") ?? "",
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
