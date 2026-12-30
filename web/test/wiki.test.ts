/** Source identity, complete topic discovery and URL round-trips without a daemon or browser. */
import { describe, expect, test } from "bun:test";
import { Request, type EntryResult, type InstanceAnswer, type PeerInfo } from "@know/protocol";
import { marked } from "marked";
import { hasEntryProse } from "../src/views/knowledge/fields.ts";
import { indexHref, navFrom, readSpot, spotHref, type Find, type Spot } from "../src/views/knowledge/place.ts";
import { entryBlocks } from "../src/views/knowledge/snippets.ts";
import { findTopic, topicTree } from "../src/views/knowledge/topics.ts";
import { wikiCurrentAnswer, wikiEntryKey, wikiIndexHref, wikiSearchAnswered, wikiSearchWhere, wikiSources, wikiTopicCounts, wikiTopicRequest } from "../src/views/knowledge/wiki-queries.ts";

const ID = "11111111-2222-4333-8444-555555555555";
const REMOTE = "a".repeat(64);
const OTHER = "b".repeat(64);
// Only source-selection fields are used; no mocked hooks or process-global module mocks.
const peers = [
	{ id: REMOTE, name: "laptop", tier: "mine", status: "accepted", connected: false },
	{ id: OTHER, name: "team", tier: "peer", status: "accepted", connected: true },
	{ id: "c".repeat(64), name: "pending", tier: "mine", status: "pending", connected: null },
] as PeerInfo[];

function fromUrl(href: string): Spot {
	const [path, query] = href.slice(2).split("?");
	return readSpot({ view: "knowledge", path: (path ?? "").split("/").slice(1), params: new URLSearchParams(query) });
}

function spot(instances: string[] = ["here", "mine"]): Spot {
	const base = readSpot({ view: "knowledge", path: ["wiki"], params: new URLSearchParams() });
	return { ...base, find: { ...base.find, instances } };
}

function answer(status: InstanceAnswer["status"] = "answered"): InstanceAnswer {
	return { instance: REMOTE, name: "laptop", status, entries: 0, error: status === "answered" ? null : "unavailable", ms: 1 };
}

describe("entry source control", () => {
	test("short fields, bare URLs and empty collections need no switch", () => {
		const data = { code: "one_two", links: [`https://example.org/${"x".repeat(100)}`], notes: [], more: {} };
		expect(hasEntryProse({ summary: null, data })).toBe(false);
		expect(hasEntryProse({ summary: "**Summary**", data })).toBe(true);
	});

	test("a nested list item can be the only Markdown on the page", () => {
		const data = { steps: [{ code: "one_two" }, { lines: ["short", "**first**\nsecond"] }] };
		expect(hasEntryProse({ summary: null, data })).toBe(true);
	});
});

describe("code in an entry", () => {
	test("long examples break out of the prose without losing short identifiers, links or the original source", () => {
		const sample = "int sum(int a, int b) { return a + b; } int main(void) { return sum(12, 34); }".padEnd(80, " ");
		const command = "cc -o sample -Wall -Wextra -Wpedantic -Werror -O2 -g -std=c17 -fwrapv sample.c && ./sample";
		const input = `With \`sum\` use \`${sample}\` then \`${command}\` and [check the output](https://example.org/).`;
		const tokens = marked.lexer(input);
		expect(entryBlocks(tokens)).toMatchObject([
			{ type: "paragraph", tokens: [{ text: "With " }, { type: "codespan", text: "sum" }, { text: " use " }] },
			{ type: "code", lang: "c", text: sample },
			{ type: "paragraph", tokens: [{ text: " then " }] },
			{ type: "code", lang: "bash", text: command },
			{ type: "paragraph", tokens: [{ text: " and " }, { type: "link", href: "https://example.org/" }, { text: "." }] },
		]);
		expect(tokens).toEqual(marked.lexer(input));
		expect(hasEntryProse({ summary: null, data: { snippet: `\`${sample}\`` } })).toBe(true);
	});

	test("a multiline span keeps line breaks and literal backticks, and a linked span stays a link", () => {
		const example = "first `value`\nsecond";
		const link = "x".repeat(120);
		expect(entryBlocks(marked.lexer(`\`\`${example}\`\` [\`${link}\`](https://example.org/)`))).toMatchObject([
			{ type: "code", text: example },
			{ type: "paragraph", tokens: [{ text: " " }, { type: "link", tokens: [{ type: "codespan", text: link }] }] },
		]);
	});
});

