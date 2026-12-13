// What an instance refuses to store and what a person can take back out of a conversation: the
// caps on entry text (a field and a whole entry), locally and from a linked instance, and
// `message.remove` across two instances. Two instances: alpha (ann; agent pa) and bravo (pat).
// Run with `bun daemon/test/run.mjs limits` (LINK=real runs it over real know-link endpoints).
import { SQL } from "bun";
import { check, connect, done, instances, linkBy, REAL, refused, section, setDown, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie"]);
const [A, B, C] = list;
const ann = await connect(A.port, { kind: "user", name: "ann" });
await ann.req({ op: "watch" });
const alice = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann" });
const pat = await connect(B.port, { kind: "user", name: "pat" });
const bob = await connect(B.port, { kind: "agent", project: "pb" }, { owner: "pat" });
await pat.req({ op: "watch" });

await alice.req({
	op: "type.define",
	name: "fact",
	description: "something that is so",
	schema: { type: "object", properties: { statement: { type: "string" }, source: { type: "string" } }, required: ["statement"] },
});

// ───────────────────────────────────────────────────────────────────────────────────────────
section("how much text one entry may carry");
const fits = await alice.req({ op: "entry.put", type: "fact", topic: "limits.fits", title: "a plain fact", data: { statement: "x".repeat(19_000) }, scope: ["*"] });
check("a long field under the cap is recorded", fits.outcome === "created", fits);
let err = await refused(
	alice.req({ op: "entry.put", type: "fact", topic: "limits.field", title: "too much in one field", data: { statement: "x".repeat(20_001) }, scope: ["*"] }),
);
check("a field over the cap is refused, saying the limit", err !== null && /20000/.test(err.message) && /at most/.test(err.message), err?.message);
err = await refused(
	alice.req({
		op: "entry.put",
		type: "fact",
		topic: "limits.total",
		title: "too much in one entry",
		data: { statement: "x".repeat(19_000), source: "y".repeat(19_000), more: ["z".repeat(19_000), "z".repeat(19_000), "z".repeat(19_000), "z".repeat(19_000)] },
		scope: ["*"],
	}),
);
check("an entry whose data is over the cap is refused, saying the limit", err !== null && /100000/.test(err.message), err?.message);
// A string nested in an array or an object is a field like any other.
err = await refused(
	alice.req({ op: "entry.put", type: "fact", topic: "limits.nested", title: "buried", data: { statement: "ok", source: "s", deep: { inside: ["q".repeat(20_001)] } }, scope: ["*"] }),
);
check("a string nested in the data is capped too, and the path is named", err !== null && /deep\.inside\[0\]/.test(err.message), err?.message);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("an entry that was over the cap before it existed");
const sql = new SQL(A.database);
const huge = "x".repeat(60_000);
await sql`update entry_revisions set data = jsonb_set(data, '{statement}', to_jsonb(${huge}::text)) where title = 'a plain fact'`;
const read = await alice.req({ op: "entry.get", id: fits.id });
check("it is still readable whole", read.data?.statement?.length === 60_000, read.data?.statement?.length);
// The text the entry already holds is not this revision's doing: a field left exactly as it
// stands is not measured, so the entry can still be corrected in its other fields.
const beside = await alice.req({
	op: "entry.put",
	type: "fact",
	topic: "limits.fits",
	title: "a plain fact",
	id: fits.id,
	update: true,
	change: "named where it comes from",
	data: { statement: huge, source: "the handbook" },
});
check("a field left as it stands does not refuse the revision", beside.outcome === "updated", beside);
// The same allowance for a type whose key finds the entry: nothing here names an id, and the
// revision has to be read against what that key already holds.
await alice.req({
	op: "type.define",
	name: "service",
	description: "a service and what is noted about it",
	schema: { type: "object", properties: { name: { type: "string" }, note: { type: "string" } }, required: ["name"] },
	key: ["name"],
});
await alice.req({ op: "entry.put", type: "service", topic: "limits.keyed", title: "the api service", data: { name: "api", note: "runs in the cluster" }, scope: ["*"] });
await sql`update entry_revisions set data = jsonb_set(data, '{note}', to_jsonb(${huge}::text)) where title = 'the api service'`;
const byKey = await alice.req({
	op: "entry.put",
	type: "service",
	topic: "limits.keyed",
	title: "the api service, as it runs now",
	update: true,
	change: "a clearer title",
	data: { name: "api", note: huge },
});
check("an entry over the cap is revised by its key, with no id", byKey.outcome === "updated", byKey);
const revised = await alice.req({ op: "entry.put", type: "fact", topic: "limits.fits", title: "a plain fact", id: fits.id, update: true, change: "brought under the cap", data: { statement: "short again" } });
check("and revising it under the cap works", revised.outcome === "updated", revised);
await sql.end();

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what a linked instance may write");
const open = { contact: true, agents: "all" };
const linked = await linkBy(ann, pat, open);
check("alpha–bravo linked", linked.accepted === true, linked);
await ann.req({ op: "peer.grant", peer: "bravo", ...open, write: "all", write_mode: "direct" });
await pat.req({ op: "peer.grant", peer: "alpha", ...open });
await pat.req({ op: "peer.directory", peer: "alpha" });
const carried = await pat.req({ op: "entry.put", instance: "alpha", type: "fact", topic: "limits.carried", title: "from bravo", data: { statement: "within the cap" }, scope: ["*"] });
check("a write carried from the other instance is recorded", carried.outcome === "created", carried);
err = await refused(
	pat.req({ op: "entry.put", instance: "alpha", type: "fact", topic: "limits.carried", title: "too much from bravo", data: { statement: "x".repeat(20_001) }, scope: ["*"] }),
);
check("one over the cap is refused there as well", err !== null && /20000/.test(err.message), err?.message);
const kept = await ann.req({ op: "entry.query", text: "too much from bravo" });
const keptEntries = Array.isArray(kept) ? kept : (kept.entries ?? kept.results ?? []);
check("and nothing of it was stored", keptEntries.every(entry => entry.title !== "too much from bravo"), keptEntries.length);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a person removes a message");
const direct = await pat.req({ op: "channel.direct", with: ["@ann:alpha"] });
const posted = await pat.req({ op: "channel.post", channel: direct.name, body: "something that should not stay" });
const here = await until(async () => (await ann.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === posted.id));
check("it reaches the other instance", here?.body === "something that should not stay", here?.body);
// In a topic channel the agent can read, so that what refuses it is the rule and not the scope.
await alice.req({ op: "channel.create", name: "deploys", description: "deploy announcements" });
await alice.req({ op: "channel.join", channel: "deploys" });
const byAgent = await alice.req({ op: "channel.post", channel: "deploys", body: "the agent said something" });
err = await refused(alice.req({ op: "message.remove", id: byAgent.id }));
check("an agent may not remove a message, not even its own", err !== null && /only the person this instance belongs to/.test(err.message), err?.message);
const byPerson = await ann.req({ op: "message.remove", id: byAgent.id });
check("the person it works for may", byPerson.removed?.by.handle === "user/ann" && byPerson.body === "", byPerson);
err = await refused(alice.req({ op: "message.remove", id: posted.id }));
check("an agent outside a direct channel is told no more than that it is unknown", err !== null && /unknown channel/.test(err.message), err?.message);
const removed = await ann.req({ op: "message.remove", id: posted.id });
check("the person who reads it may, and gets the tombstone", removed.body === "" && removed.removed?.by.handle === "user/ann", removed);
const afterHere = (await ann.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === posted.id);
check("the text is gone here", afterHere?.body === "" && afterHere.removed != null, afterHere);
check("a message nobody removed carries no removal at all", (await ann.req({ op: "channel.list" })).every(c => c.last_message === null || c.last_message.removed !== undefined));
const found = await ann.req({ op: "channel.search", text: "should not stay" });
check("search no longer finds it", found.every(m => m.id !== posted.id), found.length);
const summary = (await ann.req({ op: "channel.list" })).find(c => c.name === direct.name);
check("the channel list shows no text of it either", summary?.last_message?.id !== posted.id || summary.last_message.body === "", summary?.last_message);
const there = await until(async () => {
	const copy = (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === posted.id);
	return copy?.removed_elsewhere ? copy : null;
});
check("the other instance keeps its copy and its text", there?.body === "something that should not stay", there?.body);
check("and is told who removed it there", there?.removed_elsewhere?.by.handle === "user/ann@alpha" && there.removed == null, there?.removed_elsewhere);
await sleep(100);
const again = await ann.req({ op: "message.remove", id: posted.id });
check("removing it twice changes nothing", again.removed?.at === afterHere?.removed?.at, again.removed);


// ───────────────────────────────────────────────────────────────────────────────────────────
section("what another instance may say about a conversation");
// A removal notice is the other party's word about their own copy. An instance that is no party
// to the channel, or a principal of it that does not take part, is refused outright — it could
// otherwise reach into a conversation it was never in.
const local = await ann.req({ op: "channel.direct", with: ["pa"] });
const localPost = await ann.req({ op: "channel.post", channel: local.name, body: "between ann and her own agent" });
if (!REAL) {
	// A third instance, linked to alpha but no party to the alpha–bravo conversation: what it says
	// about a message of that conversation is not its to say.
	const cy = await connect(C.port, { kind: "user", name: "cy" });
	const joined = await linkBy(ann, cy, open);
	check("alpha–charlie linked", joined.accepted === true, joined);
	const asStranger = await A.link.inbound(C.id, "link", {
		op: "peer.message.remove",
		channel: direct.name,
		id: posted.id,
		at: new Date().toISOString(),
		as: pat.me.id,
		principals: [{ id: pat.me.id, handle: "user/pat", kind: "user", project: null, name: "pat", owner: null, home: C.id }],
	});
	check("an instance that is no party to the conversation is refused", asStranger.ok === false, asStranger);
	const asPat = {
		op: "peer.message.remove",
		channel: local.name,
		id: localPost.id,
		at: new Date().toISOString(),
		as: pat.me.id,
		principals: [{ id: pat.me.id, handle: "user/pat", kind: "user", project: null, name: "pat", owner: null, home: B.id }],
	};
	const intoLocal = await A.link.inbound(B.id, "link", asPat);
	check("a conversation of this instance alone is not a conversation it can speak about", intoLocal.ok === false && /does not take part/.test(intoLocal.error ?? ""), intoLocal);
	const stillLocal = (await ann.req({ op: "channel.history", channel: local.name, limit: 20 })).find(m => m.id === localPost.id);
	check("and the local-only message keeps its text", stillLocal?.body === "between ann and her own agent", stillLocal?.body);
	const asAgent = await A.link.inbound(B.id, "link", {
		...asPat,
		channel: direct.name,
		id: posted.id,
		as: bob.me.id,
		principals: [{ id: bob.me.id, handle: "pb", kind: "agent", project: "pb", name: "main", owner: pat.me.id, home: B.id }],
	});
	check("a principal that is no person is refused", asAgent.ok === false, asAgent);
	// The same agent in a conversation it does take part in: what refuses it there is the rule that
	// only a person removes a message, and nothing else.
	const withAgent = await bob.req({ op: "channel.direct", with: ["@ann:alpha"] });
	const agentPost = await bob.req({ op: "channel.post", channel: withAgent.name, body: "the other instance's agent said something" });
	await until(async () => (await ann.req({ op: "channel.history", channel: withAgent.name, limit: 20 })).find(m => m.id === agentPost.id));
	const asParty = await A.link.inbound(B.id, "link", {
		...asPat,
		channel: withAgent.name,
		id: agentPost.id,
		as: bob.me.id,
		principals: [{ id: bob.me.id, handle: "pb", kind: "agent", project: "pb", name: "main", owner: pat.me.id, home: B.id }],
	});
	check("a principal that takes part in the conversation but is no person is refused too", asParty.ok === false && /only the person this instance belongs to/.test(asParty.error ?? ""), asParty);
	// When the other instance says it removed its copy is its word, but a clock ahead of this one
	// — or a peer that simply says 2099 — must not date the notice into the future for readers here.
	const dated = await ann.req({ op: "channel.post", channel: direct.name, body: "something of its own time" });
	await until(async () => (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === dated.id));
	const fromTheFuture = await A.link.inbound(B.id, "link", { ...asPat, channel: direct.name, id: dated.id, at: "2099-01-01T00:00:00.000Z" });
	check("a notice dated in the future is taken", fromTheFuture.ok === true, fromTheFuture);
	const noticed = (await ann.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === dated.id);
	check("and is recorded no later than now", noticed?.removed_elsewhere != null && Date.parse(noticed.removed_elsewhere.at) <= Date.now() + 1000, noticed?.removed_elsewhere);
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("who is pushed a removal, and who is told of one");
// The push is new, and a client that speaks the older protocol would read it as a message, so it
// is sent only to clients that said they speak the version that knows it.
const old = await connect(A.port, { kind: "user", name: "ann" }, { client: { kind: "test", protocol: 1 }, exclusive: true });
const modern = await connect(A.port, { kind: "user", name: "ann" }, { client: { kind: "test", protocol: 2 }, exclusive: true });
await old.req({ op: "watch" });
await modern.req({ op: "watch" });
const toRemove = await ann.req({ op: "channel.post", channel: local.name, body: "pushed to whoever can take it" });
await ann.req({ op: "message.remove", id: toRemove.id });
const gotModern = await modern.push(p => p.push === "removal" && p.message.id === toRemove.id, 4000);
check("a client that speaks the new protocol is pushed the removal", gotModern !== null, gotModern);
await sleep(300);
check("one that speaks the older one is not", old.pushes.every(p => p.push !== "removal"), old.pushes.map(p => p.push));
old.close();
modern.close();

// An instance that does not list the capability is told nothing at all: it keeps its copy, and
// nothing here waits in its outbox for a notice it could not read.
const speaks = new SQL(A.database);
// Bun hands jsonb back as text here, so it is parsed before it is read or put back.
// What a peer says it speaks is overwritten wholesale here and put back the same way, rather
// than edited in place: a half-edited value would silently take `message.remove` away from the
// rest of the suite, which is how this check first passed for the wrong reason.
const before = (await speaks`select id, speaks from peers`).map(row => ({ id: row.id, said: typeof row.speaks === "string" ? row.speaks : JSON.stringify(row.speaks) }));
const WITHOUT = JSON.stringify({ protocol: 1, min: 1, capabilities: ["instance.name", "confirm.code", "desk", "hub", "tasks", "proposals", "entries", "inbox.read"] });
await speaks`update peers set speaks = ${WITHOUT}::jsonb`;
const quiet = await ann.req({ op: "channel.post", channel: direct.name, body: "an instance that cannot be told" });
await until(async () => (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === quiet.id));
await ann.req({ op: "message.remove", id: quiet.id });
await sleep(500);
const theirCopy = (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === quiet.id);
check("an instance without the capability is told nothing and keeps its copy", theirCopy?.body === "an instance that cannot be told" && theirCopy.removed_elsewhere == null, theirCopy?.removed_elsewhere);
const owed = await speaks`select count(*)::int as n from peer_outbox where req->>'op' = 'peer.message.remove'`;
check("and no notice waits for it", owed[0]?.n === 0, owed[0]);
// Put back exactly what each peer said before.
for (const row of before) await speaks`update peers set speaks = ${row.said}::jsonb where id = ${row.id}`;
const after = (await speaks`select speaks from peers`).map(row => (typeof row.speaks === "string" ? row.speaks : JSON.stringify(row.speaks)));
check("and they say again afterwards exactly what they said before", after.join("|") === before.map(row => row.said).join("|"), after);
await speaks.end();

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a removal before the delivery went out");
await setDown(B, true);
const queued = await ann.req({ op: "channel.post", channel: direct.name, body: "never to be delivered" });
await ann.req({ op: "message.remove", id: queued.id });
const outbox = new SQL(A.database);
const waiting = await outbox`select req->>'op' as op, req->'message'->>'body' as body, refused_at from peer_outbox where req->'message'->>'id' = ${queued.id}`;
// Dropped, not blanked: a blank body is malformed to the receiver, so the row would sit refused.
check("the delivery that never went out is gone from the queue", waiting.length === 0, waiting);
const notice = await outbox`select req->>'op' as op, req->>'id' as id from peer_outbox`;
check("and nothing of that message waits in the queue but the notice, if anything", notice.every(row => row.op !== "peer.message" || row.id !== queued.id), notice);
await outbox.end();
await setDown(B, false);
// It was never sent, so the other side has no such message at all — which is a different thing
// from holding an empty one, and the check has to be able to tell them apart.
await sleep(1500);
const arrived = (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === queued.id);
check("the other instance never receives it", arrived === undefined, arrived);
// A message posted and then removed while the other side was away: it was never delivered, so
// there is nothing there to be told about either.
const told = (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === queued.id);
check("so there is nothing there to tell it about", told === undefined, told);
// A message it did receive, removed while it is away: the notice waits and reaches it when it is back.
const seen = await ann.req({ op: "channel.post", channel: direct.name, body: "delivered, then removed later" });
await until(async () => (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === seen.id));
await setDown(B, true);
await ann.req({ op: "message.remove", id: seen.id });
const owedRows = await new SQL(A.database)`select req->>'op' as op, refused_at, last_error from peer_outbox`;
check("the notice is in the queue while the instance is away", owedRows.some(row => row.op === "peer.message.remove"), owedRows);
await setDown(B, false);
const late = await until(async () => {
	const copy = (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === seen.id);
	return copy?.removed_elsewhere ? copy : null;
}, 15_000);
check("a notice owed while the instance was away reaches it when it is back", late?.removed_elsewhere?.by.handle === "user/ann@alpha", late?.removed_elsewhere);

await stopAll(list);
done();
