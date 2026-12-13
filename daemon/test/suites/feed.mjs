// Replication, the source's half: `peer.feed` over the entry log, scope changes carried in that
// log (`entries.scope_seq`), the read filter the feed narrows for itself, paging under a narrow
// grant, withdrawal, and the `replication` capability. Three instances: alpha (dana; agents api
// and infra/bot) serves the feed; bravo (sam; agents webapp and ui) is the same person's own
// (tier `mine`); charlie (cliff; agent ops) is a plain peer granted `api/*` and no more.
// Run with `bun daemon/test/run.mjs feed`.
import { check, connect, done, instances, linkBy, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie"]);
const [A, B, C] = list;
const dana = await connect(A.port, { kind: "user", name: "dana" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "dana" });
const bot = await connect(A.port, { kind: "agent", project: "infra", name: "bot" }, { owner: "dana" });
const sam = await connect(B.port, { kind: "user", name: "sam" });
const web = await connect(B.port, { kind: "agent", project: "webapp" }, { owner: "sam" });
const ui = await connect(B.port, { kind: "agent", project: "ui" }, { owner: "sam" });
const cliff = await connect(C.port, { kind: "user", name: "cliff" });
const ops = await connect(C.port, { kind: "agent", project: "ops" }, { owner: "cliff" });

// Alpha and bravo hold each other as the same person's own, which is the tier a `mine` feed is
// asked over. Charlie is a peer of alpha like any other, and reads what one grant lets it.
await linkBy(dana, sam, {}, "mine");
await linkBy(dana, cliff, { read: ["api/*"] }, "peer");

/**
 * Asks alpha for a feed, as a principal of `from`'s instance would: the receiving half is a later
 * build task, so the request is handed to alpha's knowd through that endpoint, as one off the
 * network.
 */
async function feed(actor, req, from = B.id) {
	const answer = await A.link.inbound(from, "link", { op: "peer.feed", since: null, limit: 50, ...req, as: actor.as.id, principals: actor.principals });
	if (!answer.ok) throw Object.assign(new Error(answer.error), { code: answer.code });
	return answer.result;
}
const samSays = { id: sam.me.id, home: B.id, kind: "user", project: null, name: "sam", owner: null };
const person = { as: { id: sam.me.id }, principals: [samSays] };
const agent = {
	as: { id: web.me.id },
	principals: [samSays, { id: web.me.id, home: B.id, kind: "agent", project: "webapp", name: "main", owner: sam.me.id }],
};
const other = {
	as: { id: ui.me.id },
	principals: [samSays, { id: ui.me.id, home: B.id, kind: "agent", project: "ui", name: "main", owner: sam.me.id }],
};
const stranger = {
	as: { id: ops.me.id },
	principals: [
		{ id: cliff.me.id, home: C.id, kind: "user", project: null, name: "cliff", owner: null },
		{ id: ops.me.id, home: C.id, kind: "agent", project: "ops", name: "main", owner: cliff.me.id },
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
// A note, which anyone here may read and which does not replicate.
const noted = await api.req({ op: "note.add", text: "the vault rotates its token on fridays", scope: ["*"] });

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
check("a note is not served: notes do not replicate", !ids(own).includes(noted.id), ids(own));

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
section("an access grant is part of the log");
// Granting an access request widens the entry's scope with the requester's handle and writes no
// revision: without a position of its own that change would sit behind every cursor for ever.
const widened = crypto.randomUUID();
const atTip = await feed(person, { subscription: widened, scopes: ["acme/bot"] });
check("(setup) the subscription holds the rack group and nothing of `api/*`", !ids(atTip).includes(restricted.id), ids(atTip));
const asked = await bot.req({ op: "access.request", entry: restricted.id, reason: "the rack hosts need to know where the keys are kept" });
await dana.req({ op: "access.resolve", id: asked.id, grant: true });
const admitted = await feed(person, { subscription: widened, scopes: ["acme/bot"], since: atTip.cursor });
check("an entry an access grant widened into the subscribed scopes appears", ids(admitted).includes(restricted.id), ids(admitted));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a subscription belongs to the principal that opened it");
const theirsAlone = await put(dana, "the webapp is deployed on fridays", ["webapp/*"]);
const bound = crypto.randomUUID();
const held = await feed(agent, { subscription: bound });
check("(setup) the subscription holds an entry only that agent may read", ids(held).includes(theirsAlone.id), ids(held));
const impostor = await refused(feed(other, { subscription: bound }));
check("another agent of the same instance naming that subscription is refused", impostor !== null && impostor.code === "bad_request", { code: impostor?.code, message: impostor?.message });
await dana.req({ op: "entry.scope", id: theirsAlone.id, scope: ["api/*"] });
const survived = await feed(agent, { subscription: bound, since: held.cursor });
check("and the record of what it was served survives the attempt", survived.withdrawn.includes(theirsAlone.id), survived.withdrawn);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what another subscription holds is not withdrawn from this one");
const kept = await put(dana, "the spare keys hang by the door", ["shed/*"]);
const holder = crypto.randomUUID();
const holds = await feed(person, { subscription: holder, scopes: ["shed/*"] });
check("(setup) one subscription is served it", ids(holds).includes(kept.id), ids(holds));
const elsewhere = await feed(person, { subscription: crypto.randomUUID(), scopes: ["rota/*"] });
check("withdrawn names only what this subscription was served", !elsewhere.withdrawn.includes(kept.id), elsewhere.withdrawn);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("access lost with nothing in the log to move");
// A group losing a member, a grant reaching its expiry and a grant revoked all take entries out
// of the asker's reach without touching a position, so only the served set can find them.
await dana.req({ op: "group.put", name: "team", description: "who keeps the rota", members: ["webapp/*"] });
const shared = await put(dana, "the standup is held in the morning", ["@team"]);
const team = crypto.randomUUID();
const toTeam = await feed(agent, { subscription: team });
check("(setup) an entry scoped to a group is served to a member", ids(toTeam).includes(shared.id), ids(toTeam));
await dana.req({ op: "group.put", name: "team", description: "who keeps the rota", members: [] });
const afterTeam = await feed(agent, { subscription: team, since: toTeam.cursor });
check("an entry a group membership change put out of reach comes back as withdrawn", afterTeam.withdrawn.includes(shared.id), afterTeam.withdrawn);

await dana.req({ op: "peer.grant", peer: "charlie", read: ["shed/*"], expires_in: 2 });
const lapse = crypto.randomUUID();
const whileGranted = await feed(stranger, { subscription: lapse }, C.id);
check("(setup) a peer is served what a grant with an expiry covers", ids(whileGranted).includes(kept.id), ids(whileGranted));
await sleep(2500);
const afterLapse = await feed(stranger, { subscription: lapse, since: whileGranted.cursor }, C.id);
check("an entry a grant's expiry put out of reach comes back as withdrawn", afterLapse.withdrawn.includes(kept.id), afterLapse.withdrawn);

const wider = await dana.req({ op: "peer.grant", peer: "charlie", read: ["rota/*"] });
const rota = await put(dana, "the rota changes on mondays", ["rota/*"]);
const narrowing = crypto.randomUUID();
const whileWide = await feed(stranger, { subscription: narrowing }, C.id);
check("(setup) a peer is served what the wider grant covers", ids(whileWide).includes(rota.id), ids(whileWide));
await dana.req({ op: "peer.revoke", grant: wider.id });
const afterNarrow = await feed(stranger, { subscription: narrowing, since: whileWide.cursor }, C.id);
check("an entry a narrowed grant no longer covers comes back as withdrawn", afterNarrow.withdrawn.includes(rota.id), afterNarrow.withdrawn);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("paging a grant that covers part of the log");
const outside = await refused(feed(stranger, { subscription: crypto.randomUUID(), scopes: ["acme/bot"] }, C.id));
check("a peer that names a scope outside its grant is refused", outside !== null && outside.code === "not_granted", { code: outside?.code, message: outside?.message });
const logged = (await dana.req({ op: "peer.log", peer: "charlie", limit: 5 })).find(use => !use.allowed);
check("and the refusal is logged as the op it refused, not as a carried entry request", logged?.op === "peer.feed", { op: logged?.op, reason: logged?.reason });
const narrow = crypto.randomUUID();
const caught = await feed(stranger, { subscription: narrow }, C.id);
check("(setup) a peer is served what its one grant covers", ids(caught).includes(restricted.id), ids(caught));
check("and nothing outside it", !ids(caught).some(id => [moving.id, rota.id, ...group.map(entry => entry.id)].includes(id)), ids(caught));
// Readable and unreadable changes, one after the other: paging at `limit: 1` must answer one
// entry a page, never an empty page with more behind it.
const trail = [];
for (let i = 0; i < 3; i++) {
	trail.push(await put(api, `the api rotates its key on day ${i}`, ["api/*"]));
	await put(bot, `the rack holds a spare for row ${i}`, ["acme/bot"]);
}
const sizes = [];
const served = [];
let at = caught.cursor;
for (let request = 0; request < 2 * trail.length + 2; request++) {
	const page = await feed(stranger, { subscription: narrow, since: at, limit: 1 }, C.id);
	sizes.push(page.entries.length);
	served.push(...ids(page));
	at = page.cursor;
	if (!page.more) break;
}
check(
	"a narrow grant is paged one readable entry at a time, never an empty page with more behind it",
	sizes.every((size, index) => (index === sizes.length - 1 ? size <= 1 : size === 1)),
	sizes,
);
check("and catching up costs one request per readable change, not one per change", sizes.length <= trail.length + 1 && trail.every(entry => served.includes(entry.id)), {
	requests: sizes.length,
	readable: trail.length,
	served,
});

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

for (const client of [dana, api, bot, sam, web, ui, cliff, ops]) client.close();
await stopAll(list);
done();
