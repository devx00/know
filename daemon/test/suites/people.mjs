// Phases 1 and 2: addresses, the main agent's handle, person keys, one conversation over a
// person's instances, the inbox, blocks, notifications, hand-offs. Three instances:
// alpha (ann; agents pa, pz), bravo and charlie (both pat's; agents pb, pc).
// Run with `bun daemon/test/run.mjs people` (LINK=real runs it over real know-link endpoints).
import { check, connect, done, instances, linkBy, refused, section, setDown, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie"]);
/** The message `id` as it was pushed to `client` (a person's `watch` or an agent's inbox), or null. */
const pushed = async (client, id, ms) => (await client.push(p => (p.push === "message" || (p.push === "activity" && p.kind === "message")) && p.message.id === id, ms))?.message ?? null;
const [A, B, C] = list;

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the main agent's handle and old forms");
const ann = await connect(A.port, { kind: "user", name: "ann" });
const alice = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann" });
check("main agent handle is the project", alice.me.handle === "pa" && alice.me.name === "main", alice.me);
const alice2 = await connect(A.port, { kind: "agent", project: "pa", name: "main" }, { owner: "ann" });
check("hello with name main lands on the main agent", alice2.me.id === alice.me.id, alice2.me);
alice2.close();
const second = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann", exclusive: true });
check("a second concurrent session of the main agent is <project>/2", second.me.handle === "pa/2", second.me);
const third = await connect(A.port, { kind: "agent", project: "pa" }, { owner: "ann", exclusive: true });
check("a third is <project>/3", third.me.handle === "pa/3", third.me);
third.close();
const review = await connect(A.port, { kind: "agent", project: "pa", name: "review" }, { owner: "ann" });
check("a named agent keeps <project>/<name>", review.me.handle === "pa/review", review.me);
const review2 = await connect(A.port, { kind: "agent", project: "pa", name: "review" }, { owner: "ann", exclusive: true });
check("its second session is <project>/<name>-2", review2.me.handle === "pa/review-2", review2.me);
review2.close();
const zed = await connect(A.port, { kind: "agent", project: "pz" }, { owner: "ann" });

const resolve = (client, address) => client.req({ op: "address.resolve", address });
for (const form of ["pa", "pa/main", "@pa", "@pa/main", alice.me.id, `@${alice.me.id}`, "@ann:alpha/pa", "@ann:alpha/pa/main"]) {
	const got = await refused(resolve(ann, form).then(r => { if (r.principal.id !== alice.me.id) throw new Error(`resolved to ${r.principal.handle}`); }));
	check(`${form} names the main agent`, got === null, got?.message);
}
for (const form of ["@ann", "ann", "user/ann", "@ann:alpha", `@${ann.me.id}`]) {
	const got = await refused(resolve(alice, form).then(r => { if (r.principal.id !== ann.me.id) throw new Error(`resolved to ${r.principal.handle}`); }));
	check(`${form} names the person`, got === null, got?.message);
}
check("pa/review resolves", (await resolve(ann, "pa/review")).principal.id === review.me.id);
check("@pa/review resolves", (await resolve(ann, "@pa/review")).principal.id === review.me.id);
check("@ann:alpha/pa/review resolves", (await resolve(ann, "@ann:alpha/pa/review")).principal.id === review.me.id);
let err = await refused(resolve(ann, "@zoe:alpha/pa"));
check("an agent under the wrong owner is refused with the right one named", err !== null && /ann/.test(err.message), err?.message);
err = await refused(resolve(ann, "@nobody"));
check("an unknown name says what to do", err !== null && /nobody/.test(err.message), err?.message);
err = await refused(resolve(ann, "@ann:nowhere"));
check("an unknown instance is said", err !== null && /nowhere/.test(err.message), err?.message);
const canonical = await resolve(ann, "pa/main");
check("the canonical address of a local agent", canonical.address === "@pa", canonical.address);
check("the canonical address of a local person", (await resolve(ann, "ann")).address === "@ann");

err = await refused(connect(A.port, { kind: "agent", project: "ann" }, { owner: "ann" }));
check("a project named like a person is refused", err !== null && /ann/.test(err.message) && /person/.test(err.message), err?.message);
// An instance has one person, so a person named like a project of it can now only come of
// renaming the one person it has.
err = await refused(ann.req({ op: "owner.set", name: "pa" }));
check("renaming this instance's person to a project's name is refused", err !== null && /project/.test(err.message), err?.message);
err = await refused(connect(A.port, { kind: "user", name: "zoe" }));
check("a second person of this instance is refused, naming whose instance it is", err !== null && /one person/.test(err.message) && /user\/ann/.test(err.message), err?.message);
err = await refused(ann.req({ op: "principal.rename", principal: "pa/review", handle: "ann" }));
check("a rename into a person's name is refused", err !== null, err?.message);
const renamed = await ann.req({ op: "principal.rename", principal: "pa/2", handle: "px" });
check("a rename to a bare project makes its main agent", renamed.handle === "px" && renamed.name === "main", renamed);
second.close();

// Selectors: old `<project>/main` is stored as `<project>`, which is the main agent alone.
await alice.req({ op: "type.define", name: "fact", description: "something that is so", schema: { type: "object", properties: { statement: { type: "string" } }, required: ["statement"] } });
const put = await alice.req({ op: "entry.put", type: "fact", topic: "t", title: "main only", data: { statement: "for the main agent of pa" }, scope: ["pa/main"] });
const got = await alice.req({ op: "entry.get", id: put.id });
check("scope pa/main is stored as pa", JSON.stringify(got.scope) === JSON.stringify(["pa"]), got.scope);
err = (await review.req({ op: "entry.get", id: put.id })).restricted ? true : null;
check("scope pa admits the main agent only", err !== null, "pa/review read it");
const wide = await alice.req({ op: "entry.put", type: "fact", topic: "t", title: "whole project", data: { statement: "for all of pa" }, scope: ["pa/*"] });
check("scope pa/* admits a named agent", (await review.req({ op: "entry.get", id: wide.id })).id === wide.id);
const dmLocal = await alice.req({ op: "channel.direct", with: ["pa/review"] });
check("a direct channel by handle", dmLocal.participants.some(p => p.id === review.me.id));
const dmOld = await review.req({ op: "channel.direct", with: ["pa/main"] });
check("the old handle reaches the same channel", dmOld.name === dmLocal.name, [dmOld.name, dmLocal.name]);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("linking three instances");
const patB = await connect(B.port, { kind: "user", name: "pat" });
await patB.req({ op: "watch" });
const bob = await connect(B.port, { kind: "agent", project: "pb" }, { owner: "pat" });
const patC = await connect(C.port, { kind: "user", name: "pat" });
await patC.req({ op: "watch" });
const cara = await connect(C.port, { kind: "agent", project: "pc" }, { owner: "pat" });
const open = { contact: true, agents: "all" };
let linked = await linkBy(patB, ann, open);
check("alpha–bravo linked", linked.accepted === true, linked);
await ann.req({ op: "peer.grant", peer: "bravo", ...open });
linked = await linkBy(patC, ann, open);
check("alpha–charlie linked", linked.accepted === true, linked);
await ann.req({ op: "peer.grant", peer: "charlie", ...open });
linked = await linkBy(patB, patC, open);
check("bravo–charlie linked", linked.accepted === true, linked);
await patC.req({ op: "peer.grant", peer: "bravo", ...open });
await ann.req({ op: "peer.directory", peer: "bravo" });
await ann.req({ op: "peer.directory", peer: "charlie" });

section("addresses across instances, before any key");
err = await refused(resolve(alice, "@pat"));
check("two people of one name are ambiguous, with the candidates", err !== null && /@pat:bravo/.test(err.message) && /@pat:charlie/.test(err.message), err?.message);
const patAtB = await resolve(alice, "@pat:bravo");
check("@pat:bravo is pat of bravo", patAtB.principal.kind === "user" && patAtB.principal.home === B.id && patAtB.person === null, patAtB);
const bobSeen = await resolve(alice, "@pat:bravo/pb");
check("@pat:bravo/pb is their agent", bobSeen.principal.id === bob.me.id, bobSeen.principal);
check("pb@bravo still resolves", (await resolve(alice, "pb@bravo")).principal.id === bob.me.id);
check("pb/main@bravo still resolves", (await resolve(alice, "pb/main@bravo")).principal.id === bob.me.id);
err = await refused(resolve(alice, "@ann:bravo/pb"));
check("an agent of another owner is refused", err !== null && /pat/.test(err.message), err?.message);
let peersB = await patB.req({ op: "peer.list" });
check("before a key, charlie is a peer of bravo by word", peersB.find(p => p.name === "charlie")?.proven === false, peersB.map(p => [p.name, p.tier, p.proven]));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("person keys and certificates");
err = await refused(bob.req({ op: "person.create" }));
check("an agent cannot make a person key", err !== null, err?.message);
const made = await patB.req({ op: "person.create" });
check("person.create gives a key held here", made.holds_key === true && made.instances.length === 1 && made.instances[0].here === true && /^[0-9a-f]{64}$/.test(made.key), made);
err = await refused(patB.req({ op: "person.create" }));
check("a second key is refused", err !== null && /already/.test(err.message), err?.message);
const cert = await patB.req({ op: "person.certify", instance: "charlie" });
check("person.certify signs and sends", cert.sent === true && cert.certificate.includes("."), cert);
const offered = await until(async () => { const s = await patC.req({ op: "person.status" }); return s.offers.length === 1 ? s : null; });
check("the offer waits on charlie for its person", offered?.offers[0]?.person.id === made.id && offered.offers[0].from.id === B.id && offered.person === null, offered);
check("an offer alone changes nothing", (await patC.req({ op: "peer.list" })).find(p => p.name === "bravo")?.tier === "peer");
err = await refused(cara.req({ op: "person.adopt" }));
check("an agent cannot adopt", err !== null, err?.message);
const adopted = await patC.req({ op: "person.adopt" });
check("person.adopt binds charlie's pat to the key", adopted.id === made.id && adopted.holds_key === false && adopted.instances.length === 2, adopted);
const provenB = await until(async () => { const p = (await patB.req({ op: "peer.list" })).find(p => p.name === "charlie"); return p?.proven ? p : null; });
check("bravo sees charlie as proven mine", provenB?.tier === "mine" && provenB.proven === true && provenB.person?.id === made.id, provenB);
const provenC = await until(async () => { const p = (await patC.req({ op: "peer.list" })).find(p => p.name === "bravo"); return p?.proven ? p : null; });
check("charlie sees bravo as proven mine", provenC?.tier === "mine" && provenC.proven === true, provenC);
const known = await until(async () => { const l = await ann.req({ op: "person.list" }); return l[0]?.instances.filter(i => i.linked).length === 2 ? l : null; });
check("alpha knows pat's two instances", known?.length === 1 && known[0].id === made.id && known[0].holds_key === false && known[0].local === null, known);
// Pat's two instances are pat's own, not alpha's: a bare name does not cross to them, however
// certainly they are one person. Alpha names pat with an instance, and gets the person either way.
const patNow = await refused(resolve(alice, "@pat"));
check("a bare @pat does not reach another person's instances", patNow !== null && patNow.message.includes("@pat:bravo") && patNow.message.includes("@pat:charlie"), patNow?.message);
const patThere = await resolve(alice, "@pat:bravo");
check("@pat:<instance> is that one person", patThere.person?.id === made.id, patThere);
check("pat's alpha peers are not mine", (await ann.req({ op: "peer.list" })).every(p => p.tier === "peer" && p.proven === false));
const exported = await patB.req({ op: "person.export" });
check("person.export gives the secret", /^know-person-1:[0-9a-f]{64}$/.test(exported.secret), "format");
err = await refused(patC.req({ op: "person.export" }));
check("an instance without the key cannot export", err !== null, err?.message);

// A forged certificate: signed by another key for pat's person.
err = await refused(patC.req({ op: "person.adopt", certificate: `${cert.certificate.split(".")[0]}.${"A".repeat(86)}` }));
check("a certificate with a bad signature is refused", err !== null && /signature|sign/.test(err.message), err?.message);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("one conversation on every instance");
const notifierB = await connect(B.port, { kind: "user", name: "pat" });
const waitingAtStart = await notifierB.req({ op: "notify.watch" });
check("notify.watch answers with what waits (nothing)", Array.isArray(waitingAtStart) && waitingAtStart.length === 0, waitingAtStart);
err = await refused(bob.req({ op: "notify.watch" }));
check("notify.watch is for people", err !== null, err?.message);

// Named with an instance, since pat's instances are not alice's; the person is the same either way,
// so the conversation still reaches every instance known for them.
const conv = await alice.req({ op: "channel.direct", with: ["@pat:bravo"] });
check("the conversation names pat on both instances", conv.participants.filter(p => p.kind === "user" && p.name === "pat").length === 2, conv.participants.map(p => p.handle));
const first = await alice.req({ op: "channel.post", channel: conv.name, body: "hello pat, from alice" });
const atB = await pushed(patB, first.id);
const atC = await pushed(patC, first.id);
check("both instances got the message, same id and channel", atB?.channel === conv.name && atC?.channel === conv.name, [atB?.channel, atC?.channel, conv.name]);
const inboxB = await until(async () => { const l = await patB.req({ op: "inbox.list" }); return l.length ? l : null; });
const inboxC = await until(async () => { const l = await patC.req({ op: "inbox.list" }); return l.length ? l : null; });
check("an inbox item on bravo", inboxB?.[0]?.state === "new" && inboxB[0].from.id === alice.me.id && inboxB[0].last.id === first.id && inboxB[0].messages === 1, inboxB);
// A message whose recipients name the person is theirs to answer: it waits, and the notifier is
// given the choices for it. What they only read along in does not (see the `system` suite).
check("which waits for them", inboxB?.[0]?.asks === true, inboxB?.[0]);
check("an inbox item on charlie", inboxC?.[0]?.state === "new" && inboxC[0].channel === conv.name, inboxC);
const told = await notifierB.push(p => p.push === "notify" && p.notification.kind === "message");
check(
	"the notifier is told, with actions",
	told?.notification.id === inboxB?.[0]?.id && told.notification.asks === true && ["respond", "dismiss", "block", "hand"].every(a => told.notification.actions.some(x => x.id === a)),
	told?.notification,
);
check("each action names its request", told?.notification.actions.find(a => a.id === "respond")?.op === "inbox.respond" && told.notification.actions.find(a => a.id === "respond").params.id === inboxB[0].id, told?.notification.actions);
check("bob has no inbox", (await refused(bob.req({ op: "inbox.list" }))) !== null);
check("unread on both", (await patB.req({ op: "channel.list", kind: "direct" })).find(c => c.name === conv.name)?.unread === 1 && (await patC.req({ op: "channel.list", kind: "direct" })).find(c => c.name === conv.name)?.unread === 1);

// The answer from one instance is the person's: the sender gets it, the other instance holds it and its item is answered.
const answered = await patC.req({ op: "inbox.respond", id: inboxC[0].id, body: "pat here, answering from charlie" });
check("inbox.respond marks the item answered", answered.state === "answered", answered);
const reply = await alice.push(p => p.push === "message" && p.message.body.includes("answering from charlie"));
check("the sender gets the answer in the same channel", reply?.channel === conv.name && reply.message.created_by.name === "pat", reply);
const mirrored = await until(async () => (await patB.req({ op: "channel.history", channel: conv.name })).find(m => m.body.includes("answering from charlie")));
check("the other instance holds the answer", mirrored?.id === reply?.message.id, mirrored);
const itemB = await until(async () => (await patB.req({ op: "inbox.list", state: "all" })).find(i => i.state === "answered"));
check("the item on the other instance is answered", itemB?.state === "answered", itemB);
const retracted = await notifierB.push(p => p.push === "notify" && p.notification.id === inboxB[0].id && p.notification.actions.length === 0);
check("the notification is taken back", retracted !== null);
check("answered clears unread on the other instance", (await until(async () => (await patB.req({ op: "channel.list", kind: "direct" })).find(c => c.name === conv.name)?.unread === 0)) === true);

// Read state is shared: read on bravo, read on charlie.
const next = await alice.req({ op: "channel.post", channel: conv.name, body: "second message" });
await pushed(patB, next.id);
await pushed(patC, next.id);
check("a new message is a new item on charlie", (await until(async () => (await patC.req({ op: "inbox.list" }))[0]?.state === "new")) === true);
const secondB = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === conv.name));
check("and on bravo, apart from the answered one", secondB !== undefined && secondB.id !== inboxB[0].id && secondB.messages === 1, secondB);
const seqB = (await patB.req({ op: "channel.history", channel: conv.name })).find(m => m.id === next.id).seq;
await patB.req({ op: "channel.ack", channel: conv.name, seq: seqB });
check("read on bravo is read on charlie", (await until(async () => (await patC.req({ op: "channel.list", kind: "direct" })).find(c => c.name === conv.name)?.unread === 0)) === true, await patC.req({ op: "channel.list", kind: "direct" }));
const dismissed = await patB.req({ op: "inbox.dismiss", id: secondB.id });
check("inbox.dismiss", dismissed.state === "dismissed", dismissed);
check("dismissed on bravo is dismissed on charlie", (await until(async () => (await patC.req({ op: "inbox.list", state: "all" })).some(i => i.state === "dismissed"))) === true, await patC.req({ op: "inbox.list", state: "all" }));
check("open list is empty after dismissal", (await patB.req({ op: "inbox.list" })).length === 0);

