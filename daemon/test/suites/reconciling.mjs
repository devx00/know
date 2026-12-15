// The reconciling that has to come before any pass copies, in this process: the daemon's own
// `reconcile` and `start` on a database of this run's, with an endpoint of this check's own on the
// link. What is held is a lock taken on a connection of this check's own, and what is refused is
// refused by a trigger of this run's own, which no migration makes; every check is made on what a
// pass or a reconciling left once it has been awaited, never on something not having happened yet.
// The last section uses the same endpoint for the spacing of a pass a nudge asks for while a run
// is going, which is decided by when passes end, and so is checked here, where this check decides
// when a pass ends.
// Run with `bun daemon/test/run.mjs reconciling`.
//
// The attach in `peering.ts` begins a reconciling too, but it is not reached from here: `link.hello`
// is refused unless knowd was given a link secret, which only the environment gives it.
import { generateKeyPairSync } from "node:crypto";
import { Request } from "@know/protocol";
import { connect, migrate } from "../../src/db.ts";
import { Hub } from "../../src/hub.ts";
import { Link } from "../../src/link.ts";
import * as peers from "../../src/peers.ts";
import * as people from "../../src/people.ts";
import * as replication from "../../src/replication.ts";
import * as store from "../../src/store.ts";
import { check, done, dropMade, scratchDatabase, section, sleep } from "../harness/lib.mjs";

/** An instance id as an endpoint has one: an Ed25519 public key, in hex. */
const instanceId = () => generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

const url = await scratchDatabase("reconciling");
const sql = connect(url);
await migrate(sql);
const link = new Link();
const ctx = { sql, link, hub: new Hub() };
await peers.reportInstance(sql, { id: instanceId(), name: "alpha" });
const pat = await store.identify(sql, Request.parse({ op: "hello", session: "reconciling-pat", identity: { kind: "user", name: "pat" } }), null);
await people.createPerson(ctx, pat);

// Two instances of pat's own, certified before they are linked so that certifying sends nothing.
// Delta's certificate is the shortest one may have (`person.certify`); echo's holds until revoked,
// so that echo stays one of pat's own through every settling here.
const delta = instanceId();
const echo = instanceId();
await people.certify(ctx, pat, Request.parse({ op: "person.certify", instance: delta, expires_in: 60 }));
await people.certify(ctx, pat, Request.parse({ op: "person.certify", instance: echo }));
for (const [id, givenName] of [
	[delta, "delta"],
	[echo, "echo"],
]) {
	await sql.begin(tx => peers.recordPeer(tx, { id, givenName, status: "accepted", speaks: peers.ownSpeaks() }));
}
const [{ expires_at: deltaExpires }] = await sql`select expires_at from person_instances where instance = ${delta}`;
// Half a minute before delta's runs out, by the `at` it is settled with.
await people.settleCertificates(ctx, new Date(deltaExpires.getTime() - 30_000));
const tiers = await sql`select id, tier from peers where id in (${delta}, ${echo})`;
check(
	"delta and echo are pat's own",
	tiers.length === 2 && tiers.every(one => one.tier === "mine"),
	tiers.map(one => one.tier),
);

// The endpoint: every feed a pass asks for is listed by subscription, and answered with an empty
// page whose cursor is this one, which a pass that copied writes on its subscription. A feed asked
// for a subscription in `feedHolds` is handed to it unanswered instead, for the check to answer.
const FEED_CURSOR = 5;
const asked = [];
const feedHolds = new Map();
link.attach({
	send(text) {
		const frame = JSON.parse(text);
		// A push, which wants no answer.
		if (typeof frame.id !== "number") return;
		const req = frame.req?.req;
		if (frame.req?.op === "link.send" && req?.op === "peer.feed") {
			asked.push(req.subscription);
			const answer = () => link.answered(frame.id, { ok: true, result: { response: { ok: true, result: { entries: [], cursor: FEED_CURSOR, more: false } } } });
			const hold = feedHolds.get(req.subscription);
			if (hold === undefined) answer();
			else hold(answer);
			return;
		}
		link.answered(frame.id, { ok: false, code: "internal", error: `this check's endpoint answers peer.feed only, not ${req?.op ?? frame.req?.op}` });
	},
	close() {},
});

/** A `mine` subscription keeping the source's scopes: what stops when its peer is no longer pat's. */
const subscribe = async peer =>
	(
		await sql`
			insert into replicas (peer, types, scope_from, every_seconds, on_revoke, created_by)
			values (${peer}, ${sql.array(["note.reconciled"], "TEXT")}::text[], 'source', 86400, 'retire', ${pat.principal.id}::uuid)
			returning id::text as id`
	)[0].id;
