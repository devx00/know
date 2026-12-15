// Replication, the source's half: `peer.feed` over the entry log, scope changes carried in that
// log (`entries.scope_seq`), the read filter the feed narrows for itself, paging under a narrow
// grant, withdrawal, and the `replication` capability. Three instances: alpha (dana; agents api
// and infra/bot) serves the feed; bravo (sam; agents webapp and ui) is the same person's own
// (tier `mine`); charlie (cliff; agent ops) is a plain peer granted `api/*` and no more.
// Run with `bun daemon/test/run.mjs feed`.
import { SQL } from "bun";
import { check, connect, done, instances, linkBy, REAL, refused, section, setDown, sleep, stopAll, until } from "../harness/lib.mjs";
import { subscribersOf } from "../../src/nudging.ts";
import * as peers from "../../src/peers.ts";
import * as store from "../../src/store.ts";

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

section("wiki reads stay on the selected instance");
await dana.req({ op: "type.define", name: "wiki-schema", description: "alpha schema", schema });
const remoteSchema = { type: "object", properties: { remote: { type: "integer" } }, required: ["remote"] };
await sam.req({ op: "type.define", name: "wiki-schema", description: "bravo schema", schema: remoteSchema });
const localType = await dana.req({ op: "type.get", name: "wiki-schema", version: 1 });
const remoteType = await dana.req({ op: "type.get", name: "wiki-schema", version: 1, instance: B.id });
check("the selected instance supplies its schema, not the same local name and version",
	localType.schema.required[0] === "statement" && remoteType.schema.required[0] === "remote");
await dana.req({ op: "entry.put", id: copy.id, update: true, type: "fact", topic: "replication",
	title: "alpha's independent copy", data: { statement: "alpha's independent copy" }, change: "alpha revised its copy" });
await web.req({ op: "entry.put", id: theirs.id, update: true, type: "fact", topic: "replication",
	title: "bravo's current entry", data: { statement: "bravo's current entry" }, change: "bravo revised its original" });
const localHistory = await dana.req({ op: "entry.history", id: copy.id });
const remoteHistory = await dana.req({ op: "entry.history", id: copy.id, instance: B.id });
check("same-id histories stay distinct and local calls are unchanged",
	localHistory[0].title === "alpha's independent copy" && remoteHistory[0].title === "bravo's current entry"
	&& remoteHistory[0].change === "bravo revised its original" && remoteHistory[0].revision === 2);
check("history writers are translated to principals of the source",
	remoteHistory[0].revised_by.id === web.me.id && remoteHistory[0].revised_by.home === B.id
	&& remoteHistory[0].revised_by.handle.includes("@"));
const historical = await dana.req({ op: "entry.get", id: copy.id, revision: 1, instance: B.id });
check("a historical entry read stays remote",
	historical.title === "the webapp is built with bun" && historical.home === B.id
	&& historical.revision === 1 && historical.latest_revision === 2);
const restrictedHistory = await refused(web.req({ op: "entry.history", id: restricted.id, instance: A.id }));
check("a mine agent outside the entry scope gets no history or principals",
	restrictedHistory !== null && /no entry|granted scopes/.test(restrictedHistory.message));
const deniedHistory = await refused(ops.req({ op: "entry.history", id: moving.id, instance: A.id }));
check("a narrow grant cannot read history outside its scopes",
	deniedHistory !== null && /no entry|granted scopes/.test(deniedHistory.message));
for (const [from, actor, id] of [[B.id, agent, restricted.id], [C.id, stranger, moving.id]]) {
	const denied = await A.link.inbound(from, "link", {
		op: "peer.entry", as: actor.as.id, principals: actor.principals,
		request: { op: "entry.history", id },
	});
	check("denied history has no result or principal descriptions on the wire",
		!denied.ok && denied.code === "not_granted" && denied.result === undefined && denied.principals === undefined);
}
const localRestricted = await bot.req({ op: "entry.history", id: restricted.id });
check("local restricted history retains its existing metadata-only behavior",
	localRestricted[0].title === null && localRestricted[0].change === null && localRestricted[0].revised_by.id === api.me.id);
