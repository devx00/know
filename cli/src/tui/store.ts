/**
 * What the views read from knowd, kept by key. A view asks for what it shows each time it draws;
 * the store answers with what it has (maybe nothing yet, maybe an older answer) and fetches in the
 * background, and asks for a redraw when the answer is in. Pushes and the person's own changes
 * mark keys stale by prefix; what is on screen is then fetched again, the rest when next shown.
 */

export interface Res<T> {
	/** The latest answer; undefined until the first one. Kept while a newer one is fetched. */
	data: T | undefined;
	/** Why the latest fetch failed; null when it did not. */
	error: string | null;
	loading: boolean;
}

interface Slot {
	res: Res<unknown>;
	fetch: () => Promise<unknown>;
	stale: boolean;
	/** The frame it was last asked for in: what is on screen is what the last frame asked for. */
	frame: number;
	/** Ask again this often while on screen; 0: only when stale. */
	poll: number;
	fetchedAt: number;
	/** Counts fetches, so that an answer overtaken by a later fetch is dropped. */
	run: number;
}

/** How long changes are gathered before what is on screen is fetched again: pushes come in bursts. */
const SETTLE_MS = 120;
/** What has not been shown for this long is forgotten. */
const KEEP_MS = 5 * 60_000;

export class Store {
	readonly #slots = new Map<string, Slot>();
	readonly #redraw: () => void;
	readonly #online: () => boolean;
	#frame = 0;
	#settle: Timer | undefined;
	#tick: Timer | undefined;

	constructor(online: () => boolean, redraw: () => void) {
		this.#online = online;
		this.#redraw = redraw;
	}

	start(): void {
		this.#tick = setInterval(() => this.#poll(), 1000);
	}

	stop(): void {
		clearInterval(this.#tick);
		clearTimeout(this.#settle);
	}

	/** A frame starts: what is asked for from now on is what is on screen. */
	frame(): void {
		this.#frame++;
	}

	/** What is known under `key`, fetched with `fetch` when it is missing or stale. `poll`: ask again every so many milliseconds while shown. */
	use<T>(key: string, fetch: () => Promise<T>, poll = 0): Res<T> {
		let slot = this.#slots.get(key);
		if (slot === undefined) {
			slot = { res: { data: undefined, error: null, loading: false }, fetch, stale: true, frame: this.#frame, poll, fetchedAt: 0, run: 0 };
			this.#slots.set(key, slot);
		}
		slot.fetch = fetch;
		slot.frame = this.#frame;
		slot.poll = poll;
		if (slot.stale && !slot.res.loading) this.#load(slot);
		// The key says what the answer is: whoever asks under it gets what its fetch answers.
		return slot.res as Res<T>;
	}

	/** What is known under `key` right now, without asking for it. */
	peek<T>(key: string): T | undefined {
		return this.#slots.get(key)?.res.data as T | undefined;
	}

	/** Everything under `prefix` may have changed ("" is everything). */
	invalidate(prefix = ""): void {
		for (const [key, slot] of this.#slots) {
			if (!key.startsWith(prefix)) continue;
			slot.stale = true;
			slot.run++;
			slot.res.loading = false;
		}
		clearTimeout(this.#settle);
		this.#settle = setTimeout(() => this.#refresh(), SETTLE_MS);
	}

	/** Changes every answer under `prefix` in place, ahead of the fetch that confirms it. */
	patch<T>(prefix: string, change: (data: T) => T): void {
		for (const [key, slot] of this.#slots) {
			if (key.startsWith(prefix) && slot.res.data !== undefined) slot.res.data = change(slot.res.data as T);
		}
		this.#redraw();
	}

	/** Whether anything on screen is being fetched. */
	get busy(): boolean {
		for (const slot of this.#slots.values()) if (slot.res.loading && this.#shown(slot)) return true;
		return false;
	}

	#shown(slot: Slot): boolean {
		return slot.frame >= this.#frame - 1;
	}

	#refresh(): void {
		const now = Date.now();
		for (const [key, slot] of this.#slots) {
			if (this.#shown(slot)) {
				if (slot.stale && !slot.res.loading) this.#load(slot);
			} else if (now - slot.fetchedAt > KEEP_MS && !slot.res.loading) {
				this.#slots.delete(key);
			}
		}
		this.#redraw();
	}

	#poll(): void {
		const now = Date.now();
		for (const slot of this.#slots.values()) {
			if (slot.poll > 0 && this.#shown(slot) && !slot.res.loading && now - slot.fetchedAt >= slot.poll) this.#load(slot);
		}
	}

	#load(slot: Slot): void {
		if (!this.#online()) return;
		const run = ++slot.run;
		slot.res.loading = true;
		slot.stale = false;
		slot.fetch().then(
			data => {
				if (slot.run !== run) return;
				slot.res.data = data;
				slot.res.error = null;
				this.#done(slot);
			},
			(err: unknown) => {
				if (slot.run !== run) return;
				slot.res.error = err instanceof Error ? err.message : String(err);
				this.#done(slot);
			},
		);
	}

	#done(slot: Slot): void {
		slot.res.loading = false;
		slot.fetchedAt = Date.now();
		this.#redraw();
	}
}
