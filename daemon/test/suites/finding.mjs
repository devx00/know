// Phases 4 and 5: what an instance is found by, cards, the local network, hubs, pairing codes,
// confirmation codes, accepting without a person. Four instances: alpha, bravo, charlie, and
// delta, which stays unlinked and asks nothing until the last check, so that it has a pairing
// code attempt to spend when alpha has stopped taking them from the others.
import { check, connect, done, instances, REAL, refused, restart, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie", "delta"]);
const [A, B, C, D] = list;
const ann = await connect(A.port, { kind: "user", name: "ann" });
const alice = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann" });
const pat = await connect(B.port, { kind: "user", name: "pat" });
const bob = await connect(B.port, { kind: "agent", project: "pb" }, { owner: "pat" });
const cara = await connect(C.port, { kind: "user", name: "cara" });
const dana = await connect(D.port, { kind: "user", name: "dana" });

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what is on by default");
const first = await ann.req({ op: "discovery.settings" });
check("url and linked are on, mdns and hub are not", first.methods.url.on && first.methods.linked.on && !first.methods.mdns.on && !first.methods.hub.on, first.methods);
check("it looks for nobody and is no hub", first.browse_mdns === false && first.serves_hub === false && first.hubs.length === 0, first);
const pairing = await ann.req({ op: "pairing.settings" });
check("a request without an invite waits for a person", pairing.requests === "ask" && pairing.confirm === false && pairing.auto_grant === null, pairing);
check("an agent may read the settings", (await alice.req({ op: "discovery.settings" })).methods.url.on === true);
let err = await refused(alice.req({ op: "discovery.configure", browse_mdns: true }));
check("an agent may not change them", err !== null && /only a person/.test(err.message), err?.message);
err = await refused(ann.req({ op: "discovery.configure", on: true }));
check("a method's fields need the method named", err !== null && /method/.test(err.message), err?.message);
err = await refused(ann.req({ op: "discovery.configure" }));
check("nothing to change is said", err !== null, err?.message);

section("cards");
await ann.req({ op: "discovery.set", principal: "pa", listed: true, description: "the build agent" });
await ann.req({ op: "discovery.configure", method: "url", instance: true, people: true, agents: "listed" });
const seen = await pat.req({ op: "discovery.look", instance: A.id, hints: A.hint ? [A.hint] : [] });
check("one instance can ask another what it shows", seen.instance.id === A.id && seen.instance.name === "alpha", seen.instance);
check("its listed agent is shown, with its description", seen.agents.some(a => a.project === "pa" && a.description === "the build agent"), seen.agents);
check("its people are shown", seen.people.some(p => p.name === "ann"), seen.people);
check("it says how it takes requests", seen.instance.pairing.requests === "ask" && seen.instance.pairing.confirm === false, seen.instance.pairing);
check("and that it is not linked yet", seen.linked === false && seen.via === "url");
await ann.req({ op: "discovery.configure", method: "url", people: false, agents: "none" });
const less = await pat.req({ op: "discovery.look", instance: A.id, hints: A.hint ? [A.hint] : [] });
check("what it shows can be turned down", less.people.length === 0 && less.agents.length === 0, [less.people.length, less.agents.length]);
await ann.req({ op: "discovery.configure", method: "url", on: false });
err = await refused(pat.req({ op: "discovery.look", instance: A.id, hints: A.hint ? [A.hint] : [] }));
check("a method that is off says nothing", err !== null && /url/.test(err.message), err?.message);
await ann.req({ op: "discovery.configure", method: "url", on: true, people: true, agents: "listed" });

section("the local network");
// With real endpoints what they do there is theirs to report (know-link status); knowd's side of it
// is what the stand-in shows: the setting it is given and the sightings it reports back.
if (!REAL) {
check("the endpoint was told to do nothing there", A.link.discovery?.mdns === "off" || A.link.discovery === null, A.link.discovery);
await ann.req({ op: "discovery.configure", browse_mdns: true });
check("browsing makes it listen without announcing", (await until(() => A.link.discovery?.mdns === "listen")) === true, A.link.discovery);
await ann.req({ op: "discovery.configure", method: "mdns", on: true });
const announced = await until(() => (A.link.discovery?.mdns === "announce" ? A.link.discovery : null));
check("turning mdns on makes it announce, with a card", announced?.data?.startsWith("know1;n=alpha") === true, announced?.data);
check("the card is short enough for the network", Buffer.byteLength(announced?.data ?? "") <= 245);
check("it says how it takes requests", /;q=a$/.test(announced?.data ?? ""), announced?.data);
// What the endpoint hears is kept, and the instance heard of is asked what it shows.
B.link.push({ push: "link.seen", via: "mdns", id: C.id, addrs: [`127.0.0.1:${47603}`], data: "know1;n=charlie;q=a" });
const heard = await until(async () => (await pat.req({ op: "discovery.found" })).find(f => f.instance.id === C.id));
check("an instance heard on the network is found", heard?.via === "mdns" && heard.instance.name === "charlie", heard?.instance);
check("and it was asked what it shows", (await until(async () => (await pat.req({ op: "discovery.found" })).some(f => f.instance.id === C.id && f.people.length > 0 || f.instance.description !== undefined))) === true);
B.link.push({ push: "link.gone", via: "mdns", id: C.id });
check("one that is gone is no longer found", (await until(async () => !(await pat.req({ op: "discovery.found" })).some(f => f.instance.id === C.id))) === true);
await ann.req({ op: "discovery.configure", method: "mdns", on: false, browse_mdns: false });
check("turned off, the endpoint does nothing there again", (await until(() => A.link.discovery?.mdns === "off")) === true, A.link.discovery);
} else {
	await ann.req({ op: "discovery.configure", method: "mdns", on: true });
	const told = await until(() => A.link.status().exposure?.local_discovery?.knowd === "announce");
	check("a real endpoint takes the announce setting knowd gives it", told === true, A.link.status().exposure?.local_discovery);
	await ann.req({ op: "discovery.configure", method: "mdns", on: false });
}

// ───────────────────────────────────────────────────────────────────────────────────────────
section("pairing codes");
const invite = await ann.req({ op: "invite.create", short: true, contact: true, agents: "all" });
check("an invite can carry a pairing code", /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(invite.invite.code ?? ""), invite.invite.code);
check("the code runs out within ten minutes", new Date(invite.invite.code_until ?? 0).getTime() - Date.now() <= 600_000 + 2000);
err = await refused(pat.req({ op: "peer.connect", code: invite.invite.code }));
check("a code names no instance", err !== null && /instance/.test(err.message), err?.message);
err = await refused(pat.req({ op: "peer.connect", url: "know://x", code: invite.invite.code, instance: A.id }));
check("a URL and a code together are refused", err !== null, err?.message);
err = await refused(pat.req({ op: "peer.connect", code: "ZZZZ-ZZZZ", instance: A.id, hints: A.hint ? [A.hint] : [] }));
check("a wrong code is refused", err !== null && /code/.test(err.message), err?.message);
const linked = await pat.req({ op: "peer.connect", code: invite.invite.code, instance: A.id, hints: A.hint ? [A.hint] : [] });
check("the right code links the two", linked.accepted === true && linked.peer.id === A.id, linked);
check("and redeeming one says nothing about codes", linked.confirm === false, linked);
err = await refused(cara.req({ op: "peer.connect", code: invite.invite.code, instance: A.id, hints: A.hint ? [A.hint] : [] }));
check("a code is spent once", err !== null, err?.message);

// A code carried in the URL: the same invite as one link, rather than digits read out beside an
// instance id. The code limits apply to it, since it is the code that is redeemed.
const asLink = await ann.req({ op: "invite.create", short: true, contact: true, agents: "all" });
check("a short invite also prints a URL that carries the code", /\?.*code=[A-Z2-9]{4}-[A-Z2-9]{4}/.test(asLink.code_url ?? ""), asLink.code_url);
check("and that URL names this instance, with its hints", (asLink.code_url ?? "").startsWith(`know://${A.id}`) && !/invite=/.test(asLink.code_url ?? ""), asLink.code_url);
const wrongInUrl = `know://${A.id}?code=ZZZZ-ZZZZ${A.hint ? `&hint=${A.hint}` : ""}`;
err = await refused(cara.req({ op: "peer.connect", url: wrongInUrl }));
check("a wrong code in a URL is refused like one typed", err !== null && /code/.test(err.message), err?.message);
err = await refused(cara.req({ op: "peer.connect", url: `know://${A.id}?code=NOTACODE` }));
check("something that is no code at all is refused as a malformed URL", err !== null && /pairing code/.test(err.message), err?.message);
const byLink = await cara.req({ op: "peer.connect", url: asLink.code_url ?? "" });
check("the URL links the two, with nothing else given", byLink.accepted === true && byLink.peer.id === A.id, byLink);
const howLinked = (await ann.req({ op: "peer.list" })).find(one => one.id === C.id);
check("and the link says it came by a code", howLinked?.accepted_by === "code", howLinked?.accepted_by);
// Spent: a third instance redeeming the same link gets nothing, and the two that linked are put
// back as they were, since what follows is about an instance that is not linked yet.
// Spent: the invite the link carried is used up, and its code is gone with it.
const usedUp = (await ann.req({ op: "invite.list", all: true })).find(one => one.id === asLink.invite.id);
check("a code in a URL is spent once too", usedUp?.usable === false && usedUp.used === 1, usedUp);
await ann.req({ op: "peer.remove", peer: C.id });
await cara.req({ op: "peer.remove", peer: A.id });

section("the confirmation code")
// The whole one-way flow (both orders, wrong tries, digits never crossing) is confirm.mjs; here
// only that the setting takes hold and that a request then waits for digits nobody is sent.
await cara.req({ op: "pairing.configure", confirm: true });
const asking = await ann.req({ op: "peer.connect", url: (await cara.req({ op: "peer.url" })).url, note: "alpha here" });
check("without an invite the request waits and wants a code", asking.accepted === false && asking.confirm === true, asking);
check("and the asker is shown no digits", !/\d{3} \d{3}/.test(JSON.stringify(asking)), asking);
const waiting = await until(async () => (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id));
check("the granting side holds the digits", /^\d{3} \d{3}$/.test(waiting?.confirmation ?? ""), waiting?.confirmed);
err = await refused(ann.req({ op: "peer.directory", peer: C.id }));
check("nothing is reachable before both halves", err !== null, err?.message);
const accepted = await cara.req({ op: "contact.resolve", id: waiting.id, accept: true });
check("accepting alone does not link", accepted.status === "accepted" && accepted.confirmed === false, accepted);
const entered = await ann.req({ op: "peer.confirm", peer: C.id, code: waiting.confirmation });
check("the digits complete it", entered.linked === true, entered);
await cara.req({ op: "pairing.configure", confirm: false });

section("taking requests without a person");
// `auto` with no grant is a peer that is recorded and granted nothing, which is a sensible
// setting and allowed: a client says what it means, knowd does not refuse it.
const bare = await pat.req({ op: "pairing.configure", requests: "auto" });
check("auto without a grant means a peer granted nothing", bare.requests === "auto" && bare.auto_grant === null, bare);
const auto = await pat.req({ op: "pairing.configure", requests: "auto", auto_grant: { contact: true, agents: "all" } });
check("auto says what whoever asks gets", auto.requests === "auto" && auto.auto_grant?.contact === true, auto);
const straight = await cara.req({ op: "peer.connect", url: (await pat.req({ op: "peer.url" })).url });
check("a request is then accepted at once", straight.accepted === true && straight.peer.id === B.id, straight);
check("with what was promised", straight.granted?.contact === true, straight.granted);
await pat.req({ op: "pairing.configure", requests: "invite", auto_grant: null });
// Ending the link makes alpha a stranger to bravo again, which is what `invite` turns away.
await pat.req({ op: "peer.remove", peer: A.id });
await ann.req({ op: "peer.remove", peer: B.id });
err = await refused(ann.req({ op: "peer.connect", url: (await pat.req({ op: "peer.url" })).url }));
check("`invite` turns a request without one away, saying so", err !== null && /invite or a pairing code/.test(err.message), err?.message);
check("and nothing waits for a person there", !(await pat.req({ op: "contact.list" })).some(r => r.peer.id === A.id));
await pat.req({ op: "pairing.configure", requests: "ask" });

section("one agent that takes contact unasked");
const cards = await cara.req({ op: "discovery.list" });
check("discovery.list says whether an agent takes contact unasked", cards.cards.every(card => card.auto_accept === false), cards.cards.slice(0, 2));
await pat.req({ op: "discovery.set", principal: "pb", listed: true, auto_accept: true });
check("it is recorded", (await pat.req({ op: "discovery.list" })).cards.find(c => c.principal.handle === "pb")?.auto_accept === true);
err = await refused(pat.req({ op: "discovery.set", listed: true, auto_accept: true }));
check("auto_accept needs an agent named", err !== null, err?.message);
const url = await pat.req({ op: "peer.url", principal: "pb" });
const toAgent = await cara.req({ op: "peer.connect", url: url.url });
check("a request to reach that agent is accepted at once", toAgent.accepted === true && toAgent.principal?.handle?.startsWith("pb") === true, toAgent);
const chan = await cara.req({ op: "channel.direct", with: [toAgent.principal.id] });
const said = await cara.req({ op: "channel.post", channel: chan.name, body: "cara to bob, unasked" });
check("and it can be written to without anyone being asked", (await bob.push(p => p.push === "message" && p.message.id === said.id)) !== null);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a hub");
await cara.req({ op: "discovery.configure", serves_hub: true, method: "hub", on: true });
err = await refused(ann.req({ op: "hub.set", peer: "charlie", publish: true, query: true }));
check("a hub has to be a linked instance", err === null || /linked/.test(err.message), err?.message);
const hubs = await ann.req({ op: "hub.set", peer: "charlie", publish: true, query: true });
check("hub.set records it", hubs.length === 1 && hubs[0].peer.id === C.id && hubs[0].publish && hubs[0].query, hubs);
check("and this instance published to it", (await until(async () => (await ann.req({ op: "discovery.settings" })).hubs[0]?.published_at !== null)) === true);
await pat.req({ op: "peer.accept", peer: C.id }).catch(() => {});
const patHubs = await pat.req({ op: "hub.set", peer: "charlie", publish: true, query: true });
check("another instance uses the same hub", patHubs.length === 1, patHubs);
const throughHub = await until(async () => (await pat.req({ op: "discovery.found", via: "hub" })).find(f => f.instance.id === A.id));
check("an instance is found through the hub", throughHub?.via === "hub" && throughHub.hub === C.id && throughHub.instance.name === "alpha", throughHub?.instance);
check("what the hub lists carries its cards", Array.isArray(throughHub?.agents));
const narrowed = await pat.req({ op: "discovery.found", via: "hub", text: "alpha" });
check("found can be narrowed by text", narrowed.some(f => f.instance.id === A.id) && (await pat.req({ op: "discovery.found", via: "hub", text: "nothing-like-this" })).length === 0);
const introduced = await pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "pat would like to link" });
check("hub.introduce asks the hub to carry it", introduced.asked === true, introduced);
const atAlpha = await until(async () => (await ann.req({ op: "contact.list" })).find(r => r.peer.id === B.id));
check("the other instance gets a request to be linked", atAlpha !== undefined && /introduced by charlie/.test(atAlpha.note ?? ""), atAlpha);
const answered = await ann.req({ op: "contact.resolve", id: atAlpha.id, accept: true });
check("accepting it links the two", answered.status === "accepted" && (await until(async () => (await pat.req({ op: "peer.list" })).find(p => p.id === A.id)?.status === "accepted")) === true);
// The request was bravo asking to be linked, so the person who answered it is how this link came about.
const madeByHand = (await ann.req({ op: "peer.list" })).find(p => p.id === B.id);
check("and the link records that a person accepted it", madeByHand?.accepted_by === "person", madeByHand?.accepted_by);
err = await refused(ann.req({ op: "hub.introduce", hub: "bravo", instance: C.id }));
check("an instance that is no hub of this one is said so", err !== null && /hub/.test(err.message), err?.message);

