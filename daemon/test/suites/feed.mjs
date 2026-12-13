// Replication, the source's half: `peer.feed` over the entry log, scope changes carried in that
// log (`entries.scope_seq`), the read filter the feed narrows for itself, withdrawal, and the
// `replication` capability. Two instances: alpha (dana; agents api and infra/bot) and bravo
// (sam; agent webapp), linked as one person's own (tier `mine`).
// Run with `bun daemon/test/run.mjs feed`.
import { check, connect, done, instances, linkBy, refused, section, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const dana = await connect(A.port, { kind: "user", name: "dana" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "dana" });
const bot = await connect(A.port, { kind: "agent", project: "infra", name: "bot" }, { owner: "dana" });
const sam = await connect(B.port, { kind: "user", name: "sam" });
const web = await connect(B.port, { kind: "agent", project: "webapp" }, { owner: "sam" });

// Both instances hold the other as the same person's own, which is the tier a `mine` feed is asked over.
await linkBy(dana, sam, {}, "mine");

/**
 * Asks alpha for a feed, as a principal of bravo would: the receiving half is a later build task,
 * so the request is handed to alpha's knowd through bravo's endpoint, as one off the network.
 */
async function feed(actor, req) {
	const answer = await A.link.inbound(B.id, "link", { op: "peer.feed", since: null, limit: 50, ...req, as: actor.as.id, principals: actor.principals });
	if (!answer.ok) throw Object.assign(new Error(answer.error), { code: answer.code });
	return answer.result;
}
const person = { as: { id: sam.me.id }, principals: [{ id: sam.me.id, home: B.id, kind: "user", project: null, name: "sam", owner: null }] };
const agent = {
	as: { id: web.me.id },
	principals: [
		{ id: sam.me.id, home: B.id, kind: "user", project: null, name: "sam", owner: null },
		{ id: web.me.id, home: B.id, kind: "agent", project: "webapp", name: "main", owner: sam.me.id },
	],
};
const ids = page => page.entries.map(entry => entry.id);
const schema = { type: "object", properties: { statement: { type: "string" } }, required: ["statement"] };

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what alpha knows");
await dana.req({ op: "type.define", name: "fact", description: "something that is so", schema });
await sam.req({ op: "type.define", name: "fact", description: "something that is so", schema });
const put = (client, title, scope) =>
	client.req({ op: "entry.put", type: "fact", topic: "replication", title, data: { statement: title }, scope });
const restricted = await put(api, "the api keys live in the vault", ["api/*"]);
const open = await put(api, "the api answers on 443", ["*"]);
const moving = await put(bot, "the build runs nightly", ["infra/*"]);
const group = [];
for (let i = 0; i < 6; i++) group.push(await put(bot, `host ${i} is in the rack`, ["infra/bot"]));
// A copy: alpha imports an entry of bravo's, so that the feed has one to leave out.
const theirs = await put(web, "the webapp is built with bun", ["*"]);
const copy = await dana.req({ op: "entry.import", id: theirs.id, instance: B.id });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a feed asked on a person's behalf");
const mine = crypto.randomUUID();
const own = await feed(person, { subscription: mine });
check(
	"a restricted entry is in a person's own feed: `readableOnly` is a no-op for a person, and what keeps it restricted is the scope the copy keeps, not the filter",
	ids(own).includes(restricted.id),
	ids(own),
);
const asServed = own.entries.find(entry => entry.id === restricted.id);
check("and it travels with the source's own selectors", JSON.stringify(asServed?.scope) === JSON.stringify(["api/*"]), asServed?.scope);
check("and with its content, which is what a copy is written from", asServed?.restricted === false && asServed?.title === "the api keys live in the vault", asServed?.title);
check("a copy of another instance's entry is not served on", !ids(own).includes(copy.id), ids(own));
check("(setup) the copy is here and is a copy", (await dana.req({ op: "entry.get", id: copy.id })).imported?.instance === B.id);
check("nothing is withdrawn on a first pass", own.withdrawn.length === 0, own.withdrawn);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a feed asked on an agent's behalf");
const theirAgent = crypto.randomUUID();
const first = await feed(agent, { subscription: theirAgent });
const stub = await web.req({ op: "entry.get", id: restricted.id, instance: A.id });
check("(setup) the agent may see that entry only as a stub", stub.restricted === true, stub.restricted);
check("an entry the asker may see only as a stub is left out of its feed", !ids(first).includes(restricted.id), ids(first));
check("(setup) what it may read is served", ids(first).includes(open.id), ids(first));

await dana.req({ op: "entry.scope", id: open.id, scope: ["api/*"] });
const narrowed = await feed(agent, { subscription: theirAgent, since: first.cursor });
check("an entry made restricted at the source comes back as withdrawn", narrowed.withdrawn.includes(open.id), narrowed.withdrawn);
check("and is not served again", !ids(narrowed).includes(open.id), ids(narrowed));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a scope change is part of the log");
const acme = crypto.randomUUID();
const before = await feed(person, { subscription: acme, scopes: ["acme/*"] });
check("(setup) the subscription's scopes hold nothing yet", ids(before).length === 0, ids(before));
await dana.req({ op: "entry.scope", id: moving.id, scope: ["acme/*"] });
const arrived = await feed(person, { subscription: acme, scopes: ["acme/*"], since: before.cursor });
check("an entry re-scoped into the subscribed scopes after its last revision appears", ids(arrived).includes(moving.id), ids(arrived));
await dana.req({ op: "entry.scope", id: moving.id, scope: ["infra/*"] });
const left = await feed(person, { subscription: acme, scopes: ["acme/*"], since: arrived.cursor });
check("one re-scoped out of them comes back as withdrawn", left.withdrawn.includes(moving.id), left.withdrawn);
check("and withdrawing it once is enough", (await feed(person, { subscription: acme, scopes: ["acme/*"], since: left.cursor })).withdrawn.length === 0);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a page cut inside a bulk re-scope");
// The rename rewrites the scope of all six entries in one statement; each takes its own position,
// so a cursor between them loses none of the group.
const paged = crypto.randomUUID();
const empty = await feed(person, { subscription: paged, scopes: ["acme/bot"] });
check("(setup) nothing is scoped to the new selector yet", ids(empty).length === 0, ids(empty));
await dana.req({ op: "principal.rename", principal: bot.me.id, handle: "acme/bot" });
const pageOne = await feed(person, { subscription: paged, scopes: ["acme/bot"], since: empty.cursor, limit: 3 });
check("(setup) the first page is cut short of the group", pageOne.entries.length === 3 && pageOne.more === true, { served: pageOne.entries.length, more: pageOne.more });
const pageTwo = await feed(person, { subscription: paged, scopes: ["acme/bot"], since: pageOne.cursor, limit: 3 });
const both = new Set([...ids(pageOne), ...ids(pageTwo)]);
check("a page cut inside a bulk re-scope skips nothing", group.every(entry => both.has(entry.id)) && both.size === 6, {
	served: [...both].length,
	missing: group.filter(entry => !both.has(entry.id)).map(entry => entry.id),
});
check("and the second page is the end of it", pageTwo.more === false, pageTwo.more);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("an instance that does not do replication");
// What bravo reports it speaks, with `replication` taken out of it on the way in: that is what an
// instance of a build from before replication looks like to alpha.
const take = speaks => ({ ...speaks, capabilities: speaks.capabilities.filter(capability => capability !== "replication") });
const inbound = A.link.inbound.bind(A.link);
A.link.inbound = async (from, alpn, req) => {
	const said = req.op === "peer.identity" && req.instance ? { ...req, instance: take(req.instance) } : req.speaks ? { ...req, speaks: take(req.speaks) } : req;
	return inbound(from, alpn, said);
};
// Renaming an instance tells its peers what it is and what it speaks (`peer.identity`).
await B.link.request({ op: "link.update", name: "laptop" });
const told = await until(async () => ((await dana.req({ op: "peer.list" })).find(peer => peer.id === B.id)?.missing ?? []).includes("replication"));
check("(setup) alpha holds bravo as not doing replication", told === true, (await dana.req({ op: "peer.list" })).find(peer => peer.id === B.id)?.missing);
const refusal = await refused(feed(person, { subscription: crypto.randomUUID() }));
check("an instance that does not do replication is refused a feed", refusal !== null && refusal.code === "unsupported", { code: refusal?.code, message: refusal?.message });
check("and the refusal names the capability it lacks", /`replication`/.test(refusal?.message ?? ""), refusal?.message);

for (const client of [dana, api, bot, sam, web]) client.close();
await stopAll(list);
done();
