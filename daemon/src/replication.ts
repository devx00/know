/**
 * Replication, the receiving half: subscriptions that pull a slice of a linked instance into this
 * one, the loop that asks their feeds, and the nudge that makes the common case immediate.
 * `docs/replication.md` is the design; what is built here is its build task 2.
 *
 * Three things in it are easy to get wrong and are therefore written out rather than implied:
 *
 * - **The scope of a copy is passed on every write.** `importEntry` gives a person's import the
 *   scope `["*"]` when none is named, which for a replicated restricted entry would turn one
 *   sensitive on the source into one every agent here can read. A `mine` copy keeps the source's
 *   selectors verbatim; a `peer` copy takes the subscription's `local_scope`, which is required
 *   and may never be `*`.
 * - **The source's author is provenance, never `created_by`.** `know_admits` and
 *   `know_can_read_entry` take the author, so writing a remote principal there would hand it the
 *   creator's rights over the copy; it could not work at two hops either, since an instance may
 *   vouch only for its own principals.
 * - **A per-item failure never stalls the cursor.** An entry whose reference cannot be brought, or
 *   whose type has a different schema here, is recorded in `replica_skipped` and the pass moves on.
 */
import type { SQL } from "bun";
import type { Entry, EntryResult, PeerRequest, PeerResults, Replica, Request, Results, TypeDef } from "../../protocol/index.ts";
import type { Caller } from "./caller.ts";
import { learn, linkedPeer, type Peering, tell, vouchedIn } from "./crossing.ts";
import { LinkFailure, PeerRefusal } from "./link.ts";
import * as federation from "./federation.ts";
import * as peers from "./peers.ts";
import type { PeerRow } from "./peers.ts";
import { sendDirect } from "./channels.ts";
import { record } from "./recording.ts";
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
 * `blocked`, a contact that was never accepted `contact_pending`. A `LinkFailure` is never in this
 * list whatever it says, because a transport that dropped is a hiccup: an instance that goes away
 * closes the socket, and a closed socket is not an answer about the subscription.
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
	cursor: string;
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
	select r.id, r.peer, pe.name as peer_name, pe.tier, r.scopes, r.types, r.mode, r.local_scope,
		r.cursor::text as cursor, r.on_revoke, r.state, r.every_seconds, r.runs, r.stopped_reason, r.stopped_at, r.last_at, r.last_error,
		know_principal(p) as created_by, r.created_at,
		(select count(*) from replica_holdings h where h.replica = r.id)::text as entries,
		(select count(*) from replica_holdings h where h.replica = r.id and h.snapshot)::text as snapshots
	from replicas r join peers pe on pe.id = r.peer join principals p on p.id = r.created_by`;

async function skippedOf(sql: SQL, id: string): Promise<Replica["skipped"]> {
	const rows: { entry_id: string; title: string | null; reason: string; at: Date }[] = await sql`
		select entry_id, title, reason, at from replica_skipped where replica = ${id}::uuid order by at desc limit ${SKIPPED_SHOWN}`;
	return rows.map(row => ({ entry: row.entry_id, title: row.title, reason: row.reason, at: row.at.toISOString() }));
}

async function toReplica(sql: SQL, row: ReplicaRow): Promise<Replica> {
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
		entries: Number(row.entries),
		snapshots: Number(row.snapshots),
		skipped: await skippedOf(sql, row.id),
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
			`${peer.name} does not do \`${lacks}\`: it runs a build from before replication, or the two have not told each other what they speak since it was updated (know peers refresh does that). Nothing was created`,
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
		insert into replicas (peer, scopes, types, local_scope, every_seconds, on_revoke, created_by)
		values (${peer.id}, ${req.scopes === undefined ? null : sql.array(req.scopes, "TEXT")}::text[],
			${req.types === undefined ? null : sql.array(req.types, "TEXT")}::text[],
			${sql.array(local, "TEXT")}::text[], ${req.every_seconds ?? 900}, ${req.on_revoke}, ${caller.principal.id}::uuid)
		returning id`;
	const fresh = made[0];
	if (!fresh) throw new Error("creating a subscription returned no row");
	const rows: ReplicaRow[] = [await oneReplica(sql, fresh.id)];
	const row = rows[0];
	if (!row) throw new Error("creating a subscription returned no row");
	// The first pass runs now rather than at the first interval: a subscription that brings nothing
	// for fifteen minutes looks broken, and this is the moment its owner is watching.
	start(ctx, row.id);
	return toReplica(sql, row);
}

export async function listReplicas(sql: SQL, caller: Caller): Promise<Replica[]> {
	requirePerson(caller, "listing the subscriptions");
	const rows: ReplicaRow[] = await sql`${SELECT(sql)} order by r.created_at desc`;
	return Promise.all(rows.map(row => toReplica(sql, row)));
}

export async function setReplica(ctx: Peering, caller: Caller, req: Req<"replica.set">): Promise<Replica> {
	const { sql } = ctx;
	requirePerson(caller, "changing a subscription");
	const before = await oneReplica(sql, req.id);
	if (req.local_scope !== undefined && before.tier === "mine") {
		throw new KnowError(`${before.peer_name} is one of your own instances: its copies keep the scopes the entries have there, so there is no \`local_scope\` to set`);
	}
	if (req.local_scope !== undefined && req.local_scope.includes("*")) {
		throw new KnowError(`\`local_scope\` may not be \`*\`: that would make every copy readable by every agent here, whatever it was scoped as on ${before.peer_name}`);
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
			every_seconds = coalesce(${req.every_seconds ?? null}::int, every_seconds),
			on_revoke = coalesce(${req.on_revoke ?? null}::text, on_revoke)
		where id = ${req.id}::uuid`;
	// Scopes that changed make the cursor's past wrong: what was outside them was never served, so
	// a widened subscription starts again from the beginning to bring what it skipped.
	if (req.scopes !== undefined) await sql`update replicas set cursor = 0 where id = ${req.id}::uuid`;
	if (req.stopped === true) await stop(ctx, req.id, `${caller.principal.handle} stopped it`);
	if (req.stopped === false) await resume(ctx, req.id);
	if (req.run === true || req.scopes !== undefined) start(ctx, req.id);
	return toReplica(sql, await oneReplica(sql, req.id));
}

export async function removeReplica(sql: SQL, caller: Caller, req: Req<"replica.remove">): Promise<Results["replica.remove"]> {
	requirePerson(caller, "removing a subscription");
	await oneReplica(sql, req.id);
	// The copies stay as they are, their holdings going with the subscription: what was copied is
	// knowledge this instance holds, and build task 3 is what `on_revoke` does to it.
	await sql`delete from replicas where id = ${req.id}::uuid`;
	clearTimeout(timers.get(req.id));
	timers.delete(req.id);
	passes.forget(req.id);
	locks.delete(req.id);
	return {};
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

/** Passes in a row closed at the link before a source that no longer accepts this one is read as one. */
const LINK_REFUSALS_BEFORE_STOP = 3;

/**
 * A subscription stops: the link ended, its grant was revoked, the certificate that made the peer
 * one of the owner's own went, the peer no longer serves a feed, or a person said so.
 *
 * The cursor is kept, which is the whole point of stopping rather than removing: a grant given
 * back resumes where it left off instead of copying the slice again. What was already copied is
 * `on_revoke`'s to decide, and the owner is told once — a link ending can take hundreds of copies
 * with it, and that is one thing to say, not hundreds.
 */
export async function stop(ctx: Peering, id: string, reason: string): Promise<void> {
	const { sql } = ctx;
	const row = await oneReplica(sql, id).catch(() => null);
	if (row === null || row.state === "stopped") return;
	clearTimeout(timers.get(id));
	timers.delete(id);
	const why = reason.slice(0, 500);
	// The running flag is not dropped here. A pass that is already walking ends itself on the
	// generation this stop raises; forgetting it would let the pass after a resume run beside it.
	const stopped = await underLock(id, async () => {
		// Under the lock the writes of a pass are taken under, so a copy is either written before
		// this and listed below, or not written at all. In one statement with the generation,
		// which is what tells a pass from before this stop from the one after the resume.
		//
		// What the stop will do to each copy is marked in the same transaction as the state: a
		// daemon that goes down midway through the loop below finds the marks when it starts again
		// and finishes them, rather than leaving copies live under a stopped `hide` subscription.
		// Stopping one that is already stopped does nothing twice (the owner is told once, the
		// copies are put away once).
		return sql.begin(async tx => {
			const fenced: { id: string }[] = await tx`
				update replicas set state = 'stopped', generation = generation + 1, stopped_reason = ${why}, stopped_at = now()
				where id = ${id}::uuid and state <> 'stopped'
				returning id`;
			if (fenced.length === 0) return null;
			const held: { entry_id: string }[] = await tx`select entry_id from replica_holdings where replica = ${id}::uuid`;
			// A copy another subscription still keeps in step is not this one's to put away: it is
			// here on that subscription's account too, and retiring it would take away what is
			// still being refreshed. It is put away when the last subscription holding it stops.
			// Which subscriptions hold a copy is the holdings' to say; the copy's own row names
			// one instance and one revision, and cannot speak for two subscriptions at once.
			const mine: { entry_id: string }[] = await tx`
				update replica_holdings h set stopped_reason = ${why},
					stopped_pending = ${row.on_revoke !== "keep"} and not exists (
						select 1 from replica_holdings o join replicas r on r.id = o.replica
						where o.entry_id = h.entry_id and o.replica <> ${id}::uuid and r.state <> 'stopped')
				where h.replica = ${id}::uuid
				returning h.entry_id`;
			// A copy nothing else keeps in step says, from now on, that nothing is coming to
			// refresh it: a reader of the entry has no other way of knowing that its origin is gone.
			await tx`
				update entry_origins o set stopped_reason = ${why}
				where o.entry_id in (select entry_id from replica_holdings where replica = ${id}::uuid)
					and not exists (
						select 1 from replica_holdings h join replicas r on r.id = h.replica
						where h.entry_id = o.entry_id and h.replica <> ${id}::uuid and r.state <> 'stopped')`;
			return { copies: held.length, listed: mine.length };
		});
	});
	if (stopped === null) return;
	await putAwayPending(ctx, row);
	await tellOwner(ctx, row, reason, stopped.copies);
}

/**
 * Puts away every copy a stop marked and has not dealt with yet, which is the whole of them right
 * after a stop and whatever a stopped daemon left behind when it starts again.
 */
async function putAwayPending(ctx: Peering, row: ReplicaRow): Promise<void> {
	const { sql } = ctx;
	const [owner] = await peers.principalsById(sql, [row.created_by.id]);
	const caller: Caller = owner === undefined ? await knowd(sql) : { session: `replica-${row.id}`, principal: owner };
	const pending: { entry_id: string }[] = await sql`
		select entry_id from replica_holdings where replica = ${row.id}::uuid and stopped_pending`;
	for (const copy of pending) await putAway(ctx, caller, row, copy.entry_id);
}

/** Finishes the put-away of every subscription a daemon that went down left halfway through. */
export async function finishStopping(ctx: Peering): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`
		select distinct h.replica as id from replica_holdings h join replicas r on r.id = h.replica
		where h.stopped_pending and r.state = 'stopped'`;
	for (const row of rows) {
		const replica = await oneReplica(ctx.sql, row.id).catch(() => null);
		if (replica !== null) await putAwayPending(ctx, replica);
	}
}

/**
 * Undoes what this subscription's stop did to each copy, and nothing else: the scope goes back to
 * what the copy had before the stop wrote over it, and a retirement this stop wrote is undone by
 * a revision of its own. A copy's content is already here; nothing is asked of the source, and
 * the cursor is untouched, so the subscription carries on from where it left off.
 *
 * What the owner did while it was stopped stands. The record the stop left per copy is what makes
 * that possible: the scope is put back only while the copy still carries exactly what the stop
 * hid it under, and the retirement only while the copy is still at the revision the stop wrote.
 * Anything else is a person having acted on the entry since, and what a person did to an entry is
 * not a subscription's to undo.
 */
async function bringBack(ctx: Peering, row: ReplicaRow): Promise<void> {
	const { sql } = ctx;
	const [owner] = await peers.principalsById(sql, [row.created_by.id]);
	const caller: Caller = owner === undefined ? await knowd(sql) : { session: `replica-${row.id}`, principal: owner };
	const copies: { entry_id: string; stopped_scope: string[] | null; stopped_revision: number | null }[] = await sql`
		select entry_id, stopped_scope, stopped_revision from replica_holdings
		where replica = ${row.id}::uuid and stopped_reason is not null`;
	for (const copy of copies) {
		const id = copy.entry_id;
		const current = await store.currentRevision(sql, id, caller.principal).catch(() => null);
		if (current === null) continue;
		if (copy.stopped_revision !== null && current.revision === copy.stopped_revision && current.retired) {
			await unretire(ctx, caller, row, id, current.type);
		}
		// The scope the stop wrote over is put back as it was, which for a copy the owner had
		// re-scoped is the owner's own scope and not the subscription's.
		if (copy.stopped_scope !== null) {
			const scoped: { scope: string[] }[] = await sql`select scope from entries where id = ${id}::uuid`;
			const now = scoped[0]?.scope ?? [];
			if (now.length === 1 && now[0] === row.created_by.handle) await store.setScopeRaw(sql, id, copy.stopped_scope);
		}
	}
	await sql`
		update replica_holdings set stopped_reason = null, stopped_pending = false, stopped_scope = null, stopped_revision = null
		where replica = ${row.id}::uuid`;
}

/** A retirement this subscription's stop wrote, undone by a revision of the copy's own content. */
async function unretire(ctx: Peering, caller: Caller, row: ReplicaRow, id: string, typeName: string): Promise<void> {
	const { sql } = ctx;
	const type = await store.getType(sql, typeName).catch(() => null);
	if (type === null) return;
	const held = await store.getEntry(sql, caller, id);
	if (!("data" in held)) return;
	const draft = store.toDraft(type, 0, "", id, { title: held.title, data: held.data, topic: held.topic, tags: held.tags, summary: held.summary });
	await record(sql, caller, {
		type,
		update: true,
		createMissing: false,
		change: `the subscription to ${row.peer_name} resumed, so this copy is kept in step again`,
		scope: [],
		relatedScopes: [],
		origin: null,
		confidence: held.stated,
		toUpdate: "the copy is brought up to date by the subscription itself",
		ontoCopies: true,
		drafts: [draft],
	});
}

/**
 * `retire` and `hide` over one copy; `hide` also takes it out of every agent's sight. What it did
 * is recorded against the holding, so that the resume can undo this and leave everything else.
 */
async function putAway(ctx: Peering, caller: Caller, row: ReplicaRow, id: string): Promise<void> {
	const { sql, hub } = ctx;
	const scoped: { scope: string[] }[] = await sql`select scope from entries where id = ${id}::uuid`;
	const before = scoped[0]?.scope ?? null;
	// Out of sight is a scope naming nobody but the person the subscription belongs to: nothing in
	// the daemon has a hidden flag, and a retired entry is already out of queries that do not ask
	// for it. Written raw, because the handle is a selector this instance need not have a group for.
	if (row.on_revoke === "hide" && before !== null) await store.setScopeRaw(sql, id, [row.created_by.handle]);
	const current: { retired: boolean }[] = await sql`
		select r.retired from entry_revisions r where r.entry_id = ${id}::uuid and r.current`;
	// A copy that was retired already — at the source, or by a subscription that stopped before
	// this one — is left as it is, and this stop does not claim the retirement it did not write.
	let wrote: number | null = null;
	if (current.length > 0 && current[0]?.retired !== true) {
		const { entry, notify } = await store.retireEntry(
			sql,
			caller,
			{ op: "entry.retire", id, reason: `the subscription that brought it from ${row.peer_name} stopped: ${row.stopped_reason ?? "it stopped"}` },
			true,
		);
		wrote = entry.revision;
		if (notify) hub.publish({ kind: "entry", entry });
	}
	await sql`
		update replica_holdings set stopped_pending = false,
			stopped_scope = ${row.on_revoke === "hide" && before !== null ? sql.array(before, "TEXT") : null}::text[],
			stopped_revision = ${wrote}
		where replica = ${row.id}::uuid and entry_id = ${id}::uuid`;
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
 * What the stop put away is brought back **here**, not fetched again: the copies are still in the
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
	await underLock(id, async () => {
		// The generation again, so that a pass still holding a page from before the stop cannot
		// write beside the pass this resume starts.
		const started: { id: string }[] = await sql`
			update replicas set state = 'idle', generation = generation + 1, stopped_reason = null, stopped_at = null,
				told_at = null, refused_link = 0
			where id = ${id}::uuid and state = 'stopped' returning id`;
		if (started.length === 0) return;
		if (row.on_revoke !== "keep") await bringBack(ctx, row);
		// What the copies said about their origin is no longer true.
		await sql`
			update entry_origins set stopped_reason = null
			where entry_id in (select entry_id from replica_holdings where replica = ${id}::uuid)`;
	});
	start(ctx, id);
}

/** Every subscription of one peer stops: its link ended, or what it granted was taken back. */
export async function stopForPeer(ctx: Peering, peer: string, reason: string): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`select id from replicas where peer = ${peer} and state <> 'stopped'`;
	for (const row of rows) await stop(ctx, row.id, reason);
}

/** Every subscription of one peer starts again: it is linked, or granted, once more. */
export async function resumeForPeer(ctx: Peering, peer: string): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`select id from replicas where peer = ${peer} and state = 'stopped'`;
	for (const row of rows) await resume(ctx, row.id);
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

	/** The subscription is gone: it has no pass and is owed none. */
	forget(id: string): void {
		this.#running.delete(id);
		this.#again.delete(id);
	}
}

const passes = new Passes();
/** How long the next failure waits, per subscription. */
const backoff = new Map<string, number>();

/** Runs a pass now unless one is going, and schedules the next. */
export function start(ctx: Peering, id: string): void {
	clearTimeout(timers.get(id));
	timers.delete(id);
	void pass(ctx, id);
}

/** Asks every subscription whose peer is connected; called when the link endpoint attaches. */
export async function startAll(ctx: Peering): Promise<void> {
	// A stop that a daemon going down interrupted left its copies marked and not yet put away:
	// they are dealt with before anything is asked for, or a `hide` subscription that stopped
	// while the machine was shutting down would leave copies readable for good.
	await finishStopping(ctx);
	const rows: { id: string }[] = await ctx.sql`select id from replicas`;
	for (const row of rows) start(ctx, row.id);
}

/** A source said there is something after `after` for one of our subscriptions. */
export async function nudged(ctx: Peering, peer: string, subscription: string): Promise<void> {
	const rows: { id: string }[] = await ctx.sql`select id from replicas where id = ${subscription}::uuid and peer = ${peer}`;
	// A nudge for a subscription that is not ours, or not this peer's, is ignored: it carries no
	// content, so the worst an unknown one can do is nothing.
	for (const row of rows) start(ctx, row.id);
}

function later(ctx: Peering, id: string, ms: number): void {
	clearTimeout(timers.get(id));
	timers.set(
		id,
		setTimeout(() => {
			timers.delete(id);
			void pass(ctx, id);
		}, ms),
	);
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
	if (!passes.begin(id)) return;
	try {
		const row = await oneReplica(sql, id).catch(() => null);
		if (row === null) return;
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
		// beside the pass that follows them.
		const running: { generation: string }[] = await sql`
			update replicas set state = 'running' where id = ${id}::uuid and state <> 'stopped' returning generation::text as generation`;
		const generation = running[0]?.generation;
		if (generation === undefined) return;
		try {
			const brought = await walk(ctx, row, generation);
			backoff.delete(id);
			await sql`
				update replicas set state = 'idle', runs = runs + 1, last_at = now(), last_error = null, refused_link = 0
				where id = ${id}::uuid and state <> 'stopped' and generation = ${generation}::bigint`;
			if (brought > 0) console.log(`replication: ${brought} entries from ${row.peer_name}`);
			later(ctx, id, row.every_seconds * 1000);
		} catch (err: unknown) {
			const why = err instanceof Error ? err.message : String(err);
			// A refusal is the source's last word, not a failure to retry: the grant behind the
			// subscription was revoked, or that instance no longer serves a feed at all. Backing off
			// and asking again for ever would ask a stranger the same refused question every
			// quarter of an hour.
			// Stopped, or started again, while this pass was walking: the stop has already said why
			// and dealt with the copies, and this pass has nothing to add.
			if (err instanceof Superseded) return;
			if (err instanceof PeerRefusal && FINAL.includes(err.code ?? "")) {
				await stop(ctx, id, `${row.peer_name} refused the feed: ${why.slice(0, 300)}`);
				return;
			}
			// The source closing the connection on this instance is no answer about the
			// subscription the first time it happens: an instance that has just started has not read
			// its peer list yet, and one that restarts mid-pass closes what it was holding. It is an
			// answer once it is all this instance gets, and until it is read as one a subscription
			// whose source has dropped the link backs off and asks again for ever, with its `retire`
			// copies left live and its owner told nothing.
			const dropped = err instanceof LinkFailure && err.code === "not_accepted";
			const counted: { refused_link: number }[] = await sql`
				update replicas set refused_link = case when ${dropped} then refused_link + 1 else 0 end,
					state = 'failed', runs = runs + 1, last_at = now(), last_error = ${why.slice(0, 1000)}
				where id = ${id}::uuid and state <> 'stopped' and generation = ${generation}::bigint
				returning refused_link`;
			if ((counted[0]?.refused_link ?? 0) >= LINK_REFUSALS_BEFORE_STOP) {
				await stop(ctx, id, `${row.peer_name} no longer accepts this instance: ${LINK_REFUSALS_BEFORE_STOP} passes in a row were closed at the link (${why.slice(0, 200)})`);
				return;
			}
			const wait = Math.min(backoff.get(id) ?? RETRY_MIN_MS, RETRY_MAX_MS);
			backoff.set(id, wait * 2);
			later(ctx, id, wait);
		}
	} finally {
		if (passes.end(id)) void pass(ctx, id);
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
	// A session of its own, kept across passes: every revision names the session that wrote it
	// (`entry_revisions.session_id`), so a subscription needs a real one rather than a label, and
	// one per subscription is what makes a copy's history say which subscription brought it.
	const session = `replica-${row.id}`;
	await sql`
		insert into sessions (id, principal_id) values (${session}, ${owner.id}::uuid)
		on conflict (id) do update set principal_id = excluded.principal_id, last_seen = now()`;
	const caller: Caller = { session, principal: owner };
	const types = new Map<string, TypeDef | null>();
	const budget: Budget = { fetches: 0, later: [] };
	let since = Number(row.cursor);
	let brought = 0;
	for (let page = 0; page < PAGES_PER_PASS; page++) {
		await stillOurs(sql, row.id, generation);
		const answer = await askFeed(ctx, caller, row, since);
		// The page was asked for before the stop and arrives after it: nothing of it is written.
		await stillOurs(sql, row.id, generation);
		for (const id of answer.withdrawn) {
			await stillOurs(sql, row.id, generation);
			await withdraw(ctx, caller, row, id);
		}
		for (const entry of answer.entries) {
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

/** One `peer.feed` request, carried like any other peer op and answered under the subscriber's read filter. */
async function askFeed(ctx: Peering, caller: Caller, row: ReplicaRow, since: number): Promise<PeerResults["peer.feed"]> {
	const { sql, link } = ctx;
	const peer = await linkedPeer(sql, row.peer);
	// Checked before every request, not only when the subscription was made: a peer that was
	// updated the other way — or that this instance has since learnt more about — may no longer
	// serve a feed at all, and that is a reason to stop rather than to keep asking.
	const lacks = peers.lacking(peer, "peer.feed");
	if (lacks !== null) throw new PeerRefusal("unsupported", `${peer.name} no longer reports \`${lacks}\`, so it serves no feed`);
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
	return { ...answer, withdrawn: answer.withdrawn ?? [], cursor: Number(answer.cursor ?? since), more: answer.more === true };
}

