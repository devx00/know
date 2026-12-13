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
import * as federation from "./federation.ts";
import * as peers from "./peers.ts";
import type { PeerRow } from "./peers.ts";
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
	last_at: Date | null;
	last_error: string | null;
	created_by: Replica["created_by"];
	created_at: Date;
	entries: string;
	snapshots: string;
}

const SELECT = (sql: SQL) => sql`
	select r.id, r.peer, pe.name as peer_name, pe.tier, r.scopes, r.types, r.mode, r.local_scope,
		r.cursor::text as cursor, r.on_revoke, r.state, r.every_seconds, r.runs, r.last_at, r.last_error,
		know_principal(p) as created_by, r.created_at,
		(select count(*) from entry_origins o where o.replica = r.id)::text as entries,
		(select count(*) from entry_origins o where o.replica = r.id and o.snapshot)::text as snapshots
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
	if (req.run === true || req.scopes !== undefined) start(ctx, req.id);
	return toReplica(sql, await oneReplica(sql, req.id));
}

export async function removeReplica(sql: SQL, caller: Caller, req: Req<"replica.remove">): Promise<Results["replica.remove"]> {
	requirePerson(caller, "removing a subscription");
	await oneReplica(sql, req.id);
	// The copies stay as they are, with their `entry_origins` row keeping `replica` null: what was
	// copied is knowledge this instance holds, and build task 3 is what `on_revoke` does to it.
	await sql`delete from replicas where id = ${req.id}::uuid`;
	clearTimeout(timers.get(req.id));
	timers.delete(req.id);
	passes.forget(req.id);
	return {};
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
		await sql`update replicas set state = 'running' where id = ${id}::uuid`;
		try {
			const brought = await walk(ctx, row);
			backoff.delete(id);
			await sql`update replicas set state = 'idle', runs = runs + 1, last_at = now(), last_error = null where id = ${id}::uuid`;
			if (brought > 0) console.log(`replication: ${brought} entries from ${row.peer_name}`);
			later(ctx, id, row.every_seconds * 1000);
		} catch (err: unknown) {
			const why = err instanceof Error ? err.message : String(err);
			await sql`update replicas set state = 'failed', runs = runs + 1, last_at = now(), last_error = ${why.slice(0, 1000)} where id = ${id}::uuid`;
			const wait = Math.min(backoff.get(id) ?? RETRY_MIN_MS, RETRY_MAX_MS);
			backoff.set(id, wait * 2);
			later(ctx, id, wait);
		}
	} finally {
		if (passes.end(id)) void pass(ctx, id);
	}
}

/** Asks and applies pages until the source says there is nothing behind the cursor. Returns what arrived. */
async function walk(ctx: Peering, row: ReplicaRow): Promise<number> {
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
		const answer = await askFeed(ctx, caller, row, since);
		for (const id of answer.withdrawn) await withdraw(ctx, caller, row, id);
		for (const entry of answer.entries) {
			const kept = await apply(ctx, caller, row, entry, types, budget);
			if (kept) brought++;
		}
		since = answer.cursor;
		await sql`update replicas set cursor = greatest(cursor, ${since}) where id = ${row.id}::uuid`;
		if (!answer.more) break;
	}
	return brought;
}

/** One `peer.feed` request, carried like any other peer op and answered under the subscriber's read filter. */
async function askFeed(ctx: Peering, caller: Caller, row: ReplicaRow, since: number): Promise<PeerResults["peer.feed"]> {
	const { sql, link } = ctx;
	const peer = await linkedPeer(sql, row.peer);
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
			join entry_origins o on o.entry_id = en.id
			join entry_revisions r on r.entry_id = en.id and r.current
		where en.id = ${id}::uuid and o.replica = ${row.id}::uuid`;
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
 */
