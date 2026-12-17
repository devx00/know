// The compatibility check: the working-tree daemon beside the daemon of the baseline tag
// `peer-protocol-1`, linked over the stand-in endpoints. Shows that the flows still work, what
// each says about the other's protocol, that this build's CLI reads an answer of the old one
// without falling over, and — with KNOW_MIN_PEER_PROTOCOL raised on the new side — that a party
// below the minimum is refused with `outdated` and its owner told.
// Run with `bun daemon/test/run.mjs compat`: it makes a working tree of the tag in a temporary
// directory and installs its dependencies, which is why the other suites do not wait for it.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseline, check, connect, done, instances, linkBy, refused, restart, ROOT, section, sleep, stopAll } from "../harness/lib.mjs";

/**
 * A `know` command of this working tree against the daemon on `port`, in a config directory of
 * its own: `KNOW_HOME`, `KNOW_URL` and `KNOW_USER` are what the CLI reads, so nothing of whoever
 * runs the suite is touched. Answers the output of both streams and the exit code.
 */
function know(args, port, user) {
	const home = mkdtempSync(join(tmpdir(), "know-compat-cli-"));
	return new Promise((resolve, reject) => {
		const proc = spawn(process.execPath, [join(ROOT, "cli/src/main.ts"), ...args], {
			cwd: ROOT,
			env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home, KNOW_HOME: home, KNOW_URL: `ws://127.0.0.1:${port}/ws`, KNOW_USER: user, NO_COLOR: "1" },
		});
		let out = "";
		const keep = chunk => {
			out += chunk;
		};
		proc.stdout.on("data", keep);
		proc.stderr.on("data", keep);
		proc.on("error", reject);
		proc.on("exit", code => resolve({ code, out }));
	});
}

const BASELINE = process.env.KNOW_TEST_BASELINE ?? "peer-protocol-1";
const { list } = await instances(["alpha", "bravo", "charlie"], { sources: { charlie: baseline(BASELINE, process.env.KNOW_TEST_BASELINE_DIR) } });
const [A, , C] = list; // A: the working tree. C: the baseline of the compatibility window.
const a = await connect(A.port, { kind: "user", name: "mia" });
const c = await connect(C.port, { kind: "user", name: "sam" });
const agentA = await connect(A.port, { kind: "agent", project: "api", name: "main" }, { owner: "mia" });
const agentC = await connect(C.port, { kind: "agent", project: "work", name: "main" }, { owner: "sam" });

section("the old client against the new daemon, and the other way");
// The client protocol is 2 since the `removal` push, which a client below it must not be sent.
// A client that says nothing still counts as 1, is answered exactly as before, and is marked
// stale so that it knows it is behind; nothing it does is refused for it.
check("a hello without a client version is answered by the new daemon", a.helloResult.protocol?.version === 2 && a.helloResult.protocol?.client === 1, a.helloResult.protocol);
check("and such a client is told it is behind, not refused", a.helloResult.protocol?.stale === true && a.helloResult.principal.handle === "user/mia", a.helloResult.protocol);
const oldHello = c.helloResult;
// The baseline is the tag, not a build from before the field: it answers what it speaks, and the
// window holds as long as what it says is still what this build understands.
check("the baseline daemon answers a hello with what it speaks", oldHello.principal.handle === "user/sam" && oldHello.protocol?.version === 1, Object.keys(oldHello));

section("this build's CLI against the baseline daemon");
// An instance belongs to one person, and `instance.get` grew `owner` and `people` with that rule.
// The baseline sends neither, so every command that reads them has to tell "this daemon does not
// say" from "nobody is chosen" — reading through the absent field is what made them throw.
const oldInstance = await c.req({ op: "instance.get" });
check("the baseline daemon reports no owner at all", !("owner" in oldInstance) && !("people" in oldInstance), Object.keys(oldInstance));
const status = await know(["status"], C.port, "sam");
check("`know status` says so instead of failing", status.code === 0 && status.out.includes("older and does not report an owner"), status.out.slice(-600));
const listing = await know(["people"], C.port, "sam");
check("`know people` lists the instance all the same", listing.code === 0 && listing.out.includes("older and does not report an owner"), listing.out.slice(-600));
const checked = await know(["setup", "--check"], C.port, "sam");
check("`know setup --check` reports it rather than throwing", checked.out.includes("older and does not report an owner"), checked.out.slice(-600));