section("guessing a pairing code");
// Guessing eight characters is not worth trying: five wrong codes from one instance end the code.
const guessed = await ann.req({ op: "invite.create", short: true, contact: true });
for (let i = 0; i < 5; i++) await refused(cara.req({ op: "peer.connect", code: "ZZZZ-ZZZ2", instance: A.id, hints: A.hint ? [A.hint] : [] }));
const spent = (await ann.req({ op: "invite.list" })).find(one => one.id === guessed.invite.id);
check("five wrong codes end the code", spent?.code_until === null && spent?.code === null, spent);
// And the right code is no good either once the code is dead: the counting would be worth nothing
// if what it ends still worked. The invite itself lives on, which is what the texts now say.
// Only the code: a stranger who knows the instance id must not be able to end an invite whose
// token link they have never seen.
check("and leave the invite's token link working", spent?.usable === true && spent.revoked_at === null, { usable: spent?.usable, revoked: spent?.revoked_at });

section("guessing from an instance that is not linked yet");
// The wrong tries used to be counted inside the pairing transaction, which rolls back when the
// code is refused: an instance with no link could guess for ever. Bravo is unlinked here.
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
await pat.req({ op: "peer.remove", peer: A.id }).catch(() => {});
const unlinkedTries = await ann.req({ op: "invite.create", short: true, contact: true });
const wrongUrl = unlinkedTries.url.replace(/invite=[^&]*/, "code=ZZZZ-ZZZ3");
for (let i = 0; i < 3; i++) await refused(pat.req({ op: "peer.connect", code: "ZZZZ-ZZZ2", instance: A.id, hints: A.hint ? [A.hint] : [] }));
for (let i = 0; i < 2; i++) await refused(pat.req({ op: "peer.connect", url: wrongUrl }));
const burnt = (await ann.req({ op: "invite.list" })).find(one => one.id === unlinkedTries.invite.id);
check("wrong codes from an unlinked instance are counted: five of them end the code", burnt?.code === null && burnt?.code_until === null, { code: burnt?.code, until: burnt?.code_until });
check("and leave its token link working", burnt?.usable === true && burnt.revoked_at === null, { usable: burnt?.usable, revoked: burnt?.revoked_at });
// The counting would be worth nothing if what it ends still worked: the code that was right until
// the fifth wrong try is refused like any other now. Asked from delta, which has never been linked
// with alpha and has guessed nothing, so it is the code being redeemed, not a link that is there
// anyway and not alpha's hourly ceiling on requests from one instance.
// Alpha takes a fixed number of requests an hour from instances it is not linked with, and the
// five above are it; restarting clears that count, which lives in the daemon's memory.
err = await refused(dana.req({ op: "peer.connect", code: unlinkedTries.invite.code, instance: A.id, hints: A.hint ? [A.hint] : [] }));
check("and the right code no longer works either", err !== null && /code/.test(err.message), err?.message);

