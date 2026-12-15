/**
 * Replication, the receiving half: subscriptions that pull a slice of a linked instance into this
 * one, the loop that asks their feeds, and the nudge that makes the common case immediate.
 * `docs/replication.md` is the design; what is built here is its build task 2.
 *
 * Three things in it are easy to get wrong and are therefore written out rather than implied:
 *
 * - **The scope of a copy is passed on every write.** `importEntry` gives a person's import the
 *   scope `["*"]` when none is named, which for a replicated restricted entry would turn one
 *   sensitive on the source into one every agent here can read. A subscription whose `scope_from`
 *   is `source` keeps the source's selectors verbatim; one whose `scope_from` is `local` gives its
 *   copies its `local_scope`, which may never be `*`, whatever the peer's tier is now.
 * - **The source's author is provenance, never `created_by`.** `know_admits` and
 *   `know_can_read_entry` take the author, so writing a remote principal there would hand it the
 *   creator's rights over the copy; it could not work at two hops either, since an instance may
 *   vouch only for its own principals.
 * - **A per-item failure never stalls the cursor.** An entry whose reference cannot be brought, or
 *   whose type has a different schema here, is recorded in `replica_skipped` and the pass moves on.
 */
import type { SQL } from "bun";
import type { Entry, EntryResult, PeerRequest, PeerResults, Replica, Request, Results, TypeDef } from "../../protocol/index.ts";
import { NOTE_TYPE, Speaks } from "../../protocol/index.ts";
import type { Caller } from "./caller.ts";
import { learn, linkedPeer, type Peering, vouchedIn } from "./crossing.ts";
import { ENTRY_LOCK } from "./db.ts";
import { nudgeEmbedding } from "./embed.ts";
import { LinkFailure, PeerRefusal } from "./link.ts";
import * as federation from "./federation.ts";
import * as peers from "./peers.ts";
import type { PeerRow } from "./peers.ts";
import { sendDirect } from "./channels.ts";
import { PASS_SPACING_MS } from "./nudging.ts";
import { recordWithin } from "./recording.ts";
import { normalizeScope } from "./scopes.ts";
import * as store from "./store.ts";
import { KnowError } from "./store.ts";
import { knowd } from "./tasks.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

/** Entries asked for in one request; the source caps it at 200. */
const PAGE = 50;
/** Pages one pass will walk before leaving the rest to the next: a catch-up is bounded, not endless. */
const PAGES_PER_PASS = 20;
/**
 * Refusal codes that are the source's answer rather than a hiccup: asking again changes nothing
 * until a person on that side does something, so the subscription stops and says so.
 *
 * These are the codes the daemon's own refusals carry (`PeerError` in federation.ts, peering.ts,
 * access.ts), not a guess at what a refusal might be called: a revoked grant answers
 * `not_granted`, one that ran out `expired`, an unlinked instance `not_accepted`, a blocked one
 * `blocked`, a contact that was never accepted `contact_pending`. A {@link LinkFailure} is not in
 * this list: a dropped socket is no answer about the subscription, and the one link-level close
 * that *is* one — the other endpoint saying this instance is not among its peers — is weighed
 * where it arrives, in {@link pass}.
 */
const FINAL: readonly string[] = ["refused", "unauthorized", "unsupported", "forbidden", "not_granted", "expired", "not_accepted", "blocked", "contact_pending"];

/** The backoff after a failed pass, doubling to the cap. */
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
/** What `know replicas` shows of what a subscription could not bring. */
const SKIPPED_SHOWN = 20;
/**
 * How deep a chain of references a pass follows, and how many targets it fetches in all.
 *
 * Both are bounds against the source, not against the data: a source that answers every
 * `entry.get` with an entry referencing another one could otherwise keep a receiver fetching for
 * ever. An honest chain is a handful deep; past that the item is skipped and listed, and a person
 * widens the subscription instead.
 */
const REFERENCE_DEPTH = 4;
const FETCHES_PER_PASS = 200;

/** Row shape of the lookups below; `bigint` comes back as text. */
interface ReplicaRow {
	id: string;
	peer: string;
	peer_name: string;
	tier: Replica["peer"]["tier"];
	scopes: string[] | null;
	types: string[] | null;
	mode: "mirror";
	local_scope: string[];
	/**
	 * Where its copies' scopes come from: `source` keeps the scopes the entries have there, which is
	 * right only while the peer is one of the owner's own instances; `local` is `local_scope`.
	 */
	scope_from: "source" | "local";
	cursor: string;
	/**
	 * Raised by every stop, resume and replay, and by a change of `scopes`. A pass claims the one it
	 * read its row under, so that what it walks — the cursor above all — is that generation's.
	 */
	generation: string;
	on_revoke: Replica["on_revoke"];
	state: Replica["state"];
	every_seconds: number;
	runs: number;
	stopped_reason: string | null;
	stopped_at: Date | null;
	last_at: Date | null;
	last_error: string | null;
	created_by: Replica["created_by"];
	created_at: Date;
	entries: string;
	snapshots: string;
}

const SELECT = (sql: SQL) => sql`
	select r.id, r.peer, pe.name as peer_name, pe.tier, r.scopes, r.types, r.mode, r.local_scope, r.scope_from,
		r.cursor::text as cursor, r.generation::text as generation, r.on_revoke, r.state, r.every_seconds, r.runs, r.stopped_reason, r.stopped_at, r.last_at, r.last_error,
		know_principal(p) as created_by, r.created_at,
		(select count(*) from replica_holdings h where h.replica = r.id)::text as entries,
		(select count(*) from replica_holdings h where h.replica = r.id and h.snapshot)::text as snapshots
	from replicas r join peers pe on pe.id = r.peer join principals p on p.id = r.created_by`;

async function skippedOf(sql: SQL, id: string): Promise<Replica["skipped"]> {
	const rows: { entry_id: string; title: string | null; reason: string; at: Date }[] = await sql`
		select entry_id, title, reason, at from replica_skipped where replica = ${id}::uuid order by at desc limit ${SKIPPED_SHOWN}`;
	return rows.map(row => ({ entry: row.entry_id, title: row.title, reason: row.reason, at: row.at.toISOString() }));
}

async function toReplica(ctx: Peering, row: ReplicaRow): Promise<Replica> {
	return {
		id: row.id,
		peer: { id: row.peer, name: row.peer_name, tier: row.tier },
		scopes: row.scopes,
		types: row.types,
		mode: row.mode,
		local_scope: row.local_scope,
		cursor: Number(row.cursor),
		on_revoke: row.on_revoke,
		state: row.state,
		every_seconds: row.every_seconds,
		runs: row.runs,
		stopped_reason: row.stopped_reason,
		stopped_at: row.stopped_at?.toISOString() ?? null,
		last_at: row.last_at?.toISOString() ?? null,
		last_error: row.last_error,
		waiting: waitingFor(ctx, row),
		entries: Number(row.entries),
		snapshots: Number(row.snapshots),
		skipped: await skippedOf(ctx.sql, row.id),
		created_by: row.created_by,
		created_at: row.created_at.toISOString(),
	};
}

/** A subscription writes entries on its owner's behalf, which is a person's to arrange. */
function requirePerson(caller: Caller, doing: string): void {
	if (caller.principal.kind !== "user") {
		throw new KnowError(
			`${doing} is a person's: a subscription writes entries here on its owner's behalf, under their read filter on the other instance. Ask the person who runs this instance`,
		);
	}
}

async function oneReplica(sql: SQL, id: string): Promise<ReplicaRow> {
	const rows: ReplicaRow[] = await sql`${SELECT(sql)} where r.id = ${id}::uuid`;
	const row = rows[0];
	if (!row) throw new KnowError(`no subscription ${id} here; replica.list shows the ones there are`);
	return row;
}

export async function createReplica(ctx: Peering, caller: Caller, req: Req<"replica.create">): Promise<Replica> {
	const { sql } = ctx;
	requirePerson(caller, "creating a subscription");
	const peer = await linkedPeer(sql, req.peer);
	const lacks = peers.lacking(peer, "peer.feed");
	if (lacks !== null) {
		throw new KnowError(
			`${peer.name} does not do \`${lacks}\`: it runs a build from before replication, or it has not told this instance what it speaks since it was updated, which the two do each time they connect. Nothing was created; create it once that instance does replication`,
		);
	}
	// Tier decides what a selector is worth. `mine` is the same person's namespaces on both
	// machines, so the source's selectors are kept; `peer` is another party's, which mean nothing
	// here, so the copies need a scope of this instance and `*` is not one.
	if (peer.tier === "mine") {
		if (req.local_scope !== undefined) {
			throw new KnowError(
				`${peer.name} is one of your own instances, where a scope means the same as here, so its copies keep the scopes the entries have there: leave \`local_scope\` out. Change one afterwards with entry.scope if a copy names a project this instance does not have`,
			);
		}
	} else {
		if (req.local_scope === undefined || req.local_scope.length === 0) {
			throw new KnowError(
				`\`local_scope\` is required for ${peer.name}, which is another party's instance: its scope selectors name its own agents and mean nothing here, so the copies need a scope of this instance, e.g. ["api/*"] or your own handle`,
			);
		}
		if (req.local_scope.includes("*")) {
			throw new KnowError(
				`\`local_scope\` may not be \`*\` for ${peer.name}: that would make every copy readable by every agent here, whatever it was scoped as there. Name the scopes of this instance that should hold them`,
			);
		}
		if (req.scopes === undefined) {
			throw new KnowError(
				`\`scopes\` is required for ${peer.name}: a subscription to another party's instance asks for named scopes, not for everything you may read there. Name what to pull`,
			);
		}
	}
	const local = req.local_scope === undefined ? [] : await normalizeScope(sql, req.local_scope);
	// Two statements rather than one with a data-modifying CTE: what such a CTE inserts is not
	// visible to the select beside it, which is a silent empty answer rather than an error.
	const made: { id: string }[] = await sql`
		insert into replicas (peer, scopes, types, local_scope, scope_from, every_seconds, on_revoke, created_by)
		values (${peer.id}, ${req.scopes === undefined ? null : sql.array(req.scopes, "TEXT")}::text[],
			${req.types === undefined ? null : sql.array(req.types, "TEXT")}::text[],
			${sql.array(local, "TEXT")}::text[], ${peer.tier === "mine" ? "source" : "local"}, ${req.every_seconds ?? 900}, ${req.on_revoke}, ${caller.principal.id}::uuid)
		returning id`;
	const fresh = made[0];
	if (!fresh) throw new Error("creating a subscription returned no row");
	const rows: ReplicaRow[] = [await oneReplica(sql, fresh.id)];
	const row = rows[0];
	if (!row) throw new Error("creating a subscription returned no row");
	// The first pass runs now rather than at the first interval: a subscription that brings nothing
	// for fifteen minutes looks broken, and this is the moment its owner is watching.
	void start(ctx, row.id);
	return toReplica(ctx, row);
}

export async function listReplicas(ctx: Peering, caller: Caller): Promise<Replica[]> {
	requirePerson(caller, "listing the subscriptions");
	const rows: ReplicaRow[] = await ctx.sql`${SELECT(ctx.sql)} order by r.created_at desc`;
	return Promise.all(rows.map(row => toReplica(ctx, row)));
}

