// A certificate running out, in this process: the daemon's own modules on a database of this run's,
// and the expiry decided at a time passed in rather than one waited for. What the real path does
// when the certificate that made a peer one of the owner's own runs out: the peer is a plain peer
// again, the `mine` subscription to it stops saying why, and its copy is put away under
// `on_revoke`. And what the time is decided by: knowd's clock, the `at` it settles with, and never
// Postgres's `now()`, so a database whose clock runs behind or ahead decides nothing differently.
// Run with `bun daemon/test/run.mjs expiry`.
import { generateKeyPairSync } from "node:crypto";
import { Request } from "@know/protocol";
import { connect, migrate } from "../../src/db.ts";
import { Hub } from "../../src/hub.ts";
import { Link } from "../../src/link.ts";
import * as peers from "../../src/peers.ts";
import * as people from "../../src/people.ts";
import * as replication from "../../src/replication.ts";
import * as store from "../../src/store.ts";
import { check, done, dropMade, scratchDatabase, section, until } from "../harness/lib.mjs";

/** An instance id as an endpoint has one: an Ed25519 public key, in hex. */
const instanceId = () => generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

const sql = connect(await scratchDatabase("expiry"));
await migrate(sql);
// No endpoint is attached to the link: nothing here is sent to another instance, and anything
// that tried would fail rather than reach one.
const ctx = { sql, link: new Link(), hub: new Hub() };
const alpha = instanceId();
const bravo = instanceId();
await peers.reportInstance(sql, { id: alpha, name: "alpha" });
const pat = await store.identify(sql, Request.parse({ op: "hello", session: "expiry-pat", identity: { kind: "user", name: "pat" } }), null);
await people.createPerson(ctx, pat);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the time a certificate is decided by");
// A certificate row of a person who has revoked nothing, whose `expires_at` this names, asked
// whether it holds at `at`. Each `expires_at` is set an hour from Postgres's own clock, so that
// the database's opinion of whether it ran out is the opposite of what `at` says.
const [{ now: dbNow }] = await sql`select now() as now`;
const HOUR = 60 * 60 * 1000;
async function holdsAt(expires, at) {
	const [row] = await sql`
		select ${people.holds(sql, at)} as held
		from (select gen_random_uuid() as person, ${alpha}::text as instance,
			${new Date(expires.getTime() - HOUR)}::timestamptz as issued_at, ${expires}::timestamptz as expires_at) pi`;
	return row.held;
}
const ranOutForPostgres = new Date(dbNow.getTime() - HOUR);
check(
	"a certificate Postgres's clock had run out an hour ago still holds at `at` the instant before its `expires_at`",
	(await holdsAt(ranOutForPostgres, new Date(ranOutForPostgres.getTime() - 1))) === true,
);
const heldForPostgres = new Date(dbNow.getTime() + HOUR);
check("a certificate Postgres's clock has an hour to go on has run out at `at` = its `expires_at`", (await holdsAt(heldForPostgres, heldForPostgres)) === false);
check("and holds at the instant before", (await holdsAt(heldForPostgres, new Date(heldForPostgres.getTime() - 1))) === true);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a certificate running out");
// Bravo is certified before it is linked, so that `certify` sends nothing: only alpha's side is
// checked here. Sixty seconds is the shortest a certificate may have (`person.certify`).
await people.certify(ctx, pat, Request.parse({ op: "person.certify", instance: bravo, expires_in: 60 }));
await sql.begin(tx => peers.recordPeer(tx, { id: bravo, givenName: "bravo", status: "accepted" }));
const [{ expires_at: expires }] = await sql`select expires_at from person_instances where instance = ${bravo}`;
const peerRow = async () => (await sql`select tier, proven from peers where id = ${bravo}`)[0];

// Half a minute before it runs out by knowd's clock, while Postgres's has it a minute to go.
const early = await people.settleCertificates(ctx, new Date(expires.getTime() - 30_000));
const before = await peerRow();
check("before it runs out, bravo is one of pat's own", before.tier === "mine" && before.proven === true, before);
check("and the next look is when it runs out, reckoned from the `at` settled with", early === 30_000, early);

// What a `mine` subscription to bravo leaves here: an entry copied from it, held by the subscription.
const type = "note.expiring";
await store.defineType(
	sql,
	pat,
	Request.parse({ op: "type.define", name: type, description: `what ${type} covers`, schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }),
);
const { entry } = await store.putEntry(
	sql,
	pat,
	Request.parse({ op: "entry.put", type, topic: "note-expiring", title: `Copied as ${type}`, scope: ["*"], data: { text: "Copied while it was pat's." } }),
);
const [replica] = await sql`
	insert into replicas (peer, types, scope_from, every_seconds, on_revoke, created_by)
	values (${bravo}, ${sql.array([type], "TEXT")}::text[], 'source', 86400, 'retire', ${pat.principal.id}::uuid)
	returning id`;
await sql`
	insert into entry_origins (entry_id, instance, revision, imported_by, source_author, source_reviser, source_scope)
	values (${entry.id}::uuid, ${bravo}, ${entry.revision}, ${pat.principal.id}::uuid,
		${entry.created_by.handle}, ${entry.revised_by.handle}, ${sql.array(entry.scope, "TEXT")}::text[])`;
