/** What the views read from knowd, and how pushes and the user's own actions keep it current. */
import type {
	Activity,
	ChannelSummary,
	Entry,
	EntryDetail,
	EntryHead,
	EntryResult,
	EntryScore,
	EntryStub,
	Group,
	Message,
	PrincipalInfo,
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
import { useConnectionState, useKnowd } from "./knowd.tsx";
import type { LiveFeed } from "./live.ts";

type HistoryRequest = Extract<RequestInput, { op: "channel.history" }>;
type SearchRequest = Extract<RequestInput, { op: "channel.search" }>;
type PrincipalsRequest = Extract<RequestInput, { op: "principal.list" }>;
type ActivityRequest = Extract<RequestInput, { op: "activity.list" }>;
export type AccessStatus = "pending" | "all";
/** What `activity.list` narrows by; paging is the hook's. */
export type ActivityFilter = Omit<ActivityRequest, "op" | "before" | "limit">;

const HISTORY_PAGE = 50;
const ACTIVITY_PAGE = 50;
const SEARCH_LIMIT = 50;
/** A request for a scope is announced to nobody, so the requests are asked for again this often while they are on screen. */
const ACCESS_REFRESH_MS = 15_000;
/** The most `entry.links` returns. */
const REFERRERS_LIMIT = 200;
/** How many of the messages sharing an entry are asked for. */
export const SHARED_LIMIT = 50;

/** One `channel.history` answer, oldest message first. */
export interface HistoryPage {
	messages: Message[];
	/** `before` for the page of older messages; null once the conversation's start is reached. */
	older: number | null;
}

/** A conversation as far as it is loaded: pages run latest first. */
export type History = InfiniteData<HistoryPage, number | null>;

/** One `activity.list` answer, newest first. */
export interface ActivityPage {
	items: Activity[];
	/** `before` for the page of older activity; null once there is none. */
	older: string | null;
}

const keys = {
	types: ["types"],
	type: (name: string, version: number | null, instance: string | null) => ["type", name, version, instance],
	/**
	 * Prefix of everything that lists or counts entries, the views' own queries included: lists,
	 * topic counts, graphs, link lists. Their shapes differ, so the prefix is only ever invalidated.
	 */
	entries: ["entries"],
	/** Prefix of the `entry.query` result lists, the one shape under `entries` that is patched in place. */
	entryLists: ["entries", "query"],
	/** Prefix of everything read about single entries: `entry.get` and `entry.history` results. */
	entryDetails: ["entry"],
	/** Prefix of what is cached about one entry. */
	entry: (id: string) => ["entry", id],
	/** Prefix of one entry's `entry.get` results, one per revision asked for. */
	entryRevisions: (id: string) => ["entry", id, "revision"],
	/** `revision` null: the current one. `instance` null: this instance's entry of that id. */
	entryRevision: (id: string, revision: number | null, instance: string | null) => ["entry", id, "revision", revision, instance],
	entryHistory: (id: string, instance: string | null) => ["entry", id, "history", instance],
	/** Prefix of every incoming `entry.links` result. */
	referrers: ["referrers"],
	referrersOf: (id: string, instance: string | null) => ["referrers", id, instance],
	/** Under the entry's prefix, so whatever changes the entry asks again. */
	entryShared: (id: string) => ["entry", id, "shared"],
	/** The channel list, and the prefix of the views' own channel lists. */
	channels: ["channels"],
	history: (channel: string) => ["history", channel],
	search: (req: SearchRequest) => ["search", req],
	/** Prefix of every `principal.list` result. */
	directory: ["principals"],
	/** `text` empty: the whole directory. */
	principals: (text: string) => ["principals", text],
	groups: ["groups"],
	scopes: ["scopes"],
	/** Prefix of every `branch.list` result. */
	branches: ["branches"],
	branchesOf: (project: string) => ["branches", project],
	/** Prefix of both `access.list` results. */
	access: ["access"],
	/** Prefix of every task list, the views' own included. */
	tasks: ["tasks"],
	task: (id: string) => ["task", id],
	/** Prefix of every `activity.list` result. */
	activity: ["activity"],
	/** Prefix of what the Inbox reads (`views/inbox/queries.ts`). */
	inbox: ["inbox"],
	/** Prefix of what the People and Instances pages read (`views/instances/queries.ts`). */
	instances: ["instances"],
} satisfies Record<string, QueryKey | ((...args: never[]) => QueryKey)>;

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

/** `version` null: the latest. `instance` null: this instance's schema, never a remote fallback. */
export function useType(name: string, version: number | null, instance: string | null = null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.type(name, version, instance),
		queryFn: () => connection.request({
			op: "type.get",
			name,
			...(version === null ? {} : { version }),
			...(instance === null ? {} : { instance }),
		}),
		enabled: useOnline(),
	});
}