export async function setReplica(ctx: Peering, caller: Caller, req: Req<"replica.set">): Promise<Replica> {
	const { sql } = ctx;
	requirePerson(caller, "changing a subscription");
	const before = await oneReplica(sql, req.id);
	// A subscription already on `local` keeps naming its own scope even after its peer was certified
	// as one's own: its copies take `local_scope`, not the tier, so the scope stays its to change.
	if (req.local_scope !== undefined && before.tier === "mine" && before.scope_from === "source") {
		throw new KnowError(`${before.peer_name} is one of your own instances: its copies keep the scopes the entries have there, so there is no \`local_scope\` to set`);
	}
	if (req.local_scope !== undefined && req.local_scope.includes("*")) {
		throw new KnowError(`\`local_scope\` may not be \`*\`: that would make every copy readable by every agent here, whatever it was scoped as on ${before.peer_name}`);
	}
	// Empty would leave the copies with no scope of this instance at all, which is what `source`
	// means; a `local_scope` is set only for copies that take it, whatever the peer's tier.
	if (req.local_scope !== undefined && req.local_scope.length === 0) {
		throw new KnowError(`\`local_scope\` may not be empty for ${before.peer_name}: name the scopes of this instance that should hold its copies`);
	}
	if (req.scopes !== undefined && before.tier !== "mine" && req.scopes.length === 0) {
		throw new KnowError(`a subscription to ${before.peer_name} asks for named scopes: naming none would ask for everything you may read there`);
	}
	const local = req.local_scope === undefined ? null : await normalizeScope(sql, req.local_scope);
	await sql`
		update replicas set
			scopes = coalesce(${req.scopes === undefined ? null : sql.array(req.scopes, "TEXT")}::text[], scopes),
			types = case when ${req.types === undefined} then types else ${req.types === undefined || req.types === null ? null : sql.array(req.types, "TEXT")}::text[] end,
			local_scope = coalesce(${local === null ? null : sql.array(local, "TEXT")}::text[], local_scope),
			scope_from = case when ${local === null} then scope_from else 'local' end,
			every_seconds = coalesce(${req.every_seconds ?? null}::int, every_seconds),
			on_revoke = coalesce(${req.on_revoke ?? null}::text, on_revoke)
		where id = ${req.id}::uuid`;
	// Scopes that changed make the cursor's past wrong: what was outside them was never served, so
	// a widened subscription starts again from the beginning to bring what it skipped. A new
	// generation with it, as a replay raises one: a pass walking now would otherwise move the cursor
	// back up to where it had got, and what the widening was for would never be asked for.
	if (req.scopes !== undefined) {
		await underLock(req.id, async () => {
			await sql`
				update replicas set cursor = 0, generation = generation + 1, state = case when state = 'running' then 'idle' else state end
				where id = ${req.id}::uuid`;
		});
	}
	if (req.stopped === true) await stop(ctx, req.id, `${caller.principal.handle} stopped it`);
	if (req.stopped === false) await resume(ctx, req.id);
	if (req.run === true || req.scopes !== undefined) void start(ctx, req.id);
	return toReplica(ctx, await oneReplica(sql, req.id));
}

export async function removeReplica(ctx: Peering, caller: Caller, req: Req<"replica.remove">): Promise<Results["replica.remove"]> {
	const { sql } = ctx;
	requirePerson(caller, "removing a subscription");
	await oneReplica(sql, req.id);
	// The copies stay as they are, their holdings going with the subscription: what was copied is
	// knowledge this instance holds, and removing a subscription is not a stop. What does change
	// is who holds each of them: a copy that was live only because this subscription was keeping
	// it in step, while another holder had stopped with a promise over it, is now that promise's.
	const held = await sql.begin(async tx => {
		const mine: { entry_id: string }[] = await tx`select entry_id from replica_holdings where replica = ${req.id}::uuid`;
		await markHeld(tx, req.id);
		await tx`delete from replicas where id = ${req.id}::uuid`;
		return mine.map(one => one.entry_id);
	});
	forget(req.id);
	await settle(ctx, held);
	return {};
}

/**
 * Starts a subscription's feed again from the beginning, and asks for a pass: what was skipped,
 * refused or never served comes again. An entry that a grant to a whole scope made readable at the
 * source moves no feed position there, so it sits behind the cursor until this. What is here
 * already and unchanged is written as unchanged: nothing is copied twice.
 *
 * Any subscription may be replayed, one that names no scopes included. A stopped one stays stopped
 * and starts from the beginning when it is resumed.
 */
export async function replayReplica(ctx: Peering, caller: Caller, req: Req<"replica.replay">): Promise<Replica> {
	const { sql } = ctx;
	requirePerson(caller, "replaying a subscription");
	await oneReplica(sql, req.id);
	// A new generation as well as the cursor, under the lock the writes of a pass take: a pass
	// walking now would otherwise move the cursor back up to where it had got, and the replay would
	// be lost. That pass ends at its next write; one that read its row before this and has not
	// claimed it yet finds its claim refused; and the one asked for below starts from nothing.
	await underLock(req.id, async () => {
		await sql`
			update replicas set cursor = 0, generation = generation + 1, state = case when state = 'running' then 'idle' else state end
			where id = ${req.id}::uuid`;
	});
	void start(ctx, req.id);
	return toReplica(ctx, await oneReplica(sql, req.id));
}

// ─── Stopping ───────────────────────────────────────────────────────────────────────────────

/**
 * One write of one subscription at a time, with the stop queued among them.
 *
 * Reading the state and then writing is not a fence: between the two a pass fetches what the
 * entry points at, over the network, and no condition on the subscription's row reaches an entry
 * write. So the writes of a copy are taken under this lock, which the stop takes before it
 * changes the state and lists the copies: the stop therefore either runs before the copy is
 * written and sees it in its list, or after the pass has noticed that it is no longer the
 * subscription's current generation and written nothing.
 *
 * In the process rather than in the database, because knowd is one process and the thing being
 * serialised is its own work. Whatever a holder ends in, the next in the queue goes on.
 */
const locks = new Map<string, Promise<unknown>>();

async function underLock<T>(id: string, doing: () => Promise<T>): Promise<T> {
	const ahead = locks.get(id) ?? Promise.resolve();
	const mine = ahead.then(doing, doing);
	locks.set(
		id,
		mine.then(
			() => undefined,
			() => undefined,
		),
	);
	return mine;
}

/**
 * What a copy is, when the set of subscriptions holding it changes.
 *
 * Two subscriptions can cover the same entry, so a copy has a *set* of holders
 * (`replica_holdings`), each of them running or stopped, and each leaving the set altogether when
 * its subscription is removed. The rule over that set is one sentence:
 *
 * **A copy is live while any subscription holding it is running. It is put away when the last
 * running one leaves — by stopping, or by being removed — under the strongest promise among the
 * holders that are stopped (`hide` over `retire` over `keep`), because each of them promised that
 * of the copies it brought. Only a running holder brings it back, whichever holder's stop had put
 * it away.**
 *
 * The promise travels with the copy's holders and not with whichever subscription acted last: a
 * `hide` subscription said that its copies end up readable by its owner alone, and another
 * subscription stopping after it — having kept this copy in step until now — is no reason to
 * break that. "Whichever stopped last" would also mean that the same two stops in the other order
 * left the copy in a different state, which is not something a reader could reason about.
 *
 * | What happens | The other holders | The copy |
 * | --- | --- | --- |
 * | one stops | one of them is running | live and unmarked |
 * | one stops | all of them stopped, or it held it alone | put away under the strongest promise among them, and marked |
 * | a `keep` one stops last | one of them stopped with `hide` | hidden: the stronger promise decides, not the later stop |
 * | one resumes | its own stop put the copy away | brought back, that record undone |
 * | one resumes | another holder's stop put it away | brought back all the same |
 * | one resumes | the copy is live | nothing to undo |
 * | a running one is removed | one of them stopped with a promise | put away now: that promise was waiting on this one |
 * | a running one is removed | one of them is running | live |
 * | a stopped one is removed | any | as it is: only a running holder brings a copy back |
 * | any is removed | nothing holds it any more | as it is: what was copied is this instance's |
 * | it is withdrawn by the source of one | another of them is running | live: that one keeps it in step, and its own feed withdraws it if it leaves that slice too |
 * | it is withdrawn by the source of one | none of them is running | retired, then put away under the strongest promise among the stopped ones |
 * | the holdings of a copy older than the table are rebuilt | every subscription whose slice covers it | stopping the one that wrote it last leaves it live |
 *
 * Each row is a check in `daemon/test/suites/replication.mjs`, most of them under "the holders of
 * a copy": three rounds of review found three of them separately, each having been handled where
 * it was noticed rather than here.
 */
const PROMISE: Record<Replica["on_revoke"], number> = { hide: 2, retire: 1, keep: 0 };

/** One subscription holding one copy, with what its owner is called and what it promised. */
interface Holder {
	replica: string;
	state: Replica["state"];
	on_revoke: Replica["on_revoke"];
	stopped_reason: string | null;
	stopped_at: Date | null;
	owner_id: string;
	owner: string;
	peer_name: string;
}

/**
 * What a put-away did to one copy, kept against the copy and not against a holding: a copy is
 * either put away or not, two subscriptions stopping one after the other put it away once between
 * them, and a holding that is removed must not take with it the record of what is still in force.
 */
interface Mark {
	stopped_scope: string[] | null;
	stopped_under: string[] | null;
	stopped_revision: number | null;
}

async function holdersOf(sql: SQL, id: string): Promise<Holder[]> {
	const holders: Holder[] = await sql`
		select h.replica, r.state, r.on_revoke, r.stopped_reason, r.stopped_at,
			r.created_by as owner_id, p.handle as owner, pe.name as peer_name
		from replica_holdings h
			join replicas r on r.id = h.replica
			join peers pe on pe.id = r.peer
			join principals p on p.id = r.created_by
		where h.entry_id = ${id}::uuid`;
	return holders;
}

/**
 * The stopped holder whose promise decides what becomes of the copy, of holders that have all
 * stopped: while one of them is running no promise decides anything, and `settleOne` brings the
 * copy back instead of asking. None when nothing holds it at all.
 *
 * Ties are broken by the later stop and then by the subscription's id — not because either is
 * meaningful, but because two holders promising the same thing must not leave the owner's handle
 * on the copy and the reason shown to its readers to a query plan.
 */
function deciding(holders: readonly Holder[]): Holder | undefined {
	const strongest = [...holders].sort(
		(one, other) =>
			PROMISE[other.on_revoke] - PROMISE[one.on_revoke] ||
			(other.stopped_at?.getTime() ?? 0) - (one.stopped_at?.getTime() ?? 0) ||
			(one.replica < other.replica ? -1 : one.replica > other.replica ? 1 : 0),
	);
	return strongest[0];
}

/**
 * Marks every copy a subscription holds as one whose holders have changed, in the transaction
 * that changes them: a daemon that goes down between the change and its effect finds the marks
 * when it starts again, and {@link settleHeld} carries them out.
 *
 * Each mark also moves `marked` on, which is what lets {@link settleOne} clear only the marks it
 * has dealt with; why that cannot lose one is said there.
 */
async function markHeld(tx: SQL, replica: string): Promise<void> {
	await tx`
		update entry_origins set unsettled = true, marked = marked + 1
		where entry_id in (select entry_id from replica_holdings where replica = ${replica}::uuid)`;
}

/** Brings each of these copies into line with the subscriptions holding it. Answers how many could not be. */
async function settle(ctx: Peering, ids: readonly string[]): Promise<number> {
	let failed = 0;
	for (const id of ids) {
		try {
			await settleOne(ctx, id);
		} catch (err: unknown) {
			// The mark stays, so this copy is taken up again by the next reconciling rather than left
			// half-dealt-with; the rest of them are not held up by it.
			failed++;
			console.error(`copy ${id} could not be brought into line with the subscriptions holding it:`, err instanceof Error ? err.message : err);
		}
	}
	return failed;
}

/**
 * Every copy whose holders changed and whose state has not caught up: what a stop, a resume or a
 * removal marked and a daemon going down interrupted.
 *
 * Called at startup, and not only when the link endpoint attaches, because putting the copies away
 * is what a stop is *for* and asks nothing of the instance they came from: a `hide` subscription
 * that stopped while the machine was shutting down would otherwise leave its copies readable by
 * every agent here until a peer happened to come back.
 */
