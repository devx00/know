/**
 * What the Knowledge view asks the daemon for besides single entries. Every key starts with
 * `"entries"`, the prefix the cache refetches whenever an entry is pushed or changed.
 */
import type { EntryResult, EntryScore, PeerInfo, RequestInput } from "@know/protocol";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { whoRequest } from "../../filters.tsx";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { CLOSENESS, type Find } from "./place.ts";

type QueryRequest = Extract<RequestInput, { op: "entry.query" }>;
type SearchRequest = Extract<RequestInput, { op: "entry.search" }>;
type MatchingRequest = Extract<RequestInput, { op: "note.matching" }>;
type NotesRequest = Extract<RequestInput, { op: "note.list" }>;
type TopicsRequest = Extract<RequestInput, { op: "entry.topics" }>;
type TagsRequest = Extract<RequestInput, { op: "entry.tags" }>;
type GraphRequest = Extract<RequestInput, { op: "entry.graph" }>;
/** The filters `entry.query`, `entry.topics` and `entry.graph` share. */
type Narrowing = Omit<TopicsRequest, "op">;

const TEXT_MAX = 500;
const SEMANTIC_MAX = 1000;
const TAGS_MAX = 20;
/** The most `entry.query` returns. */
export const QUERY_MAX = 100;
/** The most `entry.links` returns. */
export const LINKS_MAX = 200;

/** `topic: false` leaves the topic out: what a topic tree is counted from. */
export function narrowing(find: Find, topic: boolean): Narrowing {
	const req: Narrowing = whoRequest(find.who);
	const text = find.who.q.trim();
	const min = find.min.trim() === "" ? Number.NaN : Number(find.min);
	// Without `scopes` a person's request looks everywhere.
	if (find.who.scope.length > 0) req.scopes = find.who.scope;
	// Closeness in meaning is worked out by `entry.query` alone: counts and the graph cannot narrow by it.
	if (text !== "" && !find.meaning) req.text = text.slice(0, TEXT_MAX);
	if (topic && find.topic.trim() !== "") req.topic = find.topic.trim();
	if (find.type.length > 0) req.type = find.type;
	if (find.tags.length > 0) req.tags = find.tags.slice(0, TAGS_MAX);
	if (min >= 0 && min <= 1) req.min_confidence = min;
	if (find.retired) req.include_retired = true;
	if (find.notes !== "exclude") req.notes = find.notes;
	return req;
}

function useOnline(): boolean {
	return useConnectionState().status === "online";
}

/** What a search by meaning looks for, or null when the filters ask for none: not ticked, or no text to go by yet. */
export function meaningText(find: Find): string | null {
	const text = find.who.q.trim();
	return find.meaning && text !== "" ? text.slice(0, SEMANTIC_MAX) : null;
}

/**
 * The entries the filters match: by meaning the close ones, closest first, else in the order asked
 * for. This instance's own; `enabled` false while the list is asked of other instances as well.
 */
export function useEntryList(find: Find, limit: number = find.limit, enabled = true) {
	const { connection } = useKnowd();
	const req: QueryRequest = { op: "entry.query", ...narrowing(find, true), limit };
	const semantic = meaningText(find);
	if (semantic !== null) {
		req.semantic = semantic;
		// Without a floor every entry comes back, merely reordered.
		req.min_similarity = CLOSENESS[find.closeness];
	} else if (find.order !== "default") {
		req.order = find.order;
	}
	const online = useOnline();
	return useQuery({
		queryKey: ["entries", "query", req],
		queryFn: () => connection.request(req),
		enabled: online && enabled,
		// Changing a filter keeps the old list on screen until the new one arrives.
		placeholderData: keepPreviousData,
	});
}

/** Which instances a search asks: whether this one, and which linked ones. */
export interface Where {
	local: boolean;
	instances: "mine" | "all" | string[];
}

/**
 * Where the filters send a search besides this instance, or null when it stays here: nothing but
 * `here` is ticked, or no instance is linked. `peers`: the linked instances, which say which are the person's own.
 */
export function searchWhere(find: Find, peers: readonly PeerInfo[]): Where | null {
	const linked = peers.filter(peer => peer.status === "accepted");
	if (linked.length === 0) return null;
	const local = find.instances.includes("here");
	if (find.instances.includes("all")) return { local, instances: "all" };
	const named = find.instances.filter(where => where !== "here" && where !== "mine");
	const mine = find.instances.includes("mine");
	if (named.length === 0) return mine && (!local || linked.some(peer => peer.tier === "mine")) ? { local, instances: "mine" } : null;
	// A list replaces "mine" in the request, so the person's own instances are named with the rest.
	const own = mine ? linked.filter(peer => peer.tier === "mine").map(peer => peer.name) : [];
	return { local, instances: [...new Set([...own, ...named])] };
}

/**
 * The same search asked of this instance and of linked ones at once (`entry.search`): the merged
 * entries, each saying where it is from, and what each instance asked did. Idle while `where` is null.
 */