const replica = async id => (await sql`select state, runs, cursor::text as cursor, last_error, stopped_reason from replicas where id = ${id}::uuid`)[0];
const askedFor = id => asked.filter(one => one === id).length;

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a pass asked for while a reconciling is going");
// The reconciling startup begins (`main.ts`), whose first step lapses the certificates that ran
// out while the daemon was down: here delta's, settled at the instant it runs out. Its lapse is
// parked on delta's row, which a connection of this check's own holds, so until that is let go
// delta is still pat's own and its subscription not stopped. That is a state only the
// reconciling changes: the pass's own look at whether its peer lapsed reads the tier as it is
// committed, which is still `mine`. Nothing the pass would do waits on that row — it reads the
// peer and writes only its own subscription and session — so a pass that went ahead would run to
// its end, asking the source and writing the cursor it answered, while the row is held.
const parked = await subscribe(delta);
const before = await replica(parked);
const holder = connect(url);
let letGo;
const released = new Promise(resolve => {
	letGo = resolve;
});
let taken;
const held = new Promise(resolve => {
	taken = resolve;
});
const holding = holder.begin(async tx => {
	await tx`select id from peers where id = ${delta} for update`;
	taken();
	await released;
});
await held;
const reconciled = replication.reconcile(ctx, () => people.settleCertificates(ctx, deltaExpires));
// Awaited to its end: held back, it ends at once; let through, it ends once it has copied.
await replication.start(ctx, parked);
const whileParked = await replica(parked);
check(
	"a pass started while the reconciling is parked asks the source nothing and writes no cursor",
	askedFor(parked) === 0 && whileParked.cursor === before.cursor && whileParked.runs === before.runs,
	{ asked: askedFor(parked), before, after: whileParked },
);
letGo();
await holding;
await holder.close();
// What `reconcile` answers waits for the passes it held back as well.
const parkedWhy = await reconciled;
check("the reconciling succeeds once delta's row is let go", parkedWhy === null, parkedWhy);
const afterParked = await replica(parked);
check(
	"and stops the subscription, delta being no longer pat's own",
	afterParked.state === "stopped" && /no longer one of your own instances/.test(afterParked.stopped_reason ?? ""),
	afterParked,
);
check(
	"and the pass it held back, run after it, read the subscription stopped and asked nothing",
	askedFor(parked) === 0 && afterParked.cursor === before.cursor && afterParked.runs === before.runs,
	{ asked: askedFor(parked), before, after: afterParked },
);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a reconciling that fails");
// Delta is no longer pat's own, and a subscription to it that keeps the source's scopes is not
// stopped: what a revocation leaves when the daemon goes down before the stop. The reconciling's
// stop of it is refused by the database. Echo is still pat's own, and its subscription has nothing
// to be stopped for, so the pass's own look at whether its peer lapsed finds nothing: whether
// that pass copies is the reconciling's gate alone.
const lapsed = await subscribe(delta);
const copying = await subscribe(echo);
await sql.unsafe("create function reconciling_refuses_stop() returns trigger language plpgsql as $$ begin raise exception 'refused by this check'; end $$");
await sql.unsafe(
	`create trigger reconciling_refuses_stop before update on replicas for each row when (new.state = 'stopped' and old.id = '${lapsed}'::uuid) execute function reconciling_refuses_stop()`,
);
const refusedWhy = await replication.reconcile(ctx);
check("a reconciling whose stop is refused answers why", typeof refusedWhy === "string" && /refused by this check/.test(refusedWhy), refusedWhy);
check("and the subscription it could not stop is not stopped", (await replica(lapsed)).state !== "stopped", await replica(lapsed));
const copyingBefore = await replica(copying);
await replication.start(ctx, copying);
const heldBack = await replica(copying);
check(
	"a pass after it asks the source nothing and writes no cursor",
	askedFor(copying) === 0 && heldBack.cursor === copyingBefore.cursor,
	{ asked: askedFor(copying), before: copyingBefore, after: heldBack },
);
check(
	"and says on its subscription that it is held back, and why",
	heldBack.state === "failed" && /reconciled, which failed: .*refused by this check/.test(heldBack.last_error ?? ""),
	heldBack,
);
await sql.unsafe("drop trigger reconciling_refuses_stop on replicas");
await sql.unsafe("drop function reconciling_refuses_stop()");
// The reconciling its failure scheduled, an attach or a restart: each calls the same `reconcile`.
const recoveredWhy = await replication.reconcile(ctx);
check("a later reconciling succeeds once the stop is no longer refused", recoveredWhy === null, recoveredWhy);
const lapsedAfter = await replica(lapsed);
check("and stops the subscription to delta", lapsedAfter.state === "stopped" && /no longer one of your own instances/.test(lapsedAfter.stopped_reason ?? ""), lapsedAfter);
const copied = await replica(copying);
check(
	"and the pass it held back runs: it asks the source and writes the cursor it answered",
	askedFor(copying) > 0 && copied.cursor === String(FEED_CURSOR) && copied.state === "idle" && copied.last_error === null,
	{ asked: askedFor(copying), after: copied },
);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a run's end respaces a pass a nudge asked for while it went");
// A nudge that arrives while a person's run is going asks for a pass spaced from the end of the
// pass before that run (`nextPassAt`): the run has not ended, so that end is the latest there is.
// The run's own end then moves that pass to a spacing after itself (`respace`), or the nudged pass
// would start closer to the run than a source's nudges ever ask for.
//
// Ordered by an answer this check holds, not by timing. The run asks the source and gets no answer
// until the nudge has scheduled its pass and the clock reads past the end that pass was spaced
// from; only then is it answered, and the run ends after that reading. So the run's end is later
// than the end the nudge's pass was spaced from, and a deadline left where the nudge put it is
// earlier than a spacing after the run's end.
//
// What this cannot hold is the nudge's own timer, which runs on the clock: had it fired before the
// run ended, it would have asked for a pass after the run in its own right, spaced from the run's
// end with or without `respace`. A timer does not fire before it is due, and the run's end is
// before the moment taken once it has been awaited, so that moment being before the nudge's
// deadline says the timer had not fired: checked, and on a machine too slow for it the section
// fails rather than passing on something it did not see.
const spaced = await subscribe(echo);
await replication.start(ctx, spaced);
const spacedFrom = await replica(spaced);
let answerRun = null;
let run = null;
try {
	respacing: {
		check(
			"(setup) the subscription's first pass asked the source and ended without failing",
			askedFor(spaced) === 1 && spacedFrom.state === "idle" && spacedFrom.last_error === null,
			{ asked: askedFor(spaced), after: spacedFrom },
		);
		if (askedFor(spaced) !== 1 || spacedFrom.state !== "idle" || spacedFrom.last_error !== null) break respacing;
		let feedAsked;
		const runAsks = new Promise(resolve => {
			feedAsked = resolve;
		});
		feedHolds.set(spaced, feedAsked);
		// A person's run, which starts at once whatever the spacing.
		run = replication.start(ctx, spaced);
		answerRun = await Promise.race([runAsks, run.then(() => null)]);
		feedHolds.delete(spaced);
		check("(setup) the run asked the source, and waits for its answer", answerRun !== null, { asked: askedFor(spaced) });
		if (answerRun === null) break respacing;
		await replication.nudged(ctx, echo, spaced);
		const nudgeDue = replication.scheduledAt(spaced);
		const nudgedAt = Date.now();
		check("(setup) the nudge, arriving while the run waits, scheduled a pass that is not due yet", nudgeDue !== undefined && nudgeDue > nudgedAt, { nudgeDue, nudgedAt });
		if (nudgeDue === undefined || nudgeDue <= nudgedAt) break respacing;
		// The end the nudge's pass was spaced from is `nudgeDue - PASS_SPACING_MS` or before it. The
		// run is answered once the clock reads past that, which is at most a tick from now.
		let releasedAt = Date.now();
		while (releasedAt <= nudgeDue - replication.PASS_SPACING_MS) {
			await sleep(1);
			releasedAt = Date.now();
		}
		const letRunEnd = answerRun;
		answerRun = null;
		letRunEnd();
		await run;
		const endedBy = Date.now();
		const respaced = replication.scheduledAt(spaced);
		check("(setup) the run ended before the nudge's pass was due, so that pass had not started", endedBy < nudgeDue, { nudgeDue, endedBy });
		if (endedBy >= nudgeDue) break respacing;
		check(
			"the pass the nudge asked for is due no sooner than a spacing after the run's end",
			respaced !== undefined && respaced >= releasedAt + replication.PASS_SPACING_MS,
			{ nudgeDue, releasedAt, respaced, spacing: replication.PASS_SPACING_MS },
		);
	}
} finally {
	feedHolds.delete(spaced);
	answerRun?.();
	await run;
	// Its timer goes with it: nothing of this section is left to fire.
	await replication.removeReplica(ctx, pat, Request.parse({ op: "replica.remove", id: spaced }));
}

await sql.close();
await dropMade();
done();