export async function settleHeld(ctx: Peering): Promise<void> {
	const rows: { entry_id: string }[] = await ctx.sql`select entry_id from entry_origins where unsettled`;
	const failed = await settle(
		ctx,
		rows.map(one => one.entry_id),
	);
	// Thrown after every copy was tried, so that one copy that cannot be settled holds up no other;
	// a reconciling that leaves a mark behind has not reconciled.
	if (failed > 0) throw new Error(`${failed} of ${rows.length} marked copies could not be brought into line; their marks stay`);
}

/** What a settling leaves for after it commits: a revision to tell readers of, and whether one wants embedding. */
interface Settled {
	entry: Entry | null;
	embed: boolean;
}

const NOTHING: Settled = { entry: null, embed: false };

/**
 * Brings one copy into line with its holders, in one transaction that takes ENTRY_LOCK before it
 * reads anything.
 *
 * Every writer of a revision takes that lock, and so does every settling: two settlings of one
 * copy — a stop's and the resume's after it, or those of two subscriptions holding it that stop at
 * once — therefore run one after the other, each acting on holders that are still so when it
 * acts. Read before the lock, a stop's put-away waited for it holding the holders it had read
 * before a resume, and hid a copy the resume had just brought back. Everything inside runs on
 * this transaction: a statement on the pool would wait for a connection while this one holds the
 * lock, and with a pool of one would wait for ever.
 *
 * The mark is cleared only if no mark was set since it was read. Its writers — a stop, a resume, a
 * removal — do not take the lock, so that a stop commits its state without waiting behind every
 * write here, and a mark can land while this runs. One committed before `marked` is read below is
 * also committed before the holders are read, and is dealt with here. One committed after it has
 * moved `marked` on, so the clear matches nothing and the mark stays for that stop's own settling,
 * or for the next startup. One still being written when the clear runs holds the row: the clear
 * waits for it and then weighs its condition against the row as that left it, which again does
 * not match. None of the three loses a mark.
 */
async function settleOne(ctx: Peering, id: string): Promise<void> {
	const { sql, hub } = ctx;
	const settled = await sql.begin(async (tx): Promise<Settled> => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		const marks: (Mark & { marked: string })[] = await tx`
			select stopped_scope, stopped_under, stopped_revision, marked::text as marked from entry_origins where entry_id = ${id}::uuid`;
		const mark = marks[0];
		// No origin row is no copy: the entry is this instance's own, and nothing here is about it.
		if (mark === undefined) return NOTHING;
		const holders = await holdersOf(tx, id);
		// A running holder outranks every stopped one's promise, so it is asked about first.
		const running = holders.find(one => one.state !== "stopped");
		const decides = running === undefined ? deciding(holders) : undefined;
		const done = running !== undefined ? await bringBack(tx, running, id, mark) : decides !== undefined ? await putAway(tx, decides, id, mark) : NOTHING;
		await tx`update entry_origins set unsettled = false where entry_id = ${id}::uuid and marked = ${mark.marked}::bigint`;
		return done;
	});
	if (settled.entry !== null) hub.publish({ kind: "entry", entry: settled.entry });
	if (settled.embed) nudgeEmbedding();
}

/** The caller a subscription writes as: its owner, or knowd when that principal is gone. */
async function holderCaller(tx: SQL, holder: Holder): Promise<Caller> {
	const [owner] = await peers.principalsById(tx, [holder.owner_id]);
	return owner === undefined ? knowd(tx) : replicaCaller(tx, holder.replica, owner);
}

/**
 * A subscription's own session, made if it is not there yet.
 *
 * Every revision names the session that wrote it (`entry_revisions.session_id`), so a subscription
 * needs a real one rather than a label, and one per subscription is what makes a copy's history
 * say which subscription brought it. A pass makes it before it writes; settling has to as well,
 * because a subscription can hold copies it never wrote: 046 gave every subscription that had not
 * stopped the copies of its slice, one that had never walked and so had no session included, and
 * putting such a copy away or bringing it back is a revision in that session's name.
 */
async function replicaCaller(sql: SQL, replica: string, owner: Caller["principal"]): Promise<Caller> {
	const session = `replica-${replica}`;
	await sql`
		insert into sessions (id, principal_id) values (${session}, ${owner.id}::uuid)
		on conflict (id) do update set principal_id = excluded.principal_id, last_seen = now()`;
	return { session, principal: owner };
}

/**
 * A subscription stops: the link ended, its grant was revoked, the certificate that made the peer
 * one of the owner's own went, the peer no longer serves a feed, or a person said so.
 *
 * The cursor is kept, which is the whole point of stopping rather than removing: a grant given
 * back resumes where it left off instead of copying the slice again. What becomes of the copies is
 * the rule above {@link PROMISE}'s, and the owner is told once — a link ending can take hundreds
 * of copies with it, and that is one thing to say, not hundreds.
 */
export async function stop(ctx: Peering, id: string, reason: string): Promise<void> {
	const { sql } = ctx;
	const row = await oneReplica(sql, id).catch(() => null);
	if (row === null || row.state === "stopped") return;
	cancel(id);
	const why = reason.slice(0, 500);
	// The running flag is not dropped here. A pass that is already walking ends itself on the
	// generation this stop raises; forgetting it would let the pass after a resume run beside it.
	const held = await underLock(id, async () => {
		// Under the lock the writes of a pass are taken under, so a copy is either written before
		// this and listed below, or not written at all. In one statement with the generation,
		// which is what tells a pass from before this stop from the one after the resume.
		//
		// The copies are marked in the same transaction as the state: a daemon that goes down
		// before they have been dealt with finds the marks when it starts again and carries them
		// out. Stopping one that is already stopped does nothing twice (the owner is told once,
		// the copies are put away once).
		return sql.begin(async tx => {
			const fenced: { id: string }[] = await tx`
				update replicas set state = 'stopped', generation = generation + 1, stopped_reason = ${why}, stopped_at = now()
				where id = ${id}::uuid and state <> 'stopped'
				returning id`;
			if (fenced.length === 0) return null;
			const mine: { entry_id: string }[] = await tx`select entry_id from replica_holdings where replica = ${id}::uuid`;
			await markHeld(tx, id);
			return mine.map(one => one.entry_id);
		});
	});
	if (held === null) return;
	await settle(ctx, held);
	await tellOwner(ctx, row, reason, held.length);
}

/**
 * Undoes what a put-away did to this copy, and nothing else: the scope goes back to what the copy
 * had before it was hidden, and a retirement the put-away wrote is undone by a revision of its
 * own. The content is already here; nothing is asked of the source and no cursor moves, so the
 * subscription carries on from where it left off.
 *
 * What the owner did meanwhile stands. That is what the record makes possible: the scope goes back
 * only while the copy still carries exactly what the put-away wrote over it, and the retirement
 * only while the copy is still at the revision it wrote. Anything else is a person having acted on
 * the entry since, and what a person did to an entry is not a subscription's to undo.
 *
 * Each step is conditioned on what it finds rather than on what was done, so an interrupted
 * bringing-back finishes when it runs again: the mark on the copy outlives the daemon. Runs in
 * {@link settleOne}'s transaction, under the lock it took.
 */
async function bringBack(tx: SQL, running: Holder, id: string, mark: Mark): Promise<Settled> {
	if (mark.stopped_scope === null && mark.stopped_under === null && mark.stopped_revision === null) {
		// Nothing was done to it; only the word to its readers that nothing is coming has to go.
		await tx`update entry_origins set stopped_reason = null where entry_id = ${id}::uuid and stopped_reason is not null`;
		return NOTHING;
	}
	const caller = await holderCaller(tx, running);
	// The scope first, so that what is written onto the copy below is written onto a copy its
	// owner can read again.
	if (mark.stopped_under !== null && mark.stopped_scope !== null) {
		const scoped: { scope: string[] }[] = await tx`select scope from entries where id = ${id}::uuid`;
		const now = scoped[0]?.scope;
		// Only while the copy carries exactly what the put-away wrote over it: a copy the owner
		// re-scoped since carries the owner's word, and that is not a subscription's to undo.
		const under = [...mark.stopped_under].sort().join("\u0000");
		if (now !== undefined && [...now].sort().join("\u0000") === under) await store.setScopeWithin(tx, id, mark.stopped_scope);
	}
	let embed = false;
	if (mark.stopped_revision !== null) {
		const current = await store.currentRevision(tx, id, caller.principal);
		if (current.retired && current.revision === mark.stopped_revision) {
			embed = await unretire(tx, caller, running.peer_name, id, current.type);
		}
	}
	await tx`
		update entry_origins set stopped_reason = null, stopped_scope = null, stopped_under = null, stopped_revision = null
		where entry_id = ${id}::uuid`;
	return { entry: null, embed };
}

/**
 * A retirement a put-away wrote, undone by a revision of the copy's own content, in the caller's
 * transaction. Answers whether that revision wants an embedding once it is committed.
 */
async function unretire(tx: SQL, caller: Caller, peerName: string, id: string, typeName: string): Promise<boolean> {
	const type = await store.getType(tx, typeName).catch(() => null);
	if (type === null) return false;
	const held = await store.getEntry(tx, caller, id);
	if (!("data" in held)) return false;
	const draft = store.toDraft(type, 0, "", id, { title: held.title, data: held.data, topic: held.topic, tags: held.tags, summary: held.summary });
	const recorded = await recordWithin(tx, caller, {
		type,
		update: true,
		createMissing: false,
		change: `the subscription to ${peerName} resumed, so this copy is kept in step again`,
		scope: [],
		relatedScopes: [],
		origin: null,
		confidence: held.stated,
		toUpdate: "the copy is brought up to date by the subscription itself",
		ontoCopies: true,
		drafts: [draft],
	});
	return type.embed && recorded.some(one => one.outcome !== "unchanged");
}

/**
 * `retire` and `hide` over one copy; `hide` also takes it out of every agent's sight. `keep` only
 * says, on the copy itself, that nothing is coming to refresh it.
 *
 * What it does and the record of what it did are one transaction, {@link settleOne}'s. Writing the
 * scope first and recording it afterwards is what left one copy of a hundred and sixty wearing the
 * handle it was hidden under with nothing left to say what it wore before: the daemon went down
 * between the two statements, and the recovery read the handle as the scope to put the copy back to.
 */
async function putAway(tx: SQL, decides: Holder, id: string, mine: Mark): Promise<Settled> {
	const why = decides.stopped_reason ?? "it stopped";
	// `keep` does nothing to the copy: what it leaves is what every mode leaves, the word to a
	// reader of the entry that nothing is coming to refresh it.
	if (decides.on_revoke === "keep") {
		await tx`update entry_origins set stopped_reason = ${why} where entry_id = ${id}::uuid`;
		return NOTHING;
	}
	const caller = await holderCaller(tx, decides);
	const copies: { scope: string[]; retired: boolean }[] = await tx`
		select en.scope, r.retired from entries en join entry_revisions r on r.entry_id = en.id and r.current
		where en.id = ${id}::uuid`;
	const copy = copies[0];
	if (copy === undefined) return NOTHING;
	// Out of sight is a scope naming nobody but the person the subscription belongs to: nothing
	// in the daemon has a hidden flag, and a retired entry is already out of queries that do not
	// ask for it. Written raw, because the handle is a selector this instance need not have a
	// group for.
	const under = decides.on_revoke === "hide" && mine.stopped_under === null ? [decides.owner] : null;
	if (under !== null) await store.setScopeWithin(tx, id, under);
	// A copy that was already retired — at the source, by a withdrawal, or by a subscription
	// that stopped before this one — is left as it is, and this put-away does not claim the
	// retirement it did not write.
	const retire = mine.stopped_revision === null && !copy.retired;
	const retired = retire
		? await store.retireWithin(tx, caller, {
				op: "entry.retire",
				id,
				reason: `the subscription that brought it from ${decides.peer_name} stopped: ${why}`,
			})
		: null;
	await tx`
		update entry_origins set stopped_reason = ${why},
			stopped_scope = coalesce(${under === null ? null : tx.array(copy.scope, "TEXT")}::text[], stopped_scope),
			stopped_under = coalesce(${under === null ? null : tx.array(under, "TEXT")}::text[], stopped_under),
			stopped_revision = coalesce(${retired?.entry.revision ?? null}::int, stopped_revision)
		where entry_id = ${id}::uuid`;
	return { entry: retired !== null && retired.notify ? retired.entry : null, embed: false };
}

