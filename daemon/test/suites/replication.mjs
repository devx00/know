// Replication, the receiver's half: subscriptions, the cursor loop, the scope rule of each tier,
// provenance beside `imported`, references fetched as snapshots, types never overwritten,
// retirements and withdrawals, and the nudge. Two instances: alpha (dana; agents api and infra)
// is the source, bravo (sam; agent webapp) subscribes to it. A third, charlie, is what a `peer`
// subscription pulls from, where the source's selectors mean nothing.
// Run with `bun daemon/test/run.mjs replication`.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { SQL } from "bun";
import { bounds, check, connect, DB_PREFIX, done, instances, linkBy, lockWaits, refused, restart, ROOT, section, sleep, stopAll, until } from "../harness/lib.mjs";
import { migrate } from "../../src/db.ts";
import { nextPassAt, nudgeable, Passes, PASS_SPACING_MS, rebased } from "../../src/replication.ts";

// Sized against these: a request answered within 10 s, a section within 30 s (the lock sections'
// holds are fitted inside both). Other suites keep the harness's wider defaults.
bounds({ requestMs: 10_000, sectionMs: 30_000 });
const { list } = await instances(["alpha", "bravo", "charlie"]);
const [A, B, C] = list;
const dana = await connect(A.port, { kind: "user", name: "dana" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "dana" });
const sam = await connect(B.port, { kind: "user", name: "sam" });
const web = await connect(B.port, { kind: "agent", project: "webapp" }, { owner: "sam" });
const cliff = await connect(C.port, { kind: "user", name: "cliff" });
const ops = await connect(C.port, { kind: "agent", project: "ops" }, { owner: "cliff" });

// Alpha and bravo are the same person's own instances, which is the tier the first use case is.
// Charlie is another party, which bravo also subscribes to, under a scope of its own.
await linkBy(dana, sam, {}, "mine");
await linkBy(cliff, sam, { read: ["ops/*"] }, "peer");

await api.req({
	op: "type.define",
	name: "finding",
	description: "something that turned out to be so",
	schema: { type: "object", properties: { observation: { type: "string" }, about: { type: "string", "x-know-ref": "*" } }, required: ["observation"] },
});
await ops.req({ op: "type.define", name: "note.ops", description: "what ops noticed", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });

const put = (who, entry) => who.req({ op: "entry.put", scope: ["*"], ...entry });
const wide = await put(api, { type: "finding", topic: "api.retries", title: "Retries send no idempotency key", data: { observation: "A retried write lands twice." } });
const secret = await api.req({
	op: "entry.put",
	type: "finding",
	topic: "api.keys",
	title: "The deploy key is in the image",
	scope: ["user/dana"],
	data: { observation: "The image carries the key." },
});

/** Waits for bravo to hold the copy, and answers with it. */
async function copy(id, tries = 150) {
	return until(async () => {
		const got = await sam.req({ op: "entry.get", id }).catch(() => null);
		return got !== null && got.restricted !== true ? got : null;
	}, tries * 200);
}

/** Bravo's database, for what the protocol does not show: holdings, marks, locks, and fixtures the API cannot reach in time. */
const db = new SQL(B.database);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a subscription of one's own instance");
let err = await refused(web.req({ op: "replica.create", peer: A.id }));
check("an agent may not create one", err !== null && /person/.test(err.message), err?.message);
err = await refused(sam.req({ op: "replica.create", peer: A.id, local_scope: ["webapp/*"] }));
check("a `mine` subscription takes no local scope", err !== null && /keep the scopes/.test(err.message), err?.message);
// A day between passes, so that what arrives in the nudge section below arrives because the
// source said so and not because an interval came round.
const mine = await sam.req({ op: "replica.create", peer: A.id, every_seconds: 86400 });
check("it is created, idle or running, with no scopes named", mine.scopes === null && mine.peer.tier === "mine", mine);

const here = await copy(wide.id);
check("an entry of the source arrives as a copy", here?.title === "Retries send no idempotency key", here?.title);
check("and says where it came from", here?.imported?.instance === A.id && here.imported.revision === 1, here?.imported);
check("the copy is scoped as it is there", JSON.stringify(here?.scope) === JSON.stringify(["*"]), here?.scope);
check("and is recorded by the person whose subscription it is, not by its author", here?.created_by?.id === sam.me.id, here?.created_by);

const restricted = await copy(secret.id);
check("a restricted entry of one's own instance arrives too", restricted?.title === "The deploy key is in the image", restricted?.title);
check("and keeps the scope that restricts it, so it is no wider here", JSON.stringify(restricted?.scope) === JSON.stringify(["user/dana"]), restricted?.scope);
const forAgent = await web.req({ op: "entry.get", id: secret.id }).catch(err => err);
check("an agent here cannot read it, as on the source", forAgent instanceof Error || forAgent.restricted === true, forAgent?.message ?? forAgent);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("later revisions, retirement and withdrawal");
await api.req({ op: "entry.put", update: true, id: wide.id, type: "finding", topic: "api.retries", title: "Retries send no idempotency key", data: { observation: "A retried write lands twice; the fix is an idempotency key." }, change: "the fix" });
await sam.req({ op: "replica.set", id: mine.id, run: true });
const revised = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: wide.id }).catch(() => null);
	return got?.revision === 2 ? got : null;
}, 20000);
check("a later revision at the source arrives on the next pass", revised?.revision === 2, revised?.revision);
check("and the copy's provenance moves with it", revised?.imported?.revision === 2, revised?.imported);

const gone = await put(api, { type: "finding", topic: "api.old", title: "The old gateway is still routed", data: { observation: "It answers on the old name." } });
await sam.req({ op: "replica.set", id: mine.id, run: true });
await copy(gone.id);
await api.req({ op: "entry.retire", id: gone.id, reason: "the route is gone" });
await sam.req({ op: "replica.set", id: mine.id, run: true });
const retired = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: gone.id }).catch(() => null);
	return got?.retired === true ? got : null;
}, 20000);
check("a retirement at the source retires the copy", retired?.retired === true, retired?.retired);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("references, types and what a pass cannot bring");
// A reference to an entry outside the subscription's scopes: it is fetched on its own and marked
// as a snapshot, which no later pass refreshes.
const target = await api.req({ op: "entry.put", type: "finding", topic: "api.deep", title: "The gateway log rotates hourly", scope: ["user/dana"], data: { observation: "Hourly." } });
const pointing = await put(api, { type: "finding", topic: "api.retries", title: "The duplicate shows in the log", data: { observation: "Twice per retry.", about: target.id } });
await sam.req({ op: "replica.set", id: mine.id, run: true });
const both = await copy(pointing.id);
check("an entry that references another arrives", both?.title === "The duplicate shows in the log", both?.title);
const fetched = await sam.req({ op: "entry.get", id: target.id }).catch(() => null);
check("and its reference is here too", fetched?.title === "The gateway log rotates hourly", fetched?.title);
const replicas = await sam.req({ op: "replica.list" });
const state = replicas.find(one => one.id === mine.id);
check("the subscription counts what it holds, snapshots apart", state !== undefined && state.entries >= 5 && state.snapshots >= 0, { entries: state?.entries, snapshots: state?.snapshots });
check("and says how far it has got and when", state?.cursor > 0 && state?.last_at !== null && state?.state !== "failed", { cursor: state?.cursor, state: state?.state, last_error: state?.last_error });

// A type defined here with a different schema is never overwritten: the entry is skipped, listed,
// and the cursor moves past it.
await ops.req({ op: "type.define", name: "clash", description: "ops' idea of it", schema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] } });
await sam.req({ op: "type.define", name: "clash", description: "bravo's idea of it", schema: { type: "object", properties: { what: { type: "string" } }, required: ["what"] } });
// `ops/*` is the whole of what charlie granted, so it is the whole of what a subscription to it
// may ask for: asking for more is refused, which the next section checks.
const theirs = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] });
const mismatch = await ops.req({ op: "entry.put", type: "clash", topic: "ops.clash", title: "Two schemas, one name", scope: ["ops/*"], data: { who: "ops" } });
const theirNote = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.night", title: "The night run was clean", scope: ["ops/*"], data: { text: "Nothing to report." } });
await sam.req({ op: "replica.set", id: theirs.id, run: true });
const pulled = await copy(theirNote.id);
check("a peer's entry arrives under the subscription's local scope", JSON.stringify(pulled?.scope) === JSON.stringify(["webapp/*"]), pulled?.scope);
check("and not under the scope it has there", pulled?.scope?.includes("*") !== true, pulled?.scope);
const skipping = await until(async () => {
	const all = await sam.req({ op: "replica.list" });
	const one = all.find(r => r.id === theirs.id);
	return one?.skipped?.some(s => s.entry === mismatch.id) ? one : null;
}, 20000);
const why = skipping?.skipped?.find(one => one.entry === mismatch.id)?.reason ?? "";
check("an entry of a type whose schema differs is skipped and listed, for that reason", /schema/.test(why), why || skipping?.skipped);
check("and the cursor moved past it rather than stalling", skipping?.cursor > 0 && skipping?.state !== "failed", { cursor: skipping?.cursor, state: skipping?.state });
check("nothing of it was written here", (await sam.req({ op: "entry.get", id: mismatch.id }).catch(() => null)) === null, mismatch.id);

// An entry taken out of the scopes the subscription asked for: the source withdraws it and the
// copy is retired here, with its history kept rather than deleted. It is checked on the `peer`
// subscription, because a person reads everything of their own instance, so narrowing a scope
// there takes nothing out of a `mine` feed.
const leaving = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.rota", title: "The rota moved to Tuesdays", scope: ["ops/*"], data: { text: "From next week." } });
await sam.req({ op: "replica.set", id: theirs.id, run: true });
await copy(leaving.id);
await cliff.req({ op: "entry.scope", id: leaving.id, scope: ["user/cliff"] });
await sam.req({ op: "replica.set", id: theirs.id, run: true });
const withdrawn = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: leaving.id }).catch(() => null);
	return got?.retired === true ? got : null;
}, 20000);
check("an entry taken out of the subscription's scopes is withdrawn and the copy retired", withdrawn?.retired === true, {
	retired: withdrawn?.retired,
	replica: (await sam.req({ op: "replica.list" })).find(one => one.id === theirs.id),
});
const history = await sam.req({ op: "entry.history", id: leaving.id }).catch(() => null);
check("and its history is kept", (history?.revisions ?? history ?? []).length >= 1, Array.isArray(history) ? history.length : history);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("two entries that reference each other");
// Each is a missing target of the other, so a receiver that fetches before it writes asks for the
// pair for ever. The first is written without the reference and written again once the second is
// here, which is one extra revision and no second request.
const first = await put(api, { type: "finding", topic: "api.pair", title: "The gateway drops the trailing slash", data: { observation: "It rewrites the path." } });
const second = await put(api, { type: "finding", topic: "api.pair", title: "The client adds the trailing slash", data: { observation: "It appends one.", about: first.id } });
await api.req({ op: "entry.put", update: true, id: first.id, type: "finding", topic: "api.pair", title: "The gateway drops the trailing slash", data: { observation: "It rewrites the path.", about: second.id }, change: "points at the other half" });
await sam.req({ op: "replica.set", id: mine.id, run: true });
const pair = await until(async () => {
	const one = await sam.req({ op: "entry.get", id: first.id }).catch(() => null);
	const other = await sam.req({ op: "entry.get", id: second.id }).catch(() => null);
	return one !== null && other !== null && one.restricted !== true && other.restricted !== true && one.data.about === second.id ? { one, other } : null;
}, 25000);
check("both are stored, each pointing at the other", pair !== null, pair === null ? (await sam.req({ op: "replica.list" })).find(r => r.id === mine.id) : { one: pair.one.data.about, other: pair.other.data.about });
// "Not stuck" is about where it ends up, so it is waited for: a pass that is still walking its
// last page is not stuck, and asserting on the instant the copies appeared would only measure how
// quickly this daemon finishes.
const afterPair = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === mine.id);
	return one?.state !== "running" ? one : null;
}, 15000);
check("and the subscription is not stuck on them", afterPair !== null && afterPair.last_error === null, { state: afterPair?.state, error: afterPair?.last_error });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a restriction made after the copy was taken");
// The copy was public when it arrived; the source narrows it afterwards. A `mine` copy follows,
// or an entry locked down at the source stays readable here for ever.
const narrowed = await put(api, { type: "finding", topic: "api.late", title: "The staging token is in the log", data: { observation: "It is printed on start-up." } });
await sam.req({ op: "replica.set", id: mine.id, run: true });
await copy(narrowed.id);
await dana.req({ op: "entry.scope", id: narrowed.id, scope: ["api/*"] });
await api.req({ op: "entry.put", update: true, id: narrowed.id, type: "finding", topic: "api.late", title: "The staging token is in the log", data: { observation: "It is printed on start-up, and on every reload." }, change: "it is worse than that" });
await sam.req({ op: "replica.set", id: mine.id, run: true });
const followed = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: narrowed.id }).catch(() => null);
	return got !== null && got.restricted !== true && JSON.stringify(got.scope) === JSON.stringify(["api/*"]) ? got : null;
}, 25000);
check("the copy follows a scope narrowed at the source", followed !== null, (await sam.req({ op: "entry.get", id: narrowed.id }).catch(() => null))?.scope);
const forWeb = await web.req({ op: "entry.get", id: narrowed.id }).catch(err => err);
check("and an agent outside that scope can no longer read the copy", forWeb instanceof Error || forWeb.restricted === true, forWeb?.message ?? forWeb);

// A copy re-scoped here is the owner's statement about this instance and is not undone by the
// next pull: that is the one local change to a copy the design allows.
await sam.req({ op: "entry.scope", id: narrowed.id, scope: ["*"] });
await api.req({ op: "entry.put", update: true, id: narrowed.id, type: "finding", topic: "api.late", title: "The staging token is in the log", data: { observation: "Printed on start-up, on every reload, and in the crash report." }, change: "and in the crash report" });
await sam.req({ op: "replica.set", id: mine.id, run: true });
await until(async () => (await sam.req({ op: "entry.get", id: narrowed.id })).revision >= 3, 25000);
check("a copy re-scoped here keeps what a person gave it", JSON.stringify((await sam.req({ op: "entry.get", id: narrowed.id })).scope) === JSON.stringify(["*"]));

// The rule, not the case: a copy must never be more readable here than its source is there, by
// any path. Each of these narrows an entry at the source after it was copied, in a way that has
// broken it once — a plain scope, a group this instance does not have (groups are not replicated,
// so that is the ordinary case), and a retirement before the restriction.
// The group exists on alpha and not on bravo, which is the ordinary case: groups are not
// replicated, so a copy has to be able to follow a scope naming one it has never heard of.
await dana.req({ op: "group.put", name: "team", description: "whoever is on it this week", members: ["api"] });
for (const [what, scope, retire] of [
	["a plain scope", ["api/*"], null],
	["a group this instance does not have", ["@team"], null],
	["a scope narrowed after it was retired", ["api/*"], "copied"],
	["a scope narrowed on an entry that arrived already retired", ["api/*"], "new"],
]) {
	const one = await put(api, { type: "finding", topic: "api.rule", title: `Readable until it was not: ${what}`, data: { observation: "Public when it was copied." } });
	if (retire === "new") await api.req({ op: "entry.retire", id: one.id, reason: "it no longer holds" });
	await sam.req({ op: "replica.set", id: mine.id, run: true });
	await copy(one.id);
	if (retire === "copied") await api.req({ op: "entry.retire", id: one.id, reason: "it no longer holds" });
	await dana.req({ op: "entry.scope", id: one.id, scope });
	await sam.req({ op: "replica.set", id: mine.id, run: true });
	const narrowedHere = await until(async () => {
		const got = await sam.req({ op: "entry.get", id: one.id }).catch(() => null);
		return got !== null && got.restricted !== true && JSON.stringify(got.scope) === JSON.stringify(scope) ? got : null;
	}, 25000);
	check(`the copy follows a restriction by ${what}`, narrowedHere !== null, (await sam.req({ op: "entry.get", id: one.id }).catch(() => null))?.scope);
	const asAgent = await web.req({ op: "entry.get", id: one.id }).catch(err => err);
	check(`and an agent that cannot read it at the source cannot read the copy: ${what}`, asAgent instanceof Error || asAgent.restricted === true, asAgent?.scope ?? asAgent?.message);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy is read-only here");
err = await refused(sam.req({ op: "entry.put", update: true, id: narrowed.id, type: "finding", topic: "api.late", title: "Mine now", data: { observation: "Rewritten here." }, change: "rewriting the copy" }));
check("a person cannot revise a copy", err !== null && /copy of alpha/.test(err.message), err?.message);
err = await refused(web.req({ op: "entry.put", update: true, id: narrowed.id, type: "finding", topic: "api.late", title: "Mine now", data: { observation: "Rewritten here." }, change: "rewriting the copy" }));
check("nor can an agent", err !== null, err?.message);
err = await refused(sam.req({ op: "entry.retire", id: narrowed.id, reason: "retiring the copy here" }));
check("a copy cannot be retired here", err !== null && /copy of alpha/.test(err.message), err?.message);
err = await refused(web.req({ op: "entry.relate", id: narrowed.id, scopes: ["webapp/*"] }));
check("nor related to other scopes here", err !== null, err?.message);
check("and the subscription itself still retires its own copies", (await sam.req({ op: "entry.get", id: gone.id }))?.retired === true);

// A keyed type finds its entry by key and a batch names nothing: a check on the request's id lets
// both write to a copy, which is how this was got round.
await api.req({ op: "type.define", name: "host", description: "a machine", key: ["name"], schema: { type: "object", properties: { name: { type: "string" }, note: { type: "string" } }, required: ["name"] } });
const keyed = await api.req({ op: "entry.put", scope: ["*"], type: "host", topic: "infra.hosts", title: "build-1", data: { name: "build-1", note: "Builds the images." } });
await sam.req({ op: "replica.set", id: mine.id, run: true });
await copy(keyed.id);
err = await refused(web.req({ op: "entry.put", update: true, type: "host", topic: "infra.hosts", title: "build-1", data: { name: "build-1", note: "Rewritten here." }, change: "by key, with no id" }));
check("a copy cannot be revised by key either", err !== null && /copy of alpha/.test(err.message), err?.message);
err = await refused(web.req({ op: "entry.bulk", type: "host", mode: "update", topic: "infra.hosts", change: "a batch", items: [{ title: "build-1", data: { name: "build-1", note: "Rewritten in a batch." } }] }));
check("nor by a batch, and for that reason", err !== null && /copy of alpha/.test(err.message), err?.message);
check("and the copy still says what the source says", (await sam.req({ op: "entry.get", id: keyed.id }))?.data?.note === "Builds the images.");
err = await refused(sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["*"] }));
check("a peer subscription may not scope its copies `*`", err !== null && /may not be/.test(err.message), err?.message);
err = await refused(sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"] }));
check("and may not leave the local scope out", err !== null && /local_scope/.test(err.message), err?.message);
err = await refused(sam.req({ op: "replica.create", peer: C.id, local_scope: ["webapp/*"] }));
check("nor ask another party for everything it may read", err !== null && /scopes/.test(err.message), err?.message);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the nudge");
// Nothing is asked for here: a write at the source tells the subscriber there is something after
// its cursor, and the pass runs without waiting out the interval, which is a day for this
// subscription. The wait for `idle` is what makes that true: a pass still running would take the
// write with it and the check would pass with the nudge removed.
await until(async () => (await sam.req({ op: "replica.list" })).find(one => one.id === mine.id)?.state === "idle", 20000);
await sleep(2500);
const nudged = await put(api, { type: "finding", topic: "api.nudge", title: "Written while bravo was idle", data: { observation: "The subscriber was told." } });
const arrived = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: nudged.id }).catch(() => null);
	return got !== null && got.restricted !== true ? got : null;
}, 20000);
check("a write at the source reaches the subscriber without it being asked", arrived?.title === "Written while bravo was idle", arrived?.title);
// Whose nudge it is, on its own: a nudge is answered by asking the feed, so one another peer could
// send for a subscription that is not its own would let that peer make this instance ask.
check("a nudge names a subscription of ours when it comes from that subscription's source", (await nudgeable(db, A.id, mine.id)) === mine.id);
check("and names none when another peer sends it", (await nudgeable(db, C.id, mine.id)) === null, await nudgeable(db, C.id, mine.id));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a run asked for while a pass is going");
// The rule on its own: whether a further pass follows is otherwise visible only in the timing of
// two requests, which is the kind of thing a check pretends to pin and does not.
const passes = new Passes();
check("one pass at a time", passes.begin("one") === true && passes.begin("one") === false);
check("and the request made during it is kept", passes.end("one") === true);
check("one further pass, however many asked", (() => {
	passes.begin("two");
	passes.begin("two");
	passes.begin("two");
	return passes.end("two") === true && passes.begin("two") === true && passes.end("two") === false;
})());
check("a subscription that is gone is owed nothing", (() => {
	passes.begin("three");
	passes.begin("three");
	passes.forget("three");
	return passes.begin("three") === true && passes.end("three") === false;
})());

// And the wiring of it, against the live subscription: a run asked for while a pass is going must
// leave a further pass behind it, or it was dropped — which for a subscription on a day's interval
// loses whatever caused it for a day. The source's gate holds a page of a pass on its way back, so
// the second run is asked while that pass is certainly going, and the count is read while it
// cannot finish: that pass ends, and exactly one further pass has to follow it.
const atRun = A.link.hold(one => one.op === "peer.feed" && one.subscription === mine.id, "answer");
await sam.req({ op: "replica.set", id: mine.id, run: true });
await Promise.race([atRun.reached, sleep(20000)]);
check("a pass of the subscription is holding a page at the source's gate", atRun.taken === true);
const before = (await replicaOf(mine.id))?.runs ?? 0;
await sam.req({ op: "replica.set", id: mine.id, run: true });
atRun.open();
const after = await until(async () => {
	const one = await replicaOf(mine.id);
	return one?.runs >= before + 2 && one.state !== "running" ? one : null;
}, 20000);
check("two runs asked for at once leave two passes behind, not one", after !== null, { before, after: (await replicaOf(mine.id))?.runs });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a pass a nudge asks for is spaced, and waits out a backoff");
// The rule on its own, as `Passes` is above: when the pass a nudge asks for may start.
const atNow = Date.now();
check("a nudge long after the last pass asks for one now", nextPassAt(atNow, atNow - 2 * PASS_SPACING_MS, undefined) === atNow);
check("a nudge just after a pass waits out the spacing", nextPassAt(atNow, atNow, undefined) === atNow + PASS_SPACING_MS, nextPassAt(atNow, atNow, undefined) - atNow);
const backedOff = nextPassAt(atNow, atNow - 2 * PASS_SPACING_MS, atNow + 3 * PASS_SPACING_MS) - atNow;
check("a nudge during a failure's backoff waits for the backoff to end", backedOff === 3 * PASS_SPACING_MS, backedOff);
// A nudge's pass already due when a run ends: the pass before ends at 0, a run starts at 200, a
// nudge at 400 is due at 2000, spaced from 0, and the run ends at 1500, before that is reached. The
// run is the last pass now, and the nudge's pass is spaced from its end.
const nudgeDue = nextPassAt(400, 0, undefined);
check("(setup) a nudge 400 ms after a pass ended is due at 2000", nudgeDue === 2000, nudgeDue);
const afterRun = rebased(nudgeDue, 1500, undefined);
check("a nudge's pass still due when a run ends waits out the spacing from that run's end", afterRun >= 3500, afterRun);

// And the wiring, against the live subscription. Its pass is held at the source's gate while the
// source writes and its nudge is answered here, so the nudge certainly arrives during that pass.
// The pass it asks for may start no sooner than the spacing after that pass ends, which is after
// the gate is opened; and a nudge just after the second pass ends waits the same.
const nextFeed = one => one.op === "peer.feed" && one.subscription === mine.id;
const runsBeforeSpacing = (await replicaOf(mine.id))?.runs ?? 0;
const spacedFirst = A.link.hold(nextFeed, "ask");
await sam.req({ op: "replica.set", id: mine.id, run: true });
await Promise.race([spacedFirst.reached, sleep(10000)]);
check("(setup) a pass of the subscription is held at the source's gate", spacedFirst.taken === true);
const toldDuring = B.link.hold(one => one.op === "peer.nudge" && one.subscription === mine.id, "answer");
await put(api, { type: "finding", topic: "api.spacing", title: "Written while a pass was held", data: { observation: "The nudge arrives during the pass." } });
await Promise.race([toldDuring.reached, sleep(10000)]);
check("(setup) the source's nudge about it was answered here while the pass was held", toldDuring.taken === true);
toldDuring.open();
const spacedSecond = A.link.hold(nextFeed, "ask");
const firstOpened = Date.now();
spacedFirst.open();
await Promise.race([spacedSecond.reached, sleep(10000)]);
const secondGap = Date.now() - firstOpened;
check("the pass a nudge during a pass asks for starts no sooner than the spacing after it", spacedSecond.taken === true && secondGap >= PASS_SPACING_MS, {
	gap: secondGap,
	spacing: PASS_SPACING_MS,
	taken: spacedSecond.taken,
});
const secondOpened = Date.now();
spacedSecond.open();
const secondEnded = await until(async () => {
	const one = await replicaOf(mine.id);
	return one?.runs >= runsBeforeSpacing + 2 && one.state !== "running" ? one : null;
}, 10000);
check("(setup) both passes ended", secondEnded !== null, await replicaOf(mine.id));
const spacedThird = A.link.hold(nextFeed, "ask");
// The same nudge again, as the source sent it, now that no pass is going.
await B.link.inbound(A.id, "link", toldDuring.req);
await Promise.race([spacedThird.reached, sleep(10000)]);
const thirdGap = Date.now() - secondOpened;
spacedThird.open();
check("and a nudge just after a pass ends waits out the spacing too", spacedThird.taken === true && thirdGap >= PASS_SPACING_MS, {
	gap: thirdGap,
	spacing: PASS_SPACING_MS,
	taken: spacedThird.taken,
});
await until(async () => (await replicaOf(mine.id))?.state !== "running", 10000);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what becomes of the copies when a subscription stops");
/** Every notice knowd has written to sam about a subscription stopping. */
async function noticesAboutStopping() {
	const channels = await sam.req({ op: "channel.list", kind: "direct" });
	const found = [];
	for (const channel of channels) {
		const messages = await sam.req({ op: "channel.history", channel: channel.name, limit: 100 }).catch(() => []);
		for (const message of messages) if (/The subscription to .* stopped/.test(message.body ?? "")) found.push(message.body);
	}
	return found;
}

