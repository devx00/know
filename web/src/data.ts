/** What the views read from knowd, and how pushes and the user's own actions keep it current. */
import type {
	ChannelSummary,
	Entry,
	EntryDetail,
	EntryHead,
	EntryResult,
	EntryScore,
	EntryStub,
	Group,
	Message,
	RequestInput,
	Task,
	TaskDetail,
	TypeSummary,
} from "@know/protocol";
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
import type { KnowledgeFilter, TaskFilter } from "./route.ts";

type EntryQuery = Extract<RequestInput, { op: "entry.query" }>;
type HistoryRequest = Extract<RequestInput, { op: "channel.history" }>;
type SearchRequest = Extract<RequestInput, { op: "channel.search" }>;
type PrincipalsRequest = Extract<RequestInput, { op: "principal.list" }>;
type TaskListRequest = Extract<RequestInput, { op: "task.list" }>;
export type AccessStatus = "pending" | "all";

const HISTORY_PAGE = 50;
const SEARCH_LIMIT = 50;
const BACKFILL_ENTRIES = 30;
const BACKFILL_CHANNELS = 10;
const BACKFILL_MESSAGES = 10;
const BACKFILL_TASKS = 30;
/** The most `task.list` returns. */
export const TASK_LIMIT = 200;
/** Coming online and going offline are not pushed, so the directory is asked again this often while it is on screen. */
const DIRECTORY_REFRESH_MS = 15_000;
/** The most `entry.links` returns. */
export const REFERRERS_LIMIT = 200;

/** One `channel.history` answer, oldest message first. */
export interface HistoryPage {
	messages: Message[];
	/** `before` for the page of older messages; null once the conversation's start is reached. */
	older: number | null;
}

/** A conversation as far as it is loaded: pages run latest first. */
export type History = InfiniteData<HistoryPage, number | null>;

const keys = {
	types: ["types"],
	type: (name: string, version: number | null) => ["type", name, version],
	/** Prefix of every `entry.query` result list. */
	entries: ["entries"],
	/** Prefix of everything read about single entries: `entry.get` and `entry.history` results. */
	entryDetails: ["entry"],
	/** Prefix of what is cached about one entry. */
	entry: (id: string) => ["entry", id],
	/** Prefix of one entry's `entry.get` results, one per revision asked for. */
	entryRevisions: (id: string) => ["entry", id, "revision"],
	/** `revision` null: the current one. */
	entryRevision: (id: string, revision: number | null) => ["entry", id, "revision", revision],
	entryHistory: (id: string) => ["entry", id, "history"],
	/** Prefix of every incoming `entry.links` result. */
	referrers: ["referrers"],
	referrersOf: (id: string) => ["referrers", id],
	channels: ["channels"],
	history: (channel: string) => ["history", channel],
	search: (req: SearchRequest) => ["search", req],
	principals: (text: string) => ["principals", text],
	groups: ["groups"],
	scopes: ["scopes"],
	/** Prefix of every `branch.list` result. */
	branches: ["branches"],
	branchesOf: (project: string) => ["branches", project],
	/** Prefix of both `access.list` results. */
	access: ["access"],
	/** Prefix of every `task.list` result. */
	tasks: ["tasks"],
	task: (id: string) => ["task", id],
	backfill: ["backfill"],
} satisfies Record<string, QueryKey | ((...args: never[]) => QueryKey)>;

export function entryQuery(filter: KnowledgeFilter): EntryQuery {
	const req: EntryQuery = { op: "entry.query", limit: filter.limit };
	const text = filter.text.trim();
	const semantic = filter.semantic.trim();
	const topic = filter.topic.trim();
	const tags = splitTags(filter.tags);
	const scopes = splitTags(filter.scopes);
	if (text !== "") req.text = text;
	if (semantic !== "") req.semantic = semantic;
	if (topic !== "") req.topic = topic;
	if (filter.type !== "") req.type = filter.type;
	if (tags.length > 0) req.tags = tags;
	if (filter.min.trim() !== "") req.min_confidence = Number(filter.min);
	if (filter.order !== "default") req.order = filter.order;
	if (filter.retired) req.include_retired = true;
	// Without `scopes` a person's query looks everywhere.
	if (scopes.length > 0) req.scopes = scopes;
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

/** `revision` null: the current one. */
export function useEntry(id: string, revision: number | null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.entryRevision(id, revision),
		queryFn: () => connection.request(revision === null ? { op: "entry.get", id } : { op: "entry.get", id, revision }),
		enabled: useOnline(),
	});
}