/** The one message the owner gets about it, whatever it took with it. */
async function tellOwner(ctx: Peering, row: ReplicaRow, reason: string, copies: number): Promise<void> {
	const { sql } = ctx;
	const many = `${copies} ${copies === 1 ? "copy" : "copies"}`;
	const what =
		row.on_revoke === "keep"
			? `${many} stay here, each marked that nothing is coming to refresh it`
			: row.on_revoke === "retire"
				? `${many} retired, with their history kept`
				: `${many} retired and left readable by you alone`;
	// Claiming the telling before sending it: two stops racing (a peer removed while a person
	// stops it) would otherwise both find `told_at` null and write to the owner twice.
	const claimed: { id: string }[] = await sql`update replicas set told_at = now() where id = ${row.id}::uuid and told_at is null returning id`;
	if (claimed.length === 0) return;
	await sendDirect(
		sql,
		await knowd(sql),
		row.created_by.id,
		`The subscription to ${row.peer_name} stopped: ${reason}. ${what}. It kept its place, so granting it again (replica.set with \`stopped: false\`, or \`know replicas resume\`) carries on from where it was rather than copying the slice again.`,
	);
}

/**
 * A stopped subscription starts again, from the cursor it kept.
 *
 * What was put away is brought back **here**, not fetched again: the copies are still in the
 * database with their history, so a local revision un-retires them and the scope goes back to
 * what each had. Fetching the slice again would be the same content at the cost of the whole log,
 * and would lose the place, which is the one thing stopping is for. What the source changed while
 * it was stopped arrives by position, and what left the slice arrives as `withdrawn`, since the
 * source weighs the served set on every request.
 */
export async function resume(ctx: Peering, id: string): Promise<void> {
	const { sql } = ctx;
	const row = await oneReplica(sql, id).catch(() => null);
	if (row === null || row.state !== "stopped") return;
	// Resuming asks the source for pages, so there has to be a source to ask: without a link the
	// subscription would go straight to `failed` and say nothing about why.
	const peer = await linkedPeer(sql, row.peer).catch(() => null);
	if (peer === null) {
		throw new KnowError(
			`this subscription cannot resume: this instance is no longer linked with ${row.peer_name}. Link with it again (know connect), then resume.`,
		);
	}
	// And weighed before anything is undone, not on the first pass afterwards: resuming into a
	// source that still serves no feed brought every copy back, stopped again on that pass, put
	// them away a second time and told the owner about it twice, for an answer that was already
	// here.
	const lacks = peers.lacking(peer, "peer.feed");
	if (lacks !== null) {
		throw new KnowError(
			`this subscription cannot resume: ${row.peer_name} does not do \`${lacks}\`, so it serves no feed — it runs a build from before replication, or it has not told this instance what it speaks since it was updated, which the two do each time they connect. Nothing was brought back; resume it once it does`,
		);
	}
	// A subscription that keeps the source's scopes, or asks for everything, is one only an
	// instance of the owner's own may have: resumed after that lapsed it would copy entries here
	// under selectors that mean nothing here.
	if (peer.tier !== "mine" && (row.scope_from === "source" || row.scopes === null)) {
		throw new KnowError(
			`this subscription cannot resume: it was made while ${row.peer_name} was one of your own instances, and it no longer is, so its copies would keep scopes that mean nothing here. Give it \`local_scope\` and \`scopes\` (replica.set) and resume it, or certify ${row.peer_name} as yours again. Nothing was brought back`,
		);
	}
	const held = await underLock(id, async () => {
		// The generation again, so that a pass still holding a page from before the stop cannot
		// write beside the pass this resume starts. The copies are marked in the same transaction,
		// as a stop marks them.
		return sql.begin(async tx => {
			const started: { id: string }[] = await tx`
				update replicas set state = 'idle', generation = generation + 1, stopped_reason = null, stopped_at = null, told_at = null
				where id = ${id}::uuid and state = 'stopped' returning id`;
			if (started.length === 0) return null;
			const mine: { entry_id: string }[] = await tx`select entry_id from replica_holdings where replica = ${id}::uuid`;
			await markHeld(tx, id);
			return mine.map(one => one.entry_id);
		});
	});
	if (held !== null) await settle(ctx, held);
	void start(ctx, id);
}

/** Every subscription of one peer stops: its link ended, or what it granted was taken back. */
export async function stopForPeer(ctx: Peering, peer: string, reason: string): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`select id from replicas where peer = ${peer} and state <> 'stopped'`;
	for (const row of rows) await stop(ctx, row.id, reason);
}

/**
 * Stops every subscription that may no longer run and has not been stopped: its peer is no longer
 * linked, or it keeps the source's scopes or asks for everything the person may read there, and
 * its peer is no longer one of the owner's own instances — the rule {@link resume} refuses by. One
 * peer's, or every peer's when none is named; one subscription's when `replica` names it.
 *
 * Run at startup and on attach because the change can be committed with nothing stopping after
 * it: removing a peer commits before its subscriptions are stopped, and a daemon that goes down
 * between the two comes back to a subscription that no pass will reach before an attach, while
 * the copies it should have put away stay readable.
 * Run when a certificate lapses because that lapse is learnt by gossip, or by a certificate simply
 * running out, and nothing else stops anything then. Run by each pass for its own subscription
 * because any of those stops can fail after the change it follows has committed.
 */
export async function stopLapsed(ctx: Peering, peer: string | null = null, replica: string | null = null): Promise<void> {
	const rows: { id: string; peer_name: string; linked: boolean }[] = await ctx.sql`
		select r.id, pe.name as peer_name, pe.status = 'accepted' as linked
		from replicas r join peers pe on pe.id = r.peer
		where r.state <> 'stopped' and (${peer}::text is null or r.peer = ${peer}) and (${replica}::uuid is null or r.id = ${replica}::uuid)
			and (pe.status <> 'accepted' or ((r.scope_from = 'source' or r.scopes is null) and pe.tier <> 'mine'))`;
	for (const row of rows) {
		await stop(
			ctx,
			row.id,
			row.linked
				? `${row.peer_name} is no longer one of your own instances, so it is no longer trusted with everything`
				: `${row.peer_name} is no longer linked with this instance`,
		);
	}
}

// ─── The loop ───────────────────────────────────────────────────────────────────────────────

const timers = new Map<string, Timer>();

/**
 * One pass of a subscription at a time, and no request for one lost.
 *
 * Two passes of the same subscription at once would ask the same feed from the same cursor and
 * write the same entries twice, so a request that arrives during a pass cannot simply run. Nor can
 * it be dropped: a nudge, or a person pressing run, usually arrives *because* something was
 * written, and for a subscription whose interval is a day, dropping it loses that write for a day.
 * So it is kept, and one further pass follows — one, however many requests arrived, since a pass
 * reads the log to its end anyway.
 *
 * It is a class with no daemon in it so that the rule can be checked on its own: whether a pass
 * follows is otherwise visible only in the timing of two requests against a live subscription,
 * which is the kind of thing a check pretends to pin and does not.
 */
export class Passes {
	readonly #running = new Set<string>();
	readonly #again = new Set<string>();

	/** Whether the caller should run a pass now; false means one is going and this was noted. */
	begin(id: string): boolean {
		if (this.#running.has(id)) {
			this.#again.add(id);
			return false;
		}
		this.#running.add(id);
		return true;
	}

	/** The pass has finished: whether another was asked for while it ran and should follow. */
	end(id: string): boolean {
		this.#running.delete(id);
		return this.#again.delete(id);
	}

	/** Whether a pass of it is going now. */
	going(id: string): boolean {
		return this.#running.has(id);
	}

	/** The subscription is gone: it has no pass and is owed none. */
	forget(id: string): void {
		this.#running.delete(id);
		this.#again.delete(id);
	}
}

const passes = new Passes();
/** How long the next failure waits, per subscription. */
const backoff = new Map<string, number>();
/** When a failed pass is tried again, per subscription: a nudge before then waits for it. */
const retryAt = new Map<string, number>();
/** When each subscription's latest pass ended, which a pass a nudge asks for is spaced from. */
const ended = new Map<string, number>();
/** When each subscription's timer is due, so that a nudge can tell whether one is due sooner. */
const due = new Map<string, number>();

/**
 * When the subscription's pending timer is due, or undefined when none is pending. It exists so
 * that a check can read what is scheduled; nothing in the daemon decides by it.
 */
export function scheduledAt(id: string): number | undefined {
	return due.get(id);
}

// The least time between passes a nudge asks for, kept beside what it is taken from (`nudging.ts`
// says why): defined here, evaluated while `nudging.ts` was still loading, it read a binding not
// yet initialised whenever that module was the one loaded first.
export { PASS_SPACING_MS };

/**
 * When a pass a nudge asks for may start: now, unless the last one ended less than
 * {@link PASS_SPACING_MS} ago, or a failure's backoff has not run out. Waiting out the backoff is
 * what makes it one: a source that is failing is not asked again sooner because it said there is
 * something new.
 */
export function nextPassAt(now: number, lastEnded: number | undefined, retry: number | undefined): number {
	let at = now;
	if (lastEnded !== undefined) at = Math.max(at, lastEnded + PASS_SPACING_MS);
	if (retry !== undefined) at = Math.max(at, retry);
	return at;
}

/**
 * Where a pass already due stands once another pass has ended: no sooner than {@link nextPassAt}
 * allows from that end. The timer a nudge set was spaced from the pass that had ended before it
 * came; a run that started before the nudge and ended before the timer fired is the last pass now,
 * and the nudge's pass would otherwise follow it with less than the spacing between them.
 */
export function rebased(due: number, lastEnded: number, retry: number | undefined): number {
	return nextPassAt(due, lastEnded, retry);
}

/** Drops the timer of one subscription. */
function cancel(id: string): void {
	clearTimeout(timers.get(id));
	timers.delete(id);
	due.delete(id);
}

/** The subscription is gone: no timer, no pass, nothing owed or remembered of it. */
function forget(id: string): void {
	cancel(id);
	passes.forget(id);
	locks.delete(id);
	backoff.delete(id);
	retryAt.delete(id);
	ended.delete(id);
}

/**
 * What the next pass waits for, when it is something other than its interval, for `replica.list`
 * to show. The state alone cannot say it: a pass that is held back, or one that has no endpoint to
 * ask through, reads `idle` like one that has simply finished.
 */
function waitingFor(ctx: Peering, row: ReplicaRow): string | null {
	if (row.state === "stopped" || passes.going(row.id)) return null;
	if (unreconciled > 0) return "the subscriptions to be reconciled, which every pass waits for after a start or an attach";
	if (failure !== null) return `the subscriptions to be reconciled: the last try failed (${failure}), and no pass copies until one succeeds`;
	if (!ctx.link.attached) return "the link endpoint (know-link) to attach to this daemon: no pass asks anything without it, and every subscription starts when it does";
	const retry = retryAt.get(row.id);
	if (retry !== undefined && retry > Date.now()) return `the retry after its last pass failed, at ${new Date(retry).toISOString()}`;
	return null;
}

/**
 * Runs a pass now unless one is going, and schedules the next. Answers once this pass has ended:
 * at once when one is going, which runs another after it, or when it is held back.
 */
export function start(ctx: Peering, id: string): Promise<void> {
	cancel(id);
	return pass(ctx, id);
}