/** A subscription as `replica.list` has it now. */
async function replicaOf(id) {
	return (await sam.req({ op: "replica.list" })).find(one => one.id === id);
}

/** What a copy is now: live and readable where it was scoped, or put away, and how. */
async function copyState(id) {
	// The error is kept: a copy that is not found is gone, but one whose read failed or was never
	// answered is not known to be anything, and the detail of a check has to say which.
	const got = await sam.req({ op: "entry.get", id }).catch(err => err);
	if (got instanceof Error) return { gone: true, error: got.message };
	const forAgent = await web.req({ op: "entry.get", id }).catch(err => err);
	return {
		retired: got.retired === true,
		hidden: JSON.stringify(got.scope) === JSON.stringify([sam.me.handle]),
		scope: got.scope,
		marked: (got.imported?.stopped ?? null) !== null,
		readable: !(forAgent instanceof Error) && forAgent.restricted !== true,
	};
}
/**
 * What decides whether a copy is put away, for the detail of a check that failed on it: the copy,
 * the subscriptions holding it and their state, and what its origin row says is owed.
 */
async function heldState(id) {
	return {
		copy: await copyState(id),
		// What a holding records after 045: the put-away record lives on the copy (`origin` below).
		holders: await db`
			select h.replica::text as replica, r.state, r.stopped_reason, r.last_error, h.snapshot
			from replica_holdings h join replicas r on r.id = h.replica where h.entry_id = ${id}::uuid`,
		// `marked` is a bigint, which JSON cannot carry as a number.
		origin: (await db`select unsettled, marked::text as marked, stopped_reason, stopped_revision from entry_origins where entry_id = ${id}::uuid`)[0] ?? null,
	};
}