/** An entry the subscription held and may no longer read: the copy is retired, its history kept. */
async function withdraw(ctx: Peering, caller: Caller, row: ReplicaRow, id: string): Promise<void> {
	const { sql, hub } = ctx;
	// `retired` is a flag of the current revision, not of the entry: a copy already retired is left
	// alone rather than retired twice.
	const mine: { id: string; retired: boolean }[] = await sql`
		select en.id, r.retired from entries en
			join replica_holdings h on h.entry_id = en.id
			join entry_revisions r on r.entry_id = en.id and r.current
		where en.id = ${id}::uuid and h.replica = ${row.id}::uuid`;
	const copy = mine[0];
	if (!copy || copy.retired) return;
	const { entry, notify } = await store.retireEntry(
		sql,
		caller,
		{
			op: "entry.retire",
			id,
			reason: `no longer served by ${row.peer_name} to this subscription: either it is out of its scopes there, or this instance may no longer read it`,
		},
		true,
	);
	if (notify) hub.publish({ kind: "entry", entry });
}

/** Notes what a pass could not bring, so that `know replicas` can show it to the owner. */
async function skip(sql: SQL, row: ReplicaRow, entry: { id: string; title?: string }, reason: string): Promise<void> {
	await sql`
		insert into replica_skipped (replica, entry_id, reason, title)
		values (${row.id}::uuid, ${entry.id}::uuid, ${reason}, ${entry.title ?? null})
		on conflict (replica, entry_id) do update set reason = excluded.reason, title = excluded.title, at = now()`;
}

