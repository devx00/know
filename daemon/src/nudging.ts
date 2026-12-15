/**
 * Replication, the source's word to its subscribers: there is something after your cursor. It
 * carries the position and no content, and goes only to a subscription whose principal may read
 * what moved and that asks for its scopes: the served record `peer.feed` keeps (`peer_feeds`) is
 * what says who wants what, and nothing here widens it. The receiving half is in replication.ts.
 *
 * Every change that moves an entry's feed position nudges: a revision or a retirement written here
 * or carried from a peer, an accepted proposal, a scope change, an access grant that widens an
 * entry's scope, and a rename, which rewrites every scope naming the old handle. A grant to a whole
 * scope moves no position, so it reaches no cursor already past those entries; that is what
 * `replica.replay` is for.
 *
 * Its own module rather than a part of replication.ts so that the writers in federation.ts can
 * call it without importing the receiver, which imports them.
 */
import type { SQL } from "bun";
import { NOTE_TYPE } from "../../protocol/index.ts";
import { linkedPeer, type Peering, tell } from "./crossing.ts";
import * as peers from "./peers.ts";
import { knowd } from "./tasks.ts";

/** How long changes are gathered before the subscribers are told. */
export const NUDGE_WAIT_MS = 2_000;

/**
 * The least time between the end of one pass and the start of the next that a nudge asks for.
 *
 * Taken from the source rather than chosen: a source gathers its changes for {@link NUDGE_WAIT_MS}
 * before it tells its subscribers, so an honest one never has a reason to ask for passes closer
 * together than that, and one nudging faster gets no more passes for it. A person's run, an attach,
 * a resume and a replay are not spaced: those are asked for here, not announced from there.
 */
export const PASS_SPACING_MS = NUDGE_WAIT_MS;

/** The entries that moved since the subscribers were last told, and the one timer that tells them. */
const moved = new Set<string>();
let telling: Timer | undefined;

/**
 * Notes that this entry's feed position moved. Coalesced per subscription, not per entry: a batch
 * of writes is one thing for a receiver to come and get, so however many entries move in one wait,
 * each subscription that wants any of them is told once.
 */
export function nudge(ctx: Peering, entry: { id: string }): void {
	moved.add(entry.id);
	if (telling !== undefined) return;
	telling = setTimeout(() => {
		telling = undefined;
		const ids = [...moved];
		moved.clear();
		void sendNudges(ctx, ids).catch(err => console.error("nudging subscribers failed:", err));
	}, NUDGE_WAIT_MS);
}

/** Every entry whose scope names `selector`, after a rename rewrote each of them to it: each is a feed position of its own. */
export async function nudgeNaming(ctx: Peering, selector: string): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`select id from entries where ${selector}::text = any (scope)`;
	for (const row of rows) nudge(ctx, row);
}

/** One subscription to tell, and the furthest position among the changes it wants. */
export interface Owed {
	peer: string;
	subscription: string;
	position: string;
}

/**
 * The subscriptions that want any of these entries, one row each, with the furthest position among
 * them. What the feed would not serve is nothing to come and get, so a copy and a note tell nobody.
 *
 * Exported so that the read filter and the coalescing can be checked against a database, without
 * timers in between.
 */
export async function subscribersOf(sql: SQL, ids: readonly string[]): Promise<Owed[]> {
	const rows: Owed[] = await sql`
		select distinct on (f.peer, f.subscription) f.peer, f.subscription,
			greatest(coalesce(en.scope_seq, 0), r.seq)::text as position
		from peer_feeds f
			join entries en on en.id = any(${sql.array([...ids], "TEXT")}::text[]::uuid[])
			join entry_revisions r on r.entry_id = en.id and r.current
		where know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, f.principal_id)
			and (f.scopes is null or en.scope && f.scopes)
			and not exists (select 1 from entry_origins o where o.entry_id = en.id)
			and en.type_name <> ${NOTE_TYPE}
		order by f.peer, f.subscription, greatest(coalesce(en.scope_seq, 0), r.seq) desc`;
	return rows;
}

async function sendNudges(ctx: Peering, ids: readonly string[]): Promise<void> {
	const { sql } = ctx;
	const owed = await subscribersOf(sql, ids);
	if (owed.length === 0) return;
	const voice = await knowd(sql);
	const me = await peers.requireInstance(sql);
	const principals = await peers.describePrincipals(sql, me.id, [voice.principal.id], true);
	for (const row of owed) {
		const peer = await linkedPeer(sql, row.peer).catch(() => null);
		if (peer === null) continue;
		// One owed nudge per subscription: a receiver that is away is owed the fact that there is
		// something after its cursor once, not once for every change made while it was away. The
		// newer nudge takes the place of the older, which says less.
		await sql`
			delete from peer_outbox
			where peer = ${peer.id} and req->>'op' = 'peer.nudge' and req->>'subscription' = ${row.subscription}`;
		// Through the outbox: a receiver that is not reachable now is nudged when it comes back, and
		// a nudge that never arrives costs nothing, since the next pass catches up from the cursor.
		await tell(ctx, peer, { op: "peer.nudge", subscription: row.subscription, after: Number(row.position), as: voice.principal.id, principals });
	}
}
