/**
 * A list that grows at both ends: a conversation, the activity stream, a log. Pages are fetched
 * from the newest back, what is pushed is merged in as it arrives, and every item is kept once.
 */

export interface FeedSource<T> {
	/** How many items one request asks for; a full page means there may be older ones. */
	page: number;
	/** What makes an item the same item when it arrives again. */
	key(item: T): string;
	/** Orders the list as it is shown: negative when `a` comes first. */
	order(a: T, b: T): number;
	/** Whether the list is shown oldest first (a conversation) rather than newest first. */
	oldestFirst: boolean;
	/** The page before `before`, or the latest page when it is null. */
	fetch(before: T | null): Promise<readonly T[]>;
	changed(): void;
}

export class Feed<T> {
	items: T[] = [];
	error: string | null = null;
	loading = false;
	/** Whether a first page has arrived. */
	loaded = false;
	/** Whether there may be older items than those loaded. */
	more = false;
	readonly #source: FeedSource<T>;
	readonly #byKey = new Map<string, T>();

	constructor(source: FeedSource<T>) {
		this.#source = source;
	}

	/** Fetches the latest page and merges it in: at the start, after a reconnect, and when the daemon has to say what belongs. */
	refresh(): void {
		this.#load(null);
	}

	/** Fetches the page before the oldest item loaded. */
	older(): void {
		if (!this.more || this.loading) return;
		const oldest = this.#source.oldestFirst ? this.items[0] : this.items.at(-1);
		if (oldest !== undefined) this.#load(oldest);
	}

	add(item: T): void {
		this.#byKey.set(this.#source.key(item), item);
		this.#sort();
	}

	#sort(): void {
		this.items = [...this.#byKey.values()].sort(this.#source.order);
		this.#source.changed();
	}

	#load(before: T | null): void {
		this.loading = true;
		this.#source.fetch(before).then(
			page => {
				this.loading = false;
				this.error = null;
				// The latest page says nothing about how far back the list goes once older pages are loaded.
				if (before !== null || !this.loaded) this.more = page.length >= this.#source.page;
				this.loaded = true;
				for (const item of page) this.#byKey.set(this.#source.key(item), item);
				this.#sort();
			},
			(err: unknown) => {
				this.loading = false;
				this.error = err instanceof Error ? err.message : String(err);
				this.#source.changed();
			},
		);
	}
}
