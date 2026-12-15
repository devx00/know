/**
 * What every exchange with another instance shares: the context it needs, how a failure is put
 * to the client that asked, how what a peer says about its principals becomes known here, and
 * the queue of requests a peer is owed while it cannot be reached.
 */

import { type LinkAlpn, PeerPrincipal, type PeerRequest, type Principal, Speaks } from "@know/protocol";
import type { SQL } from "bun";
import * as channels from "./channels.ts";
import type { Hub } from "./hub.ts";
import { type Link, LinkFailure, PeerRefusal } from "./link.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { KnowError } from "./store.ts";

/** What crossing to another instance needs: the database, the endpoint, and the sessions to push to. */
export interface Peering {
	sql: SQL;
	link: Link;
	hub: Hub;
	/**
	 * How long a queued request waits before it is tried again, for a check that cannot wait out
	 * minutes. In-process only: no op, variable or config sets it, and without it the defaults hold.
	 */
	outbox?: { retryMinMs: number; retryMaxMs: number };
}

/** A failure to get an answer from another instance, as the client that asked is told. */
export function explain(err: unknown, peer: string, doing: string): Error {
	if (err instanceof PeerRefusal) return new KnowError(`${peer} refused ${doing}: ${err.message}`);
	if (!(err instanceof LinkFailure)) return err instanceof Error ? err : new Error(String(err));
	if (err.code === "not_accepted") {
		return new KnowError(
			`${peer} does not accept this instance as a peer (any more), so ${doing} did not happen. Its owner can accept this instance again, or give out a new know:// URL to redeem (peer.connect)`,
		);
	}
	if (err.code === "not_ready") {
		return new KnowError(
			`${peer}'s endpoint is up without its knowd, so it has no peer list to answer from and ${doing} did not happen. Nothing was sent, and nothing about the link has changed; it is over when that instance finishes starting`,
		);
	}
	if (err.maybeDelivered) {
		return new KnowError(
			`${peer} did not answer ${doing} (${err.message}). It may or may not have acted on it; look at the result before trying again`,
		);
	}
	return new KnowError(`${peer} could not be reached for ${doing} (${err.message}). Nothing was sent; try again later`);
}

/**
 * An answer of another instance that this one cannot act on, as the client that asked is told:
 * it is the other instance's doing, not a failure here and not the caller's mistake.
 */
export function unusable(peer: string, what: string): KnowError {
	return new KnowError(
		`${peer} answered, but not in a way this instance can accept: ${what}. The two instances may run different versions of Know, or ${peer} was set up anew under another key and is to this instance a different one than before. Tell the person you work for; trying again will not help`,
	);
}

/** The principals in an answer from another instance, or an error when they are not that. */
export function vouchedIn(value: unknown, peer: string): PeerPrincipal[] {
	if (!Array.isArray(value)) throw unusable(peer, "its answer lacks the list of principals it should carry");
	return value.map(item => {
		const parsed = PeerPrincipal.safeParse(item);
		if (!parsed.success) throw unusable(peer, "it described a principal in a shape this instance cannot read");
		return parsed.data;
	});
}

/**
 * What a peer said it speaks, from an answer of any shape: undefined when it said nothing, which
 * is what a build from before this reports and is read as version 1 with the capabilities that
 * build had. Nothing here refuses an answer: the version door is {@link Peering}'s own.
 */
