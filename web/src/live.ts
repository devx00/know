/** What `watch` has pushed since the page loaded, newest first. */
import type { ActivityPush, Entry, Message } from "@know/protocol";

/** One thing that happened: an entry was recorded or a message was posted. */
export type ActivityItem = { kind: "entry"; entry: Entry } | { kind: "message"; message: Message };

/** How much activity is kept and shown. Past it the oldest items go, so the stream ends early rather than getting a hole. */
export const ACTIVITY_LIMIT = 500;

export function activityKey(item: ActivityItem): string {
	return item.kind === "entry" ? `entry:${item.entry.id}` : `message:${item.message.id}`;
}

export function activityTime(item: ActivityItem): string {
	return item.kind === "entry" ? item.entry.created_at : item.message.created_at;
}

export class LiveFeed {
	#items: readonly ActivityItem[] = [];
	readonly #listeners = new Set<() => void>();

	readonly subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	readonly getItems = (): readonly ActivityItem[] => this.#items;

	add(push: ActivityPush): void {
		const item: ActivityItem =
			push.kind === "entry" ? { kind: "entry", entry: push.entry } : { kind: "message", message: push.message };
		this.#items = [item, ...this.#items].slice(0, ACTIVITY_LIMIT);
		for (const listener of this.#listeners) listener();
	}
}
