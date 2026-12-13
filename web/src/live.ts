/** What `watch` has pushed since the page loaded, newest first. */
import type { Activity, ActivityPush, Message } from "@know/protocol";

/**
 * One thing that happened: an entry was recorded, revised or retired, a message was posted in a
 * topic or direct channel, or a task changed (the task as the change left it). The same shape
 * `activity.list` answers with, so history and live items mix.
 */
export type ActivityItem = Activity;

/** A push that is something committed, as opposed to a change of who is connected. */
export type CommittedPush = Exclude<ActivityPush, { kind: "presence" }>;

/** How much activity is kept. Past it the oldest items go, so the stream ends early rather than getting a hole. */
export const ACTIVITY_LIMIT = 500;

/** What tells two items apart. A task is one item however often it changes: its latest change stands for it, as in `activity.list`. */
export function activityKey(item: ActivityItem): string {
	switch (item.kind) {
		case "entry":
			// Each revision of an entry is an item of its own.
			return `entry:${item.entry.id}:${item.entry.revision}`;
		case "task":
			return `task:${item.task.id}`;
		case "message":
			return `message:${item.message.id}`;
	}
}

function activityItem(push: CommittedPush): ActivityItem {
	switch (push.kind) {
		case "entry":
			return { kind: "entry", at: push.entry.revised_at, entry: push.entry };
		case "message":
			return { kind: "message", at: push.message.created_at, message: push.message };
		case "task":
			return { kind: "task", at: push.task.updated_at, task: push.task };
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

	/** A message that is already in the stream was removed: it stays, as the tombstone it now is. */
	replace(message: Message): void {
		this.#items = this.#items.map(item => (item.kind === "message" && item.message.id === message.id ? { ...item, message } : item));
		for (const listener of this.#listeners) listener();
	}

	add(push: CommittedPush): void {
		this.#items = [activityItem(push), ...this.#items].slice(0, ACTIVITY_LIMIT);
		for (const listener of this.#listeners) listener();
	}
}