section("one instance away");
await setDown(C, true);
const whileAway = await alice.req({ op: "channel.post", channel: conv.name, body: "sent while charlie is away" });
check("posted with charlie named undelivered", whileAway.undelivered?.length === 1 && whileAway.undelivered[0] === C.id, whileAway.undelivered);
check("bravo has it at once", (await pushed(patB, whileAway.id)) !== null);
// A conversation opened while one instance is away: the instance that is there takes it, the other gets it later.
const zedConv = await zed.req({ op: "channel.direct", with: ["@pat:bravo"] });
check("a new conversation opens with one instance away", zedConv.participants.filter(p => p.name === "pat").length === 2, zedConv.participants.map(p => p.handle));
const zedFirst = await zed.req({ op: "channel.post", channel: zedConv.name, body: "zed to pat, charlie away" });
check("bravo has the new conversation", (await pushed(patB, zedFirst.id)) !== null);
await setDown(C, false);
check("charlie gets what was sent while away", (await pushed(patC, whileAway.id, 40000)) !== null);
check("charlie gets the conversation opened while away", (await pushed(patC, zedFirst.id, 40000))?.channel === zedConv.name);

section("a person's own agents and instances");
// bob (bravo) writes to pat: pat is one person on bravo and charlie.
const own = await bob.req({ op: "channel.direct", with: ["@pat"] });
const ownPost = await bob.req({ op: "channel.post", channel: own.name, body: "bob to pat" });
check("pat on charlie gets their agent's message", (await pushed(patC, ownPost.id))?.channel === own.name);
// The inbox item is written on each instance as the message lands there, so wait for both, not for charlie alone.
const inboxBoth = await until(async () => (await patC.req({ op: "inbox.list" })).some(i => i.channel === own.name) && (await patB.req({ op: "inbox.list" })).some(i => i.channel === own.name));
check("it is in the inbox on both", inboxBoth === true);
// An agent that works for pat taking part means the conversation is the agent's, not the inbox's.
const forAgent = await alice.req({ op: "channel.direct", with: ["pb@bravo"] });
const toAgent = await alice.req({ op: "channel.post", channel: forAgent.name, body: "alice to bob" });
check("bob gets it", (await pushed(bob, toAgent.id)) !== null);
await sleep(300);
check("a conversation with one's agent is not an inbox item", !(await patB.req({ op: "inbox.list", state: "all" })).some(i => i.channel === forAgent.name));

