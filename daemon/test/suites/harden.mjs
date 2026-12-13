// Checks for the hardening work: `auto` with no grant, the pairing rate limit, how a link came
// about (`accepted_by`), and the client protocol door. Run with `bun daemon/test/run.mjs harden`.
import { check, connect, done, instances, linkBy, refused, section, sleep, stopAll } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie", "delta"]);
const [A, B, C, D] = list;
const a = await connect(A.port, { kind: "user", name: "mia" });
const b = await connect(B.port, { kind: "user", name: "dana" });
const c = await connect(C.port, { kind: "user", name: "sam" });

section("hello: the client protocol");
check("hello reports what knowd speaks", a.helloResult.protocol?.version === 2 && a.helloResult.protocol?.min === 1, a.helloResult.protocol);
// Behind but answered: a client that says nothing counts as 1, which knowd still speaks, and is
// marked stale so that it knows it is missing what came after (the `removal` push).
check("a client that sends no version counts as 1, and is told it is behind", a.helloResult.protocol?.client === 1 && a.helloResult.protocol?.stale === true, a.helloResult.protocol);
const said = await connect(A.port, { kind: "agent", project: "api", name: "main" }, { owner: "mia", client: { kind: "cli", protocol: 1, version: "0.1.0" } });
check("a client that declares itself is taken as it says", said.helloResult.protocol?.client === 1, said.helloResult.protocol);
const agents = await a.req({ op: "principal.list", text: "api" });
const row = agents.find(p => p.handle === "api");
check("the directory shows the session's client", row?.sessions?.[0]?.client?.kind === "cli" && row.sessions[0].client.version === "0.1.0", row?.sessions?.[0]);
check("a session that said nothing is shown as such", (await a.req({ op: "principal.list", text: "mia" })).find(p => p.handle === "user/mia")?.sessions?.[0]?.client === null);

section("auto with nothing granted");
const refusedBefore = await refused(a.req({ op: "pairing.configure", requests: "auto" }));
check("`auto` with no grant is accepted", refusedBefore === null, refusedBefore?.message);
const settings = await a.req({ op: "pairing.settings" });
check("and means a peer granted nothing", settings.requests === "auto" && settings.auto_grant === null, settings);
// A stranger (C, another person's instance) finds A and asks to be linked, carrying no invite.
const urlOfA = (await a.req({ op: "peer.url" })).url;
const joined = await c.req({ op: "peer.connect", url: urlOfA });
check("the stranger is linked at once", joined.accepted === true, joined);
check("and is granted nothing", joined.granted === null, joined.granted);
const onA = (await a.req({ op: "peer.list" })).find(p => p.id === C.id);
check("A records it as a peer with no grants", onA !== undefined && onA.status === "accepted" && onA.grants.length === 0, onA?.grants);
check("and records that it let itself in", onA?.accepted_by === "auto", onA?.accepted_by);
const cards = await refused(c.req({ op: "peer.directory", peer: A.id }));
check("an auto-linked instance is shown no people", cards === null && !(await c.req({ op: "peer.directory", peer: A.id })).some(p => p.kind === "user"), cards?.message);

section("how a link came about");
await a.req({ op: "pairing.configure", requests: "ask" });
await linkBy(a, b, {}, "mine");
const bOnA = (await a.req({ op: "peer.list" })).find(p => p.id === B.id);
check("an invite is recorded as one", bOnA?.accepted_by === "invite", bOnA?.accepted_by);
const aOnB = (await b.req({ op: "peer.list" })).find(p => p.id === A.id);
check("and on the side that opened the URL too", aOnB?.accepted_by === "invite", aOnB?.accepted_by);
check("each side records what the other speaks", bOnA?.speaks?.protocol === 1 && Array.isArray(bOnA.speaks.capabilities) && bOnA.speaks.capabilities.includes("instance.name"), bOnA?.speaks);
check("and that it lacks nothing", bOnA?.missing?.length === 0 && bOnA?.outdated === null, { missing: bOnA?.missing, outdated: bOnA?.outdated });
check("a URL-opened link is named on both sides", bOnA?.name === "bravo" && aOnB?.name === "alpha", { a: bOnA?.name, b: aOnB?.name });

section("the pairing rate limit");
// B and C are linked by now, and a linked instance asking again is not counted: that is how it is
// told it still is one. D is linked with nothing, so its asking is what the limit holds back.
const d = await connect(D.port, { kind: "user", name: "pat" });
let busy = null;
let asked = 0;
for (; asked < 12 && busy === null; asked++) {
	const err = await refused(d.req({ op: "peer.connect", url: urlOfA }));
	if (err?.message.includes("as many requests to be linked")) busy = err;
}
check("an instance that is not linked is held back after enough tries", busy !== null, `${asked} tries and never refused`);
check("and is told to ask for an invite instead", busy?.message.includes("invite") === true, busy?.message);
const stillLinked = await refused(c.req({ op: "peer.connect", url: urlOfA }));
check("a linked instance asking again is not held back", stillLinked === null, stillLinked?.message);

section("a person accepting a request by hand");
// Nothing is owed in digits here: A takes requests by asking a person (`ask`), and asks for no
// confirmation. B is a stranger again, so its asking is a plain request that waits for a person.
await a.req({ op: "peer.remove", peer: B.id });
await b.req({ op: "peer.remove", peer: A.id });
const dana = await connect(B.port, { kind: "user", name: "dana" });
await dana.req({ op: "notify.watch" });
const waits = await b.req({ op: "peer.connect", url: urlOfA });
check("the request waits, with no code wanted of it", waits.accepted === false && waits.confirm === false, waits);
// Six digits nobody has: told that A wants a code, the person at B would go looking for them.
const toldOfCode = await dana.push(p => p.push === "notify" && p.notification.kind === "code", 1500);
check("and the asking instance's people are not told to find digits", toldOfCode === null, toldOfCode?.notification?.title);
await a.req({ op: "peer.accept", peer: B.id });
const byHand = (await a.req({ op: "peer.list" })).find(p => p.id === B.id);
check("accepting it records that a person here did", byHand?.status === "accepted" && byHand.accepted_by === "person", byHand?.accepted_by);

await stopAll(list);
done();