/**
 * `revision` null: the current one. `instance`: the linked instance that holds the entry (its id,
 * or the name this instance has for it), which is then asked; null for an entry of this instance.
 */
export function useEntry(id: string, revision: number | null, instance: string | null = null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.entryRevision(id, revision, instance),
		queryFn: () =>
			connection.request({
				op: "entry.get",
				id,
				...(revision === null ? {} : { revision }),
				...(instance === null ? {} : { instance }),
			}),
		enabled: useOnline(),
	});
}

/** Every revision of an entry at its source, newest first. */
export function useEntryHistory(id: string, instance: string | null = null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.entryHistory(id, instance),
		queryFn: () => connection.request({ op: "entry.history", id, ...(instance === null ? {} : { instance }) }),
		enabled: useOnline(),
	});
}

/** The entries that reference an entry, as many as `entry.links` returns at once. `instance`: as for `useEntry`. */
export function useReferrers(id: string, instance: string | null = null) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.referrersOf(id, instance),
		queryFn: () =>
			connection.request({ op: "entry.links", id, direction: "in", limit: REFERRERS_LIMIT, ...(instance === null ? {} : { instance }) }),
		enabled: useOnline(),
	});
}

/** The messages that share an entry, newest first, and how many there are with those the user cannot read. */
export function useEntryShared(id: string) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: keys.entryShared(id),
		queryFn: () => connection.request({ op: "entry.shared", id, limit: SHARED_LIMIT }),
		enabled: useOnline(),
	});
}

/** Topic channels and every direct channel (the page acts as a person), most recently active first. */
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

/**
 * The directory, or the principals whose handle or session title matches `text`. Kept current by
 * `presence` pushes: who is connected and what their sessions are doing changes without asking again.
 */
export function usePrincipals(text: string) {
	const { connection } = useKnowd();
	const req: PrincipalsRequest = { op: "principal.list" };
	const filter = text.trim();
	if (filter !== "") req.text = filter;
	return useQuery({
		queryKey: keys.principals(filter),
		queryFn: () => connection.request(req),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
	});
}

const NO_HANDLES: Readonly<Record<string, string>> = {};

function handlesById(list: PrincipalInfo[]): Record<string, string> {
	return Object.fromEntries(list.map(principal => [principal.id, principal.handle]));
}

/**
 * The handle of every principal in the directory, by id: what a bare id (an agent's `owner`) is
 * shown as. Changes only when a handle does, not with every presence push.
 */
export function useHandles(): Readonly<Record<string, string>> {
	const { connection } = useKnowd();
	const directory = useQuery({
		queryKey: keys.principals(""),
		queryFn: () => connection.request({ op: "principal.list" }),
		enabled: useOnline(),
		select: handlesById,
	});
	return directory.data ?? NO_HANDLES;
}

/** Reports the user's own `principal.rename`: every cached answer may show the old handle. */
export function usePrincipalRenamed(): () => void {
	const queryClient = useQueryClient();
	return useCallback(() => void queryClient.invalidateQueries(), [queryClient]);
}

/** Reports a directory row as the daemon now has it: the answer to the user's own change to a principal (`note.curator`). */
export function usePrincipalChanged(): (principal: PrincipalInfo) => void {
	const queryClient = useQueryClient();
	return useCallback((principal: PrincipalInfo) => presenceChanged(queryClient, principal), [queryClient]);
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

/** Access requests, newest first: the pending ones, or all of them. */
export function useAccessRequests(status: AccessStatus) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...keys.access, status],
		queryFn: () => connection.request({ op: "access.list", status }),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
		refetchInterval: ACCESS_REFRESH_MS,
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

/**
 * What was committed, newest page first; `fetchNextPage` loads the page before the oldest loaded.
 * Pushes do not touch it: what happens while it is on screen is the live feed's to show.
 */