/** Every revision of an entry, newest first. */
export function useEntryHistory(id: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.entryHistory(id),
		queryFn: () => connection.request({ op: "entry.history", id }),
		enabled: useOnline(),
	});
}

/** The entries that reference an entry, as many as `entry.links` returns at once. */
export function useReferrers(id: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.referrersOf(id),
		queryFn: () => connection.request({ op: "entry.links", id, direction: "in", limit: REFERRERS_LIMIT }),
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

/**
 * A conversation oldest first: what is loaded, then what was pushed after it (`pushed` runs newest
 * first). A message pushed while a fetch was in flight can be missing from its answer, which then
 * replaces the copy that was appended to the cache; the live buffer still has it.
 */
export function conversation(history: History | undefined, pushed: readonly Message[]): Message[] {
	if (!history) return [];
	const loaded = [...history.pages].reverse().flatMap(page => page.messages);
	const latest = loaded.at(-1)?.seq ?? -1;
	return [...loaded, ...pushed.filter(message => message.seq > latest).reverse()];
}

/** Full-text search over message bodies; `channel` null searches every channel, direct ones included. Idle while `text` is empty. */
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

/** The directory, or the principals whose id matches `text`. Refetched on an interval while it is in use. */
export function usePrincipals(text: string) {
	const { connection } = useKnowd();
	const req: PrincipalsRequest = { op: "principal.list" };
	const filter = text.trim();
	if (filter !== "") req.text = filter;
	return useQuery({
		queryKey: keys.principals(filter),
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		refetchInterval: DIRECTORY_REFRESH_MS,
		placeholderData: keepPreviousData,
	});
}

export function useGroups() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.groups,
		queryFn: () => connection.request({ op: "group.list" }),
		enabled: useOnline(),
	});
}

/** Every selector that is open or has grants. */
export function useScopes() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.scopes,
		queryFn: () => connection.request({ op: "scope.list" }),
		enabled: useOnline(),
	});
}

/** Reports the user's own `scope.set`, `scope.grant` or `scope.revoke`: what a search may name changed with it. */
export function useScopesChanged(): () => void {
	const queryClient = useQueryClient();
	return useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: keys.scopes });
		void queryClient.invalidateQueries({ queryKey: keys.entries });
	}, [queryClient]);
}

/** A project's branches that still have marked content. */
export function useBranches(project: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.branchesOf(project),
		queryFn: () => connection.request({ op: "branch.list", project }),
		enabled: useOnline(),
	});
}

/** Reports the user's own `branch.merge` or `branch.abandon`: entries lost the mark or were retired. */
export function useBranchesChanged(): () => void {
	const queryClient = useQueryClient();
	return useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: keys.branches });
		void queryClient.invalidateQueries({ queryKey: keys.entries });
		void queryClient.invalidateQueries({ queryKey: keys.entryDetails });
		void queryClient.invalidateQueries({ queryKey: keys.referrers });
	}, [queryClient]);
}

/**
 * Access requests, newest first: the pending ones, or all of them. Asked again on an interval:
 * a request for a scope is announced to nobody, so no push tells the page of it.
 */
export function useAccessRequests(status: AccessStatus) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...keys.access, status],
		queryFn: () => connection.request({ op: "access.list", status }),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
		refetchInterval: DIRECTORY_REFRESH_MS,
	});
}

/** Tasks matching the filter, most recently updated first. */
export function useTasks(filter: TaskFilter) {
	const { connection } = useKnowd();
	const req: TaskListRequest = { op: "task.list", status: filter.status, limit: TASK_LIMIT };
	const text = filter.text.trim();
	if (filter.assignee !== null) req.assignee = filter.assignee;
	if (text !== "") req.text = text;
	return useQuery({
		queryKey: [...keys.tasks, req],
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
	});
}

/** One task with its history. */
export function useTask(id: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.task(id),
		queryFn: () => connection.request({ op: "task.get", id }),
		enabled: useOnline(),
	});
}