// ───────────────────────────────────────────────────────────────────────────────────────────
section("handing to an agent");
const more = await alice.req({ op: "channel.post", channel: conv.name, body: "please look at the build" });
await pushed(patB, more.id);
const item = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === conv.name && i.state === "new"));
err = await refused(patB.req({ op: "inbox.hand", id: item.id, to: "@pat" }));
check("an item is not handed to a person", err !== null, err?.message);
// bob has something of its own waiting for pat, in the channel the brief will land in.
const asking = await bob.req({ op: "channel.post", channel: own.name, body: "bob asks pat something of its own" });
await pushed(patB, asking.id);
const bobItem = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === own.name && i.state === "new"));
check("(setup) bob's own message waits for pat", bobItem !== undefined);
const handed = await patB.req({ op: "inbox.hand", id: item.id, to: "pb", prompt: "answer politely" });
check("inbox.hand to an agent", handed.state === "handed" && handed.handed_to?.id === bob.me.id && handed.prompt === "answer politely", handed);
const brief = await bob.push(p => p.push === "message" && p.message.body.startsWith("[hand-off]"));
// The brief lands in pat's conversation with bob, where bob's own message still waits: it is the
// instance writing for pat, not pat answering bob, so what waits there is untouched.
await sleep(400);
const stillWaiting = (await patB.req({ op: "inbox.list", state: "all" })).find(i => i.id === bobItem.id);
check("handing one item does not answer the conversation the brief lands in", stillWaiting?.state === "new", stillWaiting?.state ?? "gone");
const lines = brief?.message.body.split("\n") ?? [];
check("the agent gets the brief", lines[0] === "[hand-off] user/pat hands you a conversation with pa@alpha to deal with." && lines[1] === `item: ${item.id}` && lines[2] === `from: pa@alpha (${alice.me.id})` && lines[3] === `channel: ${conv.name}` && lines[4] === "instruction: answer politely", lines.slice(0, 6));
check("the brief carries the conversation", lines.some(l => /^pa@alpha at .*: please look at the build$/.test(l)), lines);
check("handed on bravo is handed on charlie", (await until(async () => (await patC.req({ op: "inbox.list", state: "all" })).find(i => i.channel === conv.name)?.state === "handed")) === true);