/**
 * The gate every pass asks before it reads its subscription: shut while a reconciling is going,
 * and after one failed until a later one succeeds.
 *
 * Asked by the pass rather than ordered by the callers of {@link reconcile}, because a pass has
 * starters neither entry point holds back: a nudge carried by the endpoint, a run asked for or a
 * subscription created on a client connection, and the timers. Each can come while the
 * reconciling is still going — the endpoint is attached and knowd is listening before it ends —
 * and a pass that copied then would write beside a stop the daemon went down before finishing, or
 * under a trust that lapsed while nothing stopped what it covered. A reconciling that failed left
 * exactly that state behind, so it shuts the gate as one that is still going does.
 *
 * A pass the gate stops is held back, and run by the reconciling that opens it, rather than left
 * waiting: after a failure that can be the retry half an hour later, and a held-back subscription
 * is one id however many times its pass was asked for meanwhile.
 */
let unreconciled = 0;
/** Why the latest reconciling to end failed; null once one succeeded. */
let failure: string | null = null;
/** Subscriptions whose pass the gate stopped, run once it opens. */
const heldBack = new Set<string>();
/** The latest reconciling begun, which the next one waits for. */
let reconciling: Promise<unknown> = Promise.resolve();
/** The `first` steps of a reconciling that failed, run again by the next: a failed step is still owed. */
let owedSteps: (() => Promise<unknown>)[] = [];
/** The retry a failed reconciling scheduled, and how long the one after it waits. */
let retry: Timer | undefined;
let retryWait = RETRY_MIN_MS;

/**
 * Stops every subscription that may no longer run, then brings every marked copy into line, after
 * `first` — and the `first` steps of a reconciling that failed — and after any reconciling already
 * going. Shuts the gate {@link pass} asks before its first `await`, so a caller that calls this
 * before it can start a pass has every pass held back until it has succeeded. The passes held
 * back run once it has, and what it answers waits for them as well.
 *
 * At startup (`main.ts`), which needs no endpoint, since putting copies away asks nothing of the
 * instance they came from; on every attach (`peering.ts`); and after one that failed, by itself,
 * on the backoff a failed pass is retried on. A failure shuts copying until a reconciling
 * succeeds, so leaving the retry to a restart or an attach could shut it for as long as the
 * daemon stays up and the endpoint attached — days — over something as passing as a failed pass.
 * Never rejects: it answers why it failed, or null; a failure is logged with when it is tried
 * again, and written as `last_error` on every subscription whose pass it holds back.
 */
export function reconcile(ctx: Peering, first?: () => Promise<unknown>): Promise<string | null> {
	// Before anything is awaited, so that a pass started straight after this call is held back.
	unreconciled++;
	// This one is the retry, or one is going that will be.
	clearTimeout(retry);
	const ahead = reconciling;
	let ran: Promise<unknown> = Promise.resolve();
	const ended = (async (): Promise<string | null> => {
		await ahead;
		const steps = first === undefined ? owedSteps : [...owedSteps, first];
		let why: string | null = null;
		try {
			for (const step of steps) await step();
			await stopLapsed(ctx);
			await settleHeld(ctx);
		} catch (err: unknown) {
			why = err instanceof Error ? err.message : String(err);
		}
		unreconciled--;
		failure = why;
		if (why === null) {
			owedSteps = [];
			retryWait = RETRY_MIN_MS;
			// One begun after this one holds them until it ends.
			if (unreconciled === 0) {
				const owed = [...heldBack];
				heldBack.clear();
				ran = Promise.allSettled(owed.map(id => start(ctx, id)));
			}
			return null;
		}
		owedSteps = steps;
		if (unreconciled > 0) {
			console.error("reconciling the subscriptions failed, so no pass copies until one succeeds; the one begun after it tries again:", why);
			return why;
		}
		const wait = retryWait;
		retryWait = Math.min(retryWait * 2, RETRY_MAX_MS);
		retry = setTimeout(() => void reconcile(ctx), wait);
		console.error(`reconciling the subscriptions failed, so no pass copies until one succeeds; trying again in ${wait / 1000} s:`, why);
		return why;
	})();
	reconciling = ended;
	return ended.then(async why => {
		await ran;
		return why;
	});
}

/** Asks every subscription whose peer is connected; called when the link endpoint attaches, after {@link reconcile}. */
export async function startAll(ctx: Peering): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`select id from replicas`;
	for (const row of rows) void start(ctx, row.id);
}

/**
 * Clears what a daemon that went down left claimed: a pass it was in the middle of reads `running`
 * in the database, and nothing is running. Run at startup, before anything can start a pass; what
 * each subscription waits for instead is {@link waitingFor}'s to say.
 */
export async function forgetPasses(ctx: Peering): Promise<void> {
	await ctx.sql`update replicas set state = 'idle' where state = 'running'`;
}

/**
 * The subscription a nudge from `peer` names, when it is one of ours and that peer's; null
 * otherwise. A nudge carries no content, so the worst an unknown one can do is nothing.
 */
export async function nudgeable(sql: SQL, peer: string, subscription: string): Promise<string | null> {
	const rows: { id: string }[] = await sql`select id from replicas where id = ${subscription}::uuid and peer = ${peer}`;
	return rows[0]?.id ?? null;
}

/**
 * A source said there is something after `after` for one of our subscriptions. It asks for a pass,
 * not for one now: the pass waits out the spacing after the last and any backoff ({@link nextPassAt}).
 */
export async function nudged(ctx: Peering, peer: string, subscription: string): Promise<void> {
	const id = await nudgeable(ctx.sql, peer, subscription);
	if (id !== null) owed(ctx, id);
}

function later(ctx: Peering, id: string, ms: number): void {
	cancel(id);
	due.set(id, Date.now() + ms);
	timers.set(
		id,
		setTimeout(() => {
			timers.delete(id);
			due.delete(id);
			void pass(ctx, id);
		}, ms),
	);
}

/** As {@link later}, unless a pass is due sooner already: one a nudge asked for while the pass that schedules this was going. */
function laterUnlessSooner(ctx: Peering, id: string, ms: number): void {
	const set = due.get(id);
	if (set !== undefined && set <= Date.now() + ms) return;
	later(ctx, id, ms);
}

/** A pass asked for by a nudge, or while one was going: one, at the earliest {@link nextPassAt} allows. */
function owed(ctx: Peering, id: string): void {
	const now = Date.now();
	laterUnlessSooner(ctx, id, nextPassAt(now, ended.get(id), retryAt.get(id)) - now);
}

/** A pass has ended: a timer set before then waits out the spacing from this end ({@link rebased}). */
function respace(ctx: Peering, id: string, end: number): void {
	const set = due.get(id);
	if (set === undefined) return;
	const at = rebased(set, end, retryAt.get(id));
	if (at > set) later(ctx, id, at - Date.now());
}

/** The backoff after a failure, doubling to the cap: the next pass, and what a nudge meanwhile waits for. */
function retryLater(ctx: Peering, id: string): void {
	const wait = Math.min(backoff.get(id) ?? RETRY_MIN_MS, RETRY_MAX_MS);
	backoff.set(id, wait * 2);
	retryAt.set(id, Date.now() + wait);
	later(ctx, id, wait);
}

/**
 * One pass of one subscription: ask the feed from the cursor, apply what comes, and stop at the
 * end of the log or after {@link PAGES_PER_PASS} pages.
 *
 * The loop is the subscription's own and not the outbox's: the outbox carries what a peer is owed
 * and retries that, while a feed is a synchronous request nothing owes anyone. It runs on attach,
 * on a nudge and on its interval, and not at all while the peer is not connected — a laptop that
 * sleeps is not woken for it.
 */
async function pass(ctx: Peering, id: string): Promise<void> {
	const { sql } = ctx;
	// Before anything is awaited or read, so that a pass started straight after a reconciling
	// begins is held back by it, and reads its subscription only once that has succeeded: stopped,
	// if it stopped it.
	if (unreconciled > 0 || failure !== null) {
		heldBack.add(id);
		if (failure === null) return;
		// Nothing is copied over state that was not brought into line. Said on the subscription,
		// where its owner looks; the reconciling's own retry is what runs it again.
		await sql`
			update replicas set state = 'failed', last_at = now(),
				last_error = ${`no pass copies until the subscriptions have been reconciled, which failed: ${failure}`.slice(0, 1000)}
			where id = ${id}::uuid and state <> 'stopped'`.catch((err: unknown) =>
			console.error(`saying why subscription ${id} is held back failed:`, err instanceof Error ? err.message : err),
		);
		return;
	}
	if (!passes.begin(id)) return;
	try {
		const row = await oneReplica(sql, id).catch(() => null);
		if (row === null) return;
		// The rule a lapse stops by, weighed before the link is looked at, since stopping asks
		// nothing of it: the stop that follows a lapse can fail with the peer's tier already
		// committed, and this pass is the first thing certain to come to the subscription after
		// that. Nothing is copied but by a pass, so nothing is copied under a trust that has gone.
		if (row.state !== "stopped") {
			try {
				await stopLapsed(ctx, row.peer, id);
			} catch (err: unknown) {
				// This stop is the pass's own and runs before a generation is claimed, outside the
				// failure path below; the timer that started the pass is spent, so without this the
				// subscription would get no pass until an attach or a restart. No generation guards
				// the write: `state <> 'stopped'` keeps it from undoing a stop that did commit.
				const why = err instanceof Error ? err.message : String(err);
				await sql`
					update replicas set state = 'failed', runs = runs + 1, last_at = now(), last_error = ${why.slice(0, 1000)}
					where id = ${id}::uuid and state <> 'stopped'`;
				retryLater(ctx, id);
				return;
			}
		}
		const peer = await linkedPeer(sql, row.peer).catch(() => null);
		if (peer === null || !ctx.link.attached) {
			// Nothing to do while there is no way to reach it; the next attach starts it.
			return;
		}
		// A stopped subscription asks for nothing, whatever started this pass: an attach, a nudge,
		// `replica.set { run: true }`, or a timer that was already queued when it stopped. The check
		// is the row's own state, read now, not a flag this process kept.
		if (row.state === "stopped") return;
		// The generation the pass belongs to, claimed with the state: every write of this pass
		// carries it, so a stop and a resume in the middle of it end it instead of letting it write
		// beside the pass that follows them. Only the generation the row was read under: a replay or
		// a change of scopes since then reset the cursor this pass would walk from, and claiming
		// the later generation would walk the earlier cursor under it, writing it back over the
		// reset. Refused, the pass ends here, and the one that change asked for reads the row again.
		const running: { generation: string }[] = await sql`
			update replicas set state = 'running'
			where id = ${id}::uuid and state <> 'stopped' and generation = ${row.generation}::bigint
			returning generation::text as generation`;
		const generation = running[0]?.generation;
		if (generation === undefined) return;
		try {
			const brought = await walk(ctx, row, generation);
			backoff.delete(id);
			retryAt.delete(id);
			await sql`
				update replicas set state = 'idle', runs = runs + 1, last_at = now(), last_error = null
				where id = ${id}::uuid and state <> 'stopped' and generation = ${generation}::bigint`;
			if (brought > 0) console.log(`replication: ${brought} entries from ${row.peer_name}`);
			laterUnlessSooner(ctx, id, row.every_seconds * 1000);
		} catch (err: unknown) {
			const why = err instanceof Error ? err.message : String(err);
			// A refusal is the source's last word, not a failure to retry: the grant behind the
			// subscription was revoked, or that instance no longer serves a feed at all. Backing off
			// and asking again for ever would ask a stranger the same refused question every
			// quarter of an hour.
			// Stopped, or started again, while this pass was walking: the stop has already said why
			// and dealt with the copies, and this pass has nothing to add.
			if (err instanceof Superseded) return;
			// This instance holds the source as serving no feed, so nothing was asked of it: the rule a
			// refusal of `unsupported` stops by, reached without asking.
			if (err instanceof NoFeed) {
				await stop(ctx, id, why);
				return;
			}
			if (err instanceof PeerRefusal && FINAL.includes(err.code ?? "")) {
				// A source that does not do the feed is one updated build away from doing it: say so.
				const then = err.code === "unsupported" ? ". Once Know there is updated, resume this subscription (and replay it to fetch from the beginning)" : "";
				await stop(ctx, id, `${row.peer_name} refused the feed: ${why.slice(0, 300)}${then}`);
				return;
			}
			// A link-level close is the source's answer when it says so, and nothing when it does
			// not. An endpoint whose knowd has listed its peers closes an instance that is not
			// among them with `not_accepted`: that is the other side having dropped this one, and
			// no number of further passes changes it. An endpoint that is up without its knowd has
			// no list to answer from and closes with `not_ready`, which is a hiccup like any other
			// — counting closes instead read a source's own start-up as a revocation, because a
			// count is a guess about time where the two differ in kind.
			if (err instanceof LinkFailure && err.code === "not_accepted") {
				await stop(ctx, id, `${row.peer_name} no longer accepts this instance: its endpoint closed the connection because this instance is not among its peers (${why.slice(0, 200)})`);
				return;
			}
			await sql`
				update replicas set state = 'failed', runs = runs + 1, last_at = now(), last_error = ${why.slice(0, 1000)}
				where id = ${id}::uuid and state <> 'stopped' and generation = ${generation}::bigint`;
			retryLater(ctx, id);
		}
	} finally {
		const end = Date.now();
		ended.set(id, end);
		respace(ctx, id, end);
		if (passes.end(id)) owed(ctx, id);
	}
}