async function backfill(connection: Connection): Promise<ActivityItem[]> {
	const [entries, channels, tasks] = await Promise.all([
		// Retired entries too: a retirement is the latest thing that happened to them.
		connection.request({ op: "entry.query", order: "newest", include_retired: true, limit: BACKFILL_ENTRIES }),
		connection.request({ op: "channel.list" }),
		connection.request({ op: "task.list", status: "all", limit: BACKFILL_TASKS }),
	]);
	// `channel.list` is ordered by activity, with never-used channels ranked by when they were created.
	const active = channels.filter(channel => !channel.restricted && channel.last_message_at !== null).slice(0, BACKFILL_CHANNELS);
	const histories = await Promise.all(
		active.map(channel => connection.request({ op: "channel.history", channel: channel.name, limit: BACKFILL_MESSAGES })),
	);
	return [
		...entries.flatMap((entry): ActivityItem[] => (entry.restricted ? [] : [{ kind: "entry", entry }])),
		...histories.flat().map((message): ActivityItem => ({ kind: "message", message })),
		...tasks.map((task): ActivityItem => ({ kind: "task", task })),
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

/** An entry gained a revision, by the user's own action or anyone's: everything shown about it, and every list it may be in, is fetched again. */
function entryChanged(queryClient: QueryClient, id: string): void {
	void queryClient.invalidateQueries({ queryKey: keys.entries });
	void queryClient.invalidateQueries({ queryKey: keys.entry(id) });
	// A revision can add or drop references to any entry, and a retired entry no longer counts as referring.
	void queryClient.invalidateQueries({ queryKey: keys.referrers });
	// A revision written on a branch marks the entry with it; one written on the main line can end a branch's list.
	void queryClient.invalidateQueries({ queryKey: keys.branches });
}

/** Reports the user's own `entry.retire`. */
export function useEntryChanged(): (id: string) => void {
	const queryClient = useQueryClient();
	return useCallback((id: string) => entryChanged(queryClient, id), [queryClient]);
}

/**
 * Reports an entry's score after the user's own upvote or assessment: patched in at once wherever
 * the entry's current revision is cached, then refetched, because the change can also move it
 * within a result list and adds to its assessments and history.
 */
export function useScored(): (id: string, score: EntryScore) => void {
	const queryClient = useQueryClient();
	return useCallback(
		(id: string, score: EntryScore) => {
			const rescore = <E extends EntryHead>(entry: E): E => (entry.id === id ? { ...entry, ...score } : entry);
			queryClient.setQueriesData<EntryResult[]>({ queryKey: keys.entries }, list => list?.map(rescore));
			// The score is the current revision's; an earlier revision on screen keeps its own until refetched.
			queryClient.setQueriesData<EntryDetail | EntryStub>({ queryKey: keys.entryRevisions(id) }, detail =>
				detail && (detail.restricted || detail.revision === detail.latest_revision) ? rescore(detail) : detail,
			);
			void queryClient.invalidateQueries({ queryKey: keys.entries });
			void queryClient.invalidateQueries({ queryKey: keys.entry(id) });
		},
		[queryClient],
	);
}

/** Reports `entry.scope`'s answer: the entry as it is now stored, with its scope normalized. */
export function useEntryRescoped(): (entry: Entry) => void {
	const queryClient = useQueryClient();
	return useCallback(
		({ id, scope }: Entry) => {
			const rescope = <E extends EntryHead>(entry: E): E => (entry.id === id ? { ...entry, scope } : entry);
			queryClient.setQueriesData<EntryResult[]>({ queryKey: keys.entries }, list => list?.map(rescope));
			// The scope is the entry's, whichever of its revisions is shown.
			queryClient.setQueriesData<EntryDetail | EntryStub>({ queryKey: keys.entryRevisions(id) }, detail => detail && rescope(detail));
			void queryClient.invalidateQueries({ queryKey: keys.entries });
			void queryClient.invalidateQueries({ queryKey: keys.entry(id) });
			void queryClient.invalidateQueries({ queryKey: keys.referrers });
		},
		[queryClient],
	);
}

/**
 * Reports a channel as the daemon now has it: `channel.scope`'s answer, or `channel.direct`'s,
 * which can be a channel the list does not have yet.
 */
export function useChannelChanged(): (channel: ChannelSummary) => void {
	const queryClient = useQueryClient();
	return useCallback(
		(channel: ChannelSummary) => {
			queryClient.setQueryData<ChannelSummary[]>(keys.channels, list =>
				list && (list.some(known => known.name === channel.name) ? list.map(known => (known.name === channel.name ? channel : known)) : [channel, ...list]),
			);
			void queryClient.invalidateQueries({ queryKey: keys.channels });
		},
		[queryClient],
	);
}

/** Reports that groups were created, replaced or deleted; `saved` is `group.put`'s answer. */
export function useGroupsChanged(): (saved?: Group) => void {
	const queryClient = useQueryClient();
	return useCallback(
		(saved?: Group) => {
			if (saved) {
				queryClient.setQueryData<Group[]>(keys.groups, list =>
					list && (list.some(group => group.name === saved.name) ? list.map(group => (group.name === saved.name ? saved : group)) : [...list, saved]),
				);
			}
			void queryClient.invalidateQueries({ queryKey: keys.groups });
		},
		[queryClient],
	);
}

/**
 * A task as it now is: patched in at once wherever it is cached, then refetched, because the change
 * can also move it into, out of or within a list and adds to its history.
 */
function taskChanged(queryClient: QueryClient, task: Task): void {
	queryClient.setQueriesData<Task[]>({ queryKey: keys.tasks }, list => list?.map(known => (known.id === task.id ? task : known)));
	queryClient.setQueryData<TaskDetail>(keys.task(task.id), detail => detail && { ...detail, ...task });
	void queryClient.invalidateQueries({ queryKey: keys.tasks });
	void queryClient.invalidateQueries({ queryKey: keys.task(task.id) });
}

/** Reports the answer to the user's own change to a task, or to creating one. */
export function useTaskChanged(): (task: Task) => void {
	const queryClient = useQueryClient();
	return useCallback((task: Task) => taskChanged(queryClient, task), [queryClient]);
}

/** An access request was made or answered: the lists changed, and a grant changed the entry's scope. */
function accessChanged(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: keys.access });
	void queryClient.invalidateQueries({ queryKey: keys.entries });
	void queryClient.invalidateQueries({ queryKey: keys.entryDetails });
	void queryClient.invalidateQueries({ queryKey: keys.referrers });
	// Granting a request for a scope adds the requester to that scope's grants.
	void queryClient.invalidateQueries({ queryKey: keys.scopes });
}