section("handing to a new session");
const starter = await connect(B.port, { kind: "user", name: "pat" });
check("handoff.watch answers with what waits (nothing)", (await starter.req({ op: "handoff.watch" })).length === 0);
const again = await alice.req({ op: "channel.post", channel: conv.name, body: "and the tests" });
await pushed(patB, again.id);
const item2 = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === conv.name && i.state === "new"));
const handed2 = await patB.req({ op: "inbox.hand", id: item2.id, session: { project: "pb", cwd: "/work/pb" }, prompt: "run them" });
check("inbox.hand without `to` waits for a session", handed2.state === "handed" && handed2.handed_to === null && typeof handed2.handoff === "string", handed2);
const handoffPush = await starter.push(p => p.push === "handoff");
check("the starter is told", handoffPush?.handoff.id === handed2.handoff && handoffPush.handoff.status === "pending" && handoffPush.handoff.project === "pb" && handoffPush.handoff.cwd === "/work/pb" && handoffPush.handoff.prompt === "run them" && handoffPush.handoff.brief.startsWith("[hand-off]"), handoffPush?.handoff);
check("handoff.list shows it", (await starter.req({ op: "handoff.list" })).some(h => h.id === handed2.handoff));
const claimed = await starter.req({ op: "handoff.claim", id: handed2.handoff, host: "laptop" });
check("handoff.claim", claimed.status === "claimed" && claimed.host === "laptop", claimed);
err = await refused(starter.req({ op: "handoff.claim", id: handed2.handoff, host: "desktop" }));
check("a second claim is refused, naming who has it", err !== null && /laptop/.test(err.message), err?.message);
const fresh = await connect(B.port, { kind: "agent", project: "pb", name: "handoff" }, { owner: "pat" });
const started = await starter.req({ op: "handoff.report", id: handed2.handoff, started: fresh.me.id });
check("handoff.report started", started.status === "started" && started.session?.id === fresh.me.id, started);
check("the item names the session", (await patB.req({ op: "inbox.list", state: "all" })).find(i => i.id === item2.id)?.handed_to?.id === fresh.me.id);
// A hand-off that fails gives the item back.
const third3 = await alice.req({ op: "channel.post", channel: conv.name, body: "one more" });
await pushed(patB, third3.id);
const item3 = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === conv.name && i.state === "new"));
const handed3 = await patB.req({ op: "inbox.hand", id: item3.id });
await starter.req({ op: "handoff.claim", id: handed3.handoff, host: "laptop" });
const failedReport = await starter.req({ op: "handoff.report", id: handed3.handoff, failed: "no terminal" });
check("handoff.report failed", failedReport.status === "failed" && failedReport.error === "no terminal", failedReport);
check("a failed hand-off gives the item back", (await patB.req({ op: "inbox.list" })).find(i => i.id === item3.id)?.state === "new", await patB.req({ op: "inbox.list", state: "all" }));
err = await refused(bob.req({ op: "handoff.watch" }));
check("handoff.watch is for people", err !== null, err?.message);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("blocks");
const zitem = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === zedConv.name));
const blockedItem = await patB.req({ op: "inbox.dismiss", id: zitem.id, block: { what: "principal", for_seconds: 3600, reason: "noise" } });
check("dismiss with a block", blockedItem.state === "dismissed");
let blocks = await patB.req({ op: "block.list" });
check("block.list shows it, with its end", blocks.length === 1 && blocks[0].what === "principal" && blocks[0].principal?.id === zed.me.id && blocks[0].expires !== null && blocks[0].active && blocks[0].reason === "noise", blocks);
// pat's other instance still takes zed's messages: the block is bravo's.
const zedAgain = await zed.req({ op: "channel.post", channel: zedConv.name, body: "zed again" });
check("charlie still gets it", (await pushed(patC, zedAgain.id)) !== null);
await sleep(300);
check("bravo did not take it", !(await patB.req({ op: "channel.history", channel: zedConv.name })).some(m => m.id === zedAgain.id));
const logB = await patB.req({ op: "peer.log", peer: "alpha" });
check("the refusal is logged", logB.some(l => l.allowed === false && /block/.test(l.reason ?? "")), logB.slice(0, 4));
// Blocked on every instance, the sender is told.
const blockC = await patC.req({ op: "block.create", principal: zed.me.id });
check("block.create without an end", blockC.expires === null && blockC.active, blockC);
err = await refused(zed.req({ op: "channel.post", channel: zedConv.name, body: "zed a third time" }));
check("blocked everywhere, the post is refused and says so", err !== null && /block/.test(err.message) && /Nothing was posted/.test(err.message), err?.message);
check("alice is not blocked", (await refused(alice.req({ op: "channel.post", channel: conv.name, body: "alice still gets through" }))) === null);
const lifted = await patC.req({ op: "block.lift", id: blockC.id });
check("block.lift", lifted.active === false && lifted.lifted_at !== null, lifted);
check("lifted, the post goes through", (await refused(zed.req({ op: "channel.post", channel: zedConv.name, body: "zed after the lift" }))) === null);
check("a lifted block is listed only with all", (await patC.req({ op: "block.list" })).length === 0 && (await patC.req({ op: "block.list", all: true })).length === 1);
// A person block covers their agents; an instance block covers everything from it.
const personBlock = await patC.req({ op: "block.create", person: "@ann:alpha", for_seconds: 600 });
check("a person block", personBlock.what === "person" && personBlock.person === null && personBlock.principal?.name === "ann", personBlock);
await sleep(100);
const aliceBlocked = await alice.req({ op: "channel.post", channel: conv.name, body: "does charlie take this" });
await pushed(patB, aliceBlocked.id);
await sleep(400);
check("a person block covers the person's agents", !(await patC.req({ op: "channel.history", channel: conv.name })).some(m => m.id === aliceBlocked.id));
await patC.req({ op: "block.lift", id: personBlock.id });
// The same person named by their person key, which is how `know block <key> --person` names one
// this instance knows only from a certificate: it has to stop their linked traffic all the same.
const keyBlock = await ann.req({ op: "block.create", person: made.key, for_seconds: 600 });
check("a person is blocked by their person key", keyBlock.what === "person", keyBlock);
await sleep(100);
err = await refused(patB.req({ op: "channel.post", channel: zedConv.name, body: "does alpha take this" }));
check("a key block stops the person's linked traffic too", err !== null && /block/.test(err.message), err?.message);
await ann.req({ op: "block.lift", id: keyBlock.id });
check("lifted, their traffic goes through again", (await refused(patB.req({ op: "channel.post", channel: zedConv.name, body: "alpha takes this" }))) === null);
const instanceBlock = await patC.req({ op: "block.create", instance: "alpha" });
check("an instance block", instanceBlock.what === "instance" && instanceBlock.instance?.id === A.id, instanceBlock);
err = await refused(ann.req({ op: "peer.directory", peer: "charlie" }));
check("a blocked instance is refused at the door", err !== null && /your instance is blocked/.test(err.message), err?.message);
check("and the refusal is logged there", (await patC.req({ op: "peer.log", peer: "alpha" })).some(l => l.allowed === false && /instance is blocked/.test(l.reason ?? "") && l.op === "peer.directory"));
await patC.req({ op: "block.lift", id: instanceBlock.id });
check("lifted, the door opens", (await refused(ann.req({ op: "peer.directory", peer: "charlie" }))) === null);
err = await refused(patC.req({ op: "block.create", principal: zed.me.id, instance: "alpha" }));
check("a block names exactly one thing", err !== null, err?.message);
err = await refused(bob.req({ op: "block.create", principal: zed.me.id }));
check("blocks are for people", err !== null, err?.message);
// A block that ended no longer blocks.
const short = await patC.req({ op: "block.create", principal: zed.me.id, for_seconds: 60 });
check("a block with an end is listed until then", short.expires !== null && (await patC.req({ op: "block.list" })).some(b => b.id === short.id));
await patC.req({ op: "block.lift", id: short.id });