section("pairing across the two versions");
const linked = await linkBy(a, c, { contact: true, agents: "all", read: "all", write: "all", tasks: true });
check("the old instance redeems an invite of the new one", linked.accepted === true, linked);
const cOnA = (await a.req({ op: "peer.list" })).find(p => p.id === C.id);
const aOnC = (await c.req({ op: "peer.list" })).find(p => p.id === A.id);
check("the new side records the link", cOnA?.status === "accepted", cOnA?.status);
check("the old side records it too", aOnC?.status === "accepted", aOnC?.status);
check("the new side records what the baseline speaks", cOnA?.speaks?.protocol === 1 && cOnA.speaks.min === 1, cOnA?.speaks);
// Every capability added since the baseline tag is one the baseline cannot report: `message.remove`
// (a removal here is not sent to it and it keeps its copy), `replication` (the source's half of it)
// and `task.edit` (a task of one of its principals is not rewritten here) and `channel.observe`
// (it has no observing, so a direct channel towards it keeps the old shape, owners as participants
// and all: it accepts a message only from a participant, so dropping them would stop its people
// writing in their own agents' conversations), and `tasks.claim` (it has no board to ask, so
// none of its open tasks is listed or claimed from here). The flows below are what still works.
check(
	"and misses only what this build has added since the baseline",
	[...(cOnA?.missing ?? [])].sort().join(",") === "channel.observe,message.remove,replication,task.edit,tasks.claim",
	cOnA?.missing,
);

const noFeed = await refused(a.req({ op: "replica.create", peer: C.id, scopes: ["work/*"], local_scope: ["api/*"], on_revoke: "keep" }));
check("a subscription to an instance from before replication is refused", noFeed !== null && /does not do/.test(noFeed.message), noFeed?.message);
check("the two are not outdated to each other", cOnA?.outdated === null, cOnA?.outdated);
check("the old side ignores the fields it does not know", aOnC?.name === "alpha" && aOnC.given_name === "alpha", aOnC);

section("the flows");
// The old instance grants the new one as much, so that both directions can be shown.
await linkBy(c, a, { contact: true, agents: "all", read: "all", write: "all", tasks: true });
await agentA.req({ op: "peer.directory", peer: cOnA.name });
await agentC.req({ op: "peer.directory", peer: aOnC.name });
const channel = await agentA.req({ op: "channel.direct", with: [`work@${cOnA.name}`] });
await agentA.req({ op: "channel.post", channel: channel.name, body: "from the new build" });
await sleep(500);
const seenThere = await agentC.req({ op: "channel.history", channel: channel.name, limit: 10 });
check("a direct message reaches the old instance", seenThere.some(m => m.body === "from the new build"), seenThere.map(m => m.body));
await agentC.req({ op: "channel.post", channel: channel.name, body: "from the old build" });
await sleep(500);
const seenHere = await agentA.req({ op: "channel.history", channel: channel.name, limit: 10 });
check("and one comes back", seenHere.some(m => m.body === "from the old build"), seenHere.map(m => m.body));

// Towards an instance that does not speak `channel.observe` the channel keeps the old shape: the
// owners of the agents are participants of it there, and the person here can post into it, which
// an instance that takes a message only from a participant would otherwise refuse.
const oldSide = (await agentC.req({ op: "channel.list" })).find(ch => ch.name === channel.name);
check(
	"a channel towards the baseline keeps the owners as participants",
	oldSide?.participants.some(principal => principal.kind === "user"),
	oldSide?.participants.map(principal => principal.handle),
);
const personHere = await connect(A.port, { kind: "user", name: "mia" });
// Caught rather than awaited: the baseline refuses a message from someone it holds as no
// participant, and a refusal here is the defect this check is about, not a broken run.
const postedThere = await personHere.req({ op: "channel.post", channel: channel.name, body: "from the person here" }).then(
	() => null,
	err => err.message,
);
check("the baseline takes the person's message rather than refusing it", postedThere === null, postedThere);
await sleep(700);
const atBaseline = await agentC.req({ op: "channel.history", channel: channel.name, limit: 10 });
check(
	"so the person here can still write in their agent's conversation there",
	atBaseline.some(m => m.body === "from the person here"),
	atBaseline.map(m => m.body),
);
personHere.close();