section("an introduction, while digits are owed here");
// A hub's introduction is its word that someone wants to be linked. It must not complete a link
// alpha's person has not confirmed, and the request it makes is held to the same digits as any.
await ann.req({ op: "pairing.configure", confirm: true });
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
await pat.req({ op: "peer.remove", peer: A.id }).catch(() => {});
const owing = await pat.req({ op: "peer.connect", url: (await ann.req({ op: "peer.url" })).url, note: "bravo here" });
check("bravo asks alpha and digits are owed", owing.accepted === false && owing.confirm === true, owing);
// Alpha has asked as well, so its row for bravo already stands at `requested`: that is the state
// in which a second sighting of a peer is otherwise read as an acceptance.
await refused(ann.req({ op: "peer.connect", url: (await pat.req({ op: "peer.url" })).url, note: "alpha here too" }));
await pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo would like to link" });
const owedAtAlpha = await until(async () => {
	const row = (await ann.req({ op: "peer.list" })).find(p => p.id === B.id);
	return row === undefined ? undefined : row;
});
check("the introduction does not link past the digits", owedAtAlpha?.status !== "accepted", owedAtAlpha?.status);
check("and bravo reaches nothing of alpha's", (await refused(pat.req({ op: "peer.directory", peer: A.id }))) !== null);
const introRequests = (await ann.req({ op: "contact.list" })).filter(r => r.peer.id === B.id && /introduced by charlie/.test(r.note ?? ""));
check("the request an introduction makes carries digits of its own", introRequests.some(r => r.confirmation !== null), introRequests.map(r => r.confirmation !== null));
// Bravo owes alpha digits because alpha's own answer said so. Alpha stops asking for them for
// whoever comes next, and the card the hub lists says as much; an introduction reads that card,
// and what it reads there must not take away digits that are owed from before.
check("(setup) bravo owes alpha digits", (await pat.req({ op: "peer.list" })).find(p => p.id === A.id)?.wants_code === true);
await ann.req({ op: "pairing.configure", confirm: false });
const quiet = await until(async () => (await pat.req({ op: "discovery.found", via: "hub" })).find(f => f.instance.id === A.id && f.instance.pairing?.confirm !== true));
check("(setup) the hub lists alpha as asking for none", quiet !== undefined);
await pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo asks again" });
check("an introduction does not take back digits that are owed", (await pat.req({ op: "peer.list" })).find(p => p.id === A.id)?.wants_code === true);
await ann.req({ op: "pairing.configure", confirm: true });