// Each `on_revoke` over copies that are already here. A fresh subscription per case, so that one
// does not stand on what another did.
for (const [on_revoke, what] of [["keep", "stay readable, marked"], ["retire", "are retired"], ["hide", "are retired and left to the person"]]) {
	const sub = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], on_revoke });
	const one = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.stop", title: `Copied before the stop: ${on_revoke}`, scope: ["ops/*"], data: { text: "It was here when the subscription ended." } });
	await sam.req({ op: "replica.set", id: sub.id, run: true });
	await copy(one.id);
	const saidBefore = await noticesAboutStopping();
	await sam.req({ op: "replica.set", id: sub.id, stopped: true });
	const after = (await sam.req({ op: "replica.list" })).find(r => r.id === sub.id);
	check(`a person stopping it leaves it stopped with a reason: ${on_revoke}`, after?.state === "stopped" && (after.stopped_reason ?? "").includes("stopped it"), { state: after?.state, why: after?.stopped_reason });
	check(`and it keeps its place: ${on_revoke}`, (after?.cursor ?? 0) > 0, after?.cursor);
	const copied = await sam.req({ op: "entry.get", id: one.id }).catch(() => null);
	const retired = copied?.retired === true;
	check(`the copies ${what}`, on_revoke === "keep" ? retired === false : retired === true, { retired, scope: copied?.scope });
	if (on_revoke === "hide") {
		check("and hidden means nobody but the person it belongs to", JSON.stringify(copied?.scope) === JSON.stringify([sam.me.handle]), copied?.scope);
		const forAgent = await web.req({ op: "entry.get", id: one.id }).catch(err => err);
		check("so an agent here no longer reads it", forAgent instanceof Error || forAgent.restricted === true, forAgent?.message ?? forAgent?.scope);
	}
	if (on_revoke === "keep") {
		check("and a kept copy says its origin has gone", (copied?.imported?.stopped ?? "").length > 0, copied?.imported);
	}
	// The owner is told once, whatever it took with it: knowd writes one message about the
	// subscription, not one per copy.
	const told = await until(async () => {
		const now = await noticesAboutStopping();
		return now.length > saidBefore.length ? now : null;
	}, 10000);
	check(`the owner is told that it stopped: ${on_revoke}`, told !== null, told?.at(-1)?.slice(0, 100));
	// One message about the subscription, not one per copy: a link ending can take hundreds with it.
	check(`and told once, not once per copy: ${on_revoke}`, (told ?? []).length === saidBefore.length + 1, { before: saidBefore.length, after: told?.length });
	await sam.req({ op: "replica.remove", id: sub.id });
}


// ───────────────────────────────────────────────────────────────────────────────────────────
section("the ways it stops, and resuming");
const toStop = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] });
const kept = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.rota2", title: "Before the link ended", scope: ["ops/*"], data: { text: "Copied while it lasted." } });
await sam.req({ op: "replica.set", id: toStop.id, run: true });
await copy(kept.id);
// The copy being here does not mean the pass that wrote it is over: a pass writes each copy as it
// goes and moves the cursor once its page is done, and `theirs` can bring `kept` in on its own. So
// the place is read once `toStop`'s own pass has ended. A stop fences the cursor, which cannot
// move after it, so this is the place the stop has to keep.
const passEnded = await until(async () => {
	const one = await replicaOf(toStop.id);
	return one !== undefined && one.state !== "running" && one.cursor > 0 ? one : null;
}, 20000);
check("the subscription's own pass ends with its cursor moved", passEnded !== null, await replicaOf(toStop.id));
const at = passEnded?.cursor;
// The peer is removed: nothing can be pulled from an instance this one is not linked with.
await sam.req({ op: "peer.remove", peer: C.id });
const unlinked = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === toStop.id);
	return one?.state === "stopped" ? one : null;
}, 10000);
check("removing the peer stops its subscriptions", unlinked !== null, (await sam.req({ op: "replica.list" })).find(r => r.id === toStop.id)?.state);
check("with the reason, and the place it had", (unlinked?.stopped_reason ?? "").includes("no longer linked") && unlinked?.cursor === at, { why: unlinked?.stopped_reason, cursor: unlinked?.cursor, was: at });
check("and what it copied is still here", (await sam.req({ op: "entry.get", id: kept.id }))?.title === "Before the link ended");

// ───────────────────────────────────────────────────────────────────────────────────────────
section("removing one, and linking again");
await sam.req({ op: "replica.remove", id: theirs.id });
const left = await sam.req({ op: "replica.list" });
check("a removed subscription is gone", !left.some(one => one.id === theirs.id), left.map(one => one.id));
check("and what it copied stays", (await sam.req({ op: "entry.get", id: theirNote.id }))?.title === "The night run was clean");

// Linked again, and the subscription carries on from the place it kept rather than copying the
// slice again: nothing arrives twice, and the cursor does not go back to zero.
await linkBy(cliff, sam, { read: ["ops/*"] }, "peer");
await sam.req({ op: "replica.set", id: toStop.id, stopped: false });
const resumed = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === toStop.id);
	return one?.state !== "stopped" ? one : null;
}, 15000);
check("a stopped subscription resumes from its cursor, not from the start", resumed !== null && resumed.cursor >= at, { state: resumed?.state, cursor: resumed?.cursor, was: at });
check("and its copies no longer say their origin has gone", ((await sam.req({ op: "entry.get", id: kept.id }))?.imported?.stopped ?? null) === null);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a stopped subscription stays stopped");
// From here on this is the only subscription to charlie that is running: the others would copy
// the same entries, and then nothing could be told about which subscription brought what.
for (const one of await sam.req({ op: "replica.list" })) {
	if (one.state !== "stopped") await sam.req({ op: "replica.set", id: one.id, stopped: true });
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("resuming brings back what the stop put away, without losing the place");
// `retire` and `hide` put the copies away; resuming must bring them back and keep the cursor,
// which is the whole point of stopping rather than removing. The copies are here with their
// history, so they come back from here: nothing is asked of the source and no place is lost.
for (const on_revoke of ["retire", "hide"]) {
	const put = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], on_revoke });
	const one = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.back", title: `Put away and brought back: ${on_revoke}`, scope: ["ops/*"], data: { text: "It was here before the stop." } });
	await sam.req({ op: "replica.set", id: put.id, run: true });
	await copy(one.id);
	await sam.req({ op: "replica.set", id: put.id, stopped: true });
	const away = await sam.req({ op: "entry.get", id: one.id }).catch(() => null);
	const atStop = (await sam.req({ op: "replica.list" })).find(r => r.id === put.id)?.cursor;
	check(`the stop put it away: ${on_revoke}`, away?.retired === true, { retired: away?.retired, scope: away?.scope });
	await sam.req({ op: "replica.set", id: put.id, stopped: false });
	const back = await until(async () => {
		const got = await sam.req({ op: "entry.get", id: one.id }).catch(() => null);
		return got !== null && got.retired !== true ? got : null;
	}, 15000);
	check(`resuming brings it back: ${on_revoke}`, back !== null, { got: back === null ? (await sam.req({ op: "entry.get", id: one.id }).catch(() => null)) : back.retired });
	check(`and it is scoped as the subscription scopes copies again: ${on_revoke}`, JSON.stringify(back?.scope) === JSON.stringify(["webapp/*"]), back?.scope);
	check(`and it says nothing is missing: ${on_revoke}`, (back?.imported?.stopped ?? null) === null, back?.imported);
	const atResume = (await sam.req({ op: "replica.list" })).find(r => r.id === put.id);
	check(`and the place is kept, not reset: ${on_revoke}`, (atResume?.cursor ?? 0) >= (atStop ?? 0) && (atStop ?? 0) > 0, { at: atStop, after: atResume?.cursor });
	await sam.req({ op: "replica.set", id: put.id, stopped: true });
}

// Everything that starts a pass, tried against a stopped subscription: the state is the
// subscription's own, not a flag this process kept, so none of these may bring it back.
const parked = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] });
const seenBefore = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.parked", title: "Copied before it was parked", scope: ["ops/*"], data: { text: "Here first." } });
await sam.req({ op: "replica.set", id: parked.id, run: true });
await copy(seenBefore.id);
await sam.req({ op: "replica.set", id: parked.id, stopped: true });
const parkedAt = (await sam.req({ op: "replica.list" })).find(r => r.id === parked.id);
const afterStop = await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.parked", title: "Written while it was parked", scope: ["ops/*"], data: { text: "Nothing should fetch this." } });
// A write at the source nudges every subscriber; a run asked for by hand; and the timer.
await sam.req({ op: "replica.set", id: parked.id, run: true }).catch(() => null);
await sleep(4000);
const stillParked = (await sam.req({ op: "replica.list" })).find(r => r.id === parked.id);
check("a nudge, a run asked for and a write at the source leave it stopped", stillParked?.state === "stopped", { state: stillParked?.state, runs: stillParked?.runs });
check("its reason and its place are untouched", stillParked?.stopped_reason === parkedAt?.stopped_reason && stillParked?.cursor === parkedAt?.cursor, { was: parkedAt?.cursor, now: stillParked?.cursor });
check("and nothing written while it was stopped was copied", (await sam.req({ op: "entry.get", id: afterStop.id }).catch(() => null)) === null, {
	subs: (await sam.req({ op: "replica.list" })).map(r => `${r.id.slice(0, 6)}:${r.state}:${r.cursor}:${r.runs}`),
});
const toldTwice = await noticesAboutStopping();
await sam.req({ op: "replica.set", id: parked.id, stopped: true });
check("stopping an already stopped subscription tells the owner nothing more", (await noticesAboutStopping()).length === toldTwice.length);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("stopping one while its pass is going");
// The dangerous case: a pass already walking pages when the stop lands. It must write nothing
// more — no copy, no cursor, and no state of its own over the stop's.
const midPass = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] });
const bulk = [];
// More than one page (PAGE is 50), so that the stop lands while there are pages left to ask for.
for (let i = 0; i < 160; i++) {
	bulk.push(await ops.req({ op: "entry.put", type: "note.ops", topic: "ops.bulk", title: `Bulk ${i}`, scope: ["ops/*"], data: { text: `One of many: ${i}.` } }));
}
void sam.req({ op: "replica.set", id: midPass.id, run: true }).catch(() => null);
await sleep(150);
await sam.req({ op: "replica.set", id: midPass.id, stopped: true });
const atStop = (await sam.req({ op: "replica.list" })).find(r => r.id === midPass.id);
const copiedAtStop = (await sam.req({ op: "entry.query", types: ["note.ops"], topics: ["ops.bulk"], limit: 100 })).length;
// Long enough for the pass that was going to have finished every page it had left.
await sleep(6000);
const settled = (await sam.req({ op: "replica.list" })).find(r => r.id === midPass.id);
const copiedAfter = (await sam.req({ op: "entry.query", types: ["note.ops"], topics: ["ops.bulk"], limit: 100 })).length;
check("a pass that was going does not put the state back", settled?.state === "stopped", { state: settled?.state, why: settled?.stopped_reason });
check("it moves the cursor no further", settled?.cursor === atStop?.cursor, { at: atStop?.cursor, after: settled?.cursor });
check("and copies nothing more", copiedAfter === copiedAtStop, { at: copiedAtStop, after: copiedAfter });
check("and it stopped with pages still to come, so the fence was under test", (settled?.cursor ?? 0) < bulk.length, { cursor: settled?.cursor, written: bulk.length });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the grant behind it revoked at the source");
// The source's own answer: the subscription asks, the source says it may not, and asking again
// every quarter of an hour would ask a refused question for ever. The copies are dealt with as
// `on_revoke` says, and the owner is told, exactly as for a stop by hand.
const granted = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] });
await sam.req({ op: "replica.set", id: granted.id, run: true });
const beforeRevoke = await noticesAboutStopping();
const theirSide = (await cliff.req({ op: "peer.list" })).find(one => one.id === B.id);
for (const grant of theirSide?.grants ?? []) await cliff.req({ op: "peer.revoke", grant: grant.id });
await sam.req({ op: "replica.set", id: granted.id, run: true }).catch(() => null);
const refusedStop = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === granted.id);
	return one?.state === "stopped" ? one : null;
}, 20000);
check("a grant revoked at the source stops the subscription", refusedStop !== null, (await sam.req({ op: "replica.list" })).find(r => r.id === granted.id));
check("and says the source refused it", /refused the feed/.test(refusedStop?.stopped_reason ?? ""), refusedStop?.stopped_reason);
check("and the owner is told about that too", (await noticesAboutStopping()).length > beforeRevoke.length);
// Granted again, and it carries on: a refusal is final until a person on that side changes it.
await cliff.req({ op: "peer.grant", peer: B.id, read: ["ops/*"] });
await sam.req({ op: "replica.set", id: granted.id, stopped: false });
const again = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === granted.id);
	return one?.state !== "stopped" ? one : null;
}, 20000);
check("and granting it again lets it resume", again !== null, { state: again?.state });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy two subscriptions hold");
// Stopping one subscription must not put away what another one is still keeping in step. Both ask
// for one type of their own, so that what each holds is this copy and nothing else.
await ops.req({ op: "type.define", name: "note.shared", description: "what two subscriptions cover", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const bothA = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.shared"], on_revoke: "retire" });
const bothB = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.shared"] });
const shared = await ops.req({ op: "entry.put", type: "note.shared", topic: "ops.shared", title: "Held by two subscriptions", scope: ["ops/*"], data: { text: "Two subscriptions cover this." } });
await sam.req({ op: "replica.set", id: bothA.id, run: true });
await sam.req({ op: "replica.set", id: bothB.id, run: true });
const arrivedShared = await copy(shared.id);
check("a copy two subscriptions cover arrives", arrivedShared !== null, { got: arrivedShared === null ? "nothing" : arrivedShared.title });
// Both passes have ended with the copy among what they hold: a subscription that had not pulled
// it yet would not be holding it, and the stop below would have nothing to leave it to.
const bothHold = await until(async () => {
	const all = await sam.req({ op: "replica.list" });
	const ours = all.filter(one => one.id === bothA.id || one.id === bothB.id);
	return ours.length === 2 && ours.every(one => one.entries >= 1 && one.state !== "running") ? ours : null;
}, 20000);
check("and both subscriptions hold it", bothHold !== null, (await sam.req({ op: "replica.list" })).filter(one => one.id === bothA.id || one.id === bothB.id).map(one => ({ which: one.id === bothA.id ? "A" : "B", state: one.state, runs: one.runs, entries: one.entries, lastAt: one.last_at, error: one.last_error, waiting: one.waiting ?? null, skipped: one.skipped })).concat([await heldState(shared.id)]));
await sam.req({ op: "replica.set", id: bothA.id, stopped: true });
const sharedNow = await sam.req({ op: "entry.get", id: shared.id }).catch(err => ({ error: err.message }));
check("stopping one of them leaves the copy the other holds alone", sharedNow?.retired !== true && sharedNow?.restricted !== true && sharedNow?.error === undefined, {
	retired: sharedNow?.retired, scope: sharedNow?.scope, restricted: sharedNow?.restricted, err: sharedNow?.error,
});

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy two subscriptions hold, with the one that stops having pulled it last");
// The order above is the harmless one: the copy was last written by the subscription that stays.
// A copy has one `entry_origins` row, so the subscription named there is whichever wrote it last
// and never two at once; which subscriptions hold a copy is a different thing and needs saying
// separately. With the pull order the other way round, a rule read off that one row puts away a
// copy another subscription is still keeping in step, and that one's next pass does not bring it
// back.
// From here on only the subscriptions each section makes are running: another one covering the
// same entries would copy them too, and then nothing of what follows could be told about the
// subscription it is about.
for (const one of await sam.req({ op: "replica.list" })) {
	if (one.state !== "stopped") await sam.req({ op: "replica.set", id: one.id, stopped: true });
}
await ops.req({ op: "type.define", name: "note.pair", description: "what two subscriptions both cover", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const stays = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.pair"], on_revoke: "retire" });
const leaves = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.pair"], on_revoke: "retire" });
const covered = await ops.req({ op: "entry.put", type: "note.pair", topic: "ops.pair", title: "Covered by both", scope: ["ops/*"], data: { text: "Two subscriptions cover this." } });
// `stays` pulls it first and `leaves` second: a pass of `leaves` that has ended with its cursor
// past the entry has written the copy, so the copy's last writer is the one about to stop.
await sam.req({ op: "replica.set", id: stays.id, run: true });
await copy(covered.id);
await sam.req({ op: "replica.set", id: leaves.id, run: true });
const pulledLast = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === leaves.id);
	return one !== undefined && one.entries >= 1 && one.state !== "running" ? one : null;
}, 30000);
check("both of them hold the copy, the one about to stop having pulled it last", pulledLast !== null, (await sam.req({ op: "replica.list" })).find(r => r.id === leaves.id));
// Both subscriptions and the copy's holders as the stop finds them, for the checks below: what a
// pass of either was refused (`last_error`), is held back for (`waiting`, the spacing among it), or
// left out of the page (`skipped`, what the receiver's weighing refused), and when it last ended.
const pairState = async () => ({
	subscriptions: (await sam.req({ op: "replica.list" }))
		.filter(r => r.id === stays.id || r.id === leaves.id)
		.map(r => ({ which: r.id === stays.id ? "stays" : "leaves", state: r.state, runs: r.runs, entries: r.entries, lastAt: r.last_at, error: r.last_error, waiting: r.waiting ?? null, skipped: r.skipped })),
	...(await heldState(covered.id)),
});
const pairBeforeStop = await pairState();
await sam.req({ op: "replica.set", id: leaves.id, stopped: true });
const stillHeld = await sam.req({ op: "entry.get", id: covered.id }).catch(err => ({ error: err.message }));
check("stopping the one that pulled it last leaves it to the one still running", stillHeld?.retired !== true && stillHeld?.error === undefined, { retired: stillHeld?.retired, err: stillHeld?.error, before: pairBeforeStop, after: await pairState() });
check("and it still says its origin is there", (stillHeld?.imported?.stopped ?? null) === null, stillHeld?.imported);
// And it is put away after all once nothing holds it: the rule is "another holds it", not "never".
await sam.req({ op: "replica.set", id: stays.id, stopped: true });
// The error is kept rather than read as "not retired yet": a copy never read is not one seen live.
let lastRead;
const noneLeft = await until(async () => {
	lastRead = await sam.req({ op: "entry.get", id: covered.id }).catch(err => ({ error: err.message }));
	return lastRead.error === undefined && lastRead.retired === true ? lastRead : null;
}, 10000);
check(
	"and the last subscription holding it stopping does put it away",
	noneLeft !== null,
	noneLeft !== null ? undefined : { lastRead: { error: lastRead?.error, retired: lastRead?.retired, imported: lastRead?.imported }, ...(await heldState(covered.id)) },
);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a stop that lands while an entry is being written");
// Reading the state and then writing is not a fence: between the two the pass fetches what the
// entry points at, over the network, and the guards on the subscription row do not reach an entry
// write. The gate at the source holds that fetch, so that the stop lands exactly there — after
// the check, before the write — and finishes while the pass waits on it.
await ops.req({
	op: "type.define",
	name: "fence",
	description: "something that points at something else",
	schema: { type: "object", properties: { text: { type: "string" }, about: { type: "string", "x-know-ref": "*" } }, required: ["text"] },
});
await ops.req({ op: "type.define", name: "note.target", description: "what a pointing entry points at", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const fenced = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["fence"], on_revoke: "hide" });
const early = await ops.req({ op: "entry.put", type: "fence", topic: "ops.fence", title: "Copied before the stop", scope: ["ops/*"], data: { text: "Here while it ran." } });
await sam.req({ op: "replica.set", id: fenced.id, run: true });
await copy(early.id);
// The target is of a type this subscription does not ask for, so the feed never carries it here
// and the entry pointing at it has to fetch it on its own. That fetch is where the gate is.
const mark = await ops.req({ op: "entry.put", type: "note.target", topic: "ops.fence", title: "What it points at", scope: ["ops/*"], data: { text: "Fetched on its own." } });
const points = await ops.req({ op: "entry.put", type: "fence", topic: "ops.fence", title: "Written as the stop lands", scope: ["ops/*"], data: { text: "Its target is being fetched.", about: mark.id } });
const atFetch = C.link.hold(one => one.op === "peer.entry" && one.request?.op === "entry.get" && one.request?.id === mark.id);
await sam.req({ op: "replica.set", id: fenced.id, run: true });
await Promise.race([atFetch.reached, sleep(20000)]);
check("the pass is at the source's gate, fetching what the entry points at", atFetch.taken === true);
// The stop runs to its end — the copies listed and put away, the owner told — while the pass
// waits at the gate, and only then is the fetch answered.
await sam.req({ op: "replica.set", id: fenced.id, stopped: true });
const awayEarly = await sam.req({ op: "entry.get", id: early.id }).catch(() => null);
check("the stop put away what it had already copied", awayEarly?.retired === true && JSON.stringify(awayEarly?.scope) === JSON.stringify([sam.me.handle]), { retired: awayEarly?.retired, scope: awayEarly?.scope });
atFetch.open();
/** A copy the stop never put away: here, not retired, and readable by more than the owner. */
const liveCopy = got => got !== null && got !== undefined && got.error === undefined && got.retired !== true && !(got.scope?.length === 1 && got.scope[0] === sam.me.handle);
// Written or not written: the write follows the fetch at once, so what the pass does with the
// answer is done long before this is answered. Nothing to wait for but the writing of it.
const written = await until(async () => {
	const one = await sam.req({ op: "entry.get", id: points.id }).catch(() => null);
	const other = await sam.req({ op: "entry.get", id: mark.id }).catch(() => null);
	return one !== null || other !== null ? { one, other } : null;
}, 8000);
check("the entry held at the gate is not written live after the stop", !liveCopy(written?.one), { got: written?.one === null || written?.one === undefined ? "nothing" : { retired: written.one.retired, scope: written.one.scope } });
check("nor is the target it points at", !liveCopy(written?.other), { got: written?.other === null || written?.other === undefined ? "nothing" : { retired: written.other.retired, scope: written.other.scope } });
const sawFenced = await web.req({ op: "entry.get", id: points.id }).catch(err => err);
check("so no agent here reads what the stop never saw", sawFenced instanceof Error || sawFenced.restricted === true, sawFenced?.message ?? sawFenced?.scope);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a page held from before the stop, against what the pass after it copied");
// Stop and resume are two generations of the same subscription, and a boolean state cannot tell
// them apart. The gate holds a page carrying revision 2 on its way back while the source goes to
// revision 3 and the subscription stops and resumes: the pass that follows copies revision 3, and
// then the old page is let through. It must not put the copy back to revision 2 behind a cursor
// that is already past it.
await ops.req({ op: "type.define", name: "drift", description: "something that is revised while a page waits", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const aba = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["drift"] });
const drifting = await ops.req({ op: "entry.put", type: "drift", topic: "ops.drift", title: "Revised while a page waits", scope: ["ops/*"], data: { text: "one" } });
await sam.req({ op: "replica.set", id: aba.id, run: true });
await copy(drifting.id);
const revise = (text, change) => ops.req({ op: "entry.put", update: true, id: drifting.id, type: "drift", topic: "ops.drift", title: "Revised while a page waits", data: { text }, change });
// The page held is the one that carries revision 2, whichever pass asks for it: one still owed
// from the first copy, or one the source's nudge starts, can ask before the pass below does, and
// holding the first page of the subscription instead would let revision 2 through unheld.
const carriesTwo = answer => answer.ok && answer.result.entries.some(entry => entry.id === drifting.id && entry.data?.text === "two");
const atPage = C.link.hold((one, answer) => one.op === "peer.feed" && one.subscription === aba.id && carriesTwo(answer), "answer");
await revise("two", "the second");
await sam.req({ op: "replica.set", id: aba.id, run: true });
await Promise.race([atPage.reached, sleep(20000)]);
check("a pass is holding a page the source answered before the stop", atPage.taken === true);
await revise("three", "the third");
// Each answers once it has settled the copies, so the page goes on only after the stop is done.
await sam.req({ op: "replica.set", id: aba.id, stopped: true });
await sam.req({ op: "replica.set", id: aba.id, stopped: false });
// Exactly one page carried revision 2, and it is the one held: without this the row below passes
// just as well when the hold never caught anything, or when a second page carried revision 2 past it.
check("the held page is the only one that carried revision 2", atPage.taken === true && atPage.matched === 1, { taken: atPage.taken, matched: atPage.matched });
atPage.open();
// The pass after the resume is what says the held page has been dealt with: passes of one
// subscription run one at a time, and a stop does not drop the one that is running (`stop` in
// replication.ts), so that pass begins only once the pass holding the page has written it or been
// fenced off. When the copy is at revision 3 the held page is behind it.
const newest = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: drifting.id }).catch(() => null);
	return got?.imported?.revision === 3 && got.data?.text === "three" ? got : null;
}, 20000);
check("the pass after the resume has it at the source's newest", newest !== null, { revision: newest?.imported?.revision, text: newest?.data?.text });
// Two revisions of the copy are written: the one it arrived with and the one that pass brought. A
// third is the old generation having written its page.
check("the page held from before the stop writes no revision of the copy", newest?.revision === 2, { revisions: newest?.revision, imported: newest?.imported?.revision, text: newest?.data?.text });
await sam.req({ op: "replica.set", id: aba.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a withdrawal held from before the stop");
// The same old page, for what it says is no longer served rather than for what it carries. A
// withdrawal names an entry and no revision, so nothing about the copy can tell that it is out of
// date: what says so is the generation it belongs to. And the pass after the resume does not
// undo it — the entry is served again, unchanged, so there is no revision for it to write.
await ops.req({ op: "type.define", name: "comes.back", description: "what leaves a slice and returns to it", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const returning = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["comes.back"] });
const away = await ops.req({ op: "entry.put", type: "comes.back", topic: "ops.away", title: "Out of the slice and back", scope: ["ops/*"], data: { text: "It leaves and returns." } });
await sam.req({ op: "replica.set", id: returning.id, run: true });
await copy(away.id);
// With no pass of it in flight, so that the page carrying the withdrawal is the one held below
// and not one a pass that was still walking was answered with first.
await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === returning.id);
	return one !== undefined && one.state !== "running" ? one : null;
}, 20000);
// Out of the subscription's scopes at the source: the next page says it is withdrawn.
await ops.req({ op: "entry.scope", id: away.id, scope: ["user/cliff"] });
const atWithdrawal = C.link.hold(one => one.op === "peer.feed" && one.subscription === returning.id, "answer");
await sam.req({ op: "replica.set", id: returning.id, run: true });
await Promise.race([atWithdrawal.reached, sleep(20000)]);
check("a pass is holding a page that withdraws the entry", atWithdrawal.taken === true);
// Back in the slice before the page is let through, so what it says is no longer true.
await ops.req({ op: "entry.scope", id: away.id, scope: ["ops/*"] });
await sam.req({ op: "replica.set", id: returning.id, stopped: true });
await sam.req({ op: "replica.set", id: returning.id, stopped: false });
atWithdrawal.open();
const retiredWrongly = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: away.id }).catch(() => null);
	return got?.retired === true ? got : null;
}, 8000);
check("a withdrawal from before the stop does not retire a copy the source serves again", retiredWrongly === null, { retired: retiredWrongly?.retired });
await sam.req({ op: "replica.set", id: returning.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a page one subscription was answered, against what another copied since");
// Two subscriptions cover the same entry and both write the copy. A page one of them was
// answered before the other brought a newer revision must not put the copy back when it is
// applied at last: both are running, so no generation of either says anything about it. What
// does is the revision the copy already carries.
await ops.req({ op: "type.define", name: "stale", description: "what one subscription has an old page of", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const slow = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["stale"] });
const quick = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["stale"] });
const shared2 = await ops.req({ op: "entry.put", type: "stale", topic: "ops.stale", title: "Copied by two subscriptions", scope: ["ops/*"], data: { text: "one" } });
const again2 = (text, change) => ops.req({ op: "entry.put", update: true, id: shared2.id, type: "stale", topic: "ops.stale", title: "Copied by two subscriptions", data: { text }, change });
await sam.req({ op: "replica.set", id: slow.id, run: true });
await copy(shared2.id);
await again2("two", "the second");
const atOld = C.link.hold(one => one.op === "peer.feed" && one.subscription === slow.id, "answer");
await sam.req({ op: "replica.set", id: slow.id, run: true });
await Promise.race([atOld.reached, sleep(20000)]);
check("one subscription is holding a page of an older revision", atOld.taken === true);
await again2("three", "the third");
await sam.req({ op: "replica.set", id: quick.id, run: true });
const brought = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: shared2.id }).catch(() => null);
	return got?.imported?.revision === 3 ? got : null;
}, 20000);
check("the other brings the newest revision meanwhile", brought !== null, { revision: brought?.imported?.revision, text: brought?.data?.text });
atOld.open();
const putBack = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: shared2.id }).catch(() => null);
	return got !== null && (got.data?.text === "two" || got.imported?.revision === 2) ? got : null;
}, 8000);
check("and the older page does not put the copy back when it is applied at last", putBack === null, { revision: putBack?.imported?.revision, text: putBack?.data?.text });
await sam.req({ op: "replica.set", id: slow.id, stopped: true });
await sam.req({ op: "replica.set", id: quick.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what a `hide` stop put away comes back as it was");
// Hiding is a scope the stop writes over whatever the copy had. Resuming has to undo that stop's
// own doing and nothing else: a copy the owner had re-scoped before the stop comes back under
// the owner's scope, not under the subscription's, and neither comes back under the handle the
// stop hid it with.
const infra = await connect(B.port, { kind: "agent", project: "infra" }, { owner: "sam" });
await ops.req({ op: "type.define", name: "note.hide", description: "what a hiding subscription covers", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const hiding = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.hide"], on_revoke: "hide" });
const plain = await ops.req({ op: "entry.put", type: "note.hide", topic: "ops.hide", title: "Left as the subscription scoped it", scope: ["ops/*"], data: { text: "Nobody here moved it." } });
const moved = await ops.req({ op: "entry.put", type: "note.hide", topic: "ops.hide", title: "Re-scoped here before the stop", scope: ["ops/*"], data: { text: "The owner put it where infra reads it." } });
await sam.req({ op: "replica.set", id: hiding.id, run: true });
await copy(plain.id);
await copy(moved.id);
await sam.req({ op: "entry.scope", id: moved.id, scope: ["infra/*"] });
await sam.req({ op: "replica.set", id: hiding.id, stopped: true });
const hidPlain = await sam.req({ op: "entry.get", id: plain.id }).catch(() => null);
const hidMoved = await sam.req({ op: "entry.get", id: moved.id }).catch(() => null);
check("the stop hides both, whatever each was scoped as", JSON.stringify(hidPlain?.scope) === JSON.stringify([sam.me.handle]) && JSON.stringify(hidMoved?.scope) === JSON.stringify([sam.me.handle]), { plain: hidPlain?.scope, moved: hidMoved?.scope });
await sam.req({ op: "replica.set", id: hiding.id, stopped: false });
const backPlain = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: plain.id }).catch(() => null);
	return got !== null && got.retired !== true ? got : null;
}, 15000);
const backMoved = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: moved.id }).catch(() => null);
	return got !== null && got.retired !== true ? got : null;
}, 15000);
check("resuming brings back the scope the copy had, not the handle it was hidden under", JSON.stringify(backPlain?.scope) === JSON.stringify(["webapp/*"]), backPlain?.scope);
check("and what the owner re-scoped stays where the owner put it", JSON.stringify(backMoved?.scope) === JSON.stringify(["infra/*"]), backMoved?.scope);
const infraSees = await infra.req({ op: "entry.get", id: moved.id }).catch(err => err);
check("so the agents it was scoped for read it again", !(infraSees instanceof Error) && infraSees.restricted !== true && infraSees.title === "Re-scoped here before the stop", infraSees?.message ?? infraSees?.scope);
await sam.req({ op: "replica.set", id: hiding.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the holders of a copy");
// The rule, line by line (`deciding` in daemon/src/replication.ts): a copy is live while any
// subscription holding it is running, and is put away when the last running one leaves — by
// stopping or by being removed — under the strongest promise among the holders that are stopped.
// A resume brings it back whichever holder's stop had put it away. Each line below was a defect
// of its own once, each mended where it was noticed, which is why they are checked together.
let pairs = 0;
/**
 * A copy two subscriptions hold, each with its own `on_revoke`: a type of its own so that what
 * each holds is this copy and nothing else, and both having pulled it before anything is asked.
 *
 * `source` is the instance they pull from, and it has to be linked at the point in the run where
 * the section asking stands. Charlie is, until "resuming without a link" removes it; alpha is
 * `mine` and linked until its tier changes near the end. Alpha's entries are written by `api`
 * under `*`, so that `web` reads the copies as it reads charlie's under `webapp/*`.
 */
async function heldByTwo(first, second, source = C) {
	const type = `note.held${++pairs}`;
	const fromAlpha = source === A;
	const writer = fromAlpha ? api : ops;
	const from = fromAlpha ? { peer: A.id, types: [type], every_seconds: 86400 } : { peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: [type] };
	await writer.req({ op: "type.define", name: type, description: "a copy two subscriptions hold", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
	const one = await sam.req({ op: "replica.create", ...from, on_revoke: first });
	const two = await sam.req({ op: "replica.create", ...from, on_revoke: second });
	const entry = await writer.req({ op: "entry.put", type, topic: fromAlpha ? "api.held" : "ops.held", title: `Held by two: ${pairs}`, scope: fromAlpha ? ["*"] : ["ops/*"], data: { text: "Two subscriptions cover this." } });
	// Both hold the copy: one that had not pulled it would not be holding it, and nothing below
	// would be about two holders at all. A pass of either still going from create may end without
	// it, so each is asked for a run, which the rule of one further pass makes begin after the
	// entry was written; what that pass leaves, the holding, is what is waited for.
	await sam.req({ op: "replica.set", id: one.id, run: true });
	await sam.req({ op: "replica.set", id: two.id, run: true });
	const holders = await until(async () => {
		const ids = (await db`select replica::text as replica from replica_holdings where entry_id = ${entry.id}::uuid and not snapshot`).map(row => row.replica);
		return ids.includes(one.id) && ids.includes(two.id) ? ids : null;
	}, 5000);
	const both = [await replicaOf(one.id), await replicaOf(two.id)];
	const bothHold = holders !== null && both.every(r => r !== undefined && r.state !== "stopped");
	check(`both subscriptions hold the copy: pair ${pairs}`, bothHold, bothHold ? undefined : { subscriptions: both, ...(await heldState(entry.id)) });
	return { one, two, entry: entry.id };
}

// One stops and the other is running; then the other stops too. `hide` first and `keep` last, so
// that the promise that decides is not the one the last stop happens to carry.
const promises = await heldByTwo("hide", "keep");
await sam.req({ op: "replica.set", id: promises.one.id, stopped: true });
const whileHeld = await copyState(promises.entry);
check("one stopping leaves the copy the other holds live, unmarked and readable", whileHeld.retired === false && whileHeld.hidden === false && whileHeld.marked === false && whileHeld.readable === true, whileHeld);
await sam.req({ op: "replica.set", id: promises.two.id, stopped: true });
const noHolderLeft = await until(async () => {
	const now = await copyState(promises.entry);
	return now.retired ? now : null;
}, 15000);
check("the last one stopping puts it away, under the strongest promise and not the last", noHolderLeft !== null && noHolderLeft.hidden === true && noHolderLeft.readable === false, noHolderLeft ?? (await copyState(promises.entry)));
check("and the copy says its origin has gone", (await copyState(promises.entry)).marked === true, await copyState(promises.entry));

// Both stopped, and the one whose stop did not put the copy away resumes: a running holder keeps
// it in step again, so the copy comes back whichever holder's stop had put it away.
const other = await heldByTwo("retire", "retire");
await sam.req({ op: "replica.set", id: other.one.id, stopped: true });
await sam.req({ op: "replica.set", id: other.two.id, stopped: true });
const bothAway = await until(async () => {
	const now = await copyState(other.entry);
	return now.retired ? now : null;
}, 15000);
check("both of them stopping puts the copy away: pair 2", bothAway !== null, await copyState(other.entry));
await sam.req({ op: "replica.set", id: other.one.id, stopped: false });
const backFromOther = await until(async () => {
	const now = await copyState(other.entry);
	return now.retired === false ? now : null;
}, 15000);
check("the holder whose own stop did not put it away resuming brings it back", backFromOther !== null, await copyState(other.entry));
check("and it no longer says its origin has gone", backFromOther !== null && backFromOther.marked === false, backFromOther);
await sam.req({ op: "replica.set", id: other.one.id, stopped: true });

// And the holder whose stop did put it away, which is the same copy from the other side.
const own = await heldByTwo("retire", "retire");
await sam.req({ op: "replica.set", id: own.one.id, stopped: true });
await sam.req({ op: "replica.set", id: own.two.id, stopped: true });
await until(async () => ((await copyState(own.entry)).retired ? true : null), 15000);
await sam.req({ op: "replica.set", id: own.two.id, stopped: false });
const backFromOwn = await until(async () => {
	const now = await copyState(own.entry);
	return now.retired === false ? now : null;
}, 15000);
check("the holder whose own stop put it away resuming brings it back too", backFromOwn !== null, await copyState(own.entry));
await sam.req({ op: "replica.set", id: own.two.id, stopped: true });

// A resume with the copy live has nothing to undo: the other holder is running throughout.
const live = await heldByTwo("hide", "hide");
await sam.req({ op: "replica.set", id: live.one.id, stopped: true });
await sam.req({ op: "replica.set", id: live.one.id, stopped: false });
const stillLive = await copyState(live.entry);
check("a resume with the copy live leaves it where it is", stillLive.retired === false && stillLive.hidden === false && stillLive.readable === true, stillLive);
await sam.req({ op: "replica.set", id: live.one.id, stopped: true });
await sam.req({ op: "replica.set", id: live.two.id, stopped: true });

// The running holder is removed while the other is stopped with `hide`: the promise waited on
// the running one, and with it gone the copy is put away rather than left live and unmarked.
const removed = await heldByTwo("hide", "keep");
await sam.req({ op: "replica.set", id: removed.one.id, stopped: true });
await sam.req({ op: "replica.remove", id: removed.two.id });
const afterRemoval = await until(async () => {
	const now = await copyState(removed.entry);
	return now.retired ? now : null;
}, 15000);
check("removing the running holder puts the copy away under the stopped one's promise", afterRemoval !== null && afterRemoval.hidden === true && afterRemoval.readable === false, afterRemoval ?? (await copyState(removed.entry)));
// And removing the stopped holder afterwards leaves the copy as that stop left it: what a
// removal takes with it is the subscription's part in keeping the copy in step, not the copy.
await sam.req({ op: "replica.remove", id: removed.one.id });
const afterBothGone = await copyState(removed.entry);
check("removing the stopped holder leaves the copy as its stop left it", afterBothGone.retired === true && afterBothGone.hidden === true, afterBothGone);

// A removal with another holder still running changes nothing: the copy is still kept in step.
const spare = await heldByTwo("hide", "hide");
await sam.req({ op: "replica.remove", id: spare.two.id });
await sleep(500);
const kept2 = await copyState(spare.entry);
check("removing one holder while another is running leaves the copy live", kept2.retired === false && kept2.hidden === false && kept2.readable === true && kept2.marked === false, kept2);
await sam.req({ op: "replica.set", id: spare.one.id, stopped: true });

// The last subscription of all removed: removing is not stopping, and `on_revoke` does not run.
await ops.req({ op: "type.define", name: "note.lone", description: "what one subscription covers", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const lone = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.lone"], on_revoke: "hide" });
const loneEntry = await ops.req({ op: "entry.put", type: "note.lone", topic: "ops.lone", title: "Held by one subscription", scope: ["ops/*"], data: { text: "One subscription covers this." } });
await sam.req({ op: "replica.set", id: lone.id, run: true });
await copy(loneEntry.id);
await sam.req({ op: "replica.remove", id: lone.id });
await sleep(500);
const afterLone = await copyState(loneEntry.id);
check("removing the only subscription holding a copy leaves the copy alone", afterLone.retired === false && afterLone.hidden === false && afterLone.readable === true, afterLone);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a stop the daemon did not finish");
// A stop is two things: the state and the mark on every copy it will put away, in one
// transaction, and then the putting away itself. A daemon that goes down between them has to
// finish it when it starts again, and without the source: the point of a stop is that the copies
// are put away whether or not the instance they came from can be reached.
//
// The gate is a lock, not a delay. Every copy's current revision is locked here, so the putting
// away blocks at the first copy it reaches: where the daemon is when it is killed is then a fact
// rather than a race, and the lock falls between the two writes a copy's putting away makes.
await ops.req({ op: "type.define", name: "note.half", description: "what a stop was interrupted over", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const half = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.half"], on_revoke: "hide" });
const halves = [];
for (let i = 0; i < 8; i++) {
	halves.push(await ops.req({ op: "entry.put", type: "note.half", topic: "ops.half", title: `Half ${i}`, scope: ["ops/*"], data: { text: `One of eight: ${i}.` } }));
}
await sam.req({ op: "replica.set", id: half.id, run: true });
for (const one of halves) await copy(one.id);
let letGo;
const gate = new Promise(resolve => {
	letGo = resolve;
});
const locked = db
	.begin(async tx => {
		await tx`select 1 from entry_revisions where entry_id = any(${db.array(halves.map(one => one.id), "TEXT")}::text[]::uuid[]) and current for update`;
		await gate;
	})
	.catch(() => null);
void sam.req({ op: "replica.set", id: half.id, stopped: true }).catch(() => null);
const midStop = await until(async () => {
	const [state] = await db`select state from replicas where id = ${half.id}::uuid`;
	const [owed] = await db`
		select count(*)::int as n from entry_origins o
			join replica_holdings h on h.entry_id = o.entry_id
		where h.replica = ${half.id}::uuid and o.unsettled`;
	return state?.state === "stopped" && owed.n > 0 ? owed.n : null;
}, 20000);
check("the stop is recorded with its copies still to be put away", midStop !== null, { pending: midStop });
// Down it goes, mid-stop, and up again with no endpoint attached.
await restart(B);
letGo();
await locked;
await sam.hello({ kind: "user", name: "sam" });
await web.hello({ kind: "agent", project: "webapp" }, { owner: "sam" });
check("and the daemon came back with its endpoint still away", B.link.closed !== null, B.link.closed);
const finished = await until(async () => {
	const states = await Promise.all(halves.map(one => copyState(one.id)));
	return states.every(one => one.retired === true && one.hidden === true && one.readable === false) ? states : null;
}, 30000);
check("an interrupted stop is finished at startup, with no endpoint to wait for", finished !== null, (await Promise.all(halves.map(one => copyState(one.id)))).filter(one => !one.retired || !one.hidden));
// And what each copy's scope was is known for every one of them, including the copy the daemon
// was in the middle of: the stop recorded it in the transaction that claimed the copy, so it
// cannot be a scope written with nothing left saying what to put back.
await B.link.attach();
await sam.req({ op: "replica.set", id: half.id, stopped: false });
const restored = await until(async () => {
	const states = await Promise.all(halves.map(one => copyState(one.id)));
	return states.every(one => one.retired === false && JSON.stringify(one.scope) === JSON.stringify(["webapp/*"])) ? states : null;
}, 30000);
check("and resuming brings every copy back to the scope it had, the interrupted one included", restored !== null, (await Promise.all(halves.map(one => copyState(one.id)))).map(one => one.scope));
await sam.req({ op: "replica.set", id: half.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a source whose endpoint has no peer list yet");
// An endpoint that is up before its knowd knows of nobody and turns every instance away. That is
// not an answer about this subscription, and reading it as one — by counting the closes — hid
// every copy and told the owner that the source had refused it, with nothing revoked.
await ops.req({ op: "type.define", name: "note.start", description: "what a subscription to a starting source had copied", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const starting = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.start"], on_revoke: "hide" });
const beforeStart = await ops.req({ op: "entry.put", type: "note.start", topic: "ops.start", title: "Copied before the source restarted", scope: ["ops/*"], data: { text: "Here while it was up." } });
await sam.req({ op: "replica.set", id: starting.id, run: true });
await copy(beforeStart.id);
const toldBeforeStart = await noticesAboutStopping();
C.link.forget();
// Four passes that each asked after the endpoint forgot its list, each waited for by its end: a
// pass answered before that ends idle, so `failed` with the count moved on is one that asked after
// it. A stop ends the wait at once, since that is the defect.
const tries = [];
for (let i = 0; i < 4; i++) {
	const runs = (await replicaOf(starting.id))?.runs ?? 0;
	await sam.req({ op: "replica.set", id: starting.id, run: true });
	tries.push(
		await until(async () => {
			const one = await replicaOf(starting.id);
			return one?.state === "stopped" || (one?.state === "failed" && one.runs > runs) ? one : null;
		}, 20000),
	);
}
check("a source that has not listed its peers leaves the subscription failing, pass after pass", tries.every(one => one?.state === "failed"), tries.map(one => one?.state));
const whileStarting = await copyState(beforeStart.id);
check("its copies are left alone", whileStarting.retired === false && whileStarting.hidden === false && whileStarting.readable === true && whileStarting.marked === false, whileStarting);
check("and the owner is told nothing about it", (await noticesAboutStopping()).length === toldBeforeStart.length);
// The source finishes starting: its knowd attaches and lists its peers, and the next pass is
// answered as though nothing had happened. Every pass since the forgetting has failed, so idle with
// no error is a pass that asked after the list was back.
C.link.detach();
await C.link.attach();
await sam.req({ op: "replica.set", id: starting.id, run: true });
const afterStart = await until(async () => {
	const one = await replicaOf(starting.id);
	return one?.state === "stopped" || (one?.state === "idle" && (one.last_error ?? null) === null) ? one : null;
}, 20000);
check("and once the source has its list the subscription carries on", afterStart !== null && afterStart.state !== "stopped" && (afterStart.last_error ?? null) === null, { state: afterStart?.state, error: afterStart?.last_error });
await sam.req({ op: "replica.set", id: starting.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("resuming into a source that serves no feed");
// Resuming is refused for what would stop it again at once. Bringing the copies back and then
// stopping on the next pass retired them twice over and told the owner twice about one thing.
// What the peer last said it speaks is what every pass reads before asking (`peers.lacking`).
const quiet = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.start"], on_revoke: "retire" });
await sam.req({ op: "replica.set", id: quiet.id, run: true });
await sam.req({ op: "replica.set", id: quiet.id, stopped: true });
const toldBeforeQuiet = await noticesAboutStopping();
// A subscription that ran while the source still served a feed, for the pass checked below. A type
// of its own: on `note.start` it would hold the copy the stop above put away, and a running holder
// brings a copy back.
await ops.req({ op: "type.define", name: "note.feedless", description: "what a subscription to a source that stops serving a feed asks for", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const capable = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.feedless"], every_seconds: 86400 });
await until(async () => {
	const one = await replicaOf(capable.id);
	return one?.runs >= 1 && one.state !== "running" ? one : null;
}, 10000);
const [spoke] = await db`select speaks from peers where id = ${C.id}`;
const said = typeof spoke.speaks === "string" ? JSON.parse(spoke.speaks) : spoke.speaks;
const without = { ...said, capabilities: (said?.capabilities ?? []).filter(one => one !== "replication") };
await db`update peers set speaks = ${JSON.stringify(without)}::jsonb where id = ${C.id}`;
const noFeed = await refused(sam.req({ op: "replica.set", id: quiet.id, stopped: false }));
check("resuming while the source no longer serves a feed is refused, and says why", noFeed !== null && /serves no feed/.test(noFeed.message), noFeed?.message);
check("and the subscription is left stopped", (await sam.req({ op: "replica.list" })).find(r => r.id === quiet.id)?.state === "stopped");
check("and the owner is told nothing a second time", (await noticesAboutStopping()).length === toldBeforeQuiet.length);
// The point of weighing it first: nothing of what the stop did is undone for a resume that cannot
// go through, so no copy is brought back only to be put away again on the pass after it.
const leftAway = await copyState(beforeStart.id);
check("and what the stop put away is left where it is", leftAway.retired === true && leftAway.readable === false, leftAway);
// Creating one is refused for the same reason, and nothing is made.
const countBeforeRefusal = (await sam.req({ op: "replica.list" })).length;
const notMade = await refused(sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] }));
check("creating a subscription to a source held as serving no feed is refused, and says why", notMade !== null && /does not do `replication`/.test(notMade.message), notMade?.message);
check("and nothing was created", (await sam.req({ op: "replica.list" })).length === countBeforeRefusal);
// And a pass of one that is running stops before it asks: the request would be refused, or
// answered by a source this instance believes cannot serve it.
const askedAnyway = C.link.hold(one => one.op === "peer.feed" && one.subscription === capable.id, "ask");
await sam.req({ op: "replica.set", id: capable.id, run: true });
const stoppedUnasked = await until(async () => {
	const one = await replicaOf(capable.id);
	return one?.state === "stopped" ? one : null;
}, 10000);
check("a pass to a source held as serving no feed stops without asking it, and says why", stoppedUnasked !== null && askedAnyway.taken !== true && /`replication`/.test(stoppedUnasked.stopped_reason ?? ""), {
	state: (await replicaOf(capable.id))?.state,
	reason: stoppedUnasked?.stopped_reason,
	asked: askedAnyway.taken === true,
});
check("and says what to do once it does", /resume this subscription/.test(stoppedUnasked?.stopped_reason ?? ""), stoppedUnasked?.stopped_reason);
askedAnyway.open();
// The source updated: what it speaks is known again and names the feed, and nothing stands in
// the way of the subscription going on.
await db`update peers set speaks = ${JSON.stringify(said)}::jsonb where id = ${C.id}`;
const resumedAfterUpdate = await refused(sam.req({ op: "replica.set", id: capable.id, stopped: false }));
check("once the source does serve a feed again, the subscription resumes", resumedAfterUpdate === null && (await replicaOf(capable.id))?.state !== "stopped", resumedAfterUpdate?.message);
// The resume starts a pass of its own; it ends first, so the one checked below is the next.
const unknownBefore = await until(async () => {
	const one = await replicaOf(capable.id);
	return one !== undefined && one.runs > (stoppedUnasked?.runs ?? 0) && one.state !== "running" ? one : null;
}, 10000);
check("and its first pass after the update ends", unknownBefore !== null, await replicaOf(capable.id));
// What it speaks not known at all is not the same as known to lack the feed: the exchange that
// tells it has not happened yet (or said nothing readable), so the pass fails and is tried again,
// and the subscription is not stopped on a guess.
await db`update peers set speaks = null where id = ${C.id}`;
const askedUnknown = C.link.hold(one => one.op === "peer.feed" && one.subscription === capable.id, "ask");
await sam.req({ op: "replica.set", id: capable.id, run: true });
const failedUnknown = await until(async () => {
	const one = await replicaOf(capable.id);
	return one !== undefined && one.runs > (unknownBefore?.runs ?? 0) && one.state !== "running" ? one : null;
}, 10000);
check("a pass to a source whose capabilities are not known yet fails and is retried, and does not stop it", failedUnknown?.state === "failed" && /not known here yet/.test(failedUnknown?.last_error ?? "") && askedUnknown.taken !== true, {
	state: failedUnknown?.state,
	error: failedUnknown?.last_error,
	reason: failedUnknown?.stopped_reason,
	asked: askedUnknown.taken === true,
});
askedUnknown.open();
await db`update peers set speaks = ${JSON.stringify(said)}::jsonb where id = ${C.id}`;
await sam.req({ op: "replica.remove", id: capable.id });

/**
 * Takes a lock on a connection of this check's own with `lock`, and keeps it until let go. `held`
 * settles once the lock is had — true — or the statement failed — false, with `error` saying why.
 * `pid` is the backend that holds it, which is how a waiter is known to be waiting on this and not
 * on something else. `release` lets it go and answers when the transaction has ended.
 *
 * Postgres bounds both waits, so that neither depends on the check getting that far. Taking the
 * lock gives up after `lockTimeout`, 3 s by default: the same as the waits in these sections, for
 * a lock nothing else should hold for longer than a pass's write. A caller that queues through
 * several of those waits passes its own. A transaction left idle while holding ends after 30 s,
 * the ceiling of a section (`SECTION_MS`): a section that ran that long has failed already, and
 * the lock is let go then at the latest, before the next section can be held up by it.
 */
function hold(lock, { lockTimeout = "3s" } = {}) {
	let letGo;
	const released = new Promise(resolve => {
		letGo = resolve;
	});
	let taken;
	const held = new Promise(resolve => {
		taken = resolve;
	});
	const holder = {
		held,
		pid: undefined,
		error: undefined,
		release: () => {
			letGo();
			return ended;
		},
	};
	const ended = db
		.begin(async tx => {
			await tx.unsafe(`set local lock_timeout = '${lockTimeout}'`);
			await tx.unsafe("set local idle_in_transaction_session_timeout = '30s'");
			[{ pid: holder.pid }] = await tx`select pg_backend_pid() as pid`;
			await lock(tx);
			taken(true);
			await released;
		})
		.catch(err => {
			holder.error = err.message;
			taken(false);
		});
	return holder;
}
const takeEntryLock = tx => tx`select pg_advisory_xact_lock(75750002)`;
/**
 * The backends of bravo's database waiting for ENTRY_LOCK behind `holderPid`. Narrowed to this
 * database and to the lock's whole key, because the cluster is shared: alpha's and charlie's
 * daemons, and other runs, take the same key in theirs.
 */
const entryLockWaitersBehind = holderPid => db`
	select l.pid, left(a.query, 200) as query, pg_blocking_pids(l.pid) as blocked_by
	from pg_locks l join pg_stat_activity a on a.pid = l.pid
	where l.database = (select oid from pg_database where datname = current_database())
		and l.locktype = 'advisory' and l.classid = 0 and l.objid = 75750002 and l.objsubid = 1 and not l.granted
		and pg_blocking_pids(l.pid) @> array[${holderPid}]::int[]`;
/** The backends of bravo's database waiting on any lock behind `holderPid`. */
const waitersBehind = holderPid => db`
	select l.pid, l.locktype, left(a.query, 200) as query, pg_blocking_pids(l.pid) as blocked_by
	from pg_locks l join pg_stat_activity a on a.pid = l.pid
	where a.datname = current_database() and not l.granted and pg_blocking_pids(l.pid) @> array[${holderPid}]::int[]`;
/**
 * One look at what waits behind `holderPid` in bravo's database: each waiter, whether it waits on
 * the holder itself (`on_holder`), and whether it waits on the holder or on a waiter that does
 * (`queued`). One statement, so that a second waiter is seen together with the first it waits
 * behind, and not each at a different moment.
 */
const queueBehind = holderPid => db`
	with waiting as (
		select l.pid, left(a.query, 200) as query, pg_blocking_pids(l.pid) as blocked_by
		from pg_locks l join pg_stat_activity a on a.pid = l.pid
		where a.datname = current_database() and not l.granted
	), ahead as (
		select array_agg(pid) || ${holderPid}::int as pids from waiting where blocked_by @> array[${holderPid}]::int[]
	)
	select w.pid, w.query, w.blocked_by::text as blocked_by, w.blocked_by @> array[${holderPid}]::int[] as on_holder, w.blocked_by && ahead.pids as queued
	from waiting w cross join ahead`;
/** The write a replay and a change of scopes both start a subscription again with, with or without its new generation. */
const CURSOR_RESET = /update replicas set cursor = 0\b/;
/** A pass claiming its subscription. */
const CLAIM = /update replicas set state = 'running'/;
/** Stops whichever of these subscriptions is not stopped, so that the next section starts with none running. */
async function stopEach(...subscriptions) {
	for (const one of subscriptions) {
		if (one !== undefined && (await replicaOf(one.id))?.state !== "stopped") await sam.req({ op: "replica.set", id: one.id, stopped: true });
	}
}
/** How many revisions of the copy were ever retired: a put-away leaves one, whatever comes after it. */
const retiredRevisions = async id => (await db`select count(*)::int as n from entry_revisions where entry_id = ${id}::uuid and retired`)[0].n;

// Everything from here to "the source dropping the link" asks charlie for something: it has to
// run while charlie is still linked, which it is not after "resuming without a link".
// ───────────────────────────────────────────────────────────────────────────────────────────
section("after a restart, before the endpoint attaches");
// A daemon that went down in the middle of a pass leaves it claimed as running, and until the
// endpoint attaches no pass runs to say otherwise: what it waits for has to be said instead.
await ops.req({ op: "type.define", name: "note.wake", description: "what a restart waits to bring", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const woken = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.wake"], every_seconds: 86400 });
await until(async () => {
	const one = await replicaOf(woken.id);
	return one?.runs >= 1 && one.state !== "running" ? one : null;
}, 10000);
await db`update replicas set state = 'running' where id = ${woken.id}::uuid`;
// Its nudges are answered here and go no further, so that only the attach can start its pass.
const bravoInbound = B.link.inbound.bind(B.link);
B.link.inbound = async (from, alpn, req) => (req.op === "peer.nudge" && req.subscription === woken.id ? { ok: true, result: {} } : bravoInbound(from, alpn, req));
await restart(B);
await sam.hello({ kind: "user", name: "sam" });
await web.hello({ kind: "agent", project: "webapp" }, { owner: "sam" });
const wakeEntry = await ops.req({ op: "entry.put", type: "note.wake", topic: "ops.wake", title: "Written while bravo was restarting", scope: ["ops/*"], data: { text: "Brought once the endpoint attached." } });
const asleep = await until(async () => {
	const one = await replicaOf(woken.id);
	return /link endpoint/.test(one?.waiting ?? "") ? one : null;
}, 10000);
check("after a restart, a pass the daemon went down in no longer reads as running", (await replicaOf(woken.id))?.state !== "running", (await replicaOf(woken.id))?.state);
check("and the subscription says it waits for the link endpoint", asleep !== null, (await replicaOf(woken.id))?.waiting);
await B.link.attach();
const woke = await copy(wakeEntry.id, 75);
check("once the endpoint attaches, every subscription starts without being asked", woke !== null, await replicaOf(woken.id));
B.link.inbound = bravoInbound;
await sam.req({ op: "replica.remove", id: woken.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy and what makes it one are written in one step");
// A crash between the revision and the origin row cannot be forced in-process, but its effect
// can: the origin row is kept from being written by a lock of this check's own, and the daemon's
// connection that waits on it is ended, which is the daemon going away at exactly that point.
// Written in two statements, the revision is committed by then and the entry looks like this
// instance's own; written in one transaction, nothing of it is left.
await ops.req({ op: "type.define", name: "note.whole", description: "what is written whole or not at all", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const whole = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.whole"], every_seconds: 86400 });
await until(async () => {
	const one = await replicaOf(whole.id);
	return one?.runs >= 1 && one.state !== "running" ? one : null;
}, 10000);
const halfWritten = await ops.req({ op: "entry.put", type: "note.whole", topic: "ops.whole", title: "Written with its origin or not at all", scope: ["ops/*"], data: { text: "Whole." } });
let originParking;
try {
	wholeSection: {
		originParking = hold(tx => tx`lock table entry_origins in share mode`);
		const taken = await originParking.held;
		check("(setup) a connection of this check's own keeps the origin rows from being written", taken === true, originParking.error);
		if (taken !== true) break wholeSection;
		await sam.req({ op: "replica.set", id: whole.id, run: true });
		const writers = await until(async () => {
			const rows = (await waitersBehind(originParking.pid)).filter(one => /insert into entry_origins/.test(one.query));
			return rows.length > 0 ? rows : null;
		}, 3000);
		check("(setup) the write of the copy waits on it", writers !== null, { waiters: await waitersBehind(originParking.pid) });
		if (writers === null) break wholeSection;
		for (const one of writers) await db`select pg_terminate_backend(${one.pid})`;
	}
} finally {
	await originParking?.release();
}
const [leftBehind] = await db`select o.entry_id is not null as origin from entries en left join entry_origins o on o.entry_id = en.id where en.id = ${halfWritten.id}::uuid`;
check("a copy cut off before its origin is written leaves nothing that looks like this instance's own", leftBehind === undefined || leftBehind.origin === true, { entry: halfWritten.id, leftBehind });
await sam.req({ op: "replica.set", id: whole.id, run: true });
const wholeAfter = await copy(halfWritten.id, 75);
check("and the next pass brings it as a copy", wholeAfter?.imported?.instance === C.id, wholeAfter?.imported ?? (await replicaOf(whole.id)));
await sam.req({ op: "replica.remove", id: whole.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a source's page is weighed, not trusted");
// What an honest source never sends, put into a page on its way here: each item is refused and
// listed on its own, and the pass goes on to the real entry among them. `note` is among the types
// asked for, so that a note is refused for being one and not for its type.
await ops.req({ op: "type.define", name: "note.forge", description: "what forged items are made from", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const wary = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.forge", "note"], every_seconds: 86400 });
await until(async () => {
	const one = await replicaOf(wary.id);
	return one?.runs >= 1 && one.state !== "running" ? one : null;
}, 15000);
// Bravo's own entry, of the same type with the same schema here, so that only the collision of
// ids stands between a forged item carrying its id and a revision of it.
await sam.req({ op: "type.define", name: "note.forge", description: "bravo's own forged-item type", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const bravosOwn = await sam.req({ op: "entry.put", type: "note.forge", topic: "webapp.own", title: "Bravo's own entry", scope: ["*"], data: { text: "Written here." } });
const carrier = await ops.req({ op: "entry.put", type: "note.forge", topic: "ops.forge", title: "The real entry among the forged ones", scope: ["ops/*"], data: { text: "Real." } });
const forgedIds = { note: crypto.randomUUID(), outside: crypto.randomUUID(), shapeless: crypto.randomUUID(), within: crypto.randomUUID(), beyond: crypto.randomUUID() };
const unforgePage = C.link.forge(
	req => req.op === "peer.feed" && req.subscription === wary.id,
	(result, req) => {
		const real = result.entries.find(one => one.id === carrier.id);
		if (real === undefined) return result;
		const like = (id, change = {}) => ({ ...real, id, title: `Forged ${id.slice(0, 8)}`, ...change });
		const items = [
			like("not-a-uuid"),
			like(forgedIds.shapeless, { data: "not an object" }),
			like(forgedIds.note, { type: "note" }),
			like(forgedIds.outside, { scope: ["user/cliff"] }),
			real,
			like(forgedIds.within),
			like(bravosOwn.id),
		];
		while (items.length < req.limit) items.push(like(crypto.randomUUID()));
		// One past the limit that was asked for.
		items.push(like(forgedIds.beyond));
		return { ...result, entries: items, withdrawn: [...(result.withdrawn ?? []), bravosOwn.id] };
	},
);
const runsBeforeForge = (await replicaOf(wary.id))?.runs ?? 0;
await sam.req({ op: "replica.set", id: wary.id, run: true });
const weighed = await until(async () => {
	const one = await replicaOf(wary.id);
	return one?.runs > runsBeforeForge && one.state !== "running" ? one : null;
}, 15000);
unforgePage();
const storedHere = async id => (await db`select 1 from entries where id = ${id}::uuid`).length > 0;
const reasonFor = id => weighed?.skipped?.find(one => one.entry === id)?.reason ?? "";
check("a malformed entry in a page does not fail the pass", weighed !== null && weighed.state !== "failed" && (await storedHere(carrier.id)), {
	state: weighed?.state,
	error: weighed?.last_error,
});
check("it is listed with the subscription's skips, under the id it gave", /not a uuid/.test(reasonFor("not-a-uuid")), weighed?.skipped);
check("and so is one whose shape is wrong, which is not copied either", /data/.test(reasonFor(forgedIds.shapeless)) && !(await storedHere(forgedIds.shapeless)), reasonFor(forgedIds.shapeless));
check("a note in a page is not copied", !(await storedHere(forgedIds.note)) && /note/.test(reasonFor(forgedIds.note)), reasonFor(forgedIds.note));
check("an entry outside the scopes the subscription asks for is not copied", !(await storedHere(forgedIds.outside)) && /outside the scopes/.test(reasonFor(forgedIds.outside)), reasonFor(forgedIds.outside));
check("no more of a page is applied than was asked for", (await storedHere(forgedIds.within)) && !(await storedHere(forgedIds.beyond)), {
	within: await storedHere(forgedIds.within),
	beyond: await storedHere(forgedIds.beyond),
});
const ownAfter = await sam.req({ op: "entry.get", id: bravosOwn.id });
check("a withdrawal naming an entry of this instance's own leaves it alone", ownAfter.retired !== true, ownAfter.retired);
check("an item carrying the id of an entry of this instance's own is listed and leaves the entry as it was", /this instance's own/.test(reasonFor(bravosOwn.id)) && ownAfter.title === "Bravo's own entry" && ownAfter.revision === 1, {
	reason: reasonFor(bravosOwn.id),
	title: ownAfter.title,
	revision: ownAfter.revision,
});
await sam.req({ op: "replica.remove", id: wary.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("an entry whose reference cannot be brought does not stall the cursor");
await cliff.req({
	op: "type.define",
	name: "note.ref",
	description: "a note that points at another",
	schema: { type: "object", properties: { text: { type: "string" }, about: { type: "string", "x-know-ref": "*" } }, required: ["text"] },
});
const unreachableTarget = await cliff.req({ op: "entry.put", type: "note.ref", topic: "ops.ref", title: "Only cliff reads this", scope: ["user/cliff"], data: { text: "Not granted to bravo." } });
const pointingAway = await cliff.req({ op: "entry.put", type: "note.ref", topic: "ops.ref", title: "Points at what bravo cannot have", scope: ["ops/*"], data: { text: "See the other.", about: unreachableTarget.id } });
const behindIt = await cliff.req({ op: "entry.put", type: "note.ref", topic: "ops.ref", title: "Written after it", scope: ["ops/*"], data: { text: "Behind it in the log." } });
const refs = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.ref"], every_seconds: 86400 });
const behindArrived = await copy(behindIt.id, 75);
const refState = await replicaOf(refs.id);
const refReason = refState?.skipped?.find(one => one.entry === pointingAway.id)?.reason ?? "";
check("an entry whose reference cannot be brought is skipped and listed, for that reason", refReason.includes(unreachableTarget.id), refReason || refState?.skipped);
check("and the entry after it arrives, so the cursor moved on rather than stalling", behindArrived !== null && refState?.state !== "failed", { state: refState?.state, error: refState?.last_error });
await sam.req({ op: "replica.remove", id: refs.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy two running subscriptions hold, withdrawn by one of them");
await ops.req({ op: "type.define", name: "note.overlap", description: "what two running subscriptions cover", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const keeps = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.overlap"], every_seconds: 86400 });
const gives = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.overlap"], every_seconds: 86400 });
const overlap = await ops.req({ op: "entry.put", type: "note.overlap", topic: "ops.overlap", title: "Covered by two subscriptions", scope: ["ops/*"], data: { text: "Both hold it." } });
await sam.req({ op: "replica.set", id: keeps.id, run: true });
await sam.req({ op: "replica.set", id: gives.id, run: true });
const bothHoldIt = await until(async () => {
	const both = [await replicaOf(keeps.id), await replicaOf(gives.id)];
	return both.every(one => one?.entries === 1 && one.state !== "running") ? both : null;
}, 15000);
check("(setup) both subscriptions hold the copy", bothHoldIt !== null, [await replicaOf(keeps.id), await replicaOf(gives.id)].map(one => `${one?.state}:${one?.entries}`));
// The source's selectors are kept on a copy that takes this instance's scope, and kept current.
const sourceScopeOf = async id => (await db`select source_scope from entry_origins where entry_id = ${id}::uuid`)[0]?.source_scope ?? null;
const sameSelectors = (one, other) => JSON.stringify([...(one ?? [])].sort()) === JSON.stringify([...other].sort());
check("a copy scoped here keeps the selectors it has at the source", sameSelectors(await sourceScopeOf(overlap.id), ["ops/*"]), await sourceScopeOf(overlap.id));
await cliff.req({ op: "entry.scope", id: overlap.id, scope: ["ops/*", "user/cliff"] });
await sam.req({ op: "replica.set", id: keeps.id, run: true });
const followedSelectors = await until(async () => {
	const now = await sourceScopeOf(overlap.id);
	return sameSelectors(now, ["ops/*", "user/cliff"]) ? now : null;
}, 10000);
const overlapScope = (await sam.req({ op: "entry.get", id: overlap.id })).scope;
check("and the new ones when they change there, while its scope here stays its own", followedSelectors !== null && sameSelectors(overlapScope, ["webapp/*"]), {
	source_scope: await sourceScopeOf(overlap.id),
	scope: overlapScope,
});
const withdrawnBy = async (subscription, then) => {
	const unforge = C.link.forge(
		req => req.op === "peer.feed" && req.subscription === subscription.id,
		// Withdrawn, and so not served either: what a source does with an entry that left the slice.
		result => ({ ...result, entries: result.entries.filter(one => one.id !== overlap.id), withdrawn: [...(result.withdrawn ?? []), overlap.id] }),
	);
	const runs = (await replicaOf(subscription.id))?.runs ?? 0;
	await sam.req({ op: "replica.set", id: subscription.id, run: true });
	await until(async () => {
		const one = await replicaOf(subscription.id);
		return one?.runs > runs && one.state !== "running" ? one : null;
	}, 10000);
	unforge();
	return then();
};
const afterOne = await withdrawnBy(gives, () => sam.req({ op: "entry.get", id: overlap.id }));
check("a copy one subscription's source withdraws stays live while another running subscription holds it", afterOne.retired !== true, { retired: afterOne.retired });
check("and the subscription it was withdrawn from no longer holds it", (await replicaOf(gives.id))?.entries === 0 && (await replicaOf(keeps.id))?.entries === 1, {
	gives: (await replicaOf(gives.id))?.entries,
	keeps: (await replicaOf(keeps.id))?.entries,
});
const afterBoth = await withdrawnBy(keeps, () => sam.req({ op: "entry.get", id: overlap.id }));
check("withdrawn by the last running subscription that holds it, it is retired", afterBoth.retired === true, { retired: afterBoth.retired });
await sam.req({ op: "replica.remove", id: keeps.id });
await sam.req({ op: "replica.remove", id: gives.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy held by a subscription that follows the source and one that keeps its own scope");
// A copy has one origin row, and two holders that disagree on whether they apply the source's
// scope. The one that keeps its own pulling a restriction first must not make the copy's
// unchanged scope read, to the one that follows the source pulling it after, as a person's
// re-scoping: the copy would stay readable here by agents the source has shut out.
//
// The `local` holder is made `local` directly, as "what a daemon that went down leaves for its
// startup" below sets up its `local` subscription of one's own instance, and says why: the API
// makes `local` on a peer that is `mine` only by certifying a peer subscribed to as another
// party's. Which holder writes when is ordered at the source's gate, never by timing.
await api.req({ op: "type.define", name: "note.mixed", description: "what two holders with different scope rules copy", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const follows = await sam.req({ op: "replica.create", peer: A.id, types: ["note.mixed"], every_seconds: 86400 });
const keepsOwn = await sam.req({ op: "replica.create", peer: A.id, scopes: ["webapp/*", "api/*"], types: ["note.mixed"], every_seconds: 86400 });
const holdersHere = async id => (await db`select replica::text as replica from replica_holdings where entry_id = ${id}::uuid`).map(one => one.replica).sort();
const bothIdle = () =>
	until(async () => {
		const both = [await replicaOf(follows.id), await replicaOf(keepsOwn.id)];
		return both.every(one => one?.runs >= 1 && one.state !== "running") ? both : null;
	}, 10000);
const mixedGates = [];
try {
	check("(setup) both first passes ended, with nothing to copy", (await bothIdle()) !== null, [await replicaOf(follows.id), await replicaOf(keepsOwn.id)]);
	await db`update replicas set scope_from = 'local', local_scope = ${db.array([sam.me.handle], "TEXT")}::text[] where id = ${keepsOwn.id}::uuid`;
	// The one that keeps its own scope is held until the one that follows has made the copy, so that
	// the copy's scope is the source's and not `local_scope`.
	const keepsOwnLater = A.link.hold(one => one.op === "peer.feed" && one.subscription === keepsOwn.id, "ask");
	mixedGates.push(keepsOwnLater);
	const mixed = await api.req({ op: "entry.put", type: "note.mixed", topic: "api.mixed", title: "The webapp reads the session table", scope: ["webapp/*"], data: { text: "Readable by the webapp at first." } });
	await sam.req({ op: "replica.set", id: follows.id, run: true });
	const first = await copy(mixed.id, 50);
	const webFirst = await web.req({ op: "entry.get", id: mixed.id }).catch(err => err);
	check("(setup) the holder that follows the source made the copy, under the source's scope, which the webapp reads", sameSelectors(first?.scope, ["webapp/*"]) && !(webFirst instanceof Error) && webFirst.restricted !== true, { scope: first?.scope, web: webFirst?.message ?? webFirst?.scope });
	await sam.req({ op: "replica.set", id: keepsOwn.id, run: true });
	await Promise.race([keepsOwnLater.reached, sleep(10000)]);
	check("(setup) the holder that keeps its own scope was held at the source's gate meanwhile", keepsOwnLater.taken === true);
	keepsOwnLater.open();
	const bothHold = await until(async () => {
		const holders = await holdersHere(mixed.id);
		return sameSelectors(holders, [follows.id, keepsOwn.id]) && (await bothIdle()) !== null ? holders : null;
	}, 10000);
	check("(setup) both hold the copy, and neither is running", bothHold !== null, await holdersHere(mixed.id));

	// The source narrows it to a scope that does not admit the webapp, and writes a revision. The
	// one that follows is held at the gate; the one that keeps its own pulls it to the end first.
	const followsLater = A.link.hold(one => one.op === "peer.feed" && one.subscription === follows.id, "ask");
	mixedGates.push(followsLater);
	await dana.req({ op: "entry.scope", id: mixed.id, scope: ["api/*"] });
	await api.req({ op: "entry.put", update: true, id: mixed.id, type: "note.mixed", topic: "api.mixed", title: "The webapp reads the session table", data: { text: "Only the api may read it now." }, change: "narrowed to api" });
	const atSource = (await dana.req({ op: "entry.get", id: mixed.id })).revision;
	const originOf = async id => (await db`select to_jsonb(o) - 'entry_id' as origin from entry_origins o where entry_id = ${id}::uuid`)[0]?.origin ?? null;
	await sam.req({ op: "replica.set", id: keepsOwn.id, run: true });
	const localPulled = await until(async () => {
		const origin = await originOf(mixed.id);
		return origin?.revision >= atSource && (await replicaOf(keepsOwn.id))?.state !== "running" ? origin : null;
	}, 10000);
	const scopeMeanwhile = (await sam.req({ op: "entry.get", id: mixed.id })).scope;
	check("(setup) the holder that keeps its own scope pulled the restriction first, and left the copy's scope as it was", localPulled !== null && sameSelectors(scopeMeanwhile, ["webapp/*"]), {
		scope: scopeMeanwhile,
		origin: await originOf(mixed.id),
	});
	const followsRuns = (await replicaOf(follows.id))?.runs ?? 0;
	await sam.req({ op: "replica.set", id: follows.id, run: true });
	await Promise.race([followsLater.reached, sleep(10000)]);
	check("(setup) the holder that follows the source was held at the source's gate until then", followsLater.taken === true);
	followsLater.open();
	const followsPulled = await until(async () => {
		const one = await replicaOf(follows.id);
		return one?.runs > followsRuns && one.state !== "running" ? one : null;
	}, 10000);
	check("(setup) then it pulled the restriction", followsPulled !== null, await replicaOf(follows.id));
	const narrowedCopy = await sam.req({ op: "entry.get", id: mixed.id });
	check("a restriction at the source reaches a copy whose other holder keeps its own scope and pulled it first", sameSelectors(narrowedCopy.scope, ["api/*"]), {
		scope: narrowedCopy.scope,
		origin: await originOf(mixed.id),
	});
	const webAfter = await web.req({ op: "entry.get", id: mixed.id }).catch(err => err);
	check("and the webapp, which the source no longer admits, cannot read the copy", webAfter instanceof Error || webAfter.restricted === true, webAfter?.message ?? webAfter?.scope);
	check("and both subscriptions still hold it", sameSelectors(await holdersHere(mixed.id), [follows.id, keepsOwn.id]), await holdersHere(mixed.id));
} finally {
	for (const gate of mixedGates) gate.open();
}
await bothIdle();
await sam.req({ op: "replica.remove", id: follows.id });
await sam.req({ op: "replica.remove", id: keepsOwn.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a copy imported by hand, adopted first by a holder that keeps its own scope");
// `entry.import` records no scope of the source's at all, neither as provenance nor as the baseline
// a holder that follows the source weighs the copy against. A holder that keeps its own scope
// adopting it first brings the provenance and, had it left the baseline empty, a holder that
// follows the source adopting it after a restriction there would take the restricted scope as the
// baseline: the copy, still at the earlier and wider one, would read to it as re-scoped by a person
// here, and stay readable by agents the source has shut out.
//
// As in the section above: the `local` holder is made `local` directly, and which holder writes
// when is ordered at the source's gate, never by timing. Its `local_scope` is sam's own, which
// admits no agent, and the source's later scope is the api's; neither reaches the webapp, so the
// webapp reading the copy at the end is the copy having kept the import's scope.
await api.req({ op: "type.define", name: "note.byhand", description: "what is imported by hand and then held by two subscriptions", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const handSource = await sam.req({ op: "replica.create", peer: A.id, types: ["note.byhand"], every_seconds: 86400 });
const handLocal = await sam.req({ op: "replica.create", peer: A.id, scopes: ["webapp/*", "api/*"], types: ["note.byhand"], every_seconds: 86400 });
const handIdle = () =>
	until(async () => {
		const both = [await replicaOf(handSource.id), await replicaOf(handLocal.id)];
		return both.every(one => one?.runs >= 1 && one.state !== "running") ? both : null;
	}, 10000);
const handOrigin = async id => (await db`select source_scope, followed_scope, revision from entry_origins where entry_id = ${id}::uuid`)[0] ?? null;
const handGates = [];
try {
	// Each premise is checked before what rests on it, and a false one ends the section there.
	byHand: {
		const firstPasses = await handIdle();
		check("(setup) both first passes ended, with nothing to copy", firstPasses !== null, [await replicaOf(handSource.id), await replicaOf(handLocal.id)]);
		if (firstPasses === null) break byHand;
		await db`update replicas set scope_from = 'local', local_scope = ${db.array([sam.me.handle], "TEXT")}::text[] where id = ${handLocal.id}::uuid`;
		// Both are held at the source's gate before the entry exists, so that neither copies it before
		// the import: the source's nudge about it asks each for a pass.
		const sourceLater = A.link.hold(one => one.op === "peer.feed" && one.subscription === handSource.id, "ask");
		const localLater = A.link.hold(one => one.op === "peer.feed" && one.subscription === handLocal.id, "ask");
		handGates.push(sourceLater, localLater);
		const imported = await api.req({ op: "entry.put", type: "note.byhand", topic: "api.byhand", title: "The webapp reads the audit table", scope: ["webapp/*"], data: { text: "Readable by the webapp at first." } });
		await sam.req({ op: "entry.import", id: imported.id, instance: A.id, scope: ["webapp/*"] });
		const asImported = await handOrigin(imported.id);
		const importedCopy = await sam.req({ op: "entry.get", id: imported.id });
		const webAtImport = await web.req({ op: "entry.get", id: imported.id }).catch(err => err);
		const importedBare =
			asImported !== null &&
			asImported.source_scope === null &&
			asImported.followed_scope === null &&
			sameSelectors(importedCopy.scope, ["webapp/*"]) &&
			!(webAtImport instanceof Error) &&
			webAtImport.restricted !== true;
		check("(setup) the import made the copy under the webapp's scope, which the webapp reads, recording no scope of the source's", importedBare, {
			origin: asImported,
			scope: importedCopy.scope,
			web: webAtImport?.message ?? webAtImport?.scope,
		});
		if (!importedBare) break byHand;

		// The holder that keeps its own scope adopts the copy while the source still has it at the
		// webapp's scope.
		const localRuns = (await replicaOf(handLocal.id))?.runs ?? 0;
		await sam.req({ op: "replica.set", id: handLocal.id, run: true });
		await Promise.race([localLater.reached, sleep(10000)]);
		check("(setup) the holder that keeps its own scope was held at the source's gate until the import", localLater.taken === true);
		if (localLater.taken !== true) break byHand;
		localLater.open();
		const localAdopted = await until(async () => {
			const origin = await handOrigin(imported.id);
			const one = await replicaOf(handLocal.id);
			return origin?.source_scope !== null && origin?.source_scope !== undefined && one?.runs > localRuns && one.state !== "running" ? origin : null;
		}, 10000);
		const scopeAdopted = (await sam.req({ op: "entry.get", id: imported.id })).scope;
		const localPulledFirst = localAdopted !== null && sameSelectors(localAdopted.source_scope, ["webapp/*"]) && sameSelectors(scopeAdopted, ["webapp/*"]);
		check("(setup) it adopted the copy, recording the source's scope, and left the copy's scope as it was", localPulledFirst, { origin: await handOrigin(imported.id), scope: scopeAdopted });
		if (!localPulledFirst) break byHand;

		// The source narrows it to a scope that does not admit the webapp, and writes a revision; only
		// then is the holder that follows the source let through.
		await dana.req({ op: "entry.scope", id: imported.id, scope: ["api/*"] });
		await api.req({ op: "entry.put", update: true, id: imported.id, type: "note.byhand", topic: "api.byhand", title: "The webapp reads the audit table", data: { text: "Only the api may read it now." }, change: "narrowed to api" });
		const sourceRuns = (await replicaOf(handSource.id))?.runs ?? 0;
		await sam.req({ op: "replica.set", id: handSource.id, run: true });
		await Promise.race([sourceLater.reached, sleep(10000)]);
		check("(setup) the holder that follows the source was held at the source's gate until then", sourceLater.taken === true);
		if (sourceLater.taken !== true) break byHand;
		sourceLater.open();
		const sourcePulled = await until(async () => {
			const one = await replicaOf(handSource.id);
			return one?.runs > sourceRuns && one.state !== "running" ? one : null;
		}, 10000);
		check("(setup) then it pulled the restriction", sourcePulled !== null, await replicaOf(handSource.id));
		if (sourcePulled === null) break byHand;
		const narrowedByHand = await sam.req({ op: "entry.get", id: imported.id });
		check("a restriction at the source reaches a copy imported by hand whose first holder keeps its own scope", sameSelectors(narrowedByHand.scope, ["api/*"]), {
			scope: narrowedByHand.scope,
			origin: await handOrigin(imported.id),
		});
		const webAfterHand = await web.req({ op: "entry.get", id: imported.id }).catch(err => err);
		check("and the webapp, which the source no longer admits, cannot read the copy imported by hand", webAfterHand instanceof Error || webAfterHand.restricted === true, webAfterHand?.message ?? webAfterHand?.scope);
	}
} finally {
	for (const gate of handGates) gate.open();
}
await handIdle();
await sam.req({ op: "replica.remove", id: handSource.id });
await sam.req({ op: "replica.remove", id: handLocal.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("replaying a subscription");
// A page that left an entry out, as a source put right afterwards would have: the cursor moved
// past it all the same, so no pass after it brings it, and a replay does. On a subscription that
// names no scopes, which `replica.set { scopes }` cannot start again.
await api.req({ op: "type.define", name: "note.replay", description: "what a replay brings again", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const passedOver = await api.req({ op: "entry.put", type: "note.replay", topic: "api.replay", title: "Left out of the page the first time", scope: ["*"], data: { text: "Brought by the replay." } });
const unforgeReplay = A.link.forge(
	req => req.op === "peer.feed",
	result => ({ ...result, entries: result.entries.filter(one => one.id !== passedOver.id) }),
);
const replayed = await sam.req({ op: "replica.create", peer: A.id, types: ["note.replay"], every_seconds: 86400 });
const walkedPast = await until(
	async () => {
		const one = await replicaOf(replayed.id);
		if (one?.cursor >= passedOver.seq && one.state !== "running") return one;
		if (one?.state !== "running") await sam.req({ op: "replica.set", id: replayed.id, run: true });
		return null;
	},
	20000,
	500,
);
unforgeReplay();
check("(setup) the subscription walked past the entry the page left out", walkedPast !== null, await replicaOf(replayed.id));
check("(setup) and does not hold it", (await sam.req({ op: "entry.get", id: passedOver.id }).catch(() => null)) === null);
await sam.req({ op: "replica.replay", id: replayed.id });
const replayedBack = await until(
	async () => {
		const got = await sam.req({ op: "entry.get", id: passedOver.id }).catch(() => null);
		if (got !== null && got.restricted !== true) return got;
		if ((await replicaOf(replayed.id))?.state !== "running") await sam.req({ op: "replica.set", id: replayed.id, run: true });
		return null;
	},
	20000,
	500,
);
check("a replay brings what the cursor had moved past, on a subscription that names no scopes", replayedBack !== null, await replicaOf(replayed.id));
await sam.req({ op: "replica.remove", id: replayed.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a replay that lands between a pass reading its subscription and claiming it");
// A pass reads its subscription, claims its generation, then walks from the cursor it read. A
// replay committed between the read and the claim resets the cursor and raises the generation; a
// claim of whatever generation is current by then walks the old cursor under the new one, writes
// it back over the reset, and the pass the replay asked for finds it there.
//
// Ordered by a lock on the subscription's row, never by timing. Held here, it lets plain reads by,
// and makes writers wait in turn: the first to wait for a locked row keeps its place ahead of
// those that come after it. The replay's update waits first, and only then is a pass asked for: it
// reads the old cursor, which the replay has not committed over, and its claim waits behind the
// replay's update. Let go, the replay commits, and the claim runs after it. The pass is asked for
// by the source's nudge, as the source would send it, because a run asked for writes that row too.
const between = await sam.req({ op: "replica.create", peer: A.id, types: ["note.replay"], every_seconds: 86400 });
const walkedOnce = await until(async () => {
	const one = await replicaOf(between.id);
	return one?.cursor > 0 && one.runs >= 1 && one.state !== "running" ? one : null;
}, 10000);
check("(setup) the subscription has walked: its cursor is past the beginning", walkedOnce !== null, await replicaOf(between.id));
const firstAsk = A.link.hold(one => one.op === "peer.feed" && one.subscription === between.id, "ask");
const rowHeld = hold(tx => tx`select 1 from replicas where id = ${between.id}::uuid for update`);
let replaying;
try {
	// Each premise is checked before what rests on it, and a false one ends the section there.
	replayRace: {
		const rowTaken = (await rowHeld.held) === true;
		check("(setup) the subscription's row is held", rowTaken, rowHeld.error);
		if (!rowTaken) break replayRace;
		replaying = sam.req({ op: "replica.replay", id: between.id }).catch(err => err);
		let queue = [];
		const replayAlone = await until(async () => {
			queue = await queueBehind(rowHeld.pid);
			const onHolder = queue.filter(one => one.on_holder);
			return onHolder.length === 1 && CURSOR_RESET.test(onHolder[0].query) ? onHolder[0] : null;
		}, 10000);
		check("(setup) the replay's update, alone, waits on the row", replayAlone !== null, { holderPid: rowHeld.pid, queue });
		if (replayAlone === null) break replayRace;
		await B.link.inbound(A.id, "link", { ...toldDuring.req, subscription: between.id });
		const claimQueued = await until(async () => {
			queue = await queueBehind(rowHeld.pid);
			const replay = queue.find(one => one.on_holder && CURSOR_RESET.test(one.query));
			return replay !== undefined ? (queue.find(one => one.pid !== replay.pid && one.queued && CLAIM.test(one.query)) ?? null) : null;
		}, 10000);
		check("(setup) a pass read the subscription, and its claim waits behind the replay, which still waits", claimQueued !== null, { holderPid: rowHeld.pid, queue });
		if (claimQueued === null) break replayRace;
		await rowHeld.release();
		const answered = await replaying;
		check("(setup) the replay was answered", !(answered instanceof Error), answered?.message);
		await Promise.race([firstAsk.reached, sleep(10000)]);
		check("the first feed asked after a replay that landed before the pass claimed starts from the beginning", firstAsk.taken === true && firstAsk.req?.since === 0, {
			taken: firstAsk.taken,
			since: firstAsk.req?.since,
		});
	}
} finally {
	await rowHeld.release();
	await replaying;
	firstAsk.open();
}
await until(async () => (await replicaOf(between.id))?.state !== "running", 10000);
await sam.req({ op: "replica.remove", id: between.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a change of scopes that lands between a pass reading its subscription and claiming it");
// As the replay above: a change of scopes resets the cursor and raises the generation, and a pass
// that read the row before the reset must not claim it after, or it walks the old cursor under the
// new scopes and what the change was for is never asked for. The reset's own new generation is what
// refuses that claim; without it the claim finds the generation it read and goes on.
//
// Ordered by locks, never by timing, but not by holding the row: `replica.set` writes the row once
// for the scopes and only then resets the cursor, so a held row would queue the first write, and the
// claim behind it would run before the reset is even sent. A trigger of this section's own parks
// the reset itself, inside its update, on an advisory lock this check holds: the update has taken
// the row by then (Postgres locks the row before a row trigger fires), so a pass's claim queues
// behind it. Let go, the reset commits, and the claim runs after it. The trigger fires only for
// this subscription's cursor going back to 0, which a pass never writes, and keys its lock on the
// two-key form that knowd's own advisory locks never take.
const changedScopes = await sam.req({ op: "replica.create", peer: A.id, types: ["note.replay"], every_seconds: 86400 });
const rescopedOnce = await until(async () => {
	const one = await replicaOf(changedScopes.id);
	return one?.cursor > 0 && one.runs >= 1 && one.state !== "running" ? one : null;
}, 10000);
check("(setup) the subscription has walked: its cursor is past the beginning", rescopedOnce !== null, await replicaOf(changedScopes.id));
await db.unsafe(`
	create function reset_waits_here() returns trigger language plpgsql as $$
	begin
		perform pg_advisory_xact_lock(hashtext('reset_waits_here'), hashtext(old.id::text));
		return new;
	end $$`);
await db.unsafe(
	`create trigger reset_waits_here before update on replicas for each row when (old.id = '${changedScopes.id}'::uuid and new.cursor = 0 and old.cursor <> 0) execute function reset_waits_here()`,
);
const rescopedAsk = A.link.hold(one => one.op === "peer.feed" && one.subscription === changedScopes.id, "ask");
const resetParked = hold(tx => tx`select pg_advisory_xact_lock(hashtext('reset_waits_here'), hashtext(${changedScopes.id}))`);
let resetting;
try {
	// Each premise is checked before what rests on it, and a false one ends the section there.
	resetRace: {
		const lockTaken = (await resetParked.held) === true;
		check("(setup) this check holds the lock the reset is parked on", lockTaken, resetParked.error);
		if (!lockTaken) break resetRace;
		resetting = sam.req({ op: "replica.set", id: changedScopes.id, scopes: ["*"] }).catch(err => err);
		let queue = [];
		const resetAlone = await until(async () => {
			queue = await queueBehind(resetParked.pid);
			const onHolder = queue.filter(one => one.on_holder);
			return onHolder.length === 1 && CURSOR_RESET.test(onHolder[0].query) ? onHolder[0] : null;
		}, 10000);
		check("(setup) the reset's update, alone, waits on this check's lock, holding the row", resetAlone !== null, { holderPid: resetParked.pid, queue });
		if (resetAlone === null) break resetRace;
		await B.link.inbound(A.id, "link", { ...toldDuring.req, subscription: changedScopes.id });
		const claimQueued = await until(async () => {
			queue = await queueBehind(resetParked.pid);
			const reset = queue.find(one => one.on_holder && CURSOR_RESET.test(one.query));
			return reset !== undefined ? (queue.find(one => one.pid !== reset.pid && one.queued && CLAIM.test(one.query)) ?? null) : null;
		}, 10000);
		check("(setup) a pass read the subscription, and its claim waits behind the reset, which still waits", claimQueued !== null, { holderPid: resetParked.pid, queue });
		if (claimQueued === null) break resetRace;
		await resetParked.release();
		const answered = await resetting;
		check("(setup) the change of scopes was answered", !(answered instanceof Error), answered?.message);
		await Promise.race([rescopedAsk.reached, sleep(10000)]);
		check("the first feed asked after a change of scopes that landed before the pass claimed starts from the beginning", rescopedAsk.taken === true && rescopedAsk.req?.since === 0, {
			taken: rescopedAsk.taken,
			since: rescopedAsk.req?.since,
		});
	}
} finally {
	await resetParked.release();
	await resetting;
	rescopedAsk.open();
	// Dropping a trigger waits for every transaction on the table, so only once nothing is parked.
	await db.unsafe("drop trigger if exists reset_waits_here on replicas");
	await db.unsafe("drop function if exists reset_waits_here()");
}
await until(async () => (await replicaOf(changedScopes.id))?.state !== "running", 10000);
await sam.req({ op: "replica.remove", id: changedScopes.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the source dropping the link");
// The source unlinking this instance arrives as its endpoint closing the connection because this
// instance is not its peer, which is that instance's answer about the subscription: its knowd has
// listed its peers and this one is not among them. An endpoint that is up without its knowd has
// no list to answer from and says so with another code (the section above), so there is nothing
// here to wait out: asking again changes nothing until a person over there does something.
await ops.req({ op: "type.define", name: "note.drop", description: "what a dropped subscription had copied", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const dropped = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.drop"], on_revoke: "retire" });
const hadCopied = await ops.req({ op: "entry.put", type: "note.drop", topic: "ops.drop", title: "Copied before the link was dropped", scope: ["ops/*"], data: { text: "Here while it lasted." } });
await sam.req({ op: "replica.set", id: dropped.id, run: true });
await copy(hadCopied.id);
const toldBeforeDrop = await noticesAboutStopping();
// The other side unlinks this instance: from here its endpoint closes what this one sends. Its
// knowd tells the endpoint in a push of its own, waited for here, so that the pass below is one
// the endpoint closes rather than one that went out before the list had changed.
await cliff.req({ op: "peer.remove", peer: B.id });
await until(async () => (C.link.gate.has(B.id) ? null : true), 10000);
// A pass answered before the drop ends idle, so `failed` with the count moved on is a close that
// was read as something to retry, and the wait ends on it rather than on a later pass's stop.
const runsBeforeClose = (await replicaOf(dropped.id))?.runs ?? 0;
await sam.req({ op: "replica.set", id: dropped.id, run: true });
const firstClose = await until(async () => {
	const one = await replicaOf(dropped.id);
	return one?.state === "stopped" || (one?.state === "failed" && one.runs > runsBeforeClose) ? one : null;
}, 20000);
check("a source that has dropped this instance stops the subscription on the first close", firstClose?.state === "stopped", { state: firstClose?.state, why: firstClose?.stopped_reason, error: firstClose?.last_error });
check("and says that it no longer accepts this instance", /no longer accepts this instance/.test(firstClose?.stopped_reason ?? ""), firstClose?.stopped_reason);
check("and it keeps its place", (firstClose?.cursor ?? 0) > 0, firstClose?.cursor);
const droppedCopy = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: hadCopied.id }).catch(() => null);
	return got?.retired === true ? got : null;
}, 10000);
check("and `on_revoke` deals with the copies as for any other stop", droppedCopy !== null, { retired: droppedCopy?.retired });
check("and the owner is told once", (await noticesAboutStopping()).length === toldBeforeDrop.length + 1, { before: toldBeforeDrop.length, after: (await noticesAboutStopping()).length });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("resuming without a link");
const noLink = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"] });
await sam.req({ op: "replica.set", id: noLink.id, stopped: true });
// Charlie is gone from here to the end of the suite: a section that asks it for anything goes above this one.
await sam.req({ op: "peer.remove", peer: C.id });
// Resuming would ask a source this instance cannot reach: it is refused, and says what to do.
const noSource = await refused(sam.req({ op: "replica.set", id: noLink.id, stopped: false }));
check("resuming while the peer is gone is refused, and says to link again", noSource !== null && /no longer linked/.test(noSource.message), noSource?.message);
check("and the subscription is left stopped", (await sam.req({ op: "replica.list" })).find(r => r.id === noLink.id)?.state === "stopped");

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a hidden copy follows its source while another subscription brings it back");
// A copy a `hide` stop put away goes back, when a running holder brings it back, to the scope it
// had when it was hidden. A source that narrowed the entry meanwhile has to reach that record, or
// the copy comes back wider than its source and every later pass reads the difference as a
// person's re-scoping and leaves it so. A scope a person gave the copy before the stop is theirs
// and is what comes back. Both subscriptions are `mine`, the tier whose copies follow the source,
// and the second is made after the first stopped: that is how it comes to write a copy the first
// had hidden rather than holding it already when the first stopped.
const scoped = (got, scope) => JSON.stringify(got?.scope) === JSON.stringify(scope);
await api.req({ op: "type.define", name: "note.follow", description: "what a hidden copy follows", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const inherits = await api.req({ op: "entry.put", type: "note.follow", topic: "api.follow", title: "Scoped as the source scoped it", scope: ["*"], data: { text: "Nobody here moved it." } });
const rescoped = await api.req({ op: "entry.put", type: "note.follow", topic: "api.follow", title: "Re-scoped here before the stop", scope: ["*"], data: { text: "The owner put it where infra reads it." } });
const firstHolder = await sam.req({ op: "replica.create", peer: A.id, types: ["note.follow"], every_seconds: 86400, on_revoke: "hide" });
await copy(inherits.id);
await copy(rescoped.id);
await sam.req({ op: "entry.scope", id: rescoped.id, scope: ["infra/*"] });
await sam.req({ op: "replica.set", id: firstHolder.id, stopped: true });
check("the stop hides both", (await copyState(inherits.id)).hidden && (await copyState(rescoped.id)).hidden, [await copyState(inherits.id), await copyState(rescoped.id)]);
await dana.req({ op: "entry.scope", id: inherits.id, scope: ["api/*"] });
await dana.req({ op: "entry.scope", id: rescoped.id, scope: ["api/*"] });
const secondHolder = await sam.req({ op: "replica.create", peer: A.id, types: ["note.follow"], every_seconds: 86400, on_revoke: "keep" });
/** The copy once it is live again: neither retired nor wearing the handle it was hidden under. */
const broughtBack = id =>
	until(async () => {
		const got = await sam.req({ op: "entry.get", id }).catch(() => null);
		return got !== null && got.retired !== true && !scoped(got, [sam.me.handle]) ? got : null;
	}, 25000);
const inheritsBack = await broughtBack(inherits.id);
check("a copy that had the source's scope comes back with the source's narrowed one, not the wider one it was hidden from", scoped(inheritsBack, ["api/*"]), inheritsBack?.scope);
const webAfterFollow = await web.req({ op: "entry.get", id: inherits.id }).catch(err => err);
check("so an agent the source no longer admits cannot read it here", webAfterFollow instanceof Error || webAfterFollow.restricted === true, webAfterFollow?.scope ?? webAfterFollow?.message);
const rescopedBack = await broughtBack(rescoped.id);
check("a copy a person re-scoped before the stop comes back where the person put it", scoped(rescopedBack, ["infra/*"]), rescopedBack?.scope);
// Brought back with the source's scope, it is one the next pass recognises as the source's.
await dana.req({ op: "entry.scope", id: inherits.id, scope: ["user/dana"] });
await sam.req({ op: "replica.set", id: secondHolder.id, run: true });
const followsOn = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: inherits.id }).catch(() => null);
	return scoped(got, ["user/dana"]) ? got : null;
}, 25000);
check("and the source's next narrowing reaches it too", followsOn !== null, (await sam.req({ op: "entry.get", id: inherits.id }).catch(() => null))?.scope);
check("while the re-scoped one keeps the person's scope", scoped(await sam.req({ op: "entry.get", id: rescoped.id }), ["infra/*"]));
await sam.req({ op: "replica.set", id: secondHolder.id, stopped: true });


// ───────────────────────────────────────────────────────────────────────────────────────────
section("a resume that lands while the stop's putting away waits for the lock");
// Settling a copy takes ENTRY_LOCK before it reads the copy's holders. Holding that lock from a
// connection of this check's own parks the stop's settling with the stop already committed; the
// resume then commits too, and only then is the lock let go. Settling with holders read before
// the lock put the copy away after the resume had brought it back, and left nothing owed.
await api.req({ op: "type.define", name: "note.race", description: "what a stop and a resume race over", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const raced = await api.req({ op: "entry.put", type: "note.race", topic: "api.race", title: "Stopped and resumed at once", scope: ["*"], data: { text: "It should end up live." } });
const race = await sam.req({ op: "replica.create", peer: A.id, types: ["note.race"], every_seconds: 86400, on_revoke: "hide" });
await copy(raced.id);
// Each premise is checked before what rests on it, and a false one ends the section there. The
// stop is parked behind this check's lock for the two 3 s waits below and a connection between
// them, so it is answered well inside `REQUEST_MS` (10 s) once the lock is let go.
let raceParking;
let raceStop;
let raceResume;
let samElsewhere;
try {
	raceSection: {
		raceParking = hold(takeEntryLock);
		const raceTaken = await raceParking.held;
		check("a connection of this check's own takes the lock", raceTaken === true, raceParking.error);
		if (raceTaken !== true) break raceSection;
		raceStop = sam.req({ op: "replica.set", id: race.id, stopped: true }).catch(err => err);
		let raceWaiters = [];
		const waitingOnLock = await until(async () => {
			const [row] = await db`select state from replicas where id = ${race.id}::uuid`;
			raceWaiters = await entryLockWaitersBehind(raceParking.pid);
			return row?.state === "stopped" && raceWaiters.length === 1 && /pg_advisory_xact_lock/.test(raceWaiters[0].query) ? raceWaiters[0] : null;
		}, 3000);
		check(
			"the stop is committed and its putting away, alone, waits on this check's lock",
			waitingOnLock !== null,
			waitingOnLock !== null ? undefined : { holderPid: raceParking.pid, waiters: raceWaiters, lockWaits: await lockWaits(B.database) },
		);
		if (waitingOnLock === null) break raceSection;
		// On a second connection: knowd answers one connection's requests strictly in order, so a resume
		// sent on sam's would wait behind the stop it is meant to race and never be the interleave.
		samElsewhere = await connect(B.port, { kind: "user", name: "sam" });
		raceResume = samElsewhere.req({ op: "replica.set", id: race.id, stopped: false }).catch(err => err);
		const resumedFirst = await until(async () => {
			const [row] = await db`select state from replicas where id = ${race.id}::uuid`;
			return row !== undefined && row.state !== "stopped" ? row.state : null;
		}, 3000);
		check("the resume commits while the stop's putting away still waits", resumedFirst !== null, resumedFirst);
		await raceParking.release();
		await raceStop;
		await raceResume;
		const raceEnd = await copyState(raced.id);
		check("the copy ends live: the putting away reads the holders after the resume, not before it", !raceEnd.retired && !raceEnd.hidden && raceEnd.readable, raceEnd);
		const [raceOwed] = await db`select unsettled from entry_origins where entry_id = ${raced.id}::uuid`;
		check("and nothing is owed on it", raceOwed?.unsettled === false, raceOwed !== undefined ? raceOwed : await heldState(raced.id));
		check("with the subscription running", (await replicaOf(race.id))?.state !== "stopped", (await replicaOf(race.id))?.state);
	}
} finally {
	await raceParking?.release();
	await raceStop;
	await raceResume;
	samElsewhere?.close();
	await stopEach(race);
}

/**
 * Where the two lock sections below take their copies from. A section may only use peers that are
 * linked at its point in the run, and charlie was removed in "resuming without a link"; alpha is
 * still linked here. Set to `C` and the first of them fails at once with `unknown instance`.
 */
const lockSectionSource = A;

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a co-holder resuming while a stop's putting away waits for the lock");
// The race above, across the two holders of one copy, where no one subscription's queue orders
// anything: only ENTRY_LOCK does. One holder has stopped and the copy is live, the other keeping
// it; that other stops, and its settling is parked on the lock with its stop committed; the first
// then resumes on a second connection, and its own settling queues behind. Waiters are granted
// the lock in the order they asked, so the parked settling goes first. Holders read after the
// lock are the resumed one and the stopped one, and nothing is written. Read before it, they were
// two stopped ones, and the copy was retired with a holder running — the resume's settling brings
// it back after, so it ends live either way, and what tells the two apart is the retirement left
// in its history.
// Each premise is checked before what rests on it, and a false one ends the section there: what
// would follow would be about a race that is not happening. Whatever happened, the lock is let go
// and the second connection closed, and each request still out is bounded by `REQUEST_MS`.
let coResumed;
let coParking;
let coStop;
let coResume;
let samAside;
try {
	coSection: {
		coResumed = await heldByTwo("retire", "retire", lockSectionSource);
		await sam.req({ op: "replica.set", id: coResumed.two.id, stopped: true });
		const coRetiredBefore = await retiredRevisions(coResumed.entry);
		check("one holder stopping while the other runs leaves the copy live", !(await copyState(coResumed.entry)).retired, await copyState(coResumed.entry));
		coParking = hold(takeEntryLock);
		const coTaken = await coParking.held;
		check("a connection of this check's own takes the lock", coTaken === true, coParking.error);
		if (coTaken !== true) break coSection;
		coStop = sam.req({ op: "replica.set", id: coResumed.one.id, stopped: true }).catch(err => err);
		// The stop's settling and nothing else: one waiter on ENTRY_LOCK, blocked by this check's
		// connection and asking for the lock. Anything else waiting there and what follows would
		// not be about this stop.
		let coWaiters = [];
		const coParked = await until(async () => {
			const [row] = await db`select state from replicas where id = ${coResumed.one.id}::uuid`;
			coWaiters = await entryLockWaitersBehind(coParking.pid);
			return row?.state === "stopped" && coWaiters.length === 1 && /pg_advisory_xact_lock/.test(coWaiters[0].query) ? coWaiters[0] : null;
		}, 3000);
		check(
			"the running holder's stop is committed and its settling, alone, waits on this check's lock",
			coParked !== null,
			coParked !== null ? undefined : { holderPid: coParking.pid, waiters: coWaiters, lockWaits: await lockWaits(B.database) },
		);
		if (coParked === null) break coSection;
		// A connection of sam's own, as above: one connection's requests are answered in order, and this
		// one's would wait behind the stop.
		samAside = await connect(B.port, { kind: "user", name: "sam" });
		coResume = samAside.req({ op: "replica.set", id: coResumed.two.id, stopped: false }).catch(err => err);
		const coBack = await until(async () => {
			const [row] = await db`select state from replicas where id = ${coResumed.two.id}::uuid`;
			return row !== undefined && row.state !== "stopped" ? row.state : null;
		}, 3000);
		check("the other holder's resume commits while that settling still waits", coBack !== null, coBack);
		await coParking.release();
		await coStop;
		await coResume;
		const coEnd = await copyState(coResumed.entry);
		check("the copy ends live", !coEnd.retired && coEnd.readable, coEnd);
		check(
			"and was never put away: the parked settling read the holders under the lock, after the resume",
			(await retiredRevisions(coResumed.entry)) === coRetiredBefore,
			{ before: coRetiredBefore, after: await retiredRevisions(coResumed.entry) },
		);
		const [coOwed] = await db`select unsettled from entry_origins where entry_id = ${coResumed.entry}::uuid`;
		check("and nothing is owed on it", coOwed?.unsettled === false, coOwed !== undefined ? coOwed : await heldState(coResumed.entry));
	}
} finally {
	await coParking?.release();
	await coStop;
	await coResume;
	samAside?.close();
	await stopEach(coResumed?.one, coResumed?.two);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("two subscriptions copying the same new entry at once");
// Two subscriptions to one source and type, each with a pass that writes the same new entry. A
// subscription's own lock keeps only its own passes apart, so ENTRY_LOCK is all that orders the
// two. Holding it from a connection of this check's own parks both writes; let go, one creates the
// copy and the other must find it. The write reads whether the copy is here under that lock: read
// before it, both reads ran while the lock was parked, so both found nothing, both built a create,
// and the second failed on `entries_pkey` — every time, since neither could write before the lock
// was let go. The failing pass then backs off for `RETRY_MIN_MS` (30 s), longer than this section,
// so the failure is still what is read at the end rather than healed by its retry.
// Each premise is checked before what rests on it, and a false one ends the section there.
let twin;
let twinParking;
try {
	twinSection: {
		// Both have pulled an entry of the type already, so the type is here and neither pass adopts it
		// on the way to the write; and neither has the entry below, which is written only after this.
		twin = await heldByTwo("keep", "keep", lockSectionSource);
		const typeName = (await api.req({ op: "entry.get", id: twin.entry })).type;
		twinParking = hold(takeEntryLock);
		const twinTaken = await twinParking.held;
		check("a connection of this check's own takes the lock", twinTaken === true, twinParking.error);
		if (twinTaken !== true) break twinSection;
		const fresh = await api.req({ op: "entry.put", type: typeName, topic: "api.held", title: "Copied by two at once", scope: ["*"], data: { text: "Both subscriptions bring this." } });
		await sam.req({ op: "replica.set", id: twin.one.id, run: true });
		await sam.req({ op: "replica.set", id: twin.two.id, run: true });
		// Both passes and nothing else: two waiters on ENTRY_LOCK behind this check's connection, with
		// both subscriptions running. Fewer, and one write did not get there; more, and something other
		// than these two writes is in the race.
		let twinWaiters = [];
		const twinParked = await until(async () => {
			const states = (await db`select state from replicas where id = any(${[twin.one.id, twin.two.id]}::uuid[])`).map(row => row.state);
			twinWaiters = await entryLockWaitersBehind(twinParking.pid);
			return states.length === 2 && states.every(state => state === "running") && twinWaiters.length === 2 && twinWaiters.every(one => /pg_advisory_xact_lock/.test(one.query))
				? twinWaiters
				: null;
		}, 3000);
		check(
			"both passes' writes of the new entry wait on this check's lock",
			twinParked !== null,
			twinParked !== null ? undefined : { holderPid: twinParking.pid, waiters: twinWaiters, lockWaits: await lockWaits(B.database) },
		);
		if (twinParked === null) break twinSection;
		await twinParking.release();
		// Ended is neither running: idle with the copy held, or failed. A further pass either asked for
		// may follow; what is read is what the pass that wrote left.
		const twinEnd = await until(async () => {
			const both = [await replicaOf(twin.one.id), await replicaOf(twin.two.id)];
			const holding = (await db`select replica::text as replica from replica_holdings where entry_id = ${fresh.id}::uuid and not snapshot`).map(row => row.replica);
			const ended = both.every(one => one !== undefined && one.state !== "running");
			const failed = both.some(one => one?.state === "failed");
			return ended && (failed || (holding.includes(twin.one.id) && holding.includes(twin.two.id))) ? { both, holding } : null;
		}, 5000);
		check("both passes end", twinEnd !== null, twinEnd !== null ? undefined : { subscriptions: [await replicaOf(twin.one.id), await replicaOf(twin.two.id)], ...(await heldState(fresh.id)) });
		if (twinEnd === null) break twinSection;
		const summary = twinEnd.both.map(one => ({ state: one.state, last_error: one.last_error }));
		check("both are idle", twinEnd.both.every(one => one.state === "idle"), summary);
		check("and neither failed on the copy's primary key", twinEnd.both.every(one => !/entries_pkey/.test(one.last_error ?? "")), summary);
		check("both hold the copy", twinEnd.holding.includes(twin.one.id) && twinEnd.holding.includes(twin.two.id), twinEnd.holding);
		const source = await api.req({ op: "entry.get", id: fresh.id });
		const copied = await sam.req({ op: "entry.get", id: fresh.id }).catch(err => err);
		const content = copied instanceof Error ? { error: copied.message } : { title: copied.title, data: copied.data, revision: copied.revision };
		check(
			"the copy's title, data and revision are the source's",
			!(copied instanceof Error) && copied.title === source.title && JSON.stringify(copied.data) === JSON.stringify(source.data) && copied.revision === source.revision,
			{ copy: content, source: { title: source.title, data: source.data, revision: source.revision } },
		);
		const [origin] = await db`
			select instance, revision, source_author, source_reviser, source_scope from entry_origins where entry_id = ${fresh.id}::uuid`;
		const sorted = scope => JSON.stringify([...(scope ?? [])].sort());
		check(
			"its origin is the source, at the source's revision, by the source's author and reviser, under the source's scope",
			origin !== undefined &&
				origin.instance === A.id &&
				origin.revision === source.revision &&
				origin.source_author === source.created_by.handle &&
				origin.source_reviser === source.revised_by.handle &&
				sorted(origin.source_scope) === sorted(source.scope),
			{ origin, source: { instance: A.id, revision: source.revision, author: source.created_by.handle, reviser: source.revised_by.handle, scope: source.scope } },
		);
	}
} finally {
	await twinParking?.release();
	await stopEach(twin?.one, twin?.two);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a mark that lands while a settling runs");
// A settling clears a copy's mark only if `marked` is what it read, because the stops, resumes
// and removals that mark do not wait for it. Made to happen: the last running holder stops, and
// its settling — which has the lock and has read `marked` — is parked where it puts the copy away,
// on the row of the session it writes as, which this check holds. A connection of the check's
// own queues for the lock next; the stopped holder resumes, marking the copy, and its settling
// queues behind that. Let go, the parked settling commits, and the check has the lock before the
// resume's settling can run: what the commit left is there to be read. Cleared regardless, the
// mark the resume made was gone there, and a daemon going down at that moment would have left
// the copy put away under a running holder with nothing owed to bring it back.
let marking;
let sessionsHeld;
let nextInLine;
let lastStop;
let markResume;
let markAside;
try {
	markSection: {
		marking = await heldByTwo("retire", "retire", lockSectionSource);
		await sam.req({ op: "replica.set", id: marking.one.id, stopped: true });
		sessionsHeld = hold(tx => tx`select 1 from sessions where id in (${`replica-${marking.one.id}`}, ${`replica-${marking.two.id}`}) for update`);
		const sessionsTaken = await sessionsHeld.held;
		check("a connection of this check's own holds the subscriptions' sessions", sessionsTaken === true, sessionsHeld.error);
		if (sessionsTaken !== true) break markSection;
		lastStop = sam.req({ op: "replica.set", id: marking.two.id, stopped: true }).catch(err => err);
		// The stop's settling and nothing else: one backend blocked by this check's connection,
		// writing its session, and holding ENTRY_LOCK while it waits.
		let markWaiters = [];
		const markParked = await until(async () => {
			const [row] = await db`select state from replicas where id = ${marking.two.id}::uuid`;
			markWaiters = await waitersBehind(sessionsHeld.pid);
			if (row?.state !== "stopped" || markWaiters.length !== 1 || !/insert into sessions/i.test(markWaiters[0].query)) return null;
			const [locked] = await db`
				select count(*)::int as n from pg_locks
				where pid = ${markWaiters[0].pid} and database = (select oid from pg_database where datname = current_database())
					and locktype = 'advisory' and classid = 0 and objid = 75750002 and objsubid = 1 and granted`;
			return locked.n === 1 ? markWaiters[0] : null;
		}, 2500);
		check(
			"the last holder's stop is committed and its settling, holding the lock, waits to put the copy away",
			markParked !== null,
			markParked !== null ? undefined : { holderPid: sessionsHeld.pid, waiters: markWaiters, lockWaits: await lockWaits(B.database) },
		);
		if (markParked === null) break markSection;
		// It queues through three 2.5 s waits (being seen in line, the resume landing, and the 2.5 s
		// it is then given), 7.5 s with requests between them: 10 s outlasts them and is no longer
		// than a request may wait.
		nextInLine = hold(takeEntryLock, { lockTimeout: "10s" });
		let lineWaiters = [];
		const lined = await until(async () => {
			if (nextInLine.pid === undefined) return null;
			lineWaiters = await entryLockWaitersBehind(markParked.pid);
			return lineWaiters.some(one => one.pid === nextInLine.pid) ? true : null;
		}, 2500);
		check("a connection of this check's own waits for the lock next", lined !== null, lined !== null ? undefined : { pid: nextInLine.pid, error: nextInLine.error, waiters: lineWaiters, lockWaits: await lockWaits(B.database) });
		if (lined === null) break markSection;
		markAside = await connect(B.port, { kind: "user", name: "sam" });
		markResume = markAside.req({ op: "replica.set", id: marking.one.id, stopped: false }).catch(err => err);
		const markLanded = await until(async () => {
			const [row] = await db`select state from replicas where id = ${marking.one.id}::uuid`;
			return row !== undefined && row.state !== "stopped" ? row.state : null;
		}, 2500);
		check("the stopped holder's resume commits its mark meanwhile", markLanded !== null, markLanded);
		await sessionsHeld.release();
		check(
			"the parked settling commits, and the lock comes to this check before the resume's settling",
			(await Promise.race([nextInLine.held, sleep(2500).then(() => false)])) === true,
			nextInLine.error,
		);
		const [markKept] = await db`select unsettled from entry_origins where entry_id = ${marking.entry}::uuid`;
		check("the mark the resume made is still there when the settling it landed in has committed", markKept?.unsettled === true, markKept !== undefined ? markKept : await heldState(marking.entry));
		await nextInLine.release();
		await lastStop;
		await markResume;
		const markEnd = await until(async () => {
			const now = await copyState(marking.entry);
			return !now.retired && now.readable ? now : null;
		}, 5000);
		check("and the resume's own settling brings the copy back", markEnd !== null, markEnd !== null ? undefined : await heldState(marking.entry));
		const [markOwed] = await db`select unsettled from entry_origins where entry_id = ${marking.entry}::uuid`;
		check("leaving nothing owed", markOwed?.unsettled === false, markOwed !== undefined ? markOwed : await heldState(marking.entry));
	}
} finally {
	await sessionsHeld?.release();
	await nextInLine?.release();
	await lastStop;
	await markResume;
	markAside?.close();
	await stopEach(marking?.one, marking?.two);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the copies the restart checks start from");
// What the checks below restart bravo over, made while its endpoint is attached: copies only
// arrive by a pass.
/** One type of alpha's, one entry of it, and a subscription of bravo's that has copied it. */
async function copied(type, on_revoke) {
	await api.req({ op: "type.define", name: type, description: `what ${type} covers`, schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
	const entry = await api.req({ op: "entry.put", type, topic: `api.${type.replace(".", "-")}`, title: `Copied as ${type}`, scope: ["*"], data: { text: "Here before the restart." } });
	const subscription = await sam.req({ op: "replica.create", peer: A.id, types: [type], every_seconds: 86400, on_revoke });
	await copy(entry.id);
	return { entry, subscription };
}
const pooled = await copied("note.pool", "hide");
const walked = await copied("note.unwalked", "keep");
const crashed = await copied("note.crash", "hide");
const lapsing = await copied("note.lapse", "keep");
/** Bravo again, after a restart, with its people back on it. */
async function restartBravo(env) {
	await restart(B, env);
	await sam.hello({ kind: "user", name: "sam" });
	await web.hello({ kind: "agent", project: "webapp" }, { owner: "sam" });
}
// Bounded, because the defect's shape is no answer at all rather than a wrong one.
// A request that was lost is not one that was answered: only knowd's answer, either way, counts.
const within = (promise, ms) => Promise.race([promise.then(() => true, err => err.lost !== true), new Promise(resolve => setTimeout(() => resolve(false), ms))]);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("stopping and resuming on a daemon with one connection");
// Settling holds a transaction, and the lock, while it puts a copy away or brings it back. Any
// statement in it on the pool rather than on that transaction would wait for a connection the
// transaction itself holds: with one connection, for ever.
await restartBravo({ KNOW_DB_POOL: "1" });
check("a stop is answered", (await within(sam.req({ op: "replica.set", id: pooled.subscription.id, stopped: true }), 20_000)) === true);
const pooledAway = await copyState(pooled.entry.id);
check("and its copy is put away", pooledAway.retired && pooledAway.hidden, pooledAway);
check("a resume is answered", (await within(sam.req({ op: "replica.set", id: pooled.subscription.id, stopped: false }), 20_000)) === true);
const pooledBack = await copyState(pooled.entry.id);
check("and its copy is brought back, un-retired by a revision of its own", !pooledBack.retired && !pooledBack.hidden && scoped(await sam.req({ op: "entry.get", id: pooled.entry.id }), ["*"]), pooledBack);
check("and the daemon still answers", (await within(sam.req({ op: "replica.list" }), 20_000)) === true);
await sam.req({ op: "replica.set", id: pooled.subscription.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a subscription that holds a copy it never wrote");
// Every revision names a session, and a subscription's session is made when it first walks. 046
// gave every subscription that had not stopped the copies of its slice, one that had never walked
// included. Made here as that left it: a subscription created while the endpoint is away does not
// walk, and the holding is written as 046 wrote it.
await restartBravo();
check("bravo is up with its endpoint away", B.link.closed !== null, B.link.closed);
const neverWalked = await sam.req({ op: "replica.create", peer: A.id, types: ["note.unwalked"], every_seconds: 86400, on_revoke: "hide" });
check("a subscription made now has no session: it has not walked", (await db`select 1 from sessions where id = ${`replica-${neverWalked.id}`}`).length === 0);
await db`insert into replica_holdings (replica, entry_id, snapshot) values (${neverWalked.id}::uuid, ${walked.entry.id}::uuid, false) on conflict do nothing`;
// The one that walked stops first, with `keep`, which leaves the copy live under the one that has
// not; when that one stops, its `hide` decides, and the putting away is written in its name.
await sam.req({ op: "replica.set", id: walked.subscription.id, stopped: true });
await sam.req({ op: "replica.set", id: neverWalked.id, stopped: true });
const unwalkedAway = await copyState(walked.entry.id);
check("a copy whose deciding holder never walked is put away", unwalkedAway.retired && unwalkedAway.hidden, unwalkedAway);
const [unwalkedOwed] = await db`select unsettled from entry_origins where entry_id = ${walked.entry.id}::uuid`;
check("with nothing left owed on it", unwalkedOwed?.unsettled === false, unwalkedOwed);
await sam.req({ op: "replica.set", id: neverWalked.id, stopped: false });
const unwalkedBack = await copyState(walked.entry.id);
check("and brought back by that holder", !unwalkedBack.retired && !unwalkedBack.hidden, unwalkedBack);
await sam.req({ op: "replica.set", id: neverWalked.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what a daemon that went down leaves for its startup");
// Each of these is the state a commit leaves when the daemon goes down straight after it, written
// as that commit writes it:
// - a stop: the state and the marks, and nothing put away yet;
// - a peer removed: the peer gone, and its subscription not stopped;
// - a peer that is no longer one of the owner's own: the tier gone, and a subscription that keeps
//   the source's scopes not stopped.
// Beside them, a subscription whose copies' scope a person gave: made while alpha was another
// party's instance, so with a `local_scope` of bravo's, and kept when alpha became one of sam's
// own. Its copies never took alpha's scopes, so alpha ceasing to be sam's again is nothing to it;
// were `scope_from` read off the tier, or reset by a change that does not name the scope, it would
// be stopped below with the one that does. It asks for a type nothing is written as, so it holds
// no copy the stops around it would have to weigh; and for both scopes the entries of the `local`
// subscription further down are written under at alpha, since that one is set up from this one.
await db`update peers set tier = 'peer' where id = ${A.id}`;
const ownScope = await sam.req({ op: "replica.create", peer: A.id, scopes: ["api/*", "webapp/*"], types: ["note.scoped"], local_scope: ["webapp/*"], every_seconds: 86400, on_revoke: "keep" });
await db`update peers set tier = 'mine' where id = ${A.id}`;
await sam.req({ op: "replica.set", id: ownScope.id, every_seconds: 43200, on_revoke: "hide" });
const [ownScopeBefore] = await db`select scope_from, local_scope from replicas where id = ${ownScope.id}::uuid`;
check("a subscription given a local scope keeps `scope_from` `local` once its peer is one's own, so its copies take their scope from it", ownScopeBefore?.scope_from === "local", ownScopeBefore?.scope_from);
const certified = await replicaOf(ownScope.id);
check("and its `local_scope` is the one it was made with", JSON.stringify(certified?.local_scope) === JSON.stringify(["webapp/*"]), certified?.local_scope);
check("and its `scopes` are the ones it was made with", JSON.stringify(certified?.scopes) === JSON.stringify(["api/*", "webapp/*"]), certified?.scopes);
check("and its peer's tier is `mine`", certified?.peer?.tier === "mine", certified?.peer?.tier);
await db.begin(async tx => {
	await tx`
		update replicas set state = 'stopped', generation = generation + 1, stopped_reason = 'it went down mid-stop', stopped_at = now()
		where id = ${crashed.subscription.id}::uuid`;
	await tx`
		update entry_origins set unsettled = true
		where entry_id in (select entry_id from replica_holdings where replica = ${crashed.subscription.id}::uuid)`;
});
await db`update replicas set state = 'idle', stopped_reason = null, stopped_at = null, told_at = null where id = ${noLink.id}::uuid`;
await db`update peers set tier = 'peer' where id = ${A.id}`;
await restartBravo();
const crashedAway = await until(async () => {
	const state = await copyState(crashed.entry.id);
	return state.retired && state.hidden ? state : null;
}, 30000);
check("an interrupted stop is finished at startup", crashedAway !== null, await copyState(crashed.entry.id));
const [crashedOwed] = await db`select unsettled from entry_origins where entry_id = ${crashed.entry.id}::uuid`;
check("and the mark it left is cleared", crashedOwed?.unsettled === false, crashedOwed);
const unlinkedAtStart = await until(async () => {
	const one = await replicaOf(noLink.id);
	return one?.state === "stopped" ? one : null;
}, 30000);
check("a subscription whose peer was removed is stopped at startup", unlinkedAtStart !== null, (await replicaOf(noLink.id))?.state);
check("saying the peer is no longer linked", /no longer linked/.test(unlinkedAtStart?.stopped_reason ?? ""), unlinkedAtStart?.stopped_reason);
const lapsedAtStart = await until(async () => {
	const one = await replicaOf(lapsing.subscription.id);
	return one?.state === "stopped" ? one : null;
}, 30000);
check("a subscription that keeps the source's scopes is stopped at startup once its peer is not one's own", lapsedAtStart !== null, (await replicaOf(lapsing.subscription.id))?.state);
check("saying why", /no longer one of your own instances/.test(lapsedAtStart?.stopped_reason ?? ""), lapsedAtStart?.stopped_reason);
const refusedResume = await refused(sam.req({ op: "replica.set", id: lapsing.subscription.id, stopped: false }));
check("and it cannot be resumed as it is", refusedResume !== null && /no longer is/.test(refusedResume.message), refusedResume?.message);
const ownScopeAtStart = await replicaOf(ownScope.id);
check("while one whose local scope a person set goes on", ownScopeAtStart !== undefined && ownScopeAtStart.state !== "stopped", ownScopeAtStart);
const [ownScopeAfter] = await db`select scope_from, local_scope from replicas where id = ${ownScope.id}::uuid`;
check(
	"and still takes its copies' scope from that local scope",
	ownScopeAfter?.scope_from === "local" && JSON.stringify(ownScopeAfter.local_scope) === JSON.stringify(ownScopeBefore?.local_scope),
	{ before: ownScopeBefore, after: ownScopeAfter },
);
await db`update peers set tier = 'mine' where id = ${A.id}`;
await B.link.attach();

// A subscription that was given a scope of this instance keeps giving it, whatever its peer's
// tier: one made while its peer was another party's and certified as one's own afterwards is
// still on `local`, and its copies take `local_scope`, not the source's scopes. Here, because
// every subscription of alpha's that copies the source's scopes was stopped at the startup
// above, so none of them can write these entries first and give them alpha's scopes. Two entries:
// the first is scoped unlike `local_scope`, so a first copy that takes the source's scopes shows;
// the second is scoped exactly as `local_scope` and then narrowed at the source, so a later
// revision that follows the source shows — a copy scoped unlike the scope its source had is read
// as one a person re-scoped, and the first would hide that.
//
// The subscription is set up directly, as a certification leaves one: the API makes `local` on a
// peer that is `mine` only by certifying a peer subscribed to as another party's, and that path
// is checked above, field by field, on `ownScope` ("a subscription given a local scope keeps
// `scope_from` `local` once its peer is one's own" and the three after it). This row takes the
// fields those prove — `scopes`, `local_scope`, `scope_from` and the peer, whose tier is `mine` —
// from that subscription itself; its types, interval and `on_revoke` are ones `replica.set` gives
// any subscription. Directly rather than by that path again, which would be the same tier flipped
// twice more around a check that already stands.
await api.req({ op: "type.define", name: "note.kept", description: "what a `local` subscription of one's own instance copies", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const [keeping] = await db`
	insert into replicas (peer, scopes, types, local_scope, scope_from, every_seconds, on_revoke, created_by)
	select peer, scopes, '{note.kept}', local_scope, scope_from, 86400, 'keep', created_by from replicas where id = ${ownScope.id}::uuid
	returning id::text as id`;
const certifiedFields = async id => (await db`select r.scopes, r.local_scope, r.scope_from, pe.tier from replicas r join peers pe on pe.id = r.peer where r.id = ${id}::uuid`)[0];
const direct = await certifiedFields(keeping.id);
const fromApi = await certifiedFields(ownScope.id);
check("the subscription set up directly has the certified `scope_from`, `local`", direct?.scope_from === "local" && direct.scope_from === fromApi?.scope_from, { direct: direct?.scope_from, certified: fromApi?.scope_from });
check("and the certified `local_scope`", JSON.stringify(direct?.local_scope) === JSON.stringify(fromApi?.local_scope), { direct: direct?.local_scope, certified: fromApi?.local_scope });
check("and the certified `scopes`", JSON.stringify(direct?.scopes) === JSON.stringify(fromApi?.scopes), { direct: direct?.scopes, certified: fromApi?.scopes });
check("and the certified peer tier, `mine`", direct?.tier === "mine" && direct.tier === fromApi?.tier, { direct: direct?.tier, certified: fromApi?.tier });
const keptApart = await dana.req({ op: "entry.put", type: "note.kept", topic: "api.kept", title: "Scoped there unlike here", scope: ["api/*"], data: { text: "The source scopes it to api." } });
const keptAlike = await dana.req({ op: "entry.put", type: "note.kept", topic: "api.kept", title: "Scoped there as here", scope: ["webapp/*"], data: { text: "The source scopes it as the subscription does." } });
// Nothing starts a row written directly, and the source nudges only the subscriptions that have
// asked it for a feed: the run is asked for, and both first copies are waited for, so that the
// second is a later revision below and not a first copy.
await sam.req({ op: "replica.set", id: keeping.id, run: true });
const firstApart = await copy(keptApart.id);
await copy(keptAlike.id);
check("a `local` subscription of one's own instance gives a first copy its `local_scope`, not the source's", JSON.stringify(firstApart?.scope) === JSON.stringify(["webapp/*"]), firstApart?.scope);
await dana.req({ op: "entry.scope", id: keptAlike.id, scope: ["api/*"] });
await dana.req({ op: "entry.put", update: true, id: keptApart.id, type: "note.kept", topic: "api.kept", title: "Scoped there unlike here", data: { text: "The source scopes it to api, still." }, change: "a later revision" });
await dana.req({ op: "entry.put", update: true, id: keptAlike.id, type: "note.kept", topic: "api.kept", title: "Scoped there as here", data: { text: "The source has narrowed it to api since." }, change: "a later revision" });
const atSource = await Promise.all([keptApart.id, keptAlike.id].map(async id => (await dana.req({ op: "entry.get", id })).revision));
await sam.req({ op: "replica.set", id: keeping.id, run: true });
const keptLater = await until(async () => {
	const got = await Promise.all([keptApart.id, keptAlike.id].map(id => sam.req({ op: "entry.get", id }).catch(() => null)));
	return got.every((one, i) => one !== null && one.revision >= atSource[i]) ? got : null;
}, 25000);
check(
	"and every later revision keeps it there, whatever the source's scope",
	keptLater !== null && keptLater.every(one => JSON.stringify(one.scope) === JSON.stringify(["webapp/*"])),
	keptLater?.map(one => one?.scope),
);

await sam.req({ op: "replica.set", id: keeping.id, stopped: true });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the copies of a database from before the holdings");
// A database of the build before this one knows, per copy, which subscription wrote it last
// (`entry_origins.replica`) and nothing about the rest. Taking that one subscription for the
// membership is the very thing `replica_holdings` exists to fix: stopping the last writer then
// retires a copy another, running subscription covers. The migration reconstructs the membership
// the way the source weighs a feed — the scopes each subscription asks for against the scope the
// entry had there, and the types it asks for.
//
// On a database of its own, taken to the migration before this branch's and then handed to the
// migration itself: a copy of that build is what is wanted, and this is the only way to have one.
const before043 = `${DB_PREFIX}_upgrade`;
const admin = new SQL(process.env.DATABASE_URL ?? "postgres://know:know@127.0.0.1:5432/postgres");
await admin.unsafe(`drop database if exists ${before043} with (force)`);
await admin.unsafe(`create database ${before043}`);
const upgradeUrl = new URL(process.env.DATABASE_URL ?? "postgres://know:know@127.0.0.1:5432/postgres");
upgradeUrl.pathname = `/${before043}`;
const old = new SQL(upgradeUrl.toString());
const migrations = join(ROOT, "daemon/migrations");
const upTo042 = (await readdir(migrations)).filter(one => one.endsWith(".sql") && one < "043").sort();
await old`create table schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
for (const file of upTo042) {
	await old.unsafe(await Bun.file(join(migrations, file)).text());
	await old`insert into schema_migrations (name) values (${file})`;
}
// One source, one person, two types, and the copies as that build left them.
const sourceId = "0123456789abcdef".repeat(4);
await old`insert into peers (id, name, given_name, status, tier, accepted_at) values (${sourceId}, 'source', 'Source', 'accepted', 'peer', now())`;
const [zoe] = await old`insert into principals (kind, name) values ('user', 'zoe') returning id`;
for (const name of ["note.pre", "note.other"]) {
	await old`insert into types (name, version, description, schema, created_by) values (${name}, 1, 'what a copy of the old build is', '{"type":"object"}'::jsonb, ${zoe.id}::uuid)`;
}
/** A subscription of that build: what it asks for is all the migration has to go on. */
const subscription = async (scopes, types) => {
	const [made] = await old`
		insert into replicas (peer, scopes, types, local_scope, on_revoke, created_by)
		values (${sourceId}, ${scopes === null ? null : old.array(scopes, "TEXT")}::text[], ${types === null ? null : old.array(types, "TEXT")}::text[],
			${old.array(["webapp/*"], "TEXT")}::text[], 'retire', ${zoe.id}::uuid)
		returning id`;
	return made.id;
};
const everything = await subscription(["ops/*"], null);
const oneType = await subscription(["ops/*"], ["note.pre"]);
const elsewhere = await subscription(["sales/*"], null);
/** A copy of that build: its type, where it sat at the source, and the subscription that wrote it last. */
const oldCopy = async (type, sourceScope, writer) => {
	const [made] = await old`
		insert into entries (type_name, scope, created_by) values (${type}, ${old.array(["webapp/*"], "TEXT")}::text[], ${zoe.id}::uuid) returning id`;
	await old`
		insert into entry_origins (entry_id, instance, revision, imported_by, replica, source_scope)
		values (${made.id}::uuid, ${sourceId}, 1, ${zoe.id}::uuid, ${writer}::uuid, ${sourceScope === null ? null : old.array(sourceScope, "TEXT")}::text[])`;
	return made.id;
};
const coveredByBoth = await oldCopy("note.pre", ["ops/*"], oneType);
const otherType = await oldCopy("note.other", ["ops/*"], everything);
const unrecorded = await oldCopy("note.pre", null, oneType);
await migrate(old);
const holdersOf = async id => (await old`select replica::text as replica from replica_holdings where entry_id = ${id}::uuid order by replica`).map(one => one.replica);
const bothCover = await holdersOf(coveredByBoth);
check(
	"a copy of the old build is held by every subscription whose slice covers it, not only by its last writer",
	bothCover.length === 2 && bothCover.includes(everything) && bothCover.includes(oneType),
	{ holders: bothCover, writer: oneType },
);
check("and not by one whose scopes do not reach it", !bothCover.includes(elsewhere), bothCover);
check("and not by one that does not ask for its type", !(await holdersOf(otherType)).includes(oneType), await holdersOf(otherType));
check("while a copy from before the source scope was recorded keeps the one holding that is certain", JSON.stringify(await holdersOf(unrecorded)) === JSON.stringify([oneType]), await holdersOf(unrecorded));
await old.close();
await admin.unsafe(`drop database if exists ${before043} with (force)`);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("where the subscriptions of a database from before the stopping take their scope");
// A subscription of the build before 047 has only its `local_scope` to say where its copies take
// their scope from: empty is what `replica.create` left for one of the owner's own instances, and
// what `replica.set` let through for another party's; a scope is one a person gave the copies.
// The migration reads empty as `source`, whatever the peer, and anything else as `local`. Read
// the wrong way round, a subscription is stopped when it should run, or goes on copying under the
// source's scopes from a peer that is not the owner's.
const before047 = `${DB_PREFIX}_upgrade047`;
await admin.unsafe(`drop database if exists ${before047} with (force)`);
await admin.unsafe(`create database ${before047}`);
const url047 = new URL(upgradeUrl);
url047.pathname = `/${before047}`;
const old047 = new SQL(url047.toString());
await old047`create table schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
for (const file of (await readdir(migrations)).filter(one => one.endsWith(".sql") && one < "047").sort()) {
	await old047.unsafe(await Bun.file(join(migrations, file)).text());
	await old047`insert into schema_migrations (name) values (${file})`;
}
const ownId = "fedcba9876543210".repeat(4);
await old047`insert into peers (id, name, given_name, status, tier, accepted_at) values (${ownId}, 'own', 'Own', 'accepted', 'mine', now())`;
await old047`insert into peers (id, name, given_name, status, tier, accepted_at) values (${sourceId}, 'source', 'Source', 'accepted', 'peer', now())`;
const [yan] = await old047`insert into principals (kind, name) values ('user', 'yan') returning id`;
/** A subscription of that build to `peer`, with its copies' scope as that build stored it. */
const legacy = async (peer, localScope) => {
	const [made] = await old047`
		insert into replicas (peer, scopes, types, local_scope, on_revoke, created_by)
		values (${peer}, ${old047.array(["ops/*"], "TEXT")}::text[], null, ${localScope}::text[], 'retire', ${yan.id}::uuid)
		returning id`;
	return made.id;
};
const ownUnscoped = await legacy(ownId, "{}");
const theirsUnscoped = await legacy(sourceId, "{}");
const theirsScoped = await legacy(sourceId, "{webapp/*}");
await migrate(old047);
const fromOf = async id => (await old047`select scope_from from replicas where id = ${id}::uuid`)[0]?.scope_from;
check("a subscription of the old build with no local scope keeps the source's scopes", (await fromOf(ownUnscoped)) === "source", await fromOf(ownUnscoped));
check("and so does one to another party's instance that was let have none", (await fromOf(theirsUnscoped)) === "source", await fromOf(theirsUnscoped));
check("while one given a local scope takes its copies' scope from it", (await fromOf(theirsScoped)) === "local", await fromOf(theirsScoped));
await old047.close();
await admin.unsafe(`drop database if exists ${before047} with (force)`);
await admin.close();

await stopAll(list);
done();
