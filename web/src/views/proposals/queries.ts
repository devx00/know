import type { Proposal } from "@know/protocol";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useEntryChanged } from "../../data.ts";
import { useConnectionState, useKnowd } from "../../knowd.tsx";

/** Prefix of every `proposal.list` result. */
const PROPOSALS_KEY = ["proposals"] as const;

// Proposals are not pushed, so the lists are asked for again while they are shown.
const PROPOSALS_REFRESH_MS = 15_000;

/** Proposals, newest first: those made here (`received`) or by this instance elsewhere (`sent`). */
export function useProposals(direction: Proposal["direction"], status: "pending" | "all") {
	const { connection } = useKnowd();
	return useQuery({
		queryKey: [...PROPOSALS_KEY, direction, status],
		queryFn: () => connection.request({ op: "proposal.list", direction, status }),
		enabled: useConnectionState().status === "online",
		placeholderData: keepPreviousData,
		refetchInterval: PROPOSALS_REFRESH_MS,
	});
}

/** How many received proposals wait for an answer; 0 while unknown or on error. */
export function usePendingProposals(): number {
	const pending = useProposals("received", "pending");
	return pending.error ? 0 : (pending.data?.length ?? 0);
}

/** Reports that a proposal was answered: the lists are stale, and accepting gave its entry a revision. */
export function useProposalResolved(): (proposal: Proposal) => void {
	const queryClient = useQueryClient();
	const entryChanged = useEntryChanged();
	return useCallback(
		(proposal: Proposal) => {
			void queryClient.invalidateQueries({ queryKey: PROPOSALS_KEY });
			entryChanged(proposal.entry);
		},
		[queryClient, entryChanged],
	);
}
