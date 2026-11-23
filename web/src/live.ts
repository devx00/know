/** What `watch` has pushed since the page loaded, newest first. */
import type { ActivityPush, DirectMessage, Entry, Message } from "@know/protocol";

/** One thing that happened: an entry was recorded, a channel message was posted or a direct message was sent. */
export type ActivityItem =
	| { kind: "entry"; entry: Entry }
	| { kind: "message"; message: Message }
	| { kind: "dm"; message: DirectMessage };

/** How much activity is kept and shown. Past it the oldest items go, so the stream ends early rather than getting a hole. */
export const ACTIVITY_LIMIT = 500;

export function activityKey(item: ActivityItem): string {
	return item.kind === "entry" ? `entry:${item.entry.id}` : `${item.kind}:${item.message.id}`;
}

export function activityTime(item: ActivityItem): string {
	return item.kind === "entry" ? item.entry.created_at : item.message.created_at;
}

function activityItem(push: ActivityPush): ActivityItem {
	switch (push.kind) {
		case "entry":
			return { kind: "entry", entry: push.entry };
		case "message":
			return { kind: "message", message: push.message };
		case "dm":
			return { kind: "dm", message: push.message };
	}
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
		this.#items = [activityItem(push), ...this.#items].slice(0, ACTIVITY_LIMIT);
		for (const listener of this.#listeners) listener();
	}
}