/** The entry is wanted again: whatever it was skipped for last time no longer holds. */
async function unskip(sql: SQL, row: ReplicaRow, id: string): Promise<void> {
	await sql`delete from replica_skipped where replica = ${row.id}::uuid and entry_id = ${id}::uuid`;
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
 * The write itself, with the scope rule of the tier and the provenance beside `imported`.
 *
 * `pending` is what the same feed item is still to store: a reference to one of those cannot be
 * written yet, since the entry is not in the database until its own write finishes.
 */
async function write(ctx: Peering, caller: Caller, row: ReplicaRow, item: Planned, budget: Budget, pending: Set<string>): Promise<void> {
	const { sql, hub } = ctx;
	const { entry, type, snapshot } = item;
	const copies: { instance: string | null; revision: number | null; source_scope: string[] | null; scope: string[] }[] = await sql`
		select o.instance, o.revision, o.source_scope, en.scope
		from entries en left join entry_origins o on o.entry_id = en.id where en.id = ${entry.id}::uuid`;
	const [here] = copies;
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
		await hold(sql, row, entry.id, snapshot);
		return;
	}
	const update = here !== undefined;
	// The scope first, before the content and before anything that can fail: a copy must never end
	// up more readable than its source, at any moment in its life. Following it afterwards leaves
	// new content under the old, wider scope for as long as anything in between throws — and the
	// retirement branch below used to return before it ran at all.
	if (update) await followScope(ctx, caller, row, entry, here);
	const scope = update ? [] : row.tier === "mine" ? entry.scope : row.local_scope;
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
	const [written] = await record(sql, caller, {
		type,
		update,
		createMissing: false,
		change: update ? `revision ${entry.revision} on ${row.peer_name}` : null,
		// A `mine` copy keeps the source's selectors as they are: between one person's own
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
	if (!written) throw new Error("recording one draft returned no result");
	// A new copy records what the scope was at the source, in the same statement that makes it a
	// copy, so that the next pull can tell a restriction there from a re-scoping here; without it
	// the first restriction is read as "someone here changed it" and never followed. An entry that
	// arrives already retired needs it as much as a live one. Afterwards `followScope` keeps it.
	await sql`
		insert into entry_origins (entry_id, instance, revision, imported_by, source_author, source_reviser, source_scope)
		values (${entry.id}::uuid, ${row.peer}, ${entry.revision}, ${caller.principal.id}::uuid,
			${entry.created_by.handle}, ${entry.revised_by.handle}, ${sql.array(entry.scope, "TEXT")}::text[])
		on conflict (entry_id) do update
			set revision = excluded.revision, imported_by = excluded.imported_by, imported_at = now(),
				source_author = excluded.source_author, source_reviser = excluded.source_reviser,
				-- Something is keeping it in step again, whatever an earlier stop said of it.
				stopped_reason = null`;
	await hold(sql, row, entry.id, snapshot);
	// A retirement at the source has to reach the copy; import refuses a retired entry outright,
	// which is why replication writes the content first and retires afterwards.
	if (entry.retired) {
		const retired = await store.retireEntry(sql, caller, { op: "entry.retire", id: entry.id, reason: `retired on ${row.peer_name}` }, true);
		if (retired.notify) hub.publish({ kind: "entry", entry: retired.entry });
		return;
	}
	if (type.notify && written.outcome !== "unchanged") {
		const [fresh] = await store.readableRevisions(sql, caller.principal, [written.seq]);
		if (fresh) hub.publish({ kind: "entry", entry: fresh });
	}
}

/**
 * A `mine` copy follows the source's scope: a restriction made there after the copy was taken has
 * to reach it, or an entry locked down at the source stays readable here for ever. What makes that
 * safe is `entry_origins.source_scope`, the scope the entry had at the source when it was last
 * pulled: when the copy still carries exactly that, nobody here has re-scoped it and the source's
 * new scope is applied; when it carries something else, a person re-scoped it on this instance and
 * that stands — which is the one local change to a copy the design allows.
 *
 * A `peer` copy keeps `local_scope`: the source's selectors name its own agents and mean nothing
 * here, so there is nothing to follow.
 */
async function followScope(
	ctx: Peering,
	caller: Caller,
	row: ReplicaRow,
	entry: Entry,
	before: { source_scope: string[] | null; scope: string[] } | undefined,
): Promise<void> {
	if (row.tier !== "mine") return;
	const { sql } = ctx;
	const same = (one: readonly string[], other: readonly string[]): boolean =>
		one.length === other.length && [...one].sort().join("\u0000") === [...other].sort().join("\u0000");
	if (before !== undefined) {
		const last = before.source_scope;
		// Without a recorded source scope the copy predates this and nothing can be told apart:
		// its scope is left alone, and the next pull after this one has the record to work from.
		if (last === null || !same(before.scope, last) || same(before.scope, entry.scope)) {
			await sql`update entry_origins set source_scope = ${sql.array(entry.scope, "TEXT")}::text[] where entry_id = ${entry.id}::uuid`;
			return;
		}
		// Raw: `entry.scope` normalises, and a selector this instance does not have — a project, and
		// above all an `@group`, which is never replicated — makes that throw. A copy that cannot
		// follow its source because it cannot parse the source's words is a copy left readable.
		await store.setScopeRaw(sql, entry.id, entry.scope);
	}
	await sql`update entry_origins set source_scope = ${sql.array(entry.scope, "TEXT")}::text[] where entry_id = ${entry.id}::uuid`;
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

/** Peers with a nudge owed, so that a burst of writes sends one each rather than one per write. */
const pending = new Map<string, Timer>();

/**
 * Tells the subscribers of this instance that something they want has been written. It carries the
 * position and no content, and goes only to a subscription that has asked before and whose
 * principal may read the entry now: the served record `peer.feed` keeps is what says who wants
 * what, and nothing here widens it.
 *
 * It is coalesced per peer, because a batch of writes is one thing for a receiver to come and get.
 */
export function nudge(ctx: Peering, entry: { id: string }): void {
	if (pending.has(entry.id)) return;
	pending.set(
		entry.id,
		setTimeout(() => {
			pending.delete(entry.id);
			void sendNudges(ctx, entry.id).catch(err => console.error("nudging subscribers failed:", err));
		}, NUDGE_WAIT_MS),
	);
}

/** How long writes are gathered before the subscribers are told. */
const NUDGE_WAIT_MS = 2_000;

async function sendNudges(ctx: Peering, entryId: string): Promise<void> {
	const { sql } = ctx;
	// The entry's feed position, which for a scope change is the scope's and not the revision's:
	// the same `greatest(seq, scope_seq)` the feed is ordered by.
	const rows: { peer: string; subscription: string; position: string }[] = await sql`
		select f.peer, f.subscription,
			greatest(coalesce(en.scope_seq, 0), (select max(r.seq) from entry_revisions r where r.entry_id = en.id))::text as position
		from peer_feeds f
			join entries en on en.id = ${entryId}::uuid
		where know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, f.principal_id)
			and (f.scopes is null or en.scope && f.scopes)`;
	if (rows.length === 0) return;
	const voice = await knowd(sql);
	const me = await peers.requireInstance(sql);
	const principals = await peers.describePrincipals(sql, me.id, [voice.principal.id], true);
	for (const row of rows) {
		const peer = await linkedPeer(sql, row.peer).catch(() => null);
		if (peer === null) continue;
		// Through the outbox: a receiver that is not reachable now is nudged when it comes back, and
		// a nudge that never arrives costs nothing — the next pass catches up from the cursor.
		await tell(ctx, peer, { op: "peer.nudge", subscription: row.subscription, after: Number(row.position), as: voice.principal.id, principals });
	}
}