/**
 * Thrown when a pass finds the subscription no longer its own: stopped from under it, or stopped
 * and started again, which is a later generation and another pass's to walk. It is not a failure:
 * the stop has already recorded why, dealt with the copies and told the owner.
 */
class Superseded extends Error {
	constructor() {
		super("the subscription stopped, or started again, while this pass was going");
	}
}

/**
 * Refuses to go on once the subscription is stopped, or once a resume has made a later generation
 * of it: those are the two things that fence a pass, and they are the only ones. A row that reads
 * `idle` mid-pass is `replica.set` having written its own fields, which is not a reason to abandon
 * what is being copied.
 *
 * The generation is what a boolean state cannot say: stop and resume leave the row running again,
 * and a pass from before the stop would otherwise go on writing beside the pass after it.
 */
async function stillOurs(sql: SQL, id: string, generation: string): Promise<void> {
	const rows: { state: string; generation: string }[] = await sql`
		select state, generation::text as generation from replicas where id = ${id}::uuid`;
	const now = rows[0];
	if (now === undefined || now.state === "stopped" || now.generation !== generation) throw new Superseded();
}

/** Asks and applies pages until the source says there is nothing behind the cursor. Returns what arrived. */
async function walk(ctx: Peering, row: ReplicaRow, generation: string): Promise<number> {
	const { sql } = ctx;
	const [owner] = await peers.principalsById(sql, [row.created_by.id]);
	if (!owner) throw new KnowError("the principal that created this subscription is gone");
	const caller = await replicaCaller(sql, row.id, owner);
	const types = new Map<string, TypeDef | null>();
	const budget: Budget = { fetches: 0, later: [] };
	let since = Number(row.cursor);
	let brought = 0;
	for (let page = 0; page < PAGES_PER_PASS; page++) {
		await stillOurs(sql, row.id, generation);
		const answer = await askFeed(ctx, caller, row, since);
		// The page was asked for before the stop and arrives after it: nothing of it is written.
		await stillOurs(sql, row.id, generation);
		const { entries, refused } = sift(row, answer.entries);
		for (const one of refused) await skip(sql, row, one, one.reason);
		for (const id of answer.withdrawn) await withdraw(ctx, caller, row, generation, id);
		for (const entry of entries) {
			// Per entry, not per page: a page is up to a hundred copies, and a stop that landed
			// halfway through one would otherwise go on writing until the page ran out.
			const kept = await apply(ctx, caller, row, generation, entry, types, budget);
			if (kept) brought++;
		}
		since = answer.cursor;
		// Fenced like every other write of a pass: a cursor moved after the stop, or by a pass the
		// resume left behind, would leave the subscription remembering a place it never copied.
		const moved: { id: string }[] = await sql`
			update replicas set cursor = greatest(cursor, ${since})
			where id = ${row.id}::uuid and state <> 'stopped' and generation = ${generation}::bigint returning id`;
		if (moved.length === 0) throw new Superseded();
		if (!answer.more) break;
	}
	return brought;
}

/**
 * The source is held here as serving no feed: it does not report the capability. Raised before
 * anything is asked of it, and the pass stops on it as on the source's own refusal.
 */
class NoFeed extends Error {}

