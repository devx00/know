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
async function copy(id, tries = 150) {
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
const at = (await sam.req({ op: "replica.list" })).find(r => r.id === toStop.id)?.cursor ?? 0;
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
check("and both subscriptions hold it", bothHold !== null, (await sam.req({ op: "replica.list" })).filter(one => one.id === bothA.id || one.id === bothB.id).map(one => `${one.state}:${one.entries}`));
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
await sam.req({ op: "replica.set", id: leaves.id, stopped: true });
const stillHeld = await sam.req({ op: "entry.get", id: covered.id }).catch(err => ({ error: err.message }));
check("stopping the one that pulled it last leaves it to the one still running", stillHeld?.retired !== true && stillHeld?.error === undefined, { retired: stillHeld?.retired, err: stillHeld?.error });
check("and it still says its origin is there", (stillHeld?.imported?.stopped ?? null) === null, stillHeld?.imported);
// And it is put away after all once nothing holds it: the rule is "another holds it", not "never".
await sam.req({ op: "replica.set", id: stays.id, stopped: true });
const noneLeft = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: covered.id }).catch(() => null);
	return got?.retired === true ? got : null;
}, 10000);
check("and the last subscription holding it stopping does put it away", noneLeft !== null, { retired: noneLeft?.retired });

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
await revise("two", "the second");
const atPage = C.link.hold(one => one.op === "peer.feed" && one.subscription === aba.id, "answer");
await sam.req({ op: "replica.set", id: aba.id, run: true });
await Promise.race([atPage.reached, sleep(20000)]);
check("a pass is holding a page the source answered before the stop", atPage.taken === true);
await revise("three", "the third");
await sam.req({ op: "replica.set", id: aba.id, stopped: true });
await sam.req({ op: "replica.set", id: aba.id, stopped: false });
atPage.open();
// What the copy is at from one moment to the next is not the question — the page that was let
// through may land before the newer one or after it. A page that was written leaves a revision of
// the copy behind either way, and the copy has two to come: the one it arrived with and the one
// the pass after the resume brings. A third is the old generation having written.
const wroteAgain = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: drifting.id }).catch(() => null);
	return got !== null && got.revision >= 3 ? got : null;
}, 8000);
check("the page held from before the stop writes no revision of the copy", wroteAgain === null, { revisions: wroteAgain?.revision, imported: wroteAgain?.imported?.revision, text: wroteAgain?.data?.text });
const newest = await until(async () => {
	const got = await sam.req({ op: "entry.get", id: drifting.id }).catch(() => null);
	return got?.imported?.revision === 3 && got.data?.text === "three" ? got : null;
}, 20000);
check("and the pass after the resume has it at the source's newest", newest !== null, { revision: newest?.imported?.revision, text: newest?.data?.text });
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
section("the source dropping the link");
// The source unlinking this instance arrives as the connection being closed, which is never an
// answer about the subscription the first time: an instance that has just started has not read
// its peer list yet, and one that restarts mid-pass closes what it was holding. It is an answer
// once it is all that comes back, and until it is read as one the subscription backs off and
// asks again for ever, with its `retire` copies left live and its owner told nothing.
await ops.req({ op: "type.define", name: "note.drop", description: "what a dropped subscription had copied", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
const dropped = await sam.req({ op: "replica.create", peer: C.id, scopes: ["ops/*"], local_scope: ["webapp/*"], types: ["note.drop"], on_revoke: "retire" });
const hadCopied = await ops.req({ op: "entry.put", type: "note.drop", topic: "ops.drop", title: "Copied before the link was dropped", scope: ["ops/*"], data: { text: "Here while it lasted." } });
await sam.req({ op: "replica.set", id: dropped.id, run: true });
await copy(hadCopied.id);
const toldBeforeDrop = await noticesAboutStopping();
// The other side unlinks this instance: from here its endpoint closes what this one sends.
await cliff.req({ op: "peer.remove", peer: B.id });
/** Asks for a pass and waits for it to have been made, however it ended. */
async function onePass(id) {
	const before = (await sam.req({ op: "replica.list" })).find(one => one.id === id)?.runs ?? 0;
	await sam.req({ op: "replica.set", id, run: true }).catch(() => null);
	return until(async () => {
		const one = (await sam.req({ op: "replica.list" })).find(r => r.id === id);
		return one !== undefined && (one.runs > before || one.state === "stopped") ? one : null;
	}, 20000);
}
const firstClose = await onePass(dropped.id);
check("the first close leaves the subscription failing, not stopped", firstClose?.state === "failed", { state: firstClose?.state, why: firstClose?.last_error });
check("and what it copied is left alone", (await sam.req({ op: "entry.get", id: hadCopied.id }).catch(() => null))?.retired !== true);
check("and the owner is told nothing about one close", (await noticesAboutStopping()).length === toldBeforeDrop.length);
await onePass(dropped.id);
const kept3 = await onePass(dropped.id);
check("a source that keeps closing the link stops the subscription", kept3?.state === "stopped", { state: kept3?.state, why: kept3?.stopped_reason, error: kept3?.last_error });
check("and says that it no longer accepts this instance", /no longer accepts this instance/.test(kept3?.stopped_reason ?? ""), kept3?.stopped_reason);
check("and it keeps its place", (kept3?.cursor ?? 0) > 0, kept3?.cursor);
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
await sam.req({ op: "peer.remove", peer: C.id });
// Resuming would ask a source this instance cannot reach: it is refused, and says what to do.
const noSource = await refused(sam.req({ op: "replica.set", id: noLink.id, stopped: false }));
check("resuming while the peer is gone is refused, and says to link again", noSource !== null && /no longer linked/.test(noSource.message), noSource?.message);
check("and the subscription is left stopped", (await sam.req({ op: "replica.list" })).find(r => r.id === noLink.id)?.state === "stopped");

await stopAll(list);
done();
