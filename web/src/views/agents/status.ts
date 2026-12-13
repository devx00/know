import type { PrincipalInfo } from "@know/protocol";

export const STATUSES = ["online", "working", "waiting", "idle", "offline"] as const;
export type Status = (typeof STATUSES)[number];

/** Empty selection is All. Accept legacy single values and repeated or comma-separated values. */
export function readStatuses(params: URLSearchParams): Status[] {
	const values = params.getAll("status").flatMap(value => value.split(","));
	if (values.includes("all")) return [];
	return STATUSES.filter(status => values.includes(status));
}

/** Canonical order makes links independent of the order in which statuses were selected. */
export function statusParam(statuses: readonly Status[]): string | null {
	return STATUSES.filter(status => statuses.includes(status)).join(",") || null;
}

export function toggleStatus(statuses: readonly Status[], status: Status): Status[] {
	return STATUSES.filter(known => known === status ? !statuses.includes(known) : statuses.includes(known));
}

export function hasStatus(principal: Pick<PrincipalInfo, "online" | "sessions">, status: Status): boolean {
	switch (status) {
		case "online":
			return principal.online;
		case "offline":
			return !principal.online;
		default:
			return principal.sessions.some(session => session.state.status === status);
	}
}

export function matchesStatuses(principal: Pick<PrincipalInfo, "online" | "sessions">, statuses: readonly Status[]): boolean {
	return statuses.length === 0 || statuses.some(status => hasStatus(principal, status));
}