/** A `peer.feed` answer as this instance takes it in: nothing in it trusted yet but its being a page. */
interface Page {
	entries: readonly unknown[];
	withdrawn: string[];
	cursor: number;
	more: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (one: unknown): one is string => typeof one === "string" && UUID.test(one);
const isTexts = (one: unknown): one is string[] => Array.isArray(one) && one.every(item => typeof item === "string");
const isObject = (one: unknown): one is Record<string, unknown> => typeof one === "object" && one !== null && !Array.isArray(one);

/** What is wrong with the shape of one item of a page; null when it is an entry as this instance reads one. */
function malformed(one: unknown): string | null {
	if (!isObject(one)) return "it is not an object";
	if (!isId(one.id)) return "its id is not a uuid";
	if (typeof one.type !== "string" || one.type === "") return "it names no type";
	if (typeof one.version !== "number" || !Number.isSafeInteger(one.version)) return "its type version is not a whole number";
	if (typeof one.revision !== "number" || !Number.isSafeInteger(one.revision) || one.revision < 1) return "its revision is not a whole number from 1";
	if (one.restricted !== false) return "it is a stub, not an entry";
	if (typeof one.title !== "string" || typeof one.topic !== "string") return "its title or topic is not text";
	if (!isObject(one.data)) return "its data is not an object";
	if (!isTexts(one.tags)) return "its tags are not a list of text";
	if (one.summary !== null && typeof one.summary !== "string") return "its summary is neither text nor null";
	if (!isTexts(one.scope) || one.scope.length === 0) return "its scope is not a list of selectors";
	if (typeof one.retired !== "boolean") return "it does not say whether it is retired";
	if (typeof one.stated !== "number") return "it states no confidence";
	if (!isObject(one.created_by) || typeof one.created_by.handle !== "string" || !isObject(one.revised_by) || typeof one.revised_by.handle !== "string") {
		return "it does not name its author and its reviser";
	}
	if (one.imported !== null && !isObject(one.imported)) return "its provenance is neither a copy's nor null";
	return null;
}

/** One item of a page that is not applied, by the id it gave if it gave one. */
interface Refused {
	id: string;
	title?: string;
	reason: string;
}

/**
 * Weighs a page as the source's word rather than its guarantee: what an honest source never sends
 * is refused item by item and listed with the subscription's skips, and the rest is applied. A
 * refused item never fails the pass, so the cursor moves past it instead of stalling for as long
 * as the source keeps sending it; `replica.replay` asks for it again once the source is put right.
 */
function sift(row: ReplicaRow, sent: readonly unknown[]): { entries: Entry[]; refused: Refused[] } {
	const entries: Entry[] = [];
	const refused: Refused[] = [];
	const asked = row.scopes;
	for (const [at, one] of sent.entries()) {
		const named: Record<string, unknown> = isObject(one) ? one : {};
		const id = typeof named.id === "string" && named.id !== "" ? named.id.slice(0, 100) : "(none given)";
		const title = typeof named.title === "string" ? named.title.slice(0, 200) : undefined;
		const refuse = (reason: string): void => {
			refused.push({ id, ...(title === undefined ? {} : { title }), reason });
		};
		// The limit this instance asked for, and no more: none of the rest was asked for.
		if (at >= PAGE) {
			refuse(`the source sent more than the ${PAGE} entries asked for in one page, and this one is past them`);
			continue;
		}
		const wrong = malformed(one);
		if (wrong !== null) {
			refuse(`it is not an entry as this instance reads one: ${wrong}`);
			continue;
		}
		const entry = one as Entry;
		// Unreviewed and local is the whole of what a note is.
		if (entry.type === NOTE_TYPE) {
			refuse("it is a note, and notes do not replicate");
			continue;
		}
		if (entry.imported !== null) {
			refuse("it is a copy of another instance's entry there, and a copy is not replicated onward");
			continue;
		}
		// The overlap the source's own feed weighs (`en.scope && scopes`). A subscription that names
		// no scopes asked for everything its owner may read there, which only the source can weigh:
		// for it, no scope is outside.
		if (asked !== null && !entry.scope.some(selector => asked.includes(selector))) {
			refuse(`it is outside the scopes this subscription asks for (${asked.join(", ")})`);
			continue;
		}
		entries.push(entry);
	}
	return { entries, refused };
}

/** One `peer.feed` request, carried like any other peer op and answered under the subscriber's read filter. */
async function askFeed(ctx: Peering, caller: Caller, row: ReplicaRow, since: number): Promise<Page> {
	const { sql, link } = ctx;
	const peer = await linkedPeer(sql, row.peer);
	// Checked before every request, not only when the subscription was made: a peer that was
	// updated the other way — or that this instance has since learnt more about — may no longer
	// serve a feed at all, and that is a reason to stop rather than to keep asking. Only when that
	// is known, though: a peer that has told this instance nothing of what it speaks yet (or nothing
	// it could read) lacks nothing it knows of, and stopping on that would turn an exchange still to
	// come into a refusal. That is a pass to fail and try again, as a source not yet ready is.
	if (peer.speaks === null || !Speaks.safeParse(typeof peer.speaks === "string" ? JSON.parse(peer.speaks) : peer.speaks).success) {
		throw new Error(`what ${peer.name} speaks is not known here yet (the two tell each other each time they connect), so nothing was asked of it; the next pass tries again`);
	}
	const lacks = peers.lacking(peer, "peer.feed");
	if (lacks !== null) {
		throw new NoFeed(
			`${peer.name} no longer reports \`${lacks}\`, so it serves no feed; nothing was asked of it. Once Know there is updated, resume this subscription (and replay it to fetch from the beginning)`,
		);
	}
	// By here only the protocol range can refuse. Two builds too far apart to understand each other
	// are a reason to update one of them, not to stop: the pass fails with that, and is retried.
	peers.requireCapable(peer, "peer.feed");
	const me = await peers.requireInstance(sql);
	const answer = (await link.send(
		peer.id,
		"link",
		{
			op: "peer.feed",
			subscription: row.id,
			since,
			...(row.scopes === null ? {} : { scopes: row.scopes }),
			limit: PAGE,
			as: caller.principal.id,
			principals: await peers.describePrincipals(sql, me.id, [caller.principal.id], true),
		},
		peer,
	)) as PeerResults["peer.feed"] | null;
	if (answer === null || !Array.isArray(answer.entries)) {
		throw new KnowError(`${peer.name} answered its feed with something this instance cannot read`);
	}
	// Its principals become known here, so that provenance can name them as it names any principal
	// of a linked instance; only those it may vouch for, which are its own.
	const described = vouchedIn(answer.principals ?? [], peer.name);
	await learn(
		sql,
		peer,
		described.filter(principal => principal.home === peer.id),
	);
	const cursor = Number(answer.cursor ?? since);
	return {
		entries: answer.entries,
		// An id that is not one names no copy here, and would fail the pass in the query that looks for it.
		withdrawn: Array.isArray(answer.withdrawn) ? answer.withdrawn.filter(isId) : [],
		cursor: Number.isSafeInteger(cursor) ? cursor : since,
		more: answer.more === true,
	};
}

/**
 * An entry the subscription held and may no longer read, or no longer asks for. The subscription
 * gives up its holding, and the copy is retired, its history kept, only when no other subscription
 * still running holds it: by the rule above {@link PROMISE}, a copy is live while any running
 * holder keeps it in step, and that holder's own feed withdraws it if it leaves its slice too.
 * Stopped holders left behind are owed their promise, which settling the copy carries out.
 *
 * Under the lock the writes of a pass are taken under, with the generation read again inside it,
 * as every other write of a pass is: reading that the copy is live and retiring it afterwards is
 * not a fence, and a stop landing between the two retired a copy of a subscription that had
 * already stopped. And under ENTRY_LOCK, as a settling is, so that the holders it weighs are still
 * the holders when it acts.
 */
async function withdraw(ctx: Peering, caller: Caller, row: ReplicaRow, generation: string, id: string): Promise<void> {
	const { sql, hub } = ctx;
	const done = await underLock(row.id, async () => {
		await stillOurs(sql, row.id, generation);
		return sql.begin(async (tx): Promise<{ retired: { entry: Entry; notify: boolean } | null; owed: boolean } | null> => {
			await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
			// This subscription's own holding, and nothing else: a withdrawal naming an entry of this
			// instance, or a copy only another subscription holds, finds none and does nothing.
			const gave: { entry_id: string }[] = await tx`
				delete from replica_holdings where replica = ${row.id}::uuid and entry_id = ${id}::uuid returning entry_id`;
			if (gave.length === 0) return null;
			const others = await holdersOf(tx, id);
			if (others.some(one => one.state !== "stopped")) return null;
			// `retired` is a flag of the current revision, not of the entry: a copy already retired is
			// left alone rather than retired twice.
			const current: { retired: boolean }[] = await tx`select retired from entry_revisions where entry_id = ${id}::uuid and current`;
			const retired =
				current[0] === undefined || current[0].retired
					? null
					: await store.retireWithin(tx, caller, {
							op: "entry.retire",
							id,
							reason: `no longer served by ${row.peer_name} to this subscription: either it is out of its scopes there, or this instance may no longer read it`,
						});
			if (others.length > 0) await tx`update entry_origins set unsettled = true, marked = marked + 1 where entry_id = ${id}::uuid`;
			return { retired, owed: others.length > 0 };
		});
	});
	if (done === null) return;
	if (done.retired !== null && done.retired.notify) hub.publish({ kind: "entry", entry: done.retired.entry });
	if (done.owed) await settle(ctx, [id]);
}

/** Notes what a pass could not bring, so that `know replicas` can show it to the owner. */
async function skip(sql: SQL, row: ReplicaRow, entry: { id: string; title?: string }, reason: string): Promise<void> {
	await sql`
		insert into replica_skipped (replica, entry_id, reason, title)
		values (${row.id}::uuid, ${entry.id}, ${reason}, ${entry.title ?? null})
		on conflict (replica, entry_id) do update set reason = excluded.reason, title = excluded.title, at = now()`;
}

/** The entry is wanted again: whatever it was skipped for last time no longer holds. */
async function unskip(sql: SQL, row: ReplicaRow, id: string): Promise<void> {
	await sql`delete from replica_skipped where replica = ${row.id}::uuid and entry_id = ${id}`;
}

/**
 * Writes one entry of the feed as a copy. Returns whether it was stored; a per-item failure is
 * recorded against the subscription and false, never a throw, so that the cursor moves on.
 *
 * Fetching first and writing afterwards is what makes the stop a fence: the writes are taken
 * under the subscription's lock, which the stop takes too, and the generation the pass claimed is
 * read again inside it. A stop therefore either lands before this entry — and finds the copy in
 * the list it puts away — or after it, where there is nothing left to write.
 */
async function apply(ctx: Peering, caller: Caller, row: ReplicaRow, generation: string, entry: Entry, types: Map<string, TypeDef | null>, budget: Budget): Promise<boolean> {
	const { sql } = ctx;
	if (row.types !== null && !row.types.includes(entry.type)) return false;
	try {
		const type = await typeFor(ctx, caller, row, entry, types);
		if (type === null) return false;
		const planned = await plan(ctx, caller, row, entry, type, types, budget);
		await underLock(row.id, async () => {
			await stillOurs(sql, row.id, generation);
			// What this item is still to store, so that a reference to one of those is left out of
			// the revision that is written now and filled in by the write below.
			const pending = new Set(planned.map(one => one.entry.id));
			for (const one of planned) {
				pending.delete(one.entry.id);
				await write(ctx, caller, row, one, budget, pending);
			}
			// A pair that references each other is written in two steps: the one written first went
			// in without the reference that was not here yet, and now that the other is, it is
			// written again with it. One extra revision on the copy, which says what it is.
			for (const again of budget.later.splice(0)) await write(ctx, caller, row, again, budget, new Set());
		});
		await unskip(sql, row, entry.id);
		return true;
	} catch (err) {
		if (!(err instanceof KnowError)) throw err;
		await skip(sql, row, entry, err.message.slice(0, 500));
		return false;
	}
}

/**
 * The type the copy needs, brought from the source when this instance does not have it. One whose
 * schema differs here is never overwritten: the entry is skipped and listed, and waits for a person
 * to reconcile the two definitions.
 */
async function typeFor(ctx: Peering, caller: Caller, row: ReplicaRow, entry: Entry, seen: Map<string, TypeDef | null>): Promise<TypeDef | null> {
	const { sql } = ctx;
	const known = seen.get(entry.type);
	if (known !== undefined) {
		if (known === null) await skip(sql, row, entry, `its type \`${entry.type}\` is defined here with a different schema`);
		return known;
	}
	const mine = await store.getType(sql, entry.type).catch(() => null);
	if (mine === null) {
		const adopted = await federation.adoptType(ctx, caller, await linkedPeer(sql, row.peer), entry.type, entry.version, []);
		seen.set(entry.type, adopted);
		return adopted;
	}
	const theirs = await federation.peerType(ctx, caller, row.peer, entry.type, entry.version);
	const same = JSON.stringify(theirs.schema) === JSON.stringify(mine.schema);
	seen.set(entry.type, same ? mine : null);
	if (!same) {
		await skip(sql, row, entry, `its type \`${entry.type}\` is defined here with a different schema: reconcile the two definitions, then the next pass brings it`);
		return null;
	}
	return mine;
}

/**
 * Records that this subscription holds this copy. It is a row per subscription and copy, not a
 * field on the copy: two subscriptions can cover the same entry, and which of them wrote it last
 * says nothing about who still keeps it in step.
 *
 * A `snapshot` holding is a target fetched because something referenced it: outside the scopes
 * this subscription asks for, so no pass of it refreshes the copy, and `know replicas` says so.
 * One subscription's snapshot is another's ordinary copy, which is why it belongs here.
 */
async function hold(sql: SQL, row: ReplicaRow, id: string, snapshot: boolean): Promise<void> {
	await sql`
		insert into replica_holdings (replica, entry_id, snapshot) values (${row.id}::uuid, ${id}::uuid, ${snapshot})
		on conflict (replica, entry_id) do update set snapshot = replica_holdings.snapshot and excluded.snapshot`;
}

/**
 * The write itself, with the scope rule of the subscription's `scope_from` and the provenance
 * beside `imported`.
 *
 * A copy a stop had put away and a pass writes again is brought back here, as it is wherever else
 * its holders change: this pass is a subscription keeping it in step, which by the rule above
 * {@link PROMISE} is what makes a copy live. Leaving the record of that stop standing would also
 * leave the next stop reading the handle the copy was hidden under as the scope to put it back to.
 *
 * `pending` is what the same feed item is still to store: a reference to one of those cannot be
 * written yet, since the entry is not in the database until its own write finishes.
 */
async function write(ctx: Peering, caller: Caller, row: ReplicaRow, item: Planned, budget: Budget, pending: Set<string>): Promise<void> {
	const away = await writeCopy(ctx, caller, row, item, budget, pending);
	if (away) await settleOne(ctx, item.entry.id);
}

/**
 * The write itself; answers whether the copy carried the record of a stop having put it away.
 *
 * One transaction under ENTRY_LOCK from the first read: whether the copy is here decides between a
 * create and an update, and read outside the lock two passes copying the same new entry — two
 * subscriptions to one source, whose own locks keep only each pass apart from itself — both found
 * it missing and both created it, and the second failed on the primary key. Nothing in here may use
 * the pool: with a pool of one it waits for ever on the connection this transaction holds, and with
 * more it can wait behind a writer that is itself waiting for this lock. Nor the network: the type
 * and every referenced entry were fetched by `apply` before the write began, and a round trip
 * under this lock would stall every entry write on the instance.
 */
async function writeCopy(ctx: Peering, caller: Caller, row: ReplicaRow, item: Planned, budget: Budget, pending: Set<string>): Promise<boolean> {
	const { sql, hub } = ctx;
	const { entry, type, snapshot } = item;
	const done = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		const copies: {
			instance: string | null;
			revision: number | null;
			followed_scope: string[] | null;
			scope: string[];
			stopped_scope: string[] | null;
			stopped_under: string[] | null;
			put_away: boolean;
		}[] = await tx`
			select o.instance, o.revision, o.followed_scope, en.scope, o.stopped_scope, o.stopped_under,
				(o.stopped_reason is not null or o.stopped_under is not null or o.stopped_revision is not null) as put_away
			from entries en left join entry_origins o on o.entry_id = en.id where en.id = ${entry.id}::uuid`;
		const [here] = copies;
		const away = here?.put_away === true;
		if (here && here.instance !== row.peer) {
			throw new KnowError(
				here.instance === null
					? `an entry with this id is this instance's own, not a copy of ${row.peer_name}'s: the two instances would have to agree on who owns it`
					: `an entry with this id is here as a copy of another instance than ${row.peer_name}`,
			);
		}
		// Older at the source than what the copy already carries: a page answered before a newer one
		// was written, held somewhere and applied after it, would otherwise put the copy back and
		// leave it stale behind a cursor that is already past it. The subscription still holds it.
		if (here !== undefined && here.revision !== null && here.revision > entry.revision) {
			await hold(tx, row, entry.id, snapshot);
			return { away, written: null, retired: null };
		}
		const update = here !== undefined;
		// The scope first: a copy must never end up more readable than its source, at any moment in
		// its life. In the same transaction as the content, a failure anywhere below takes both back
		// together rather than leaving new content under the old, wider scope.
		if (update) await followScope(tx, row, entry, here);
		const scope = update ? [] : row.scope_from === "source" ? entry.scope : row.local_scope;
		// A reference to an entry further up this chain cannot be stored yet: that entry is not in the
		// database until its own write finishes. The field is left out of this revision and the entry
		// is written again at the end of the chain, when it is there.
		const data = await withoutPending(item, pending, budget);
		const draft = {
			...store.toDraft(type, 0, "", update ? entry.id : null, {
				title: entry.title,
				data,
				topic: entry.topic,
				tags: entry.tags,
				summary: entry.summary,
			}),
			createAs: entry.id,
		};
		// The revision, what makes it a copy and which subscription holds it, in one transaction: a
		// daemon that went down between them left an entry here that looked like this instance's own,
		// which no stop would put away and which every later pass refused as a collision.
		const [one] = await recordWithin(tx, caller, {
			type,
			update,
			createMissing: false,
			change: update ? `revision ${entry.revision} on ${row.peer_name}` : null,
			// A `source` copy keeps the source's selectors as they are: between one person's own
			// instances a selector means the same thing, which is what "scope follows content" is. They
			// are not normalised here, because a group the receiver does not have would throw; such a
			// scope admits nobody but people, which is the safe reading.
			scope,
			relatedScopes: [],
			// A branch mark does not travel: the content arrives on the main line, as import leaves it.
			origin: null,
			// The original writer's word, not the subscription's: nobody here checked it.
			confidence: entry.stated,
			toUpdate: "the copy is brought up to date by the subscription itself",
			// The one writer a copy accepts: this is where a copy is kept in step with its source.
			ontoCopies: true,
			drafts: [draft],
		});
		if (!one) throw new Error("recording one draft returned no result");
		// A new copy records what the scope was at the source, so that the next pull can tell a
		// restriction there from a re-scoping here; without it the first restriction is read as
		// "someone here changed it" and never followed. An entry that arrives already retired needs it
		// as much as a live one. `followed_scope` is that baseline, and it is written here only where
		// there is none: for a new copy, or for one this instance had before any subscription held
		// it. After that only a holder that follows the source moves it ({@link followScope}).
		await tx`
			insert into entry_origins (entry_id, instance, revision, imported_by, source_author, source_reviser, source_scope, followed_scope)
			values (${entry.id}::uuid, ${row.peer}, ${entry.revision}, ${caller.principal.id}::uuid,
				${entry.created_by.handle}, ${entry.revised_by.handle}, ${tx.array(entry.scope, "TEXT")}::text[], ${tx.array(entry.scope, "TEXT")}::text[])
			on conflict (entry_id) do update
				set revision = excluded.revision, imported_by = excluded.imported_by, imported_at = now(),
					source_author = excluded.source_author, source_reviser = excluded.source_reviser,
					-- Every copy keeps the selectors the entry has at the source, whichever scope it takes
					-- here: they are its provenance. Not followed_scope: a local holder brings these
					-- without applying them, and moving the baseline under a source holder would make the
					-- unchanged scope of the copy read to that holder as a re-scoping by a person.
					source_scope = excluded.source_scope,
					-- Except where there is no baseline at all, as on an entry imported by hand, whichever
					-- holder adopts it, a local one included: setting one where there was none moves
					-- nothing. It is the source's scope now, not the copy's: a copy that still carries
					-- exactly that was not re-scoped here and follows the source from then on, and one a
					-- person gave another scope differs from it, so reads as theirs and keeps it. Left
					-- empty under a local holder, a source holder adopting it later would take the scope
					-- the source has by then as the baseline, and a copy still at the earlier, wider one
					-- would read as re-scoped here and never follow.
					followed_scope = coalesce(entry_origins.followed_scope, excluded.followed_scope),
					-- Something is keeping it in step again, whatever an earlier stop said of it.
					stopped_reason = null`;
		await hold(tx, row, entry.id, snapshot);
		// A retirement at the source has to reach the copy; import refuses a retired entry outright,
		// which is why replication writes the content first and retires it in the same step.
		const gone = entry.retired ? await store.retireWithin(tx, caller, { op: "entry.retire", id: entry.id, reason: `retired on ${row.peer_name}` }) : null;
		return { away, written: one, retired: gone };
	});
	if (done.written === null) return done.away;
	const { away, written, retired } = done;
	if (type.embed && written.outcome !== "unchanged") nudgeEmbedding();
	if (retired !== null) {
		if (retired.notify) hub.publish({ kind: "entry", entry: retired.entry });
		return away;
	}
	if (type.notify && written.outcome !== "unchanged") {
		const [fresh] = await store.readableRevisions(sql, caller.principal, [written.seq]);
		if (fresh) hub.publish({ kind: "entry", entry: fresh });
	}
	return away;
}

