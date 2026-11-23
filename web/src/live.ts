/** What `watch` has pushed since the page loaded, newest first. */
import type { ActivityPush, DirectMessage, Entry, Message, Task } from "@know/protocol";

/** One thing that happened: an entry was recorded, revised or retired, a channel or direct message was sent, or a task changed. */
export type ActivityItem =
	| { kind: "entry"; entry: Entry }
	| { kind: "message"; message: Message }
	| { kind: "dm"; message: DirectMessage }
	/** The task as the change left it. */
	| { kind: "task"; task: Task };

/** How much activity is kept and shown. Past it the oldest items go, so the stream ends early rather than getting a hole. */
export const ACTIVITY_LIMIT = 500;

export function activityKey(item: ActivityItem): string {
	switch (item.kind) {
		case "entry":
			// Each revision of an entry is an item of its own.
			return `entry:${item.entry.id}:${item.entry.revision}`;
		case "task":
			// Each change to a task is an item of its own.
			return `task:${item.task.id}:${item.task.updated_at}`;
		default:
			return `${item.kind}:${item.message.id}`;
	}
}

export function activityTime(item: ActivityItem): string {
	switch (item.kind) {
		case "entry":
			return item.entry.revised_at;
		case "task":
			return item.task.updated_at;
		default:
			return item.message.created_at;
	}
}

function activityItem(push: ActivityPush): ActivityItem {
	switch (push.kind) {
		case "entry":
			return { kind: "entry", entry: push.entry };
		case "message":
			return { kind: "message", message: push.message };
		case "dm":
			return { kind: "dm", message: push.message };
		case "task":
			return { kind: "task", task: push.task };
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
