import type {
	ActivityPush,
	Entry,
	HandoffPush,
	Message,
	NoteStatus,
	NotesPush,
	NotifyPush,
	Principal,
	RemovalPush,
	Request,
	ServerPush,
	SessionInfo,
	SessionRole,
	SessionState,
} from "@know/protocol";
import { REMOVAL_PROTOCOL } from "@know/protocol";
import type { Caller } from "./caller.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

const BATCH = 100;

/** A committed channel message with what delivery needs to know about its channel. */
export interface Posted {
	message: Message;
	/** Whether the channel is a direct one. */
	direct: boolean;
	/** Ids of a direct channel's participants; empty for a topic channel. */
	participants: string[];
	/**
	 * The instance wrote this on the person's behalf as part of another action — the brief that
	 * goes to an agent when an item is handed to it. It is not the person answering the
	 * conversation it lands in, so it closes nothing that waits there.
	 */
	machinery?: boolean;
}

/** Something that just committed and may belong to live feeds. */
export type Committed = { kind: "entry"; entry: Entry } | ({ kind: "message" } & Posted);

export interface FeedItem {
	seq: number;
	push: ServerPush;
}

/** A durable, ordered stream one session follows: a subscription, a channel membership or its principal's inbox. */
export interface Feed {
	/** Unique within a session. */
	key: string;
	/** The seq delivery starts after on a new connection. */
	cursor: number;
	/** Cheap pre-check that `committed` belongs to this feed; `fetch` is authoritative. */
	wants(committed: Committed): boolean;
	/** The feed's items after `afterSeq`, ascending by seq, at most `limit`. */
	fetch(afterSeq: number, limit: number): Promise<FeedItem[]>;
}

interface LiveFeed {
	feed: Feed;
	/** Highest seq pushed on this connection. */
	sentSeq: number;
	draining: boolean;
	/** Something matched while a drain was running; run another pass. */
	dirty: boolean;
}

/** One identified WebSocket connection. */
export interface Session {
	caller: Caller;
	/** What the session says it is working on, and where; shown in the directory. */
	title: string | null;
	cwd: string | null;
	/** What client it said it is and what it speaks (`hello`); null when it said nothing. */
	client: SessionInfo["client"];
	/** Set while the session runs a work queue; see `hello` in the protocol. */
	workqueue: string | null;
	/** Whether that queue also takes the ready open tasks of its scope; see `hello` in the protocol. */
	workqueueOpen: boolean;
	/** What the session is doing right now, as its client last said. */
	state: SessionInfo["state"];
	connectedAt: string;
	send(push: ServerPush | NotesPush | NotifyPush | HandoffPush): void;
	feeds: Map<string, LiveFeed>;
	closed: boolean;
	/** Set by `watch`: the session is sent changes that have no feed of their own. */
	watching: boolean;
	/** Set by `notify.watch`: the session is told what its person should be told of. */
	notifying: boolean;
	/** Set by `handoff.watch`: the session is told of sessions to start for its person. */
	starting: boolean;
	/** Set by `note.watch`: what the session was last told of the pending notes it may read; null when it never asked. */
	notes: NoteStatus | null;
}

/**
 * The state a session is in after its client reports `said` (nothing: idle). `since` is when the
 * status was entered, so it carries over from `before` while only the detail or the task changes.
 */
export function sessionState(
	said: SessionState | undefined,
	before: SessionInfo["state"] | null,
	now: string,
): SessionInfo["state"] {
	const status = said?.status ?? "idle";
	return {
		status,
		detail: said?.detail ?? null,
		task: said?.task ?? null,
		since: before !== null && before.status === status ? before.since : now,
	};
}

/**
 * What the session said it is, with what it left out filled in: a client that names no role is an
 * agent or a person by its principal's kind, and everything but a service reads messages.
 */
export function sessionClient(said: Req<"hello">["client"], kind: Principal["kind"]): SessionInfo["client"] {
	if (said === undefined) return null;
	const role: SessionRole = said.role ?? (kind === "agent" ? "agent" : "person");
	return {
		kind: said.kind,
		protocol: said.protocol,
		version: said.version ?? null,
		role,
		does: said.does ?? null,
		reads_messages: said.reads_messages ?? role !== "service",
		instead: said.instead ?? null,
	};
}

/**
 * Live delivery of feeds.
 *
 * Every push comes from one path: {@link Hub.drain} reads the feed after its `sentSeq`.
 * Connecting, following and a new commit all just trigger a drain, so replay after a disconnect
 * and live delivery cannot diverge or race each other. Delivery is at-least-once: a client that
 * disconnects before acknowledging sees the item again on reconnect.
 */
export class Hub {
	readonly #sessions = new Set<Session>();
	/** Called with every direct message that committed, whoever posted it and by which path: where the inbox follows from. */
	onDirect: ((posted: Posted) => void) | null = null;
	/** Announcements of notes run one after the other, so that a session is never told an older state after a newer one. */
	#notes: Promise<void> = Promise.resolve();

	add(session: Session, feeds: Feed[]): void {
		this.#sessions.add(session);
		for (const feed of feeds) this.follow(session, feed);
	}

	remove(session: Session): void {
		session.closed = true;
		this.#sessions.delete(session);
	}

