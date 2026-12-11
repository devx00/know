// A bare `@name` across instances, and how an instance is named in an address (changes 2 and 4b).
// A is the owner's, B another instance of his (tier `mine`), C another person's. Run with `bun daemon/test/run.mjs names`.
import { check, connect, done, instances, linkBy, refused, section, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie"]);
const [A, B, C] = list;
const zach = await connect(A.port, { kind: "user", name: "zach" });
const onB = await connect(B.port, { kind: "user", name: "zach" });
const sam = await connect(C.port, { kind: "user", name: "sam" });
// A person of each of the two other instances, each called pat: one on an instance of the owner's
// own, one on another person's instance.
const patB = await connect(B.port, { kind: "user", name: "pat" });
const patC = await connect(C.port, { kind: "user", name: "pat" });

section("the instances");
await linkBy(zach, onB, {}, "mine");
await linkBy(zach, sam, { contact: true, agents: "all" });
// The other person grants as much back, so that A can see who is there at all.
await linkBy(sam, zach, { contact: true, agents: "all" });
const peers = await zach.req({ op: "peer.list" });
check("B is an instance of the owner's own", peers.find(p => p.id === B.id)?.tier === "mine");
check("C is another person's", peers.find(p => p.id === C.id)?.tier === "peer");
// A learns both instances' people; the `linked` method shows people by default.
await zach.req({ op: "peer.directory", peer: "bravo" });
await zach.req({ op: "peer.directory", peer: "charlie" });
const known = await zach.req({ op: "principal.list", text: "pat" });
check("A knows a pat on each", known.filter(p => p.kind === "user" && p.name === "pat").length === 2, known.map(p => p.handle));

section("a bare name reaches the owner's instances only");
const mine = await zach.req({ op: "address.resolve", address: "@pat" });
check("@pat is the pat of the owner's own instance", mine.principal.home === B.id, mine.principal);

// And now the other way round: a name only the other person's instance has.
const dana = await connect(C.port, { kind: "user", name: "dana" });
await sleep(300);
await zach.req({ op: "peer.directory", peer: "charlie" });
const refusal = await refused(zach.req({ op: "address.resolve", address: "@dana" }));
check("a name only another person's instance has is refused", refusal !== null, refusal);
check("and the full address is offered", refusal?.message.includes("@dana:charlie"), refusal?.message);
check("the refusal says why a bare name does not reach there", refusal?.message.includes("not yours") && refusal.message.includes("mine"), refusal?.message);
const named = await zach.req({ op: "address.resolve", address: "@dana:charlie" });
check("@dana:charlie resolves", named.principal.home === C.id && named.principal.name === "dana", named.principal);

section("a peer that renames itself");
// B announces on the local network, so that the line can be read before and after the rename.
await onB.req({ op: "discovery.configure", method: "mdns", on: true });
const before = B.link.discovery?.data ?? "";
check("B announces a line with its name", before.includes("n=bravo"), before);
// Its endpoint reports a new name, as `know-link name <name>` makes it do.
await B.link.request({ op: "link.update", name: "workstation" });
const announced = await until(() => (B.link.discovery?.data ?? "").includes("n=workstation"));
check("the announced line is composed again at once, with no method toggled", announced === true, B.link.discovery?.data);

// The rename travels to the instances B is linked with, as a fact about B.
const refreshed = await until(async () => (await zach.req({ op: "peer.list" })).find(p => p.id === B.id)?.given_name === "workstation");
check("A learns what B calls itself now", refreshed === true, (await zach.req({ op: "peer.list" })).find(p => p.id === B.id));
const stillBravo = (await zach.req({ op: "peer.list" })).find(p => p.id === B.id);
check("while the name A has for it is A's own and does not move", stillBravo?.name === "bravo", stillBravo?.name);
check("know peers shows both when they differ", stillBravo?.given_name === "workstation" && stillBravo.name === "bravo", stillBravo);

const byOld = await zach.req({ op: "address.resolve", address: "@pat:bravo" });
check("@pat:<the name here> still resolves", byOld.principal.home === B.id, byOld.principal);
const byNew = await zach.req({ op: "address.resolve", address: "@pat:workstation" });
check("@pat:<what it calls itself> resolves too", byNew.principal.home === B.id, byNew.principal);

section("a given name cannot capture an address");
// C renames itself to the name A has for B. The address must not move.
await C.link.request({ op: "link.update", name: "bravo" });
await until(async () => (await zach.req({ op: "peer.list" })).find(p => p.id === C.id)?.given_name === "bravo");
const held = await zach.req({ op: "address.resolve", address: "@pat:bravo" });
check("the local name wins over another peer's given name", held.principal.home === B.id, held.principal);
const cNow = (await zach.req({ op: "peer.list" })).find(p => p.id === C.id);
check("and C is still called charlie here", cNow?.name === "charlie" && cNow.given_name === "bravo", cNow);
const taken = await refused(zach.req({ op: "peer.set", peer: "charlie", name: "bravo" }));
check("taking that name over by hand is refused, naming the instance that has it", taken?.message.includes("another linked instance"), taken?.message);

section("adopting what a peer calls itself");
const renamed = await zach.req({ op: "peer.set", peer: "bravo", name: stillBravo.given_name });
check("a person can take over the peer's current name", renamed.name === "workstation", renamed.name);
const after = await zach.req({ op: "address.resolve", address: "@pat:workstation" });
check("and the address follows", after.principal.home === B.id, after.principal);

section("what the directory says of a principal of another instance");
const rows = await zach.req({ op: "principal.list", text: "pat" });
const remote = rows.find(row => row.home === B.id);
check("a principal of a linked instance says its presence is not known here", remote?.presence === "unknown" && remote.online === false && remote.sessions.length === 0, remote);
const here = (await zach.req({ op: "principal.list", text: "zach" })).find(row => row.home === null);
check("one of this instance says whether it is online", here?.presence === "online", here?.presence);

section("both sides end named");
const aOnB = (await onB.req({ op: "peer.list" })).find(p => p.id === A.id);
check("the instance that opened the URL is named on the other side too", aOnB?.name === "alpha" && aOnB.given_name === "alpha", aOnB);
const bHere = (await zach.req({ op: "peer.list" })).find(p => p.id === B.id);
check("and the one that issued it is named here", !bHere?.name.startsWith(B.id.slice(0, 8)), bHere?.name);

await stopAll(list);
done();
