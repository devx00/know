/** What the views read from knowd, and how pushes and the user's own actions keep it current. */
import type { Entry, EntryDetail, EntryScore, Message, RequestInput, TypeSummary } from "@know/protocol";
import {
	type InfiniteData,
	keepPreviousData,
	type QueryClient,
	type QueryKey,
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import type { Connection } from "./connection.ts";
import { splitTags } from "./format.ts";
import { useConnectionState, useKnowd } from "./knowd.tsx";
import type { ActivityItem, LiveFeed } from "./live.ts";
import type { KnowledgeFilter } from "./route.ts";

type EntryQuery = Extract<RequestInput, { op: "entry.query" }>;
type HistoryRequest = Extract<RequestInput, { op: "channel.history" }>;
type SearchRequest = Extract<RequestInput, { op: "channel.search" }>;

const HISTORY_PAGE = 50;
const SEARCH_LIMIT = 50;
const BACKFILL_ENTRIES = 30;
const BACKFILL_CHANNELS = 5;
const BACKFILL_MESSAGES = 10;

/** One `channel.history` answer, oldest message first. */
export interface HistoryPage {
	messages: Message[];
	/** `before` for the page of older messages; null once the channel's start is reached. */
	older: number | null;
}

type History = InfiniteData<HistoryPage, number | null>;

const keys = {
	types: ["types"],
	type: (name: string, version: number | null) => ["type", name, version],
	/** Prefix of every `entry.query` result list. */
	entries: ["entries"],
	entry: (id: string) => ["entry", id],
	channels: ["channels"],
	history: (channel: string) => ["history", channel],
	search: (req: SearchRequest) => ["search", req],
	backfill: ["backfill"],
} satisfies Record<string, QueryKey | ((...args: never[]) => QueryKey)>;

export function entryQuery(filter: KnowledgeFilter): EntryQuery {
	const req: EntryQuery = { op: "entry.query", limit: filter.limit };
	const text = filter.text.trim();
	const topic = filter.topic.trim();
	const tags = splitTags(filter.tags);
	if (text !== "") req.text = text;
	if (topic !== "") req.topic = topic;
	if (filter.type !== "") req.type = filter.type;
	if (tags.length > 0) req.tags = tags;
	if (filter.min.trim() !== "") req.min_confidence = Number(filter.min);
	if (filter.order !== "default") req.order = filter.order;
	return req;
}

function useOnline(): boolean {
	return useConnectionState().status === "online";
}

export function useTypes() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.types,
		queryFn: () => connection.request({ op: "type.list" }),
		enabled: useOnline(),
	});
}

/** `version` null: the latest. */
export function useType(name: string, version: number | null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.type(name, version),
		queryFn: () => connection.request(version === null ? { op: "type.get", name } : { op: "type.get", name, version }),
		enabled: useOnline(),
	});
}

export function useEntries(filter: KnowledgeFilter) {
	const { connection } = useKnowd();
	const req = entryQuery(filter);
	return useQuery({
		queryKey: [...keys.entries, req],
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		// Changing the filter keeps the old list on screen until the new one arrives.
		placeholderData: keepPreviousData,
	});
}

export function useEntry(id: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.entry(id),
		queryFn: () => connection.request({ op: "entry.get", id }),
		enabled: useOnline(),
	});
}

/** Most recently active first. */
export function useChannels() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.channels,
		queryFn: () => connection.request({ op: "channel.list" }),
		enabled: useOnline(),
	});
}

/** A channel's messages, latest page first; `fetchNextPage` loads the page before the oldest loaded. */
export function useHistory(channel: string) {
	const { connection } = useKnowd();
	return useInfiniteQuery<HistoryPage, Error, History, QueryKey, number | null>({
		queryKey: keys.history(channel),
		queryFn: async ({ pageParam }) => {
			const req: HistoryRequest = { op: "channel.history", channel, limit: HISTORY_PAGE };
			if (pageParam !== null) req.before = pageParam;
			const messages = await connection.request(req);
			return { messages, older: messages.length === HISTORY_PAGE ? (messages[0]?.seq ?? null) : null };
		},
		initialPageParam: null,
		getNextPageParam: oldest => oldest.older,
		enabled: useOnline(),
	});
}

