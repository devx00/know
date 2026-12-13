// What an instance refuses to store and what a person can take back out of a conversation: the
// caps on entry text (a field and a whole entry), locally and from a linked instance, and
// `message.remove` across two instances. Two instances: alpha (ann; agent pa) and bravo (pat).
// Run with `bun daemon/test/run.mjs limits` (LINK=real runs it over real know-link endpoints).
import { SQL } from "bun";
import { check, connect, done, instances, linkBy, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const ann = await connect(A.port, { kind: "user", name: "ann" });
await ann.req({ op: "watch" });
const alice = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann" });
const pat = await connect(B.port, { kind: "user", name: "pat" });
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
check("an agent may not remove a message, not even its own", err !== null && /only a person/.test(err.message), err?.message);
const byPerson = await ann.req({ op: "message.remove", id: byAgent.id });
check("the person it works for may", byPerson.removed?.by.handle === "user/ann" && byPerson.body === "", byPerson);
err = await refused(alice.req({ op: "message.remove", id: posted.id }));
check("an agent outside a direct channel is told no more than that it is unknown", err !== null && /unknown channel/.test(err.message), err?.message);
const removed = await ann.req({ op: "message.remove", id: posted.id });
check("the person who reads it may, and gets the tombstone", removed.body === "" && removed.removed?.by.handle === "user/ann", removed);
const afterHere = (await ann.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === posted.id);
check("the text is gone here", afterHere?.body === "" && afterHere.removed !== null, afterHere);
const found = await ann.req({ op: "channel.search", text: "should not stay" });
check("search no longer finds it", found.every(m => m.id !== posted.id), found.length);
const summary = (await ann.req({ op: "channel.list" })).find(c => c.name === direct.name);
check("the channel list shows no text of it either", summary?.last_message?.id !== posted.id || summary.last_message.body === "", summary?.last_message);
const there = await until(async () => {
	const copy = (await pat.req({ op: "channel.history", channel: direct.name, limit: 20 })).find(m => m.id === posted.id);
	return copy?.removed ? copy : null;
});
check("the other instance removed its copy", there?.body === "" && there.removed?.by.handle === "user/ann@alpha", there?.removed);
await sleep(100);
const again = await ann.req({ op: "message.remove", id: posted.id });
check("removing it twice changes nothing", again.removed?.at === afterHere?.removed?.at, again.removed);

await stopAll(list);
done();