export function useEntrySearch(find: Find, where: Where | null) {
	const { connection } = useKnowd();
	const req: SearchRequest = { op: "entry.search", ...narrowing(find, true), limit: find.limit, ...(where ?? { local: true, instances: [] }) };
	const semantic = meaningText(find);
	if (semantic !== null) {
		req.semantic = semantic;
		req.min_similarity = CLOSENESS[find.closeness];
	} else if (find.order !== "default") {
		req.order = find.order;
	}
	const online = useOnline();
	return useQuery({
		// Not under "query": those lists are arrays that are patched in place.
		queryKey: ["entries", "search", req],
		queryFn: () => connection.request(req),
		enabled: online && where !== null,
		placeholderData: keepPreviousData,
	});
}

/** How many matching entries each topic holds, whichever topic is open. */
export function useTopics(find: Find) {
	const { connection } = useKnowd();
	const req: TopicsRequest = { op: "entry.topics", ...narrowing(find, false) };
	return useQuery({
		queryKey: ["entries", "topics", req],
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
	});
}

/** The newest `limit` matching entries and the references between them. */
export function useGraph(find: Find, limit: number) {
	const { connection } = useKnowd();
	const req: GraphRequest = { op: "entry.graph", ...narrowing(find, true), limit };
	return useQuery({
		queryKey: ["entries", "graph", req],
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
	});
}

/** The tags in use and how many entries carry each, most used first; retired entries count when they are shown. */
export function useTags(retired: boolean) {
	const { connection } = useKnowd();
	const req: TagsRequest = { op: "entry.tags" };
	if (retired) req.include_retired = true;
	return useQuery({
		queryKey: ["entries", "tags", req],
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
	});
}

/**
 * The entries an entry's current revision refers to: what names the references in its data.
 * `instance`: the linked instance that holds the entry, null for one of this instance.
 */
export function useOutLinks(id: string, instance: string | null = null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: ["entries", "links", id, instance],
		queryFn: () =>
			connection.request({ op: "entry.links", id, direction: "out", limit: LINKS_MAX, ...(instance === null ? {} : { instance }) }),
		enabled: useOnline(),
	});
}

/**
 * How many pending notes the filters also match while notes are left out: `note.matching` takes
 * the query as it is. Idle while notes are shown, since then nothing is hidden.
 */
export function useNotesMatching(find: Find) {
	const { connection } = useKnowd();
	const req: MatchingRequest = { op: "note.matching", ...narrowing(find, true) };
	const semantic = meaningText(find);
	if (semantic !== null) {
		req.semantic = semantic;
		req.min_similarity = CLOSENESS[find.closeness];
	}
	const online = useOnline();
	return useQuery({
		queryKey: ["entries", "notes", "matching", req],
		queryFn: () => connection.request(req),
		enabled: online && find.notes === "exclude",
		placeholderData: keepPreviousData,
	});
}

/** How many notes wait for review, and since when the oldest has. */
export function useNoteStatus() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: ["entries", "notes", "status"],
		queryFn: () => connection.request({ op: "note.status" }),
		enabled: useOnline(),
	});
}

/** Notes by what they are about, what they led to or who wrote them; see `note.list`. */
export function useNotes(filter: Omit<NotesRequest, "op">) {
	const { connection } = useKnowd();
	const req: NotesRequest = { op: "note.list", ...filter };
	return useQuery({
		queryKey: ["entries", "notes", "list", req],
		queryFn: () => connection.request(req),
		enabled: useOnline(),
	});
}

/** One note in the shape notes are worked with: what a resolved one became is only there. */
export function useNote(id: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: ["entries", "notes", "one", id],
		queryFn: () => connection.request({ op: "note.get", id }),
		enabled: useOnline(),
	});
}

/** How often the status is asked for again while search by meaning is not ready or entries wait to be indexed. */
const STATUS_POLL_MS = 3000;
const STATUS_RETRY_MS = 15_000;

/**
 * Whether search by meaning works and how much of the knowledge base it covers. Under `"entries"`,
 * so a pushed entry (which then waits to be indexed) asks again; while anything waits it polls.
 */
export function useSearchStatus() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: ["entries", "search", "status"],
		queryFn: () => connection.request({ op: "search.status" }),
		enabled: useOnline(),
		refetchInterval: query => {
			const status = query.state.data;
			if (!status) return query.state.status === "error" ? STATUS_RETRY_MS : false;
			return !status.available || status.pending > 0 ? STATUS_POLL_MS : false;
		},
	});
}

/** What stands for an entry where only one line of it fits. */
export function entryLabel(entry: EntryResult): string {
	return entry.restricted ? (entry.summary ?? "Restricted entry") : entry.title;
}

/** How much an entry counts in rankings, as the daemon weighs it: usefulness times belief. */
export function weight(score: EntryScore): number {
	return (1 + Math.log(1 + score.upvotes)) * (0.5 + score.confidence);
}