	/**
	 * The pending notes may have changed: every session that asked `note.watch` is told how those
	 * it may read stand now, unless that is what it was told last. `status` reads it for a principal id.
	 */
	notes(status: (principal: string) => Promise<NoteStatus>): Promise<void> {
		this.#notes = this.#notes.then(async () => {
			try {
				for (const session of this.#sessions) {
					if (session.notes === null) continue;
					const now = await status(session.caller.principal.id);
					const told = session.notes;
					if (session.closed || (now.pending === told.pending && now.oldest === told.oldest)) continue;
					session.notes = now;
					session.send({ push: "notes", ...now });
				}
			} catch (err) {
				// Kept from the chain: one failed announcement must not silence those after it.
				console.error("announcing notes failed:", err);
			}
		});
		return this.#notes;
	}

	/**
	 * A principal was renamed: its connected sessions act under the new handle from now on. Each
	 * session's principal is changed in place, since its feeds hold the same object.
	 */
	rename(principal: Principal): void {
		for (const session of this.#sessions) {
			if (session.caller.principal.id === principal.id) Object.assign(session.caller.principal, principal);
		}
	}

	/** The connected sessions of each principal that has any, by principal id. */
	online(): Map<string, Session[]> {
		const byPrincipal = new Map<string, Session[]>();
		for (const session of this.#sessions) {
			const id = session.caller.principal.id;
			const sessions = byPrincipal.get(id);
			if (sessions) sessions.push(session);
			else byPrincipal.set(id, [session]);
		}
		return byPrincipal;
	}

	/** The principals of the sessions whose work queue also takes the ready open tasks of its scope. */
	openQueues(): string[] {
		const ids = new Set<string>();
		for (const session of this.#sessions) {
			if (session.workqueue !== null && session.workqueueOpen) ids.add(session.caller.principal.id);
		}
		return [...ids];
	}

	/** The principals that have a connected session running a work queue: whom a task may be handed to. */
	queues(): Set<string> {
		const ids = new Set<string>();
		for (const session of this.#sessions) {
			if (session.workqueue !== null) ids.add(session.caller.principal.id);
		}
		return ids;
	}

	/** Whether anyone would receive what {@link announce} sends. */
	watched(): boolean {
		for (const session of this.#sessions) {
			if (session.watching) return true;
		}
		return false;
	}

	/** Starts delivering `feed`, replacing any feed with the same key. */
	follow(session: Session, feed: Feed): void {
		const live: LiveFeed = { feed, sentSeq: feed.cursor, draining: false, dirty: false };
		session.feeds.set(feed.key, live);
		this.#drain(session, live);
	}

	unfollow(session: Session, key: string): void {
		session.feeds.delete(key);
	}

	/** Call after an entry or message commits. */
	publish(committed: Committed): void {
		for (const session of this.#sessions) {
			for (const live of session.feeds.values()) {
				if (live.feed.wants(committed)) this.#drain(session, live);
			}
		}
		if (committed.kind === "message" && committed.direct) this.onDirect?.(committed);
	}

	/** The sessions of people that asked to be told of what arrives for them (`notify`), or of sessions to start (`handoff`). */
	watchers(of: "notify" | "handoff"): Session[] {
		return [...this.#sessions].filter(session => session.caller.principal.kind === "user" && (of === "notify" ? session.notifying : session.starting));
	}

	/**
	 * Tells the sessions that may be showing a message that it was removed. It is no log entry —
	 * nothing new committed, a row changed — so there is nothing to replay: a session that connects
	 * later reads the tombstone with the rest of the channel.
	 */
	removed(push: RemovalPush, participants: readonly string[]): void {
		const key = `channel:${push.channel}`;
		for (const session of this.#sessions) {
			// A client that speaks an older protocol has no case for this push and would read it as
			// a message; it sees the tombstone when it next reads the channel.
			if ((session.client?.protocol ?? 1) < REMOVAL_PROTOCOL) continue;
			const inChannel = session.feeds.has(key) || participants.includes(session.caller.principal.id);
			if (session.watching || inChannel) session.send(push);
		}
	}

	/** Sends a change that is not part of any log (so cannot be replayed) to every watching session. */
	announce(push: ActivityPush): void {
		for (const session of this.#sessions) {
			if (session.watching) session.send(push);
		}
	}

	#drain(session: Session, live: LiveFeed): void {
		if (live.draining) {
			live.dirty = true;
			return;
		}
		live.draining = true;
		this.#drainLoop(session, live)
			.catch(err => console.error(`drain failed for feed ${live.feed.key}:`, err))
			.finally(() => {
				live.draining = false;
			});
	}

	async #drainLoop(session: Session, live: LiveFeed): Promise<void> {
		do {
			live.dirty = false;
			for (;;) {
				const items = await live.feed.fetch(live.sentSeq, BATCH);
				for (const item of items) {
					// Stop if the connection closed or the feed was unfollowed or replaced meanwhile.
					if (session.closed || session.feeds.get(live.feed.key) !== live) return;
					session.send(item.push);
					live.sentSeq = item.seq;
				}
				if (items.length < BATCH) break;
			}
		} while (live.dirty);
	}
}