const allowedHistory = await ops.req({ op: "entry.history", id: restricted.id, instance: A.id });
check("the existing read grant permits history inside its scopes", allowedHistory[0].title === "the api keys live in the vault");
const bounced = await A.link.inbound(C.id, "link", {
	op: "peer.entry", as: stranger.as.id, principals: stranger.principals,
	request: { op: "entry.history", id: restricted.id, instance: B.id },
});
check("carried history cannot bounce to another instance", !bounced.ok && bounced.code === "bad_request");
if (!REAL) {
	const inbound = B.link.inbound;
	B.link.inbound = function(from, alpn, req) {
		if (req.op === "peer.entry" && req.request?.op === "entry.history") {
			return Promise.resolve({ ok: false, code: "unsupported", error: "this older peer does not support entry.history" });
		}
		return inbound.call(this, from, alpn, req);
	};
	try {
		const unsupported = await refused(dana.req({ op: "entry.history", id: copy.id, instance: B.id }));
		check("unsupported history is an explicit error, never the local same-id history",
			unsupported !== null && /does not support entry.history/.test(unsupported.message));
		check("unsupported history does not break other remote browsing",
			(await dana.req({ op: "type.get", name: "wiki-schema", instance: B.id })).schema.required[0] === "remote"
			&& (await dana.req({ op: "entry.get", id: theirs.id, instance: B.id })).title === "bravo's current entry");
		const stillSearchable = await dana.req({ op: "entry.search", instances: [B.id], local: false, type: "fact" });
		check("unsupported history leaves remote search usable",
			stillSearchable.entries.some(entry => entry.id === theirs.id && entry.home === B.id && entry.title === "bravo's current entry")
			&& stillSearchable.instances.every(answer => answer.status === "answered"));
	} finally {
		B.link.inbound = inbound;
	}
}
// Place changes between the request-level authorization and the history SELECT, directly at
// the store boundary. Roll back the fixtures so the feed assertions keep their original data.
const historyDb = new SQL(A.database);
const rollbackHistory = new Error("rollback history authorization fixtures");
try {
	await historyDb.begin(async tx => {
		const [remoteWeb, remoteOps] = await Promise.all([
			peers.principalsById(tx, [web.me.id]).then(rows => rows[0]),
			peers.principalsById(tx, [ops.me.id]).then(rows => rows[0]),
		]);
		const webCaller = { session: peers.remoteSession(remoteWeb.id), principal: remoteWeb };
		const opsCaller = { session: peers.remoteSession(remoteOps.id), principal: remoteOps };
		check("(setup) history was readable before the scope narrowed",
			(await store.currentRevision(tx, open.id, remoteWeb)).readable);
		await tx`update entries set scope = array['api/*']::text[] where id = ${open.id}::uuid`;
		const narrowedHistory = await store.entryHistory(tx, webCaller, open.id, B.id);
		check("scope narrowing before retrieval withholds every history row, not just titles",
			narrowedHistory.length === 0);
		const localShape = await store.entryHistory(tx, webCaller, open.id);
		check("the local history path still returns masked revision metadata",
			localShape.length === 1 && localShape[0].title === null && localShape[0].revised_by.id === api.me.id);

		// Authors can still read their entry after a peer grant disappears. Content visibility
		// alone must not bypass the separate read-operation entitlement in this case.
		await tx`update entries set created_by = ${remoteOps.id}::uuid where id = ${restricted.id}::uuid`;
		const peer = await peers.findPeer(tx, C.id);
		check("(setup) the earlier read-operation check admitted the peer",
			(await peers.judge(tx, peer, remoteOps.id, { read: true })).allowed);
		check("(setup) the author had readable history before revocation",
			(await store.entryHistory(tx, opsCaller, restricted.id, C.id))[0]?.title === "the api keys live in the vault");
		await tx`update peer_grants set revoked_at = now() where peer = ${C.id} and revoked_at is null`;
		check("(setup) author visibility survives revocation",
			(await store.currentRevision(tx, restricted.id, remoteOps)).readable);
		check("grant revocation before retrieval withholds history even from its author",
			(await store.entryHistory(tx, opsCaller, restricted.id, C.id)).length === 0);
		throw rollbackHistory;
	});
} catch (err) {
	if (err !== rollbackHistory) throw err;
} finally {
	await historyDb.close();
}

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

await api.req({ op: "entry.put", id: open.id, update: true, type: "fact", topic: "replication",
	title: "the api answers on 8443", data: { statement: "the api answers on 8443" }, change: "moved the api listener" });