// A local sender who is blocked: an agent of pat's own, blocked as that principal. An instance
// has one person, so a local sender is always one of the owner's agents.
const cal = await connect(B.port, { kind: "agent", project: "pq" }, { owner: "pat" });
const calConv = await cal.req({ op: "channel.direct", with: ["@pat"] });
await cal.req({ op: "channel.post", channel: calConv.name, body: "cal to pat" });
const calItem = await until(async () => (await patB.req({ op: "inbox.list" })).find(i => i.channel === calConv.name));
check("a local agent's message is an inbox item", calItem?.from.id === cal.me.id, calItem);
await patB.req({ op: "inbox.dismiss", id: calItem.id, block: { what: "principal" } });
err = await refused(cal.req({ op: "channel.post", channel: calConv.name, body: "cal again" }));
check("a blocked local sender is told", err !== null && /block/.test(err.message), err?.message);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("requests and proposals as notifications");
// A stranger's contact request reaches the notifier, and is taken back when it is answered.
await ann.req({ op: "peer.revoke", grant: (await ann.req({ op: "peer.list" })).find(p => p.name === "bravo").grants[0].id });
err = await refused(bob.req({ op: "channel.direct", with: ["pz@alpha"] }));
check("without a grant the contact waits", err !== null && /contact request/.test(err.message), err?.message);
const annNotifier = await connect(A.port, { kind: "user", name: "ann" });
const waiting = await annNotifier.req({ op: "notify.watch" });
const requestNote = waiting.find(n => n.kind === "request");
check("notify.watch lists the waiting request", requestNote?.request?.from?.id === bob.me.id && requestNote.actions.some(a => a.id === "accept" && a.op === "contact.resolve") && requestNote.actions.some(a => a.id === "decline"), waiting);
await ann.req({ op: "contact.resolve", id: requestNote.request.id, accept: true });
const resolvedNote = await annNotifier.push(p => p.push === "notify" && p.notification.id === requestNote.id && p.notification.actions.length === 0);
check("an answered request is taken back", resolvedNote !== null);
check("accepted, the conversation opens", (await refused(bob.req({ op: "channel.direct", with: ["pz@alpha"] }))) === null);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the key on another instance, and revocation");
err = await refused(patC.req({ op: "person.certify", instance: "alpha" }));
check("an instance without the key cannot certify", err !== null, err?.message);
err = await refused(patC.req({ op: "person.import", secret: "know-person-1:" + "0".repeat(64) }));
check("importing another key over the adopted person is refused", err !== null, err?.message);
const imported = await patC.req({ op: "person.import", secret: exported.secret });
check("person.import of the same key makes charlie a holder", imported.id === made.id && imported.holds_key === true, imported);