/** Full-text search over message bodies; `channel` null searches every channel. Idle while `text` is empty. */
export function useMessageSearch(text: string, channel: string | null) {
	const { connection } = useKnowd();
	const req: SearchRequest = { op: "channel.search", text: text.trim(), limit: SEARCH_LIMIT };
	if (channel !== null) req.channel = channel;
	const online = useOnline();
	return useQuery({
		queryKey: keys.search(req),
		queryFn: () => connection.request(req),
		enabled: online && req.text !== "",
	});
}

async function backfill(connection: Connection): Promise<ActivityItem[]> {
	const [entries, channels] = await Promise.all([
		connection.request({ op: "entry.query", order: "newest", limit: BACKFILL_ENTRIES }),
		connection.request({ op: "channel.list" }),
	]);
	// `channel.list` is ordered by activity, with never-used channels ranked by when they were created.
	const active = channels.filter(channel => channel.last_message_at !== null).slice(0, BACKFILL_CHANNELS);
	const histories = await Promise.all(
		active.map(channel => connection.request({ op: "channel.history", channel: channel.name, limit: BACKFILL_MESSAGES })),
	);
	return [
		...entries.map((entry): ActivityItem => ({ kind: "entry", entry })),
		...histories.flat().map((message): ActivityItem => ({ kind: "message", message })),
	];
}

/** What was already there when the Activity view opened; live pushes are merged over it. */
export function useBackfill() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.backfill,
		queryFn: () => backfill(connection),
		enabled: useOnline(),
	});
}

/**
 * Reports an entry's score after the user's own upvote or assessment: patched in at once wherever
 * the entry is cached, then refetched, because the change can also move it within a result list
 * and adds to its assessments.
 */
export function useScored(): (id: string, score: EntryScore) => void {
	const queryClient = useQueryClient();
	return useCallback(
		(id: string, score: EntryScore) => {
			const rescore = <E extends Entry>(entry: E): E => (entry.id === id ? { ...entry, ...score } : entry);
			queryClient.setQueriesData<Entry[]>({ queryKey: keys.entries }, list => list?.map(rescore));
			queryClient.setQueryData<EntryDetail>(keys.entry(id), detail => detail && rescore(detail));
			void queryClient.invalidateQueries({ queryKey: keys.entries });
			void queryClient.invalidateQueries({ queryKey: keys.entry(id) });
		},
		[queryClient],
	);
}

/** Adds a pushed message to its channel's loaded history. */
function appendMessage(queryClient: QueryClient, message: Message): void {
	queryClient.setQueryData<History>(keys.history(message.channel), history => {
		const [latest, ...older] = history?.pages ?? [];
		if (!history || !latest || latest.messages.some(m => m.id === message.id)) return history;
		return { ...history, pages: [{ ...latest, messages: [...latest.messages, message] }, ...older] };
	});
}

/** Keeps the cache in step with the daemon for the life of the page. */
export function followDaemon(connection: Connection, live: LiveFeed, queryClient: QueryClient): void {
	let epoch = connection.getState().epoch;
	connection.subscribe(() => {
		const next = connection.getState().epoch;
		if (next === epoch) return;
		epoch = next;
		// Whatever was pushed while the page was offline is gone, so everything is fetched again.
		void queryClient.invalidateQueries();
	});
	connection.onActivity(push => {
		live.add(push);
		if (push.kind === "message") {
			appendMessage(queryClient, push.message);
			void queryClient.invalidateQueries({ queryKey: keys.channels });
			return;
		}
		const { type, version } = push.entry;
		// Whether the new entry belongs in a result list, and where, is the daemon's call.
		void queryClient.invalidateQueries({ queryKey: keys.entries });
		const types = queryClient.getQueryData<TypeSummary[]>(keys.types);
		// Defining a type is not pushed; an entry of an unknown type or version is how the page learns of it.
		if (types && !types.some(known => known.name === type && known.version >= version)) {
			void queryClient.invalidateQueries({ queryKey: keys.types });
		}
	});
}
