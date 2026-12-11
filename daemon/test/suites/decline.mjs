// A declined request to be linked is told even when the asker was away (change 5b), and what the
// directory says about a principal of another instance (change 5a). Run with `bun daemon/test/run.mjs decline`.
import { check, connect, done, instances, refused, section, setDown, sleep, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const a = await connect(A.port, { kind: "user", name: "zach" });
const b = await connect(B.port, { kind: "user", name: "dana" });
const asker = await connect(B.port, { kind: "agent", project: "work", name: "main" }, { owner: "dana" });

section("a declined request reaches an asker that was away");
const url = (await a.req({ op: "peer.url" })).url;
const asked = await asker.req({ op: "peer.connect", url });
check("B's agent asked and waits", asked.accepted === false, asked);
const [request] = await a.req({ op: "contact.list", status: "pending" });
check("A holds the request", request !== undefined, request);
// B is unreachable at the moment A's person declines it.
await setDown(B, true);
await a.req({ op: "contact.resolve", id: request.id, accept: false });
const owed = await until(async () => (await a.req({ op: "peer.list" })).find(p => p.id === B.id)?.undelivered > 0);
check("the answer waits for B instead of being lost", owed === true, (await a.req({ op: "peer.list" })).find(p => p.id === B.id));
await setDown(B, false);
// It goes out on `know/pair/1`, the way the request came: there is no link.
const told = await asker.push(push => push.push === "message" && String(push.message?.body ?? "").includes("declined"), 20000);
check("and reaches the agent that asked once B is back", told !== null, told?.message?.body);
const empty = await until(async () => (await a.req({ op: "peer.list" })).find(p => p.id === B.id)?.undelivered === 0);
check("nothing is left owed", empty === true);

section("what the directory says of a principal of another instance");
const rows = await b.req({ op: "principal.list" });
const local = rows.find(row => row.handle === "user/dana");
check("a principal of this instance says whether it is online", local?.presence === "online" && local.online === true, local?.presence);
await stopAll(list);
done();
