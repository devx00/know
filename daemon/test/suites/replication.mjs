// Replication, the receiver's half: subscriptions, the cursor loop, the scope rule of each tier,
// provenance beside `imported`, references fetched as snapshots, types never overwritten,
// retirements and withdrawals, and the nudge. Two instances: alpha (dana; agents api and infra)
// is the source, bravo (sam; agent webapp) subscribes to it. A third, charlie, is what a `peer`
// subscription pulls from, where the source's selectors mean nothing.
// Run with `bun daemon/test/run.mjs replication`.
import { check, connect, done, instances, linkBy, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";
import { Passes } from "../../src/replication.ts";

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
async function copy(id, tries = 60) {
	return until(async () => {
		const got = await sam.req({ op: "entry.get", id }).catch(() => null);
		return got !== null && got.restricted !== true ? got : null;
	}, tries * 200);
}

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
const afterPair = (await sam.req({ op: "replica.list" })).find(one => one.id === mine.id);
check("and the subscription is not stuck on them", afterPair?.state !== "running" && afterPair?.last_error === null, { state: afterPair?.state, error: afterPair?.last_error });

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

// And the wiring of it, against the live subscription: two runs asked for without waiting for the
// first means the second arrives while the first pass is still going. Both must leave a finished
// pass behind, or the second was dropped — which for a subscription on a day's interval loses
// whatever caused it for a day.
const before = (await sam.req({ op: "replica.list" })).find(one => one.id === mine.id)?.runs ?? 0;
const two = [sam.req({ op: "replica.set", id: mine.id, run: true }), sam.req({ op: "replica.set", id: mine.id, run: true })];
await Promise.all(two);
const after = await until(async () => {
	const one = (await sam.req({ op: "replica.list" })).find(r => r.id === mine.id);
	return one?.runs >= before + 2 && one.state !== "running" ? one : null;
}, 20000);
check("two runs asked for at once leave two passes behind, not one", after !== null, { before, after: after?.runs });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("stopping");
await sam.req({ op: "replica.remove", id: theirs.id });
const left = await sam.req({ op: "replica.list" });
check("a removed subscription is gone", !left.some(one => one.id === theirs.id), left.map(one => one.id));
check("and what it copied stays", (await sam.req({ op: "entry.get", id: theirNote.id }))?.title === "The night run was clean");

await stopAll(list);
done();
