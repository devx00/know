/** What the Instances section reads from knowd. Nothing of it is pushed, so every list is asked for again every few seconds. */
import type { PeerLogEntry, RequestInput } from "@know/protocol";
import { keepPreviousData, type InfiniteData, type QueryKey, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useConnectionState, useKnowd } from "../../knowd.tsx";

type LogRequest = Extract<RequestInput, { op: "peer.log" }>;

/** Prefix of every query of this section. */
const KEY = ["instances"] as const;
const REFRESH_MS = 15_000;
/** How many log entries one request asks for. */
export const LOG_PAGE = 100;

function useOnline(): boolean {
	return useConnectionState().status === "online";
}

/** This instance: its id and name, and whether its link endpoint is attached. */
export function useInstance() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "instance"],
		queryFn: () => connection.request({ op: "instance.get" }),
		enabled: useOnline(),
		refetchInterval: REFRESH_MS,
	});
}

/** The linked instances with their grants. */
export function usePeers() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "peers"],
		queryFn: () => connection.request({ op: "peer.list" }),
		enabled: useOnline(),
		refetchInterval: REFRESH_MS,
	});
}

/** The name this instance has for each linked instance, by its id: what an entry's or a task's `home` is shown and linked as. */
export function usePeerNames(): ReadonlyMap<string, string> {
	const peers = usePeers().data;
	return useMemo(() => new Map(peers?.map(peer => [peer.id, peer.name])), [peers]);
}

/** What stands for an instance where its name is not known (it is no longer linked): the start of its id. */
export function instanceLabel(id: string, names: ReadonlyMap<string, string>): string {
	return names.get(id) ?? `${id.slice(0, 10)}…`;
}

/** Requests from other instances, newest first: the pending ones, or all of them. `enabled` false: not asked. */
export function useContacts(status: "pending" | "all", enabled = true) {
	const { connection } = useKnowd();
	const online = useOnline();
	return useQuery({
		queryKey: [...KEY, "contacts", status],
		queryFn: () => connection.request({ op: "contact.list", status }),
		enabled: online && enabled,
		placeholderData: keepPreviousData,
		refetchInterval: REFRESH_MS,
	});
}

/** How many requests from other instances wait for a person's answer; 0 while the instance has no link or that is not known. */
export function usePendingContacts(): number {
	const instance = useInstance();
	// An instance without an id cannot have been asked anything.
	const contacts = useContacts("pending", instance.data !== undefined && instance.data.id !== null);
	return contacts.error ? 0 : (contacts.data?.length ?? 0);
}

/** Every invite, newest first. */
export function useInvites() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "invites"],
		queryFn: () => connection.request({ op: "invite.list" }),
		enabled: useOnline(),
		refetchInterval: REFRESH_MS,
	});
}

/** What other instances may discover: the default, and each principal's own setting. */
export function useDiscovery() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "discovery"],
		queryFn: () => connection.request({ op: "discovery.list" }),
		enabled: useOnline(),
		refetchInterval: REFRESH_MS,
	});
}

/** What peers asked of this instance, newest page first; `fetchNextPage` loads older entries. `peer`: an instance id, or null for all. */
export function usePeerLog(peer: string | null) {
	const { connection } = useKnowd();
	return useInfiniteQuery<PeerLogEntry[], Error, InfiniteData<PeerLogEntry[], number | null>, QueryKey, number | null>({
		queryKey: [...KEY, "log", peer],
		queryFn: ({ pageParam }) => {
			const req: LogRequest = { op: "peer.log", limit: LOG_PAGE };
			if (peer !== null) req.peer = peer;
			if (pageParam !== null) req.before = pageParam;
			return connection.request(req);
		},
		initialPageParam: null,
		getNextPageParam: page => (page.length === LOG_PAGE ? (page[page.length - 1]?.seq ?? null) : null),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
		refetchInterval: REFRESH_MS,
	});
}

/**
 * Reports the user's own change to peers, grants, invites, requests or discoverability. `handles`:
 * the change renamed or added principals (a peer was linked, renamed or asked for its directory),
 * so every cached answer may show an old handle or lack a principal.
 */
export function useInstancesChanged(): (handles?: boolean) => void {
	const queryClient = useQueryClient();
	return useCallback(
		(handles = false) => void (handles ? queryClient.invalidateQueries() : queryClient.invalidateQueries({ queryKey: KEY })),
		[queryClient],
	);
}

/** The person using the page as a person with a key, and the certificates other instances offered this one. */
export function usePersonStatus() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "person"],
		queryFn: () => connection.request({ op: "person.status" }),
		enabled: useOnline(),
		refetchInterval: REFRESH_MS,
	});
}

/** The people with a person key that this instance knows, each with the instances known for them. */
export function usePeople() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "people"],
		queryFn: () => connection.request({ op: "person.list" }),
		enabled: useOnline(),
		refetchInterval: REFRESH_MS,
	});
}

/**
 * The answer to a request of discovery or pairing, or why there is none. A daemon that does not
 * have the op refuses it; one that knows the request but has not built it yet answers with
 * nothing, which is not an answer either.
 */
function answered<T>(op: string, result: T | undefined): T {
	if (result === undefined) throw new Error(`This knowd takes \`${op}\` but answers nothing: it has not built that yet.`);
	return result;
}

/** How this instance is found, as the daemon has it. Refused by a daemon that has no discovery methods yet. */
export function useDiscoverySettings() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "discovery-settings"],
		queryFn: async () => answered("discovery.settings", await connection.planned({ op: "discovery.settings" })),
		enabled: useOnline(),
	});
}

/** The instances found on the local network and through hubs. `enabled` false: not asked. */
export function useFound(enabled: boolean) {
	const { connection } = useKnowd();
	const online = useOnline();
	return useQuery({
		queryKey: [...KEY, "found"],
		queryFn: async () => answered("discovery.found", await connection.planned({ op: "discovery.found" })),
		enabled: online && enabled,
		refetchInterval: REFRESH_MS,
	});
}

/** How this instance takes requests to be linked. Refused by a daemon that has no pairing settings yet. */
export function usePairingSettings() {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...KEY, "pairing-settings"],
		queryFn: async () => answered("pairing.settings", await connection.planned({ op: "pairing.settings" })),
		enabled: useOnline(),
	});
}
