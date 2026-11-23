import { createContext, useContext, useSyncExternalStore } from "react";
import type { Connection, ConnectionState } from "./connection.ts";
import type { ActivityItem, LiveFeed } from "./live.ts";

/** What every view shares: the connection to the daemon and what it has pushed. */
export interface Knowd {
	connection: Connection;
	live: LiveFeed;
}

export const KnowdContext = createContext<Knowd | null>(null);

export function useKnowd(): Knowd {
	const knowd = useContext(KnowdContext);
	if (!knowd) throw new Error("useKnowd needs a KnowdContext above it");
	return knowd;
}

export function useConnectionState(): ConnectionState {
	const { connection } = useKnowd();
	return useSyncExternalStore(connection.subscribe, connection.getState);
}

/** Pushed since the page loaded, newest first. */
export function useLiveActivity(): readonly ActivityItem[] {
	const { live } = useKnowd();
	return useSyncExternalStore(live.subscribe, live.getItems);
}