await sql`insert into replica_holdings (replica, entry_id) values (${replica.id}::uuid, ${entry.id}::uuid)`;

// At the instant it runs out by knowd's clock, while Postgres's has it a minute to go.
const after = await people.settleCertificates(ctx, expires);
const lapsed = await peerRow();
check("once it runs out, bravo is no longer pat's", lapsed.tier === "peer" && lapsed.proven === false, lapsed);
check("and with nothing else to run out, nothing is looked at again", after === null, after);
const [subscription] = await sql`select state, stopped_reason, told_at from replicas where id = ${replica.id}::uuid`;
check("alpha's subscription to bravo stops", subscription.state === "stopped", subscription.state);
check("saying why", /no longer one of your own instances/.test(subscription.stopped_reason ?? ""), subscription.stopped_reason);
check("and pat is told", subscription.told_at !== null);
const [copy] = await sql`
	select r.retired, o.stopped_reason, o.stopped_revision, o.unsettled
	from entry_revisions r join entry_origins o on o.entry_id = r.entry_id
	where r.entry_id = ${entry.id}::uuid and r.current`;
check("and its `retire` is carried out", copy.retired === true && copy.stopped_revision !== null && copy.stopped_reason !== null && copy.unsettled === false, copy);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a stop that fails when a certificate runs out");
// The stop that follows a lapse is made to fail by the database refusing it: a trigger of this
// run's own, which no migration makes, so the daemon's code is what it ships. By then the peer's
// tier has committed and no further certificate is due to run out, so no settling will come back
// to it: what stops the subscription afterwards has to be something that comes anyway.
const charlie = instanceId();
// Twice the shortest, so that it still holds at bravo's expiry and is the only one left after it.
await people.certify(ctx, pat, Request.parse({ op: "person.certify", instance: charlie, expires_in: 120 }));
await sql.begin(tx => peers.recordPeer(tx, { id: charlie, givenName: "charlie", status: "accepted" }));
const [{ expires_at: charlieExpires }] = await sql`select expires_at from person_instances where instance = ${charlie}`;
await people.settleCertificates(ctx, expires);
const [{ tier: charlieTier }] = await sql`select tier from peers where id = ${charlie}`;
check("charlie is one of pat's own while its certificate holds", charlieTier === "mine", charlieTier);
const [failing] = await sql`
	insert into replicas (peer, types, scope_from, every_seconds, on_revoke, created_by)
	values (${charlie}, ${sql.array([type], "TEXT")}::text[], 'source', 86400, 'retire', ${pat.principal.id}::uuid)
	returning id`;
await sql.unsafe("create function expiry_refuses_stop() returns trigger language plpgsql as $$ begin raise exception 'refused by this check'; end $$");
await sql.unsafe("create trigger expiry_refuses_stop before update on replicas for each row when (new.state = 'stopped') execute function expiry_refuses_stop()");
const refusedLapse = await people.settleCertificates(ctx, charlieExpires).then(
	() => null,
	err => err,
);
check("the stop after charlie's certificate runs out fails", refusedLapse instanceof Error && /refused by this check/.test(refusedLapse.message), refusedLapse?.message);
const [leftRunning] = await sql`select r.state, pe.tier from replicas r join peers pe on pe.id = r.peer where r.id = ${failing.id}::uuid`;
check("leaving charlie a plain peer and its subscription not stopped", leftRunning.tier === "peer" && leftRunning.state !== "stopped", leftRunning);
// A pass while the stop is still refused: the pass's own stop fails before it has claimed a
// generation, and is recorded as a failed pass rather than escaping as a rejection nobody handles
// with the row as it was. That it arms its retry is not seen here: the retry waits out the
// backoff, and the pass below clears that timer before it would fire.
const [{ runs: runsBefore }] = await sql`select runs from replicas where id = ${failing.id}::uuid`;
replication.start(ctx, failing.id);
const failedPass = await until(async () => {
	const [row] = await sql`select state, runs, last_error from replicas where id = ${failing.id}::uuid`;
	return row.state === "failed" ? row : null;
}, 10_000);
check(
	"a pass whose own stop is refused is recorded as failed, saying why",
	failedPass !== null && failedPass.runs === runsBefore + 1 && /refused by this check/.test(failedPass.last_error ?? ""),
	failedPass ?? (await sql`select state, runs, last_error from replicas where id = ${failing.id}::uuid`)[0],
);
await sql.unsafe("drop trigger expiry_refuses_stop on replicas");
await sql.unsafe("drop function expiry_refuses_stop()");
// No settling again and no certificate added: the subscription's own next pass, as its timer, a
// nudge or an attach would start it. No endpoint is attached, so it reaches no other instance.
replication.start(ctx, failing.id);
const stoppedByPass = await until(async () => {
	const [row] = await sql`select state, stopped_reason, told_at from replicas where id = ${failing.id}::uuid`;
	return row.state === "stopped" && row.told_at !== null ? row : null;
}, 10_000);
check(
	"the subscription's next pass stops it",
	stoppedByPass !== null,
	(await sql`select state, stopped_reason from replicas where id = ${failing.id}::uuid`)[0],
);
check("saying why", /no longer one of your own instances/.test(stoppedByPass?.stopped_reason ?? ""), stoppedByPass?.stopped_reason);

await sql.close();
await dropMade();
done();