await dana.req({ op: "entry.scope", id: open.id, scope: ["api/*"] });
const hiddenPast = await A.link.inbound(B.id, "link", {
	op: "peer.entry", as: agent.as.id, principals: agent.principals, request: { op: "entry.history", id: open.id },
});
check("current restricted standing hides older titles, change text and principals from a mine agent",
	!hiddenPast.ok && hiddenPast.code === "not_granted" && hiddenPast.result === undefined && hiddenPast.principals === undefined
	&& !JSON.stringify(hiddenPast).includes("the api answers") && !JSON.stringify(hiddenPast).includes("moved the api listener"));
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
// What bravo is told, as it arrives: a nudge for a subscription bravo does not have is answered and
// ignored there, so what reached it is read here, with the position each says there is more after.
const heard = [];
const bravoInbound = B.link.inbound.bind(B.link);
B.link.inbound = async (from, alpn, req) => {
	if (req.op === "peer.nudge") heard.push({ subscription: req.subscription, after: req.after });
	return bravoInbound(from, alpn, req);
};
/** Whether bravo is told of something past `position` on this subscription, waited for past the time a source gathers changes. */
const toldOf = async (subscription, position) => (await until(() => heard.some(one => one.subscription === subscription && one.after > position), 10000)) === true;
const asked = await bot.req({ op: "access.request", entry: restricted.id, reason: "the rack hosts need to know where the keys are kept" });
await dana.req({ op: "access.resolve", id: asked.id, grant: true });
const admitted = await feed(person, { subscription: widened, scopes: ["acme/bot"], since: atTip.cursor });
check("an entry an access grant widened into the subscribed scopes appears", ids(admitted).includes(restricted.id), ids(admitted));
check("and the subscriber is told of it", await toldOf(widened, atTip.cursor), heard.filter(one => one.subscription === widened));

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
section("who is told there is something new, and how often");
// The source's half of the nudge against alpha's database, without the timers in between: which
// subscriptions a change is for, and that a batch of changes is one nudge to each.
const alpha = new SQL(A.database);
const watching = crypto.randomUUID();
await feed(agent, { subscription: watching });
const outOfSight = await put(api, "the vault is in the basement", ["api/*"]);
const inSight = await put(api, "the api has a status page", ["*"]);
const toldFor = async entries => (await subscribersOf(alpha, entries)).filter(row => row.subscription === watching);
check("a subscription is told of an entry its principal may read", (await toldFor([inSight.id])).length === 1, await toldFor([inSight.id]));
check("and not of one its principal may see only as a stub", (await toldFor([outOfSight.id])).length === 0, await toldFor([outOfSight.id]));
check("nor of a copy or a note, which the feed does not serve", (await toldFor([copy.id, noted.id])).length === 0, await toldFor([copy.id, noted.id]));
const batch = [];
for (const n of [1, 2, 3]) batch.push(await put(api, `the status page has panel ${n}`, ["*"]));
const once = await toldFor(batch.map(one => one.id));
check("however many of its entries a batch moves, a subscription is told once, of the furthest", once.length === 1 && Number(once[0].position) >= batch.at(-1).seq, once);

// The same for a subscriber that is away: what it is owed waits in the outbox, once.
await setDown(B, true);
const owedTo = () => alpha`select req->>'after' as after from peer_outbox where peer = ${B.id} and req->>'op' = 'peer.nudge' and req->>'subscription' = ${watching}`;
const awayFirst = await put(api, "written while bravo was away", ["*"]);
const firstOwed = await until(async () => {
	const rows = await owedTo();
	return rows.some(row => Number(row.after) >= awayFirst.seq) ? rows : null;
}, 10000);
check("(setup) a subscriber that is away is owed its nudge", firstOwed !== null, await owedTo());
const awaySecond = await put(api, "and another while it was still away", ["*"]);
const secondOwed = await until(async () => {
	const rows = await owedTo();
	return rows.some(row => Number(row.after) >= awaySecond.seq) ? rows : null;
}, 10000);
check("and a later change takes the place of the nudge it is owed rather than adding one", secondOwed !== null && secondOwed.length === 1, await owedTo());
await setDown(B, false);
await alpha`delete from peer_outbox where peer = ${B.id} and req->>'op' = 'peer.nudge'`;

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the changes a source tells its subscribers of");
// Each moves an entry's feed position, so each has to reach a subscription past whose cursor it
// lands: a rename, which rewrites every scope naming the old handle (the access grant above put
// bot's on an entry), and a write carried from a peer. The cursor is read at the tip, so that a
// nudge about anything older cannot pass for one about these.
const everything = crypto.randomUUID();
const tipOf = async since => {
	let page = await feed(person, { subscription: everything, since });
	while (page.more) page = await feed(person, { subscription: everything, since: page.cursor });
	return page.cursor;
};
const beforeRename = await tipOf(null);
const [botProject] = bot.me.handle.split("/");
await dana.req({ op: "principal.rename", principal: bot.me.id, handle: `${botProject}/robot` });
check("a rename that rewrites an entry's scope tells its subscribers", await toldOf(everything, beforeRename), heard.filter(one => one.subscription === everything));
const beforeCarried = await tipOf(beforeRename);
await sam.req({ op: "entry.put", instance: A.id, type: "fact", topic: "replication", title: "written on alpha from bravo", data: { statement: "written on alpha from bravo" }, scope: ["*"] });
check("a write carried from a peer tells the subscribers of the instance it is written on", await toldOf(everything, beforeCarried), heard.filter(one => one.subscription === everything));
B.link.inbound = bravoInbound;
await alpha.close();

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