async function apply(ctx: Peering, caller: Caller, row: ReplicaRow, entry: Entry, types: Map<string, TypeDef | null>, budget: Budget): Promise<boolean> {
	const { sql } = ctx;
	if (row.types !== null && !row.types.includes(entry.type)) return false;
	try {
		const type = await typeFor(ctx, caller, row, entry, types);
		if (type === null) return false;
		await write(ctx, caller, row, entry, type, false, budget, new Set());
		// A pair that references each other is written in two steps: the one written first went in
		// without the reference that was not here yet, and now that the other is, it is written
		// again with it. One extra revision on the copy, which says what it is.
		const pending = budget.later.splice(0);
		for (const again of pending) await write(ctx, caller, row, again.entry, again.type, true, budget, new Set());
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
 * The write itself, with the scope rule of the tier and the provenance beside `imported`.
 *
 * `snapshot` marks a target fetched because something referenced it: it is outside the
 * subscription's scopes, so no later pass refreshes it, and `know replicas` says so.
 */
async function write(ctx: Peering, caller: Caller, row: ReplicaRow, entry: Entry, type: TypeDef, snapshot: boolean, budget: Budget, writing: Set<string>): Promise<void> {
	const { sql, hub } = ctx;
	const copies: { instance: string | null; replica: string | null; source_scope: string[] | null; scope: string[] }[] = await sql`
		select o.instance, o.replica, o.source_scope, en.scope
		from entries en left join entry_origins o on o.entry_id = en.id where en.id = ${entry.id}::uuid`;
	const [here] = copies;
	if (here && here.instance !== row.peer) {
		throw new KnowError(
			here.instance === null
				? `an entry with this id is this instance's own, not a copy of ${row.peer_name}'s: the two instances would have to agree on who owns it`
				: `an entry with this id is here as a copy of another instance than ${row.peer_name}`,
		);
	}
	const update = here !== undefined;
	// The scope first, before the content and before anything that can fail: a copy must never end
	// up more readable than its source, at any moment in its life. Following it afterwards leaves
	// new content under the old, wider scope for as long as anything in between throws — and the
	// retirement branch below used to return before it ran at all.
	if (update) await followScope(ctx, caller, row, entry, here);
	// Written before its references are followed, so that a pair pointing at each other is stored
	// rather than chased: the second of the two finds the first here already. Its own links are
	// applied by `record` below, which is where a target that is still missing would be refused —
	// hence the fetching first, with this entry marked as being written.
	writing.add(entry.id);
	try {
		await bringReferences(ctx, caller, row, entry, type, budget, writing);
	} finally {
		writing.delete(entry.id);
	}
	const scope = update ? [] : row.tier === "mine" ? entry.scope : row.local_scope;
	// A reference to an entry further up this chain cannot be stored yet: that entry is not in the
	// database until its own write finishes. The field is left out of this revision and the entry
	// is written again at the end of the chain, when it is there.
	const data = await withoutPending(type, entry, writing, budget);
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
		insert into entry_origins (entry_id, instance, revision, imported_by, replica, source_author, source_reviser, snapshot, source_scope)
		values (${entry.id}::uuid, ${row.peer}, ${entry.revision}, ${caller.principal.id}::uuid, ${row.id}::uuid,
			${entry.created_by.handle}, ${entry.revised_by.handle}, ${snapshot}, ${sql.array(entry.scope, "TEXT")}::text[])
		on conflict (entry_id) do update
			set revision = excluded.revision, imported_by = excluded.imported_by, imported_at = now(),
				replica = excluded.replica, source_author = excluded.source_author,
				source_reviser = excluded.source_reviser,
				snapshot = entry_origins.snapshot and excluded.snapshot`;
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

/**
 * What the entry references and this instance does not have yet. A target inside the
 * subscription's scopes arrives in the feed itself, but one outside them never does, and with
 * paging even one inside it can be behind this page.
 *
 * Such a target is fetched on its own under the same read filter — nothing leaks that the feed
 * would not carry — and stored as a snapshot. A target that is itself a copy at the source is not
 * fetched: a copy is never replicated onward, and the entry that needs it is skipped instead.
 */
async function bringReferences(ctx: Peering, caller: Caller, row: ReplicaRow, entry: Entry, type: TypeDef, budget: Budget, writing: Set<string>): Promise<void> {
	const { sql } = ctx;
	if (writing.size > REFERENCE_DEPTH) {
		throw new KnowError(
			`the entries it references are a chain more than ${REFERENCE_DEPTH} deep on ${row.peer_name}; the subscription does not follow it that far. Widen its scopes so that what it points at arrives in the feed itself`,
		);
	}
	const draft = store.toDraft(type, 0, "", null, { title: entry.title, data: entry.data, topic: entry.topic, tags: entry.tags, summary: entry.summary });
	const referenced = [...new Set(draft.links.map(link => link.target))].filter(id => id !== entry.id);
	if (referenced.length === 0) return;
	const present: { id: string }[] = await sql`select id from entries where id = any(${sql.array(referenced, "TEXT")}::text[]::uuid[])`;
	const missing = referenced.filter(id => !present.some(one => one.id === id));
	for (const id of missing) {
		// Being written further up this chain: the pair references each other, and the one that
		// started it is in the database by the time its own links are applied.
		if (writing.has(id)) continue;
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
		const targetType = await typeFor(ctx, caller, row, target, new Map());
		if (targetType === null) throw new KnowError(`it references ${id}, whose type \`${target.type}\` is defined here with a different schema`);
		// Fetched because something referenced it, so outside the scopes this subscription asks
		// for: a snapshot, which no later pass refreshes.
		await write(ctx, caller, row, target, targetType, true, budget, writing);
	}
}

/**
 * The entry's data without the reference fields pointing at entries that are still being written
 * further up the chain, and a note to write it again once they are there. A field the type
 * requires cannot be left out, so such an entry is refused and listed instead of stored half-way.
 */
async function withoutPending(type: TypeDef, entry: Entry, writing: Set<string>, budget: Budget): Promise<Record<string, unknown>> {
	if (writing.size === 0) return entry.data;
	const draft = store.toDraft(type, 0, "", null, { title: entry.title, data: entry.data, topic: entry.topic, tags: entry.tags, summary: entry.summary });
	const fields = [...new Set(draft.links.filter(link => writing.has(link.target)).map(link => link.field))];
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
	budget.later.push({ entry, type });
	return data;
}

/** What one pass has already fetched beyond its feed, so that no source can make it dig for ever. */
interface Budget {
	fetches: number;
	/** Entries written without a reference that was not here yet, to be written again once it is. */
	later: { entry: Entry; type: TypeDef }[];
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