/** Reports the user's own `access.resolve`. */
export function useAccessResolved(): () => void {
	const queryClient = useQueryClient();
	return useCallback(() => accessChanged(queryClient), [queryClient]);
}

/** Reports `entry.relate`'s answer: the entry as it is now stored. */
export function useEntryRelated(): (entry: Entry) => void {
	const queryClient = useQueryClient();
	return useCallback(
		({ id, related_scopes }: Entry) => {
			const relate = <E extends EntryHead>(entry: E): E => (entry.id === id ? { ...entry, related_scopes } : entry);
			queryClient.setQueriesData<EntryResult[]>({ queryKey: keys.entries }, list => list?.map(relate));
			// The pointers are the entry's, whichever of its revisions is shown.
			queryClient.setQueriesData<EntryDetail | EntryStub>({ queryKey: keys.entryRevisions(id) }, detail => detail && relate(detail));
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
		switch (push.kind) {
			case "message":
				appendMessage(queryClient, push.message);
				void queryClient.invalidateQueries({ queryKey: keys.channels });
				// Access requests are not pushed themselves; the message announcing or answering one is.
				if (push.message.request !== null) accessChanged(queryClient);
				return;
			case "entry": {
				const { id, type, version } = push.entry;
				// Whether the entry belongs in a result list, and where, is the daemon's call; a revision
				// also changes the entry itself, its history and what it refers to.
				entryChanged(queryClient, id);
				const types = queryClient.getQueryData<TypeSummary[]>(keys.types);
				// Defining a type is not pushed; an entry of an unknown type or version is how the page learns of it.
				if (types && !types.some(known => known.name === type && known.version >= version)) {
					void queryClient.invalidateQueries({ queryKey: keys.types });
				}
				return;
			}
			case "task":
				taskChanged(queryClient, push.task);
				return;
		}
	});
}