await c.req({ op: "type.define", name: "fact", description: "a fact", schema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title"] } });
const oldEntry = await agentC.req({ op: "entry.put", type: "fact", topic: "across.versions", title: "kept on the old instance", data: { title: "kept on the old instance", body: "found across versions" }, scope: ["*"] });
await sleep(1000);
const found = await agentA.req({ op: "entry.search", text: "kept on the old instance", instances: [cOnA.name], wait_ms: 6000 });
check("a federated search answers across the two versions", found.entries.some(e => e.title === "kept on the old instance"), found.instances);

section("wiki reads against the actual older peer");
const sourceType = await c.req({ op: "type.get", name: "fact", version: 1 });
const oldType = await agentA.req({ op: "type.get", name: "fact", version: 1, instance: C.id });
check("remote type.get reads the older peer's source schema",
	oldType.name === sourceType.name && oldType.version === sourceType.version
	&& JSON.stringify(oldType.schema) === JSON.stringify(sourceType.schema)
	&& oldType.schema.properties.body.type === "string");
const noHistory = await refused(agentA.req({ op: "entry.history", id: oldEntry.id, instance: C.id }));
check("the older peer explicitly refuses unsupported history rather than falling back locally",
	noHistory !== null && /entry\.history/.test(noHistory.message) && /carries|support|refus/i.test(noHistory.message),
	noHistory?.message);
const stillReadable = await agentA.req({ op: "entry.get", id: oldEntry.id, revision: 1, instance: C.id });
check("entry.get still reads the old source after unsupported history",
	stillReadable.id === oldEntry.id && stillReadable.home === C.id && stillReadable.revision === 1
	&& stillReadable.title === "kept on the old instance" && stillReadable.data.body === "found across versions");
const stillFound = await agentA.req({
	op: "entry.search", text: "kept on the old instance", instances: [C.id], local: false, wait_ms: 6000,
});
check("search still answers from the old source after unsupported history",
	stillFound.entries.some(entry => entry.id === oldEntry.id && entry.home === C.id && entry.title === "kept on the old instance")
	&& stillFound.instances.length === 1 && stillFound.instances[0].status === "answered",
	stillFound.instances);

const task = await agentA.req({ op: "task.create", title: "across versions", description: "assigned from the new build", assignee: `work@${cOnA.name}` });
check("a task is assigned across them", task.assignee?.home === C.id, task.assignee);
// The baseline cannot take an `edited` event, so its copy would go on saying what the task no
// longer says: the rewrite is refused here instead, before anything is changed.
const noEdit = await refused(agentA.req({ op: "task.edit", id: task.id, title: "across versions, amended" }));
check("rewriting a task whose assignee is on the baseline is refused", noEdit !== null && noEdit.message.includes("older build of Know"), noEdit?.message);
const unchanged = await agentA.req({ op: "task.get", id: task.id });
check("and the task is left as it was", unchanged.title === "across versions", unchanged.title);
// The baseline has no board to ask: listing it and claiming from it are refused here, naming
// what it lacks, before anything is sent.
const noBoard = await refused(agentA.req({ op: "task.list", instance: cOnA.name, status: "ready" }));
check("the board of an instance from before `tasks.claim` is not asked", noBoard !== null && noBoard.message.includes("tasks.claim") && noBoard.message.includes("older build of Know"), noBoard?.message);
const noTake = await refused(agentA.req({ op: "task.claim", id: crypto.randomUUID(), instance: cOnA.name }));
check("nor is a task claimed from it", noTake !== null && noTake.message.includes("tasks.claim"), noTake?.message);
// A grant that lets it take tasks here is recorded and changes nothing for it: a task that
// becomes ready is not announced to an instance that could not read the announcement.
await a.req({ op: "peer.grant", peer: cOnA.name, claim: ["api/*"] });
const openTask = await agentA.req({ op: "task.create", title: "open across versions", description: "nobody over there is told" });
check("a task that becomes ready beside such a grant is created as usual", openTask.status === "open" && openTask.ready === true, openTask.status);

section("below the minimum: refused, and the owner told");
// The new instance is started again with a raised minimum; the old one is then below it. The
// peers, the grants and everything recorded stay in its database, so this is the same link.
await restart(A, { KNOW_MIN_PEER_PROTOCOL: "2" });
await A.link.attach();
const a2 = await connect(A.port, { kind: "user", name: "mia" });
const watching = a2.req({ op: "notify.watch" });
await sleep(300);
const agentC2 = await connect(C.port, { kind: "agent", project: "work", name: "main" }, { owner: "sam" });
const turned = await refused(agentC2.req({ op: "peer.directory", peer: "alpha" }));
check("the old instance is refused outright", turned !== null, turned);
check("and told what to do, in words alone", turned?.message.includes("Update Know on") && turned.message.includes("version 1") && turned.message.includes("answers 2 and up"), turned?.message);
const peerRow = (await a2.req({ op: "peer.list" })).find(p => p.id === C.id);
check("the new side records which of the two is behind", peerRow?.outdated?.side === "them", peerRow?.outdated);
check("without unlinking it or touching its grants", peerRow?.status === "accepted" && peerRow.grants.length > 0, { status: peerRow?.status, grants: peerRow?.grants.length });
const told = await a2.push(p => p.push === "notify" && p.notification?.kind === "outdated", 4000);
check("and tells the people here once", told !== null && told.notification.title.includes("charlie"), told?.notification?.title);
const again = await refused(agentC2.req({ op: "peer.directory", peer: "alpha" }));
check("a second try is refused the same way", again !== null, again?.message);
const twice = await a2.push(p => p.push === "notify" && p.notification?.kind === "outdated", 1500);
check("and does not tell them again", twice === null, twice?.notification?.title);
await watching;

await restart(A);
await A.link.attach();
const a3 = await connect(A.port, { kind: "user", name: "mia" });
const agentC3 = await connect(C.port, { kind: "agent", project: "work", name: "main" }, { owner: "sam" });
const back = await refused(agentC3.req({ op: "peer.directory", peer: "alpha" }));
check("putting the minimum back makes it work again", back === null, back?.message);
const cleared = (await a3.req({ op: "peer.list" })).find(p => p.id === C.id);
check("and the mark is cleared", cleared?.outdated === null, cleared?.outdated);

await stopAll(list);
done();