export function useActivity(filter: ActivityFilter) {
	const { connection } = useKnowd();
	return useInfiniteQuery<ActivityPage, Error, InfiniteData<ActivityPage, string | null>, QueryKey, string | null>({
		queryKey: [...keys.activity, filter],
		queryFn: async ({ pageParam }) => {
			const req: ActivityRequest = { op: "activity.list", ...filter, limit: ACTIVITY_PAGE };
			if (pageParam !== null) req.before = pageParam;
			const items = await connection.request(req);
			return { items, older: items.length === ACTIVITY_PAGE ? (items.at(-1)?.at ?? null) : null };
		},
		initialPageParam: null,
		getNextPageParam: oldest => oldest.older,
		enabled: useOnline(),
		// Changing the filter keeps the old stream on screen until the new one arrives.
		placeholderData: keepPreviousData,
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
 * within a result list and adds to its assessments and history. `home`: the instance that holds
 * the entry (`EntryHead.home`); an imported copy has the id of its original, and only one of the
 * two was rated.
 */
export function useScored(): (id: string, score: EntryScore, home?: string | null) => void {
	const queryClient = useQueryClient();
	return useCallback(
		(id: string, score: EntryScore, home: string | null = null) => {
			const rescore = <E extends EntryHead>(entry: E): E => (entry.id === id && entry.home === home ? { ...entry, ...score } : entry);
			queryClient.setQueriesData<EntryResult[]>({ queryKey: keys.entryLists }, list => list?.map(rescore));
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
			// A copy of the entry on a linked instance has the same id and a scope of its own.
			const rescope = <E extends EntryHead>(entry: E): E => (entry.id === id && entry.home === null ? { ...entry, scope } : entry);
			queryClient.setQueriesData<EntryResult[]>({ queryKey: keys.entryLists }, list => list?.map(rescope));
			// The scope is the entry's, whichever of its revisions is shown.
			queryClient.setQueriesData<EntryDetail | EntryStub>({ queryKey: keys.entryRevisions(id) }, detail => detail && rescope(detail));
			void queryClient.invalidateQueries({ queryKey: keys.entries });
			void queryClient.invalidateQueries({ queryKey: keys.entry(id) });
			void queryClient.invalidateQueries({ queryKey: keys.referrers });
		},
		[queryClient],
	);
}

/** Reports `entry.relate`'s answer: the entry as it is now stored. */
export function useEntryRelated(): (entry: Entry) => void {
	const queryClient = useQueryClient();
	return useCallback(
		({ id, related_scopes }: Entry) => {
			const relate = <E extends EntryHead>(entry: E): E => (entry.id === id && entry.home === null ? { ...entry, related_scopes } : entry);
			queryClient.setQueriesData<EntryResult[]>({ queryKey: keys.entryLists }, list => list?.map(relate));
			// The pointers are the entry's, whichever of its revisions is shown.
			queryClient.setQueriesData<EntryDetail | EntryStub>({ queryKey: keys.entryRevisions(id) }, detail => detail && relate(detail));
			void queryClient.invalidateQueries({ queryKey: keys.entries });
			void queryClient.invalidateQueries({ queryKey: keys.entry(id) });
		},
		[queryClient],
	);
}

/**
 * Changes the channel lists in place, the views' own included: every cached answer under the
 * `channels` prefix that is a list of channels. Anything else kept there is left for the refetch.
 */
function patchChannels(queryClient: QueryClient, change: (list: ChannelSummary[]) => ChannelSummary[]): void {
	queryClient.setQueriesData<ChannelSummary[]>({ queryKey: keys.channels }, list => (Array.isArray(list) ? change(list) : list));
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

/**
 * Says the user has read a channel up to message `seq`: the cached lists show it at once, and
 * `channel.ack` records it. The lists are fetched again once the daemon has answered, so a
 * refusal shows as the unread count coming back.
 */
export function useMarkRead(): (channel: string, seq: number) => void {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	return useCallback(
		(channel: string, seq: number) => {
			const known = queryClient.getQueryData<ChannelSummary[]>(keys.channels)?.find(summary => summary.name === channel);
			// Read positions never move backwards, so there is nothing to say.
			if (known && known.read_seq >= seq) return;
			patchChannels(queryClient, list =>
				list.map(summary =>
					summary.name === channel && summary.read_seq < seq
						? // How many of the messages after `seq` are by others only the daemon knows, unless there are none.
							{ ...summary, read_seq: seq, unread: seq >= (summary.last_message?.seq ?? 0) ? 0 : summary.unread }
						: summary,
				),
			);
			const refresh = () => void queryClient.invalidateQueries({ queryKey: keys.channels });
			void connection.request({ op: "channel.ack", channel, seq }).then(refresh, refresh);
		},
		[connection, queryClient],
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
 * A task as it now is: patched in at once wherever it is cached in a list of tasks, then
 * refetched, because the change can also move it into, out of or within a list and adds to its history.
 */
function taskChanged(queryClient: QueryClient, task: Task): void {
	queryClient.setQueriesData<Task[]>({ queryKey: keys.tasks }, list =>
		Array.isArray(list) ? list.map(known => (known.id === task.id ? task : known)) : list,
	);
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

/** A message was posted, by `me` or anyone: its channel's loaded history and the channel lists take it in. */
function messagePosted(queryClient: QueryClient, message: Message, me: string | undefined): void {
	queryClient.setQueryData<History>(keys.history(message.channel), history => {
		const [latest, ...older] = history?.pages ?? [];
		if (!history || !latest || latest.messages.some(m => m.id === message.id)) return history;
		return { ...history, pages: [{ ...latest, messages: [...latest.messages, message] }, ...older] };
	});
	patchChannels(queryClient, list => {
		const channel = list.find(known => known.name === message.channel);
		// A list fetched after the message was committed already counts it.
		if (!channel || (channel.last_message?.seq ?? -1) >= message.seq) return list;
		const posted: ChannelSummary = {
			...channel,
			last_message: message,
			messages: channel.messages + 1,
			unread: message.created_by.id === me ? channel.unread : channel.unread + 1,
		};
		// The lists run most recently active first.
		return [posted, ...list.filter(known => known !== channel)];
	});
	// A channel the lists do not have yet, and whatever else a view keeps about channels.
	void queryClient.invalidateQueries({ queryKey: keys.channels });
}

/** A principal connected or disconnected, was renamed, or one of its sessions changed what the directory shows. */
function presenceChanged(queryClient: QueryClient, principal: PrincipalInfo): void {
	const known = queryClient.getQueryData<PrincipalInfo[]>(keys.principals(""))?.find(listed => listed.id === principal.id);
	queryClient.setQueriesData<PrincipalInfo[]>({ queryKey: keys.directory }, list =>
		list?.map(listed => (listed.id === principal.id ? principal : listed)),
	);
	queryClient.setQueryData<PrincipalInfo[]>(keys.principals(""), list =>
		list && !list.some(listed => listed.id === principal.id) ? [...list, principal] : list,
	);
	if (known && known.handle !== principal.handle) {
		// A rename: whatever is cached anywhere about the principal still carries the old handle.
		void queryClient.invalidateQueries();
		return;
	}
	// Whether it now belongs in a filtered directory, by its handle or a session's title, is the daemon's call.
	void queryClient.invalidateQueries({ queryKey: keys.directory, predicate: query => query.queryKey[1] !== "" });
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
	// A note is an entry that is not announced as activity: the counts of notes, the lists of them
	// and every result list that includes notes are asked for again.
	connection.onNotes(() => {
		void queryClient.invalidateQueries({ queryKey: keys.entries });
		void queryClient.invalidateQueries({ queryKey: keys.entryDetails });
	});
	// Another instance asking to be linked or to contact an agent here is not activity either, and
	// a person is told of it: the lists the People page is built from take it in at once, rather
	// than when they are next asked for.
	connection.onNotify(push => {
		const { kind } = push.notification;
		if (kind === "request" || kind === "code") void queryClient.invalidateQueries({ queryKey: keys.instances });
	});
	connection.onRemoval(push => {
		// The message is a tombstone now: whatever shows it, shows that instead of its text.
		const { message } = push;
		queryClient.setQueryData<History>(keys.history(message.channel), history =>
			history === undefined
				? history
				: { ...history, pages: history.pages.map(page => ({ ...page, messages: page.messages.map(m => (m.id === message.id ? message : m)) })) },
		);
		patchChannels(queryClient, list =>
			list.map(channel => (channel.last_message?.id === message.id ? { ...channel, last_message: message } : channel)),
		);
		// Search results and an entry's "shared in" list hold their own copies of the message.
		queryClient.setQueriesData<Message[]>({ queryKey: ["search"] }, found =>
			found === undefined ? found : found.map(m => (m.id === message.id ? message : m)),
		);
		live.replace(message);
		void queryClient.invalidateQueries({ queryKey: keys.inbox });
		void queryClient.invalidateQueries({ queryKey: ["entry"] });
	});
	connection.onActivity(push => {
		if (push.kind === "presence") {
			presenceChanged(queryClient, push.principal);
			return;
		}
		live.add(push);
		switch (push.kind) {
			case "message":
				messagePosted(queryClient, push.message, connection.getState().principal?.id);
				// A message for a person opens or grows an item in their inbox.
				void queryClient.invalidateQueries({ queryKey: keys.inbox });
				// Access requests are not pushed themselves; the message announcing or answering one is.
				if (push.message.request !== null) accessChanged(queryClient);
				if (push.message.entry !== null) void queryClient.invalidateQueries({ queryKey: keys.entryShared(push.message.entry) });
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
