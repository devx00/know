/**
 * What every exchange with another instance shares: the context it needs, how a failure is put
 * to the client that asked, how what a peer says about its principals becomes known here, and
 * the queue of requests a peer is owed while it cannot be reached.
 */

import { type LinkAlpn, PeerPrincipal, type PeerRequest, type Principal, principalHandle, Speaks } from "@know/protocol";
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

/** How the principals a peer's answer mentions read here. */
export interface Readings {
	/** Those this instance knows now, by id. */
	known: Map<string, Principal>;
	/** A principal as this instance knows it; one it cannot know (of a third instance) as the peer described it. */
	local: (principal: Principal) => Principal;
}

/**
 * Takes in the principals a peer's answer describes: its own become known here, and every
 * principal the answer mentions can then be read as this instance shows it.
 */
export async function readings(sql: SQL, own: string, peer: PeerRow, vouched: unknown): Promise<Readings> {
	const described = vouchedIn(vouched, peer.name);
	await learn(
		sql,
		peer,
		described.filter(principal => principal.home === peer.id),
	);
	const known = new Map((await peers.principalsById(sql, described.map(principal => principal.id))).map(principal => [principal.id, principal]));
	const told = new Map(described.map((principal): [string, PeerPrincipal] => [principal.id, principal]));
	return {
		known,
		local: principal => {
			const here = known.get(principal.id);
			if (here) return here;
			const said = told.get(principal.id);
			// Never as one of this instance's own: a principal it does not know is not that.
			const home = said === undefined || said.home === own ? peer.id : said.home;
			const at = home === peer.id ? peer.name : home.slice(0, 12);
			const kind = said?.kind ?? principal.kind;
			const project = said?.project ?? principal.project;
			const name = said?.name ?? principal.name;
			return {
				id: principal.id,
				handle: `${principalHandle(kind === "agent" && project !== null ? { kind, project, name } : { kind: "user", name })}@${at}`,
				kind,
				project,
				name,
				owner: said?.owner ?? principal.owner,
				home,
			};
		},
	};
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

export async function hasOwed(sql: SQL, peer: string): Promise<boolean> {
	const rows: unknown[] = await sql`select 1 from peer_outbox where peer = ${peer} and refused_at is null limit 1`;
	return rows.length > 0;
}

/** Row shape of the outbox read in {@link deliver}. */
interface OwedRow {
	seq: string;
	req: PeerRequest;
	attempts: number;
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

/** Peers whose outbox is being delivered, and the timer of the next attempt for those that could not be reached. */
const delivering = new Set<string>();
const retries = new Map<string, Timer>();

/** Puts a request behind what a peer is already owed and starts delivering. */
export async function owe(ctx: Peering, peer: string, req: PeerRequest, alpn: LinkAlpn = "link"): Promise<void> {
	await ctx.sql`insert into peer_outbox (peer, req, alpn) values (${peer}, ${JSON.stringify(req)}::text::jsonb, ${alpn})`;
	deliverOwed(ctx, peer);
}

/**
 * Delivers something that has already happened here and that the peer only has to be told: now
 * if it can be reached and is owed nothing older, else from the queue, in order. A refusal is the
 * peer's last word on it and is only logged, since nothing here depends on it.
 */
export async function tell(ctx: Peering, peer: PeerRow, req: PeerRequest): Promise<void> {
	if (await hasOwed(ctx.sql, peer.id)) return owe(ctx, peer.id, req);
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
 * Says something to a peer that is worth nothing later: sent once, now, and neither queued nor
 * waited for. What is news only while it is fresh goes this way, so that an instance that was
 * away does not come back to a backlog of it.
 */
export function mention(ctx: Peering, peer: PeerRow, req: PeerRequest): void {
	void ctx.link.send(peer.id, "link", req, peer, FIRST_TRY_MS).catch(err => {
		if (err instanceof LinkFailure && err.code === "unreachable") return;
		console.warn(`${peer.name} did not take ${req.op}:`, err instanceof Error ? err.message : err);
	});
}

/** Starts delivering what is owed to a peer, unless that is under way. */
export function deliverOwed(ctx: Peering, peer: string): void {
	if (delivering.has(peer)) return;
	delivering.add(peer);
	clearTimeout(retries.get(peer));
	retries.delete(peer);
	deliver(ctx, peer)
		.catch(err => console.error(`delivery to ${peer.slice(0, 12)}… failed:`, err))
		.finally(() => delivering.delete(peer));
}

/** In order, one at a time; stops at the first that does not get through and tries again later. */
async function deliver(ctx: Peering, peerId: string): Promise<void> {
	const { sql, link } = ctx;
	for (;;) {
		const peer = await peers.peerById(sql, peerId);
		if (!peer || peer.status === "removed") return;
		const rows: OwedRow[] = await sql`
			select seq, req, attempts, alpn from peer_outbox where peer = ${peerId} and refused_at is null order by seq limit 1`;
		const [next] = rows;
		if (!next) return;
		// Everything but the answer to a declined request needs the link; that one goes the way it came.
		if (next.alpn === "link" && peer.status !== "accepted") return;
		try {
			await link.send(peerId, next.alpn, next.req, peer);
			await sql`delete from peer_outbox where seq = ${next.seq}`;
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			// The peer's knowd being away or failing (`internal`) and its endpoint turning us away for a
			// while are worth another try; any other answer of the peer would be the same next time.
			const again =
				err instanceof PeerRefusal
					? err.code === "internal"
					: !(err instanceof LinkFailure) || err.code !== "not_accepted" || next.attempts + 1 < TURNED_AWAY_TRIES;
			// An instance that is not linked owes this instance nothing and may never come back.
			if (again && next.alpn === "pair" && next.attempts + 1 >= PAIR_TRIES) {
				console.warn(`${peer.name} could not be told that its request was declined after ${PAIR_TRIES} tries: ${why}`);
				await sql`update peer_outbox set refused_at = now(), last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
				continue;
			}
			if (!again) {
				// Kept so that what was not delivered can be seen.
				console.warn(`${peer.name} refused a queued ${next.req.op}: ${why}`);
				await sql`update peer_outbox set refused_at = now(), last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
				continue;
			}
			await sql`update peer_outbox set last_error = ${why}, attempts = attempts + 1 where seq = ${next.seq}`;
			const wait = Math.min(RETRY_MIN_MS * 2 ** next.attempts, RETRY_MAX_MS);
			retries.set(
				peerId,
				setTimeout(() => deliverOwed(ctx, peerId), wait),
			);
			return;
		}
	}
}

/** Starts delivery to every peer something is owed; called when an endpoint attaches. */
export async function deliverAllOwed(ctx: Peering): Promise<void> {
	const rows: { peer: string }[] = await ctx.sql`select distinct peer from peer_outbox where refused_at is null`;
	for (const row of rows) deliverOwed(ctx, row.peer);
}