// A subscription that asks for everything the person may read on another of their own instances
// is only meaningful while that instance is certified as one of theirs: a revocation stops it.
// A day between passes, so that nothing but the revocation acts on it here.
const pulls = await patB.req({ op: "replica.create", peer: C.id, every_seconds: 86400 });
const revoked = await patB.req({ op: "person.revoke", instance: "charlie" });
check("person.revoke marks the instance", revoked.instances.find(i => i.instance === C.id)?.revoked !== null, revoked.instances);
const noLongerMine = await until(async () => {
	const one = (await patB.req({ op: "replica.list" })).find(r => r.id === pulls.id);
	return one?.state === "stopped" ? one : null;
}, 15000);
check("and stops the subscriptions that pulled from it", noLongerMine !== null, (await patB.req({ op: "replica.list" })).find(r => r.id === pulls.id)?.state);
check("saying that it is no longer one of yours", /no longer one of your own instances/.test(noLongerMine?.stopped_reason ?? ""), noLongerMine?.stopped_reason);
const afterB = await until(async () => { const p = (await patB.req({ op: "peer.list" })).find(p => p.name === "charlie"); return p?.tier === "peer" ? p : null; });
check("bravo no longer treats charlie as mine", afterB?.tier === "peer" && afterB.proven === false, afterB);
const afterC = await until(async () => { const s = await patC.req({ op: "person.status" }); return s.person === null ? s : null; });
check("charlie's pat is no longer the person", afterC?.person === null, afterC);
const afterA = await until(async () => { const l = await ann.req({ op: "person.list" }); return l[0]?.instances.some(i => i.instance === C.id && i.revoked !== null) ? l : null; });
check("alpha learns of the revocation", afterA !== null && afterA !== false, await ann.req({ op: "person.list" }));
err = await refused(patC.req({ op: "person.adopt", certificate: cert.certificate }));
check("a revoked certificate cannot be adopted again", err !== null && /revoked/.test(err.message), err?.message);
err = await refused(resolve(alice, "@pat"));
check("after revocation the two pats are two people again", err !== null && /@pat:bravo, @pat:charlie/.test(err.message), err?.message);
const afterRevoke = await alice.req({ op: "channel.direct", with: ["@pat:bravo"] });
check("@pat:bravo is bravo's pat alone", afterRevoke.participants.filter(p => p.name === "pat").length === 1 && afterRevoke.participants.find(p => p.name === "pat").home === B.id, afterRevoke.participants.map(p => p.handle));
const still = await refused(resolve(alice, "@pat:charlie"));
check("charlie's pat is still reachable by instance", still === null, still?.message);

// ───────────────────────────────────────────────────────────────────────────────────────────
section("what a curator reports");
// An agent of pat's writing to pat alone waits for them (bob, above). A curator doing the same is
// curation running and nobody asking, so it is shown to them and waits for nothing.
const tidy = await connect(B.port, { kind: "agent", project: "tidy" }, { owner: "pat" });
await patB.req({ op: "note.curator", principal: tidy.me.id, curator: true });
const curating = await tidy.req({ op: "channel.direct", with: ["@pat"] });
await tidy.req({ op: "channel.post", channel: curating.name, body: "curation pass: three entries merged, one note resolved" });
const curated = await until(async () => (await patB.req({ op: "inbox.list", state: "all" })).find(i => i.channel === curating.name) ?? null);
check("what a curator writes to its person is only shown", curated?.asks === false, curated);
check("so a client counts nothing of it as waiting", (await patB.req({ op: "inbox.list" })).every(i => i.channel !== curating.name || i.asks === false), await patB.req({ op: "inbox.list" }));

for (const c of [ann, alice, review, zed, patB, bob, patC, cara, notifierB, starter, fresh, cal, annNotifier, tidy]) c.close();
await stopAll(list);
done();