/**
 * A `source` copy follows the source's scope: a restriction made there after the copy was taken has
 * to reach it, or an entry locked down at the source stays readable here for ever. What makes that
 * safe is `entry_origins.followed_scope`, the source's scope when a holder that follows it last
 * weighed the copy: when the copy still carries exactly that, nobody here has re-scoped it and the
 * source's new scope is applied; when it carries something else, a person re-scoped it on this
 * instance and that stands — which is the one local change to a copy the design allows.
 *
 * It is not `source_scope`, which every holder refreshes on every pull as provenance. A copy can be
 * held by a `source` subscription and a `local` one at once; the `local` one applies nothing, and
 * had it moved the baseline, the copy's unchanged scope would no longer match it, and the `source`
 * holder would leave a restriction at the source unapplied for good.
 *
 * A `local` copy keeps `local_scope`, whatever the peer's tier: the subscription was given a scope
 * of this instance for its copies, so there is nothing to follow, and nothing here is written.
 *
 * A copy a `hide` stop put away wears its owner's handle, and the scope it goes back to is
 * `stopped_scope`: that is what follows the source while it is hidden, under the same rule. It
 * is not brought back first to follow, which would leave it wider than its source for a moment.
 */
async function followScope(
	tx: SQL,
	row: ReplicaRow,
	entry: Entry,
	before: { followed_scope: string[] | null; scope: string[]; stopped_scope: string[] | null; stopped_under: string[] | null } | undefined,
): Promise<void> {
	if (row.scope_from !== "source") return;
	const same = (one: readonly string[], other: readonly string[]): boolean =>
		one.length === other.length && [...one].sort().join("\u0000") === [...other].sort().join("\u0000");
	// Without a recorded baseline (a copy imported by hand that no holder has adopted yet, or one
	// from before the record) nothing can be told apart: its scope is left alone, and the next pull
	// after this one has the source's scope now to work from.
	const last = before?.followed_scope ?? null;
	// Hidden by a stop is wearing exactly what the put-away wrote over it; `stopped_scope` is then
	// what it goes back to.
	const hiddenFrom = before !== undefined && before.stopped_under !== null && same(before.scope, before.stopped_under) ? before.stopped_scope : null;
	// What it goes back to follows only while that was still the source's scope when it was
	// hidden: one a person gave it here before the stop is theirs, and is what comes back.
	const followHidden = hiddenFrom !== null && last !== null && same(hiddenFrom, last) && !same(last, entry.scope);
	const follow = before !== undefined && hiddenFrom === null && last !== null && same(before.scope, last) && !same(before.scope, entry.scope);
	// Raw: `entry.scope` normalises, and a selector this instance does not have — a project, and
	// above all an `@group`, which is never replicated — makes that throw. A copy that cannot
	// follow its source because it cannot parse the source's words is a copy left readable.
	if (follow) await store.setScopeWithin(tx, entry.id, entry.scope);
	await tx`
		update entry_origins set followed_scope = ${tx.array(entry.scope, "TEXT")}::text[],
			stopped_scope = case when ${followHidden} then ${tx.array(entry.scope, "TEXT")}::text[] else stopped_scope end
		where entry_id = ${entry.id}::uuid`;
}

/** One entry the write of a feed item will store, with the type it needs and what it is here as. */
interface Planned {
	entry: Entry;
	type: TypeDef;
	snapshot: boolean;
}

/**
 * Everything writing one feed item will need from the source, fetched before the first write and
 * before the lock the writes are taken under: the targets it references that are not here yet,
 * each of their own targets, and then the item itself. Deepest first, so that a target is in the
 * database before what points at it is stored.
 *
 * Fetching and writing are two steps rather than one recursion because a stop queues behind the
 * writes: a fetch under that lock would hold the stop up for as long as the source takes to
 * answer, and a source that never answers would hold it up for ever.
 *
 * A target inside the subscription's scopes arrives in the feed itself, but one outside them
 * never does, and with paging even one inside it can be behind this page. Such a target is
 * fetched on its own under the same read filter — nothing leaks that the feed would not carry —
 * and stored as a snapshot. A target that is itself a copy at the source is not fetched: a copy
 * is never replicated onward, and the entry that needs it is skipped instead.
 */
async function plan(ctx: Peering, caller: Caller, row: ReplicaRow, entry: Entry, type: TypeDef, types: Map<string, TypeDef | null>, budget: Budget): Promise<Planned[]> {
	const out: Planned[] = [];
	await gather(ctx, caller, row, { entry, type, snapshot: false }, types, budget, out, new Set(), 0);
	return out;
}

async function gather(
	ctx: Peering,
	caller: Caller,
	row: ReplicaRow,
	item: Planned,
	types: Map<string, TypeDef | null>,
	budget: Budget,
	out: Planned[],
	seen: Set<string>,
	depth: number,
): Promise<void> {
	const { sql } = ctx;
	const { entry, type } = item;
	seen.add(entry.id);
	if (depth > REFERENCE_DEPTH) {
		throw new KnowError(
			`the entries it references are a chain more than ${REFERENCE_DEPTH} deep on ${row.peer_name}; the subscription does not follow it that far. Widen its scopes so that what it points at arrives in the feed itself`,
		);
	}
	const draft = store.toDraft(type, 0, "", null, { title: entry.title, data: entry.data, topic: entry.topic, tags: entry.tags, summary: entry.summary });
	// Already on the list is the pair that references each other, or two entries pointing at the
	// same target: it is fetched and written once.
	const referenced = [...new Set(draft.links.map(link => link.target))].filter(id => id !== entry.id && !seen.has(id));
	if (referenced.length > 0) {
		const present: { id: string }[] = await sql`select id from entries where id = any(${sql.array(referenced, "TEXT")}::text[]::uuid[])`;
		for (const id of referenced) {
			if (present.some(one => one.id === id)) continue;
			if (budget.fetches >= FETCHES_PER_PASS) {
				throw new KnowError(
					`this pass has already fetched ${FETCHES_PER_PASS} entries that the feed did not carry; the rest wait for the next pass. If this repeats, widen the subscription's scopes so that what it points at arrives in the feed itself`,
				);
			}
			budget.fetches++;
			const target = await fetch(ctx, caller, row, id);
			if (target.restricted) {
				throw new KnowError(`it references ${id}, which ${row.peer_name} shows this instance only as a stub: ask for access to it there, and the next pass brings both`);
			}
			if (target.imported !== null) {
				throw new KnowError(`it references ${id}, which is itself a copy on ${row.peer_name}: a copy is not replicated onward, so subscribe to the instance that holds the original`);
			}
			const targetType = await typeFor(ctx, caller, row, target, types);
			if (targetType === null) throw new KnowError(`it references ${id}, whose type \`${target.type}\` is defined here with a different schema`);
			await gather(ctx, caller, row, { entry: target, type: targetType, snapshot: true }, types, budget, out, seen, depth + 1);
		}
	}
	out.push(item);
}

/**
 * The entry's data without the reference fields pointing at entries this write is still to store,
 * and a note to write it again once they are there. A field the type requires cannot be left out,
 * so such an entry is refused and listed instead of stored half-way.
 */
async function withoutPending(item: Planned, pending: Set<string>, budget: Budget): Promise<Record<string, unknown>> {
	const { entry, type } = item;
	if (pending.size === 0) return entry.data;
	const draft = store.toDraft(type, 0, "", null, { title: entry.title, data: entry.data, topic: entry.topic, tags: entry.tags, summary: entry.summary });
	const fields = [...new Set(draft.links.filter(link => pending.has(link.target)).map(link => link.field))];
	if (fields.length === 0) return entry.data;
	const required = Array.isArray(type.schema.required) ? (type.schema.required as string[]) : [];
	const stuck = fields.find(field => required.includes(field.split(".")[0] ?? field));
	if (stuck !== undefined) {
		throw new KnowError(
			`it and the entry its \`${stuck}\` names reference each other, and \`${stuck}\` is required by \`${type.name}\`, so neither can be written before the other: define that field as optional, or break the circle at the source`,
		);
	}
	const data = { ...entry.data };
	for (const field of fields) delete data[field.split(".")[0] ?? field];
	budget.later.push(item);
	return data;
}

/** What one pass has already fetched beyond its feed, so that no source can make it dig for ever. */
interface Budget {
	fetches: number;
	/** Entries written without a reference that was not here yet, to be written again once it is. */
	later: Planned[];
}

/** The referenced entry as the source serves it to this subscriber, or why it cannot be had. */
async function fetch(ctx: Peering, caller: Caller, row: ReplicaRow, id: string): Promise<EntryResult> {
	try {
		return await federation.getEntry(ctx, caller, row.peer, { op: "entry.get", id });
	} catch (err: unknown) {
		if (!(err instanceof KnowError)) throw err;
		throw new KnowError(`it references ${id}, which ${row.peer_name} did not hand over: ${err.message}`);
	}
}

// ─── The nudge ──────────────────────────────────────────────────────────────────────────────

/**
 * A source answering `peer.nudge`: a receiver is told there is something after `after` for one of
 * its subscriptions, and asks the feed at once rather than waiting out its interval.
 */
export async function answerNudge(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.nudge">): Promise<PeerResults["peer.nudge"]> {
	await nudged(ctx, peer.id, req.subscription);
	return {};
}