describe("wiki source selection", () => {
	test("mine includes disconnected accepted peers, not pending pairings; overlaps name and id only once", () => {
		const find = spot(["here", "mine", REMOTE, "laptop", "team"]).find;
		expect(wikiSources(find, peers)).toEqual({ local: true, instances: ["laptop", "team"] });
		expect(wikiSources(spot(["mine"]).find, peers)).toEqual({ local: false, instances: ["laptop"] });
	});

	test("all overrides narrower choices, without adding this instance", () => {
		expect(wikiSources(spot(["all", "mine", "missing"]).find, peers)).toEqual({ local: false, instances: ["laptop", "team"] });
		expect(wikiSources(spot(["all", "missing"]).find, [])).toEqual({ local: false, instances: [] });
	});

	test("no linked peer never turns a remote-only selection into local pages", () => {
		for (const instances of [["mine"], ["all"], ["laptop"]]) {
			const selected = wikiSources(spot(instances).find, []);
			expect(selected.local).toBe(false);
			expect(wikiSearchAnswered(selected, { entries: [], instances: [] })).toBe(false);
		}
		expect(wikiSources(spot(["laptop"]).find, [])).toEqual({ local: false, instances: ["laptop"] });
		expect(wikiSources(spot(["here"]).find, peers)).toEqual({ local: true, instances: [] });
	});

	test("an unavailable remote with local excluded is partial, not no matching knowledge", () => {
		const sources = wikiSources(spot(["mine"]).find, peers);
		for (const status of ["refused", "unreachable", "timeout", "skipped"] as const) {
			expect(wikiSearchAnswered(sources, { entries: [], instances: [answer(status)] })).toBe(false);
		}
		expect(wikiSearchAnswered(sources, undefined)).toBe(false);
		expect(wikiSearchAnswered(sources, { entries: [], instances: [answer()] })).toBe(true);
	});
});

describe("wiki identity and navigation", () => {
	test("same UUID local and remote pages have distinct keys and links", () => {
		const nav = navFrom({ ...spot(["here", "all"]), entry: ID, at: "laptop" }, "laptop");
		expect(wikiEntryKey({ id: ID, home: null })).not.toBe(wikiEntryKey({ id: ID, home: REMOTE }));
		expect(fromUrl(nav.entry(ID)).at).toBe("laptop");
		expect(fromUrl(nav.entry(ID, null)).at).toBeNull();
	});

	test("revision, reference, back and forward URLs preserve origin and every filter", () => {
		const original = spot(["here", "team", "mine"]);
		const find: Find = {
			...original.find,
			who: { q: "queue pressure", scope: ["ops/*"], owner: ["sam"], agent: ["ops/main"], project: ["ops"] },
			meaning: true, closeness: "strict", topic: "ops.queues", type: ["finding"], tags: ["latency"], min: "0.6",
			retired: true, notes: "include", order: "top", limit: 100,
		};
		const page: Spot = { ...original, find, entry: ID, at: "laptop", revision: 2 };
		const nav = navFrom(page, "laptop");
		const historical = fromUrl(nav.to({ revision: 1 }));
		const reference = fromUrl(nav.entry("22222222-3333-4444-8555-666666666666"));
		expect(historical).toEqual({ ...page, revision: 1 });
		expect(reference).toEqual({ ...page, entry: "22222222-3333-4444-8555-666666666666", revision: null });
		// These are the hashes the browser restores, rather than rebuilding a local entry link.
		expect(fromUrl(spotHref(page))).toEqual(page);
		expect(fromUrl(spotHref(reference))).toEqual(reference);
	});

	test("topic and tag links retain selection and filters but clear page and revision", () => {
		const page = { ...spot(["here", "all"]), entry: ID, at: "laptop", revision: 3 };
		page.find.tags = ["latency"];
		page.find.who.q = "queue";
		const topic = fromUrl(wikiIndexHref(page, { topic: "ops.queues" }, "laptop", peers));
		expect(topic).toEqual({ ...page, find: { ...page.find, topic: "ops.queues" }, entry: null, at: null, revision: null });
		const tag = fromUrl(wikiIndexHref(page, { tags: ["urgent"] }, "laptop", peers));
		expect(tag.find).toEqual({ ...page.find, tags: ["urgent"] });
		expect(tag.mode).toBe("wiki");
		expect(fromUrl(indexHref(page)).at).toBeNull();
	});

	test("a directly opened remote page cannot send its topics to local-only results", () => {
		const page = { ...spot(["here"]), entry: ID, at: "laptop", revision: 1 };
		const index = fromUrl(wikiIndexHref(page, { topic: "ops" }, "laptop", peers));
		expect(index.find.instances).toEqual(["here", "laptop"]);
		const disconnected = fromUrl(wikiIndexHref({ ...page, find: spot(["mine"]).find }, { tags: ["tag"] }, "laptop", []));
		expect(disconnected.find.instances).toEqual(["mine", "laptop"]);
		expect(wikiSources(disconnected.find, []).local).toBe(false);
	});
});

