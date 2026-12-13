/** What the Inbox and the block list read from knowd. A message arriving asks again (see `followDaemon`); the rest is asked for every few seconds. */
import { asksPerson } from "@know/protocol";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useConnectionState, useKnowd } from "../../knowd.tsx";

/** Prefix of every query here. */
export const INBOX_KEY = ["inbox"] as const;
/** Another instance of the person can answer or set an item aside, which is not pushed to this page. */
const REFRESH_MS = 15_000;
const HOUR = 3600;
const DAY = 86400;
/** How long a block can last, in seconds, besides "until lifted". */
export const BLOCK_LASTS: readonly number[] = [HOUR, DAY, 7 * DAY, 30 * DAY];

function useOnline(): boolean {
	return useConnectionState().status === "online";
}

/** What arrived for the person: `open` what still waits for them, `all` with what they answered, set aside or handed on. */
export function useInbox(state: "open" | "all") {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...INBOX_KEY, "items", state],
		queryFn: () => connection.request({ op: "inbox.list", state, limit: 200 }),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
		refetchInterval: REFRESH_MS,
	});
}

/** How many conversations wait for the person's answer; 0 while that is not known. Only what knowd says asks them is counted: the rest is shown, not waiting. */
export function useInboxWaiting(): number {
	const inbox = useInbox("open");
	return inbox.error ? 0 : (inbox.data?.filter(item => item.state === "new" && asksPerson(item)).length ?? 0);
}

/** The hand-offs to new sessions, with what became of each. `enabled` false: not asked. */
export function useHandoffs(enabled: boolean) {
	const { connection } = useKnowd();
	const online = useOnline();
	return useQuery({
		queryKey: [...INBOX_KEY, "handoffs"],
		queryFn: () => connection.request({ op: "handoff.list", status: "all" }),
		enabled: online && enabled,
		refetchInterval: REFRESH_MS,
	});
}

/** The senders this instance refuses; with `all`, also the blocks that ended or were lifted. */
export function useBlocks(all: boolean) {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...INBOX_KEY, "blocks", all],
		queryFn: () => connection.request({ op: "block.list", all }),
		enabled: useOnline(),
		placeholderData: keepPreviousData,
		refetchInterval: REFRESH_MS,
	});
}

/** Reports the person's own answer, dismissal, hand-off or block. */
export function useInboxChanged(): () => void {
	const queryClient = useQueryClient();
	return useCallback(() => void queryClient.invalidateQueries({ queryKey: INBOX_KEY }), [queryClient]);
}
