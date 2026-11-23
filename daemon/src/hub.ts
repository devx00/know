import type { Agent, Entry, EventPush, Subscription } from "@know/protocol";
import type { SQL } from "bun";
import { matches, selectEntries } from "./store.ts";

const REPLAY_BATCH = 100;

interface LiveSub {
	sub: Subscription;
	/** Highest seq pushed on this connection; starts at the acknowledged cursor. */
	sentSeq: number;
	draining: boolean;
	/** An entry matched while a drain was running; run another pass. */
	dirty: boolean;
}

/** One identified WebSocket connection. */
export interface Session {
	agent: Agent;
	send(frame: EventPush): void;
	subs: Map<string, LiveSub>;
	closed: boolean;
}

/**
 * Live subscription delivery.
 *
 * Every push comes from one path: {@link Hub.drain} reads the log after the subscription's
 * `sentSeq`. Connecting, subscribing and a new entry all just trigger a drain, so replay after
 * a disconnect and live delivery cannot diverge or race each other. Delivery is at-least-once:
 * a client that disconnects before acknowledging sees the entry again on reconnect.
 */
export class Hub {
	readonly #sql: SQL;
	readonly #sessions = new Set<Session>();

	constructor(sql: SQL) {
		this.#sql = sql;
	}

	add(session: Session, subs: Subscription[]): void {
		this.#sessions.add(session);
		for (const sub of subs) this.subscribe(session, sub);
	}

	remove(session: Session): void {
		session.closed = true;
		this.#sessions.delete(session);
	}

	subscribe(session: Session, sub: Subscription): void {
		const live: LiveSub = { sub, sentSeq: sub.last_seq, draining: false, dirty: false };
		session.subs.set(sub.id, live);
		this.#drain(session, live);
	}

	unsubscribe(session: Session, id: string): void {
		session.subs.delete(id);
	}

	/** Call after an entry commits. */
	publish(entry: Entry): void {
		for (const session of this.#sessions) {
			if (session.agent.id === entry.created_by.id) continue;
			for (const live of session.subs.values()) {
				if (matches(live.sub.filter, entry)) this.#drain(session, live);
			}
		}
	}

	#drain(session: Session, live: LiveSub): void {
		if (live.draining) {
			live.dirty = true;
			return;
		}
		live.draining = true;
		this.#drainLoop(session, live)
			.catch(err => console.error(`drain failed for subscription ${live.sub.id}:`, err))
			.finally(() => {
				live.draining = false;
			});
	}

	async #drainLoop(session: Session, live: LiveSub): Promise<void> {
		do {
			live.dirty = false;
			for (;;) {
				const entries = await selectEntries(this.#sql, {
					...live.sub.filter,
					afterSeq: live.sentSeq,
					notBy: session.agent.id,
					oldestFirst: true,
					limit: REPLAY_BATCH,
				});
				for (const entry of entries) {
					if (session.closed || !session.subs.has(live.sub.id)) return;
					const { id: sub, filter, deliver } = live.sub;
					session.send({ push: "event", sub, filter, deliver, entry });
					live.sentSeq = entry.seq;
				}
				if (entries.length < REPLAY_BATCH) break;
			}
		} while (live.dirty);
	}
}