describe("complete wiki topic metadata", () => {
	test("aggregates exact-topic counts across sources, including topics beyond any page cap", () => {
		const remote = Array.from({ length: 120 }, (_, index) => ({ topic: `remote.topic${index}`, entries: index + 1 }));
		const counts = wikiTopicCounts([
			[{ topic: "ops.queues", entries: 2 }],
			[{ topic: "ops.queues", entries: 3 }, ...remote],
			undefined,
		]);
		const roots = topicTree(counts);
		expect(findTopic(roots, "ops.queues")?.own).toBe(5);
		expect(findTopic(roots, "ops")?.total).toBe(5);
		expect(findTopic(roots, "remote.topic119")?.own).toBe(120);
		expect(findTopic(roots, "remote")?.total).toBe(7260);
	});

	test("each source receives all non-topic filters; semantic text does not narrow topic counts", () => {
		const find: Find = {
			...spot(["laptop"]).find,
			who: { q: "queue", scope: ["ops/*"], owner: [], agent: [], project: [] },
			topic: "ops.queues", type: ["finding"], tags: ["latency"], min: "0.7", retired: true, notes: "only",
		};
		const local = wikiTopicRequest(find, null);
		const remote = wikiTopicRequest(find, "laptop");
		expect(remote).toEqual({ ...local, instance: "laptop" });
		expect(remote).toMatchObject({ op: "entry.topics", text: "queue", scopes: ["ops/*"], type: ["finding"], tags: ["latency"], min_confidence: 0.7, include_retired: true, notes: "only" });
		expect(remote).not.toHaveProperty("topic");
		expect(remote).not.toHaveProperty("limit");
		expect(local).not.toHaveProperty("instance");
		expect(wikiTopicRequest({ ...find, meaning: true }, "laptop")).not.toHaveProperty("text");
	});
});

test("a remote-only transition never displays a cached local answer while peers load or filters change", () => {
	const local = { entries: [{ id: ID, home: null } as EntryResult], instances: [] };
	expect(wikiCurrentAnswer(false, { isPlaceholderData: false, data: local })).toBeUndefined();
	expect(wikiCurrentAnswer(true, { isPlaceholderData: true, data: local })).toBeUndefined();
	const remote = { entries: [{ id: ID, home: REMOTE } as EntryResult], instances: [answer()] };
	expect(wikiCurrentAnswer(true, { isPlaceholderData: false, data: remote })).toBe(remote);
});