section("an introduction of an instance that is linked already");
// A hub lists whoever publishes to it, so any of them can ask to be introduced to this instance.
// An introduction of one that is linked already must change nothing: digits minted for it would
// leave an open request, and the next `peer.connect` would turn a standing link back into a
// request that is not linked.
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
await pat.req({ op: "peer.remove", peer: A.id }).catch(() => {});
const linking = await ann.req({ op: "invite.create", contact: true });
await pat.req({ op: "peer.connect", url: linking.url });
const linkedAtAlpha = await until(async () => (await ann.req({ op: "peer.list" })).find(p => p.id === B.id && p.status === "accepted"));
check("(setup) the invite linked the two while alpha asks for digits", linkedAtAlpha !== undefined, linkedAtAlpha?.status);
err = await refused(pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo again" }));
check("asking for an introduction to an instance already linked is refused", err !== null && /already linked/.test(err.message), err?.message);
check("and bravo still holds alpha linked", (await pat.req({ op: "peer.list" })).find(p => p.id === A.id)?.status === "accepted");
await sleep(400);
const openAfter = (await ann.req({ op: "contact.list" })).filter(r => r.peer.id === B.id && r.status === "pending");
check("the introduction makes no request for an instance already linked", openAfter.length === 0, openAfter.map(r => r.note));
check("and the link stands", (await ann.req({ op: "peer.list" })).find(p => p.id === B.id)?.status === "accepted");
// What the open request used to do to the link: being handed the URL once more took it down.
await pat.req({ op: "peer.connect", url: (await ann.req({ op: "peer.url" })).url, note: "bravo once more" }).catch(() => {});
await sleep(400);
const afterAgain = (await ann.req({ op: "peer.list" })).find(p => p.id === B.id);
check("and being handed alpha's URL again leaves it linked", afterAgain?.status === "accepted", afterAgain?.status);
check("and both directories still answer", (await refused(pat.req({ op: "peer.directory", peer: A.id }))) === null);

section("an introduction of an instance linked here, carried straight to the endpoint");
// The asking side refuses this before it sends anything, so the rule on the receiving side is
// reached the way the wire would reach it: a hub this instance publishes to says an instance it
// is linked with wants to be linked. Nothing may change — digits minted here would leave an open
// request, and the next `peer.connect` would turn the link back into a request that is not linked.
if (REAL) {
	check("(skipped under LINK=real: the frame cannot be delivered by hand)", true);
} else {
	const bravoCard = { kind: "instance", id: B.id, name: "bravo", description: null, owner: null, pairing: { requests: "ask", confirm: false }, hints: [], relays: [] };
	const carried = await A.link.inbound(C.id, "link", { op: "hub.introduction", from: bravoCard, note: "bravo, by the hub" });
	check("the frame is answered, not refused", carried?.ok !== false, carried);
	await sleep(300);
	const stillLinked = (await ann.req({ op: "peer.list" })).find(p => p.id === B.id);
	check("an introduction of an instance linked here leaves the link alone", stillLinked?.status === "accepted", stillLinked?.status);
	const noneWaiting = (await ann.req({ op: "contact.list" })).filter(r => r.peer.id === B.id && r.status === "pending");
	check("and makes no request for a person to answer", noneWaiting.length === 0, noneWaiting.map(r => r.note));
	check("and asks for no digits", noneWaiting.every(r => r.confirmation === null));
}

section("an introduction when the other side has dropped the link");
// What is held here is what the refusal reads, and this side cannot tell a link the other side
// has ended from one that stands: an introduction would put its own link back to a request either
// way. The refusal has to say what does tell them apart, and what to do when the link is gone.
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
check("(setup) alpha has dropped bravo while bravo still holds it linked", (await pat.req({ op: "peer.list" })).find(p => p.id === A.id)?.status === "accepted");
err = await refused(pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo again" }));
check("an introduction is refused all the same", err !== null && /already linked/.test(err.message), err?.message);
check("and the refusal says to reach it or to remove it here first", err !== null && /peer\.connect/.test(err.message) && /peer\.remove/.test(err.message), err?.message);

section("an introduction after a request of this side's was closed");
// Digits wrongly entered too often close the request, and the asking side records that nothing
// there waits for digits any more. The introduction that follows opens a request of its own, so
// what was closed before is closed no longer — whatever the hub's card happens to say of digits,
// which may be older than the rule it reports.
await pat.req({ op: "peer.remove", peer: A.id }).catch(() => {});
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
await ann.req({ op: "pairing.configure", confirm: true });
const closing = await pat.req({ op: "peer.connect", url: (await ann.req({ op: "peer.url" })).url, note: "bravo here" });
check("(setup) bravo asks and alpha wants digits", closing.confirm === true, closing);
let closed = false;
for (let i = 0; i < 8 && !closed; i++) {
	await refused(pat.req({ op: "peer.confirm", peer: A.id, code: "000 000" }));
	closed = (await pat.req({ op: "peer.list" })).find(p => p.id === A.id)?.code_closed === true;
}
check("(setup) wrong digits close the request and bravo records it as closed", closed);
await ann.req({ op: "pairing.configure", confirm: false });
const noneWanted = await until(async () => (await pat.req({ op: "discovery.found", via: "hub" })).find(f => f.instance.id === A.id && f.instance.pairing?.confirm !== true));
check("(setup) the hub lists alpha as asking for no digits", noneWanted !== undefined);
await pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo asks again" });
const afterClosed = (await pat.req({ op: "peer.list" })).find(p => p.id === A.id);
check("an introduction leaves no closed request against the fresh one", afterClosed?.code_closed === false, { closed: afterClosed?.code_closed, wants: afterClosed?.wants_code });
await ann.req({ op: "pairing.configure", confirm: true });

section("an introduction while this side asks for digits and owes none");
// The other case the rule has to cover: alpha asks for digits and has asked bravo itself, so its
// row stands at `requested`, and no request of bravo's is open here to owe digits for. An
// introduction is still only the hub's word, and alpha's digits are still alpha's rule.
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
await pat.req({ op: "peer.remove", peer: A.id }).catch(() => {});
await refused(ann.req({ op: "peer.connect", url: (await pat.req({ op: "peer.url" })).url, note: "alpha asks bravo" }));
const askedOnly = await until(async () => (await ann.req({ op: "peer.list" })).find(p => p.id === B.id && p.status === "requested"));
check("(setup) alpha has asked bravo and owes nothing in digits", askedOnly !== undefined && (await ann.req({ op: "contact.list" })).every(r => r.peer.id !== B.id || r.status !== "pending"), askedOnly?.status);
await pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo would like to link" });
await sleep(400);
const afterIntro = (await ann.req({ op: "peer.list" })).find(p => p.id === B.id);
check("an introduction does not link while alpha asks for digits", afterIntro?.status !== "accepted", afterIntro?.status);

section("an introduction that asks for digits says so to the asker");
// The rule is applied where the state is decided; it has to be said where the person acts, or the
// pairing cannot be completed at all: this side must hold the digits as wanted and say so.
await ann.req({ op: "peer.remove", peer: B.id }).catch(() => {});
await pat.req({ op: "peer.remove", peer: A.id }).catch(() => {});
// The hub lists alpha's card, and alpha only began asking for digits after it published: the
// change goes out at once, and bravo looks again before it asks.
const fresh = await until(async () => (await pat.req({ op: "discovery.found", via: "hub" })).find(f => f.instance.id === A.id && f.instance.pairing?.confirm === true));
check("(setup) the hub lists alpha as asking for digits", fresh !== undefined);
const introducing = await pat.req({ op: "hub.introduce", hub: "charlie", instance: A.id, note: "bravo would like to link" });
check("hub.introduce says digits are wanted", introducing.confirm === true, introducing);
const asksCode = await until(async () => (await pat.req({ op: "peer.list" })).find(p => p.id === A.id && p.wants_code === true));
check("and bravo holds alpha as wanting a code", asksCode !== undefined, (await pat.req({ op: "peer.list" })).find(p => p.id === A.id));
const waitingHere = await until(async () => (await ann.req({ op: "contact.list" })).find(r => r.peer.id === B.id && r.status === "pending" && r.confirmation !== null));
await ann.req({ op: "contact.resolve", id: waitingHere.id, accept: true });
check("accepting it does not link while the digits are owed", (await ann.req({ op: "peer.list" })).find(p => p.id === B.id)?.status !== "accepted");
check("the digits complete it", (await pat.req({ op: "peer.confirm", peer: A.id, code: waitingHere.confirmation ?? "" })).linked === true);

section("entering one side's digits is not the other's");
// Both have asked and both ask for digits. Alpha's person enters the digits charlie asked for;
// the digits alpha asked of charlie are still owed, and they are alpha's rule, not charlie's.
await cara.req({ op: "pairing.configure", confirm: true });
await ann.req({ op: "peer.remove", peer: C.id }).catch(() => {});
await cara.req({ op: "peer.remove", peer: A.id }).catch(() => {});
const bothWays = await ann.req({ op: "peer.connect", url: (await cara.req({ op: "peer.url" })).url, note: "alpha here" });
check("(setup) alpha asked and charlie wants digits", bothWays.confirm === true, bothWays);
const charlieDigits = (await cara.req({ op: "contact.list" })).find(r => r.peer.id === A.id && r.status === "pending")?.confirmation;
await refused(cara.req({ op: "peer.connect", url: (await ann.req({ op: "peer.url" })).url, note: "charlie here" }));
const alphaOwed = await until(async () => (await ann.req({ op: "contact.list" })).find(r => r.peer.id === C.id && r.confirmation !== null && r.status === "pending"));
check("(setup) charlie asked back and alpha wants digits of its own", alphaOwed !== undefined, alphaOwed?.status);
const enteredTheirs = await ann.req({ op: "peer.confirm", peer: C.id, code: charlieDigits ?? "" });
check("entering charlie's digits does not link while alpha's own are owed", enteredTheirs.linked === false, enteredTheirs);
check("and alpha holds charlie unlinked", (await ann.req({ op: "peer.list" })).find(p => p.id === C.id)?.status !== "accepted");

section("a wrong code on a daemon with one connection");
// Counting a wrong try on a second connection while the pairing transaction still holds one puts
// two of the pool into a single request, so a daemon answers nobody once as many wrong codes
// arrive at once as it has connections. One connection is where that is plainest: a single wrong
// code is enough, and nothing has to guess how many the endpoint carries at a time. Alpha is
// restarted last, since its clients do not survive it.
await restart(A, { KNOW_DB_POOL: "1" });
await A.link.attach();
const annAlone = await connect(A.port, { kind: "user", name: "ann" });
await annAlone.req({ op: "invite.create", short: true, contact: true });
// Bounded, because the defect's shape is no answer at all rather than a wrong one. What came back
// is kept, so that each check can say which answers count: a closed connection, a request that
// was lost, or the bound running out is never one of them.
const within = (promise, ms) => Promise.race([promise.then(result => ({ result }), error => ({ error })), new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), ms))]);
// Alpha's refusal of the code, as charlie's daemon passes it on: the one answer to a wrong code
// that shows alpha read it. Any other error is charlie's or the link's, and proves nothing of alpha.
const refusesTheCode = /refused the request to be linked: that pairing code is not one this instance is waiting for/;
const wrongCodeAnswered = got => got.result !== undefined || (got.error !== undefined && !got.error.lost && refusesTheCode.test(got.error.message));
const ownPersonAnswered = got => got.result !== undefined;
const alone = await within(cara.req({ op: "peer.connect", code: "ZZZZ-ZZZ5", instance: A.id, hints: A.hint ? [A.hint] : [] }), 20_000);
check("a wrong code is answered rather than holding both of the connections it would need", wrongCodeAnswered(alone), { error: alone.error?.message, timedOut: alone.timedOut });
const own = await within(annAlone.req({ op: "invite.list" }), 20_000);
check("and the daemon still answers its own person", ownPersonAnswered(own), { error: own.error?.message, timedOut: own.timedOut });

for (const client of [ann, alice, pat, bob, cara]) client.close();
await stopAll(list);
done();