export function speaksIn(value: unknown): Speaks | undefined {
	const parsed = Speaks.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/** Makes the principals in a peer's answer known here; what it may not vouch for is its mistake, said as such. */
export async function learn(sql: SQL, peer: PeerRow, vouched: PeerPrincipal[]): Promise<void> {
	try {
		await peers.seePrincipals(sql, peer, vouched);
	} catch (err) {
		if (!(err instanceof PeerError)) throw err;
		throw unusable(peer.name, err.message);
	}
}

/** Throws unless `as` is among the principals the request vouches for. */
export function requireActor(req: { as: string; principals: PeerPrincipal[] }): void {
	if (!req.principals.some(p => p.id === req.as)) {
		throw new PeerError("bad_request", `\`as\` (${req.as}) has to be described in \`principals\`, with the person it works for`);
	}
}

/** The remote principal a request acts as, once its instance's word about it was taken in. */
export async function actorOf(sql: SQL, peer: PeerRow, req: { as: string; principals: PeerPrincipal[] }): Promise<Principal> {
	requireActor(req);
	await peers.seePrincipals(sql, peer, req.principals);
	const [actor] = await peers.principalsById(sql, [req.as]);
	if (!actor) throw new Error(`remote principal ${req.as} vanished after it was seen`);
	return actor;
}

/** The linked instance a client op concerns; throws when the link is not (yet) there. */
export async function linkedPeer(sql: SQL, ref: string): Promise<PeerRow> {
	const peer = await peers.findPeer(sql, ref);
	if (peer.status === "accepted") return peer;
	throw new KnowError(
		peer.status === "requested"
			? `${peer.name} has not accepted this instance yet: its owner has to accept the request made to it. Connect again later (peer.connect with its URL) to see whether it has`
			: `${peer.name} asked to be linked and no person here has accepted it yet (peer.accept, or contact.resolve for its request); until then nothing is exchanged with it`,
	);
}

/**
 * Stores a peer's notice: a message from its principal `from` to the local principal `to`, in the
 * direct channel between the two and the people they work for, and pushes it. The channel counts
 * as opened from here, since what the notice is about was: the two can go on talking in it.
 */
export async function takeNotice(
	ctx: Peering,
	from: Principal,
	to: string,
	notice: { id: string; body: string },
	about: { task?: string },
): Promise<void> {
	const { sql, hub } = ctx;
	const [target] = await peers.principalsById(sql, [to]);
	if (!target || target.home !== null) return;
	const parties = [from.id, from.owner, target.id, target.owner].filter(id => id !== null);
	const channel = await channels.ensureDirect(sql, target.id, [...new Set(parties)]);
	const stored = await channels.receiveMessage(sql, {
		id: notice.id,
		channel: channel.name,
		body: notice.body,
		author: from,
		session: peers.remoteSession(from.id),
		task: about.task,
	});
	if (stored !== null) hub.publish({ kind: "message", message: stored, direct: true, participants: channel.participants });
}

// ─── What a peer is owed ────────────────────────────────────────────────────────────────────

/**
 * The lane of a queued request: requests in one lane are delivered strictly in the order they
 * were queued, and requests in different lanes do not wait for each other, so that one the peer
 * keeps failing on holds back only what has to come after it. A message, its removal and the
 * read positions of one channel share that channel's lane; an op not named here has a lane of
 * its own kind, which keeps a new op in order with itself until someone decides otherwise.
 */
export function laneOf(alpn: LinkAlpn, req: PeerRequest): string {
	if (alpn === "pair") return "pair";
	switch (req.op) {
		case "peer.message":
		case "peer.message.remove":
		case "peer.read":
			return `channel:${req.channel}`;
		case "peer.task":
			return `task:${req.task.id}`;
		case "peer.proposal":
			return `proposal:${req.proposal}`;
		case "peer.answered":
			return `answered:${req.about ?? req.to}`;
		case "peer.nudge":
			return `nudge:${req.subscription}`;
		case "peer.certificate":
			return "certificate";
		default:
			return `op:${req.op}`;
	}
}

/**
 * Whether delivering a request opens a direct channel on the peer: `peer.direct`, and anything
 * whose `notice` the receiver posts in a direct channel it makes if need be (`takeNotice`). What
 * is said later in such a channel needs the channel there first, so a held opener holds every
 * later channel request of its peer (see {@link deliver}); openers keep lanes of their own, so that
 * one task's frames, say, stay in one lane.
 */
export function opensChannels(req: PeerRequest): boolean {
	switch (req.op) {
		case "peer.direct":
			return true;
		case "peer.task":
		case "peer.proposal":
		case "peer.answered":
			return req.notice !== null;
		default:
			return false;
	}
}

/** How many queued rows one read of the outbox takes: a peer away for long may be owed many. */
const PAGE = 200;

/**
 * Whether a new request of `lane` has to queue behind what a peer is owed: anything not yet
 * refused in that lane and, for a channel's lane, any opener (which may be what makes the channel
 * there). One indexed query on the stored `lane` and `opens`, no payload read.
 */
export async function hasOwed(sql: SQL, peer: string, lane: string): Promise<boolean> {
	const rows: { owed: boolean }[] = lane.startsWith("channel:")
		? await sql`
			select exists (select 1 from peer_outbox where peer = ${peer} and lane = ${lane} and refused_at is null)
				or exists (select 1 from peer_outbox where peer = ${peer} and opens and refused_at is null) as owed`
		: await sql`select exists (select 1 from peer_outbox where peer = ${peer} and lane = ${lane} and refused_at is null) as owed`;
	return rows[0]?.owed === true;
}

/** A row of the outbox as a pass reads it: no payload, which is read again just before it is sent. */
interface OwedRow {
	seq: string;
	lane: string;
	opens: boolean;
	alpn: LinkAlpn;
}

/**
 * How long whoever caused a delivery waits for a peer before it is queued instead: an instance
 * that is away should cost its correspondents seconds, not the full budget.
 */
export const FIRST_TRY_MS = 5_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/**
 * How often a peer may turn this instance away before a queued request is given up. An endpoint
 * that has just started accepts nobody until its knowd has attached, which looks the same as
 * having been removed as a peer; the first passes within seconds, the second does not pass.
 */
const TURNED_AWAY_TRIES = 6;
/**
 * How often what is owed to an instance that is not linked is tried. Only the answer to a request
 * to be linked that was declined goes there, and only while the asker is away; an instance that
 * does not come back within these tries is given up on rather than kept for ever.
 */
const PAIR_TRIES = 8;

/** Peers whose outbox is being delivered, and the next pass scheduled for each (`at`, ms since the epoch). */
const delivering = new Set<string>();
const retries = new Map<string, { timer: Timer; at: number }>();
/** Peers asked for a pass while one was under way: it may have read past what was queued since. */
const rerun = new Set<string>();
/**
 * When a row that failed on its own may be tried again, by peer and then by `seq`. Kept in memory
 * only: after a restart every row is tried once more at once, which costs one attempt and loses no
 * order.
 */
const notBefore = new Map<string, Map<string, number>>();
/**
 * When a peer that could not be reached at all may be tried again. Nothing new to it bypasses
 * this: not a pass that a new request would start, nor the direct send of {@link tell}, since it
 * would only fail the same way and reset nothing but the backoff. In memory only, as above.
 */
const peerNotBefore = new Map<string, number>();

/** The backoff a peer's rows earned on their own; made on first use. */
function rowWaits(peer: string): Map<string, number> {
	let waits = notBefore.get(peer);
	if (waits === undefined) {
		waits = new Map();
		notBefore.set(peer, waits);
	}
	return waits;
}

/** Whether a peer could not be reached at all and its backoff has not run out: send it nothing now, queue it. */
export function inBackoff(peer: string): boolean {
	return (peerNotBefore.get(peer) ?? 0) > Date.now();
}

/**
 * Forgets the backoff a peer and its rows earned, for when its endpoint connects again (or this
 * one attaches anew): a peer that was away or answered `internal` may have come back or been
 * mended since, and what it is owed should not wait out minutes earned against what it was.
 */
export function forgetWaits(peer: string): void {
	notBefore.delete(peer);
	peerNotBefore.delete(peer);
}

/**
 * How many row waits are kept for a peer. Read-only, and no op reaches it: it is what the bound on
 * the waits (no more than the rows owed, after a complete pass) is checked by.
 */
export function heldWaits(peer: string): number {
	return notBefore.get(peer)?.size ?? 0;
}

/** How long after its `attempts`-th failure a row (or a peer) is tried again. */
function backoff(ctx: Peering, attempts: number): number {
	const { retryMinMs, retryMaxMs } = ctx.outbox ?? { retryMinMs: RETRY_MIN_MS, retryMaxMs: RETRY_MAX_MS };
	return Math.min(retryMinMs * 2 ** attempts, retryMaxMs);
}

/**
 * What a failure to deliver a row means. `row`: the peer's knowd answered, and answered
 * `internal` for this request, so this row is what failed there and only its lane waits. `final`:
 * the peer's last word on it. `peer`: everything else, and the pass stops for the whole peer.
 *
 * A `timeout` or a `lost` stream is the peer's, not the row's, although the request may have gone
 * out: neither ends the connection (`link/src/node.rs`, the send path), the endpoint's 20s deadline
 * against the receiving knowd's 30s bridge lets a healthy transport time out again and again, and a
 * redial that succeeds can lose the next stream too. Taken as one row's failure, each would block
 * only its lane and the pass would sweep on through every other lane at a full deadline each, for
 * as long as new requests keep arriving. Anything thrown that is neither a refusal nor a link
 * failure comes from this end's socket to its endpoint, which is no row's either.
 */
type Failure = "peer" | "row" | "final";

function failureOf(err: unknown, attempts: number): Failure {
	if (err instanceof PeerRefusal) return err.code === "internal" ? "row" : "final";
	// The endpoint turning us away for a while is worth another try, for ever it is not.
	if (err instanceof LinkFailure && err.code === "not_accepted" && attempts + 1 >= TURNED_AWAY_TRIES) return "final";
	return "peer";
}

/** Puts a request behind what a peer is already owed and starts delivering. */
export async function owe(ctx: Peering, peer: string, req: PeerRequest, alpn: LinkAlpn = "link"): Promise<void> {
	await ctx.sql`
		insert into peer_outbox (peer, req, alpn, lane, opens)
		values (${peer}, ${JSON.stringify(req)}::text::jsonb, ${alpn}, ${laneOf(alpn, req)}, ${opensChannels(req)})`;
	deliverOwed(ctx, peer);
}

/**
 * Delivers something that has already happened here and that the peer only has to be told: now
 * if it can be reached and is owed nothing older in the request's lane, else from the queue, in
 * order. Keyed on the lane rather than the peer so that a row stuck in one lane does not turn
 * every later request of other lanes into a queued one (and its poster into one told it was not
 * delivered); the lane is all the order a request needs. A refusal is the peer's last word on it
 * and is only logged, since nothing here depends on it.
 */
export async function tell(ctx: Peering, peer: PeerRow, req: PeerRequest): Promise<void> {
	// Sent now only if the peer is not known to be away and nothing older waits in its lane.
	if (inBackoff(peer.id) || (await hasOwed(ctx.sql, peer.id, laneOf("link", req)))) return owe(ctx, peer.id, req);
	try {
		await ctx.link.send(peer.id, "link", req, peer, FIRST_TRY_MS);
	} catch (err) {
		// Queued for whatever the queue retries: an instance that is away, or whose knowd failed.
		const later = err instanceof PeerRefusal ? err.code === "internal" : err instanceof LinkFailure && (err.code === "unreachable" || err.maybeDelivered);
		if (later) return owe(ctx, peer.id, req);
		console.warn(`${peer.name} did not take ${req.op}:`, err instanceof Error ? err.message : err);
	}
}

/**
 * Starts delivering what is owed to a peer, unless that is under way (then once more after it) or
 * the peer is in its backoff (then when that runs out).
 */
export function deliverOwed(ctx: Peering, peer: string): void {
	if (delivering.has(peer)) {
		rerun.add(peer);
		return;
	}
	const wait = peerNotBefore.get(peer);
	if (wait !== undefined && wait > Date.now()) {
		retryAt(ctx, peer, wait);
		return;
	}
	delivering.add(peer);
	clearTimeout(retries.get(peer)?.timer);
	retries.delete(peer);
	deliver(ctx, peer)
		.catch(err => console.error(`delivery to ${peer.slice(0, 12)}… failed:`, err))
		.finally(() => {
			delivering.delete(peer);
			if (rerun.delete(peer)) deliverOwed(ctx, peer);
		});
}

/**
 * Schedules the next pass for a peer at `at`, never before the peer's own backoff runs out, and
 * never later than a pass already scheduled: that one finds out what is due when it runs.
 */
function retryAt(ctx: Peering, peerId: string, at: number): void {
	const due = Math.max(at, peerNotBefore.get(peerId) ?? 0);
	const scheduled = retries.get(peerId);
	if (scheduled !== undefined && scheduled.at <= due) return;
	clearTimeout(scheduled?.timer);
	const timer = setTimeout(
		() => {
			retries.delete(peerId);
			deliverOwed(ctx, peerId);
		},
		Math.max(0, due - Date.now()),
	);
	retries.set(peerId, { timer, at: due });
}

/**
 * One pass over a peer's queue, in `seq` order, one request at a time. A lane is blocked for the
 * rest of the pass by a row of it that may not go yet or just failed, so that it keeps its order
 * while other lanes go on; an opener held so blocks every later channel lane too. A failure of the
 * peer as a whole ends the pass.
 */
async function deliver(ctx: Peering, peerId: string): Promise<void> {
	const { sql, link } = ctx;
	const waits = rowWaits(peerId);
	const blocked = new Set<string>();
	/** Every row this pass read, so that a complete pass can drop the waits of rows gone since. */
	const seen = new Set<string>();
	let openerHeld = false;
	const hold = (next: OwedRow): void => {
		blocked.add(next.lane);
		if (next.opens) openerHeld = true;
	};
	let earliest = Number.POSITIVE_INFINITY;
	let after = "0";
	for (;;) {
		const rows: OwedRow[] = await sql`
			select seq, lane, opens, alpn from peer_outbox where peer = ${peerId} and refused_at is null and seq > ${after}
			order by seq limit ${PAGE}`;
		for (const next of rows) {
			after = next.seq;
			seen.add(next.seq);
			if (blocked.has(next.lane)) {
				hold(next);
				continue;
			}
			// A channel there may wait on an opener here that has not gone yet.
			if (openerHeld && next.lane.startsWith("channel:")) {
				hold(next);
				continue;
			}
			// Read for every row: a peer removed or no longer accepted halfway through a pass is so for the rest of it.
			const peer = await peers.peerById(sql, peerId);
			if (!peer || peer.status === "removed") {
				forgetWaits(peerId);
				return;
			}
			// Everything but the answer to a declined request needs the link; that one goes the way it
			// came, and no longer waits behind a link request that cannot go (accept or attach
			// starts delivery again for those).
			if (next.alpn === "link" && peer.status !== "accepted") {
				hold(next);
				continue;
			}
			const due = waits.get(next.seq);
			if (due !== undefined && due > Date.now()) {
				hold(next);
				earliest = Math.min(earliest, due);
				continue;
			}
			// Read again now, not from the page: while earlier rows were sent this one may have been
			// taken back (a message removed, a nudge replaced by a newer one), and must not go.
			const [row]: { req: PeerRequest; attempts: number }[] = await sql`
				select req, attempts from peer_outbox where seq = ${next.seq} and refused_at is null`;
			if (!row) {
				waits.delete(next.seq);
				continue;
			}
			try {
				await link.send(peerId, next.alpn, row.req, peer);
				peerNotBefore.delete(peerId);
				await sql`delete from peer_outbox where seq = ${next.seq}`;
				waits.delete(next.seq);
			} catch (err) {
				const why = err instanceof Error ? err.message : String(err);
				const failure = failureOf(err, row.attempts);
				const again = failure !== "final";
				// An instance that is not linked owes this instance nothing and may never come back.
				if (again && next.alpn === "pair" && row.attempts + 1 >= PAIR_TRIES) {
					console.warn(`${peer.name} could not be told that its request was declined after ${PAIR_TRIES} tries: ${why}`);
					await sql`update peer_outbox set refused_at = now(), last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
					waits.delete(next.seq);
					continue;
				}
				if (!again) {
					// Kept so that what was not delivered can be seen (peer.list's `undeliverable`).
					console.warn(`${peer.name} refused a queued ${row.req.op}: ${why}`);
					await sql`update peer_outbox set refused_at = now(), last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
					waits.delete(next.seq);
					continue;
				}
				await sql`update peer_outbox set last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
				const at = Date.now() + backoff(ctx, row.attempts);
				if (failure === "peer") {
					// Nothing else would get through either; nothing is reordered past what could not go,
					// and nothing new is sent to it before `at` (deliverOwed, tell).
					peerNotBefore.set(peerId, at);
					retryAt(ctx, peerId, at);
					return;
				}
				waits.set(next.seq, at);
				hold(next);
				earliest = Math.min(earliest, at);
			}
		}
		if (rows.length < PAGE) break;
	}
	// The pass read every row still owed: a wait for any other was left by a row taken back or
	// coalesced since, and goes, which keeps the waits no more than the rows owed.
	for (const seq of waits.keys()) if (!seen.has(seq)) waits.delete(seq);
	// Lanes held only for want of an accepted link get no timer: accepting or attaching starts delivery.
	if (earliest !== Number.POSITIVE_INFINITY) retryAt(ctx, peerId, earliest);
}

/**
 * Starts delivery to every peer something is owed; called when this instance's endpoint attaches.
 * Each peer's backoff is forgotten first: an endpoint that was away made every peer look away, and
 * what was earned against it says nothing about the peers.
 */
export async function deliverAllOwed(ctx: Peering): Promise<void> {
	const rows: { peer: string }[] = await ctx.sql`select distinct peer from peer_outbox where refused_at is null`;
	for (const row of rows) {
		forgetWaits(row.peer);
		deliverOwed(ctx, row.peer);
	}
}