describe("wiki search group requests", () => {
	test("all and mine search 21 linked peers without violating the explicit-name request cap", () => {
		const many = Array.from({ length: 21 }, (_, index) => ({
			...peers[0]!,
			id: index.toString(16).padStart(64, "0"),
			name: `instance-${index}`,
		}));
		for (const group of ["mine", "all"] as const) {
			const find = spot([group]).find;
			const where = wikiSearchWhere(find, many);
			expect(where).toEqual({ local: false, instances: group });
			expect(wikiSources(find, many).instances).toEqual(many.map(peer => peer.name));
			expect(Request.safeParse({ op: "entry.search", ...where, limit: 100 }).success).toBe(true);
		}
	});

	test("named peers mixed with mine retain the shared search selection instead of broadening to all", () => {
		const find = spot(["here", "mine", "team", "laptop"]).find;
		expect(wikiSearchWhere(find, peers)).toEqual({ local: true, instances: ["laptop", "team"] });
		expect(wikiSources(find, peers)).toEqual({ local: true, instances: ["laptop", "team"] });
	});

	test("group selection without linked peers remains explicitly non-local", () => {
		for (const instances of [["all"], ["mine"], ["laptop"]]) {
			const find = spot(instances).find;
			const where = wikiSearchWhere(find, []);
			expect(where.local).toBe(false);
			expect(where.instances).toEqual(instances[0] === "laptop" ? ["laptop"] : []);
			expect(Request.safeParse({ op: "entry.search", ...where, limit: 100 }).success).toBe(true);
		}
	});
});

describe("filtering from an open page", () => {
	test("wiki search leaves the remote revision for matching results while retaining other filters", () => {
		const page: Spot = { ...spot(["laptop"]), entry: ID, at: "laptop", revision: 3 };
		page.find.topic = "ops.queues";
		page.find.tags = ["latency"];
		page.find.meaning = true;
		const who = { ...page.find.who, q: "backpressure" };
		const result = fromUrl(navFrom(page).narrowed({ who }));
		expect(result).toEqual({
			...page,
			find: { ...page.find, who },
			entry: null,
			revision: null,
			at: null,
		});
	});

	test("wiki source changes cannot leave an excluded remote page onscreen or re-add its source", () => {
		const page: Spot = { ...spot(["here", "laptop"]), entry: ID, at: "laptop", revision: 3 };
		page.find.who.q = "queue";
		page.find.notes = "include";
		const result = fromUrl(navFrom(page).narrowed({ instances: ["here"] }));
		expect(result).toEqual({
			...page,
			find: { ...page.find, instances: ["here"] },
			entry: null,
			revision: null,
			at: null,
		});
	});

	test("graph searches words while preserving the semantic list preference", () => {
		const graph = navFrom(fromUrl("#/knowledge/graph?meaning=1&q=queue&nodes=100&group=topic"));
		expect(graph.spot.find.meaning).toBe(false);
		const refined = navFrom(fromUrl(graph.narrowed({ type: ["finding"] })));
		expect(refined.spot.find).toMatchObject({ meaning: false, who: { q: "queue" }, type: ["finding"] });
		expect(fromUrl(refined.to({ mode: "list" })).find.meaning).toBe(true);
	});

	test("clearing graph filters leaves the list's semantic preference and threshold intact", () => {
		const graph = navFrom(fromUrl("#/knowledge/graph?type=finding&meaning=1&close=strict"));
		const cleared = navFrom(fromUrl(graph.narrowed({ type: [], meaning: false, closeness: "normal" })));
		expect(cleared.spot.find).toMatchObject({ type: [], meaning: false });
		expect(fromUrl(cleared.to({ mode: "list" })).find).toMatchObject({ meaning: true, closeness: "strict" });
	});

	test("list, tree and graph keep their open entry and revision when filters change", () => {
		for (const mode of ["list", "tree", "graph"] as const) {
			const page: Spot = { ...spot(["here", "laptop"]), mode, entry: ID, at: "laptop", revision: 3 };
			const change = { instances: ["here"], who: { ...page.find.who, q: "queue" } };
			expect(fromUrl(navFrom(page).narrowed(change))).toEqual({ ...page, find: { ...page.find, ...change } });
		}
	});
});
