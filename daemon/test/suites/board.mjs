// Taking open tasks from another instance's board. Three instances: alpha (dana; agent api, which
// creates the tasks), bravo (sam; the workers jobs/one, jobs/two and jobs/three), linked as a peer
// that is granted what it gets, and charlie (dana's own; agents api/helper and jobs), held as
// `mine`. What is checked: nothing of alpha's board exists for bravo without a grant; with
// `claim` its workers list the open tasks of the granted scopes and no others, of two claimants
// one gets a task, readiness is alpha's to decide, the claimant's instance holds a copy whose
// notes and result go home, a task is given back from the copy, a work queue that took from the
// board is told when a task there becomes ready and one that never did is not, and a peer of an
// older build is refused before anything is sent.
// Run with `bun daemon/test/run.mjs board`.
import { SQL } from "bun";
import { check, connect, done, instances, linkBy, refused, section, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo", "charlie"]);
const [A, B, C] = list;
const dana = await connect(A.port, { kind: "user", name: "dana" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "dana" });
const sam = await connect(B.port, { kind: "user", name: "sam" });
const one = await connect(B.port, { kind: "agent", project: "jobs", name: "one" }, { owner: "sam" });
const two = await connect(B.port, { kind: "agent", project: "jobs", name: "two" }, { owner: "sam" });
const three = await connect(B.port, { kind: "agent", project: "jobs", name: "three" }, { owner: "sam" });
const cara = await connect(C.port, { kind: "user", name: "dana" });
const helper = await connect(C.port, { kind: "agent", project: "api", name: "helper" }, { owner: "dana" });
const stranger = await connect(C.port, { kind: "agent", project: "jobs" }, { owner: "dana" });
// Linked, and granted nothing yet.
await linkBy(dana, sam, {});
await linkBy(dana, cara, {}, "mine");
const bravo = (await dana.req({ op: "peer.list" })).find(peer => peer.id === B.id);
const alpha = (await sam.req({ op: "peer.list" })).find(peer => peer.id === A.id);
const home = (await cara.req({ op: "peer.list" })).find(peer => peer.id === A.id);

const first = await api.req({ op: "task.create", title: "build the index", description: "build it and say where it is", areas: ["index"] });
const second = await api.req({ op: "task.create", title: "publish the index", description: "publish what the first task built", blocked_by: [first.id] });
const other = await dana.req({ op: "task.create", title: "rotate the keys", description: "roll the deploy keys", scope: ["ops/*"] });
// Open to everyone on alpha, which is nobody on another instance; a task of the granted scope waits for it.
const everyones = await dana.req({ op: "task.create", title: "acquire contoso", description: "not for another instance to read", scope: ["*"] });
const guarded = await api.req({ op: "task.create", title: "prepare the announcement", description: "write it once the other is done", blocked_by: [everyones.id] });
const board = (client, status, more = {}) => client.req({ op: "task.list", instance: alpha.name, status, ...more });
const claim = (client, id) => client.req({ op: "task.claim", id, instance: alpha.name });
const atHome = id => api.req({ op: "task.get", id });
const ids = tasks => tasks.map(task => task.id).sort();
/** A refusal with the ids taken out, so that two of them can be compared. */
const worded = err => String(err?.message ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>");
const ready = id => push => push.push === "message" && String(push.message?.body ?? "").includes(id) && String(push.message?.body ?? "").includes("is ready");

// ─────────────────────────────────────────────────────────────────────────────────────�
section("without a grant, the board does not exist");
const noList = await refused(board(one, "ready"));
check("listing the board is refused, saying what is missing", noList?.message.includes("has not granted") && noList?.message.includes("claim"), noList?.message);
const noClaim = await refused(claim(one, first.id));
const noSuch = await refused(claim(one, crypto.randomUUID()));
check("claiming a task there is refused", noClaim !== null, noClaim?.message);
check("a task it may not take and no task at all are one answer", worded(noClaim) === worded(noSuch), { real: worded(noClaim), none: worded(noSuch) });
const noRead = worded(await refused(one.req({ op: "task.get", id: crypto.randomUUID(), instance: alpha.name })));
check("reading one is refused the same way", worded(await refused(one.req({ op: "task.get", id: first.id, instance: alpha.name }))) === noRead && noRead.includes("holds no task"), noRead);
// Asked and refused: alpha has seen jobs/three, and bravo has no record of it taking from that board.
await refused(board(three, "ready"));
check("and the task is untouched at home", (await atHome(first.id)).status === "open");

// ─────────────────────────────────────────────────────────────────────────────────────�
section("with `claim`, the open tasks of the granted scopes");
const grant = await dana.req({ op: "peer.grant", peer: bravo.name, claim: ["api/*"] });
check("the grant names the task scopes", JSON.stringify(grant.claim) === JSON.stringify(["api/*"]) && grant.tasks === false, grant);
const granted = await one.req({ op: "peer.granted", peer: alpha.name });
check("and the other side is told what it may take from", JSON.stringify(granted?.claim) === JSON.stringify(["api/*"]), granted);
const listed = await board(one, "ready");
check("the ready tasks of a granted scope are listed, and only those", JSON.stringify(ids(listed)) === JSON.stringify([first.id]), ids(listed));
check("each as a task of that instance, by its principals as they are known here", listed[0]?.home === A.id && listed[0]?.created_by.handle === `api@${alpha.name}`, listed[0]);
const open = await board(one, "open");
check("open shows the blocked ones too, with what each waits for", JSON.stringify(ids(open)) === JSON.stringify(ids([first, second, guarded])) && open.find(task => task.id === second.id)?.waiting_for?.text.includes(first.id), open);
check("a task outside the granted scopes is never listed", !(await board(one, "open", { scope: "ops/*" })).some(task => task.id === other.id));
check("nor is one that is open to everyone there: `*` admits nobody from another instance", !open.some(task => task.id === everyones.id) && worded(await refused(one.req({ op: "task.get", id: everyones.id, instance: alpha.name }))) === noRead);
const waiting = open.find(task => task.id === guarded.id);
check("a task it waits for is named by id and not by title", waiting?.waiting_for?.text.includes(everyones.id) && !JSON.stringify(waiting).includes("acquire contoso"), waiting);
const guardedRead = await one.req({ op: "task.get", id: guarded.id, instance: alpha.name });
check("nor does the history say its title", guardedRead.events.some(event => event.kind === "depends" && event.body === null) && !JSON.stringify(guardedRead).includes("acquire contoso"), guardedRead.events);
check("nor read", worded(await refused(one.req({ op: "task.get", id: other.id, instance: alpha.name }))) === noRead);
const read = await one.req({ op: "task.get", id: first.id, instance: alpha.name });
check("a task on the board is read with its history", read.id === first.id && read.events.some(event => event.kind === "created" && event.by.handle === `api@${alpha.name}`), read.events);
check("what narrows a list of one's own cannot narrow a board", (await refused(board(one, "ready", { assignee: one.me.id })))?.message.includes("cannot narrow"));
check("and a board has no finished tasks to show", (await refused(board(one, "done")))?.message.includes("ready, open or blocked"));
check("nothing of it is stored here before a claim", (await one.req({ op: "task.list", status: "all" })).length === 0);

// ─────────────────────────────────────────────────────────────────────────────────────�
section("claiming: decided at home");
const blocked = await refused(claim(one, second.id));
check("a task that is not ready is refused, with what it waits for", blocked?.message.includes("not ready") && blocked?.message.includes(first.id), blocked?.message);
check("`force` is not carried", (await refused(one.req({ op: "task.claim", id: first.id, instance: alpha.name, force: true })))?.message.includes("not carried"));
check("a task of this instance is not claimed through another", (await refused(api.req({ op: "task.claim", id: first.id, instance: bravo.name }))) !== null);
const race = await Promise.allSettled([claim(one, first.id), claim(two, first.id)]);
check("of two claimants exactly one gets the task", race.filter(result => result.status === "fulfilled").length === 1, race.map(result => result.status));
const [winner, loser] = race[0].status === "fulfilled" ? [one, two] : [two, one];
const lost = race.find(result => result.status === "rejected")?.reason;
check("and the other is told someone else has it", /someone else/.test(lost?.message ?? ""), lost?.message);
const held = await atHome(first.id);
check("home shows it claimed by the remote agent", held.status === "claimed" && held.assignee?.id === winner.me.id && held.assignee?.home === B.id, held.assignee);
check("with the claim in its history", held.events.some(event => event.kind === "claimed" && event.by.id === winner.me.id), held.events.map(event => event.kind));
const copy = (await winner.req({ op: "task.list", status: "claimed" })).find(task => task.id === first.id);
check("the claimant's instance holds the copy", copy?.home === A.id && copy?.assignee?.id === winner.me.id && copy?.title === first.title, copy);
check("the one that lost holds none", !(await loser.req({ op: "task.list", status: "all" })).some(task => task.id === first.id));
check("claiming it again is refused here, without asking", (await refused(claim(winner, first.id)))?.message.includes("already yours"));
check("it is off the board for everyone else", !(await board(loser, "open")).some(task => task.id === first.id));

// ─────────────────────────────────────────────────────────────────────────────────────�
section("notes go home; giving back opens it again and tells the queues that took from the board");
await winner.req({ op: "task.note", id: first.id, body: "half of it is built" });
const noted = await until(async () => ((await atHome(first.id)).events.some(event => event.kind === "note" && event.body === "half of it is built") ? true : null));
check("a note on the copy reaches the task at home", noted === true);
for (const worker of [winner, loser, three]) await worker.req({ op: "session.update", workqueue: "takes index jobs", workqueue_open: true });
const released = await winner.req({ op: "task.release", id: first.id });
check("the copy is closed when its assignee gives the task back", released.id === first.id && released.status === "cancelled", released.status);
const reopened = await atHome(first.id);
check("home shows it open again", reopened.status === "open" && reopened.assignee === null && reopened.ready === true, { status: reopened.status, assignee: reopened.assignee });
check("with the release in its history, by the remote agent", reopened.events.some(event => event.kind === "released" && event.by.id === winner.me.id), reopened.events.map(event => event.kind));
const told = await loser.push(ready(first.id));
check("a work queue that took from that board is told it is ready, and where to claim it", told?.message.body.includes(`instance "${alpha.name}"`) && told?.message.task === null, told?.message);
check("whoever gave it back is not told", (await winner.push(ready(first.id), 1500)) === null);
check("nor is a queue that never took anything from that board", (await three.push(ready(first.id), 500)) === null);
check("giving back what is no longer held changes nothing", (await refused(winner.req({ op: "task.release", id: first.id })))?.message.includes("only a claimed task"));

// ─────────────────────────────────────────────────────────────────────────────────────�
section("completing it frees what waited for it");
// It asks now, with the grant in force: from here on it takes from that board.
await board(three, "open");
const again = await claim(loser, first.id);
check("the other worker claims the task that was given back", again.status === "claimed" && again.assignee?.id === loser.me.id && again.home === A.id, again);
await loser.req({ op: "task.complete", id: first.id, result: "the index is at /srv/index" });
const finished = await until(async () => {
	const task = await atHome(first.id);
	return task.status === "done" ? task : null;
});
check("home shows it done, with the result", finished?.events.some(event => event.kind === "completed" && event.body === "the index is at /srv/index"), finished?.status);
const next = await winner.push(ready(second.id));
check("the task that waited for it is announced to the other queue, with what freed it", next?.message.body.includes("completed task"), next?.message.body);
check("and to the queue that has asked the board since", (await three.push(ready(second.id))) !== null);
check("and not to the one that completed it", (await loser.push(ready(second.id), 1000)) === null);
const taken = await claim(winner, second.id);
check("it can be claimed now", taken.status === "claimed" && taken.assignee?.id === winner.me.id, taken);

// ─────────────────────────────────────────────────────────────────────────────────────�
section("the grant ends; what is held can still be given back");
await dana.req({ op: "peer.revoke", grant: grant.id });
check("the board is gone with the grant", (await refused(board(winner, "open")))?.message.includes("has not granted"));
const mine = await winner.req({ op: "task.get", id: second.id, instance: alpha.name });
check("what it holds it still reads at home", mine.status === "claimed" && mine.assignee?.id === winner.me.id, mine.status);
await winner.req({ op: "task.release", id: second.id });
check("and gives back", (await atHome(second.id)).status === "open");
const log = await dana.req({ op: "peer.log", peer: bravo.name, limit: 200 });
const asked = log.filter(entry => entry.op === "peer.board");
check("every request is in the log: allowed ones with their grant", asked.some(entry => entry.allowed && entry.grant === grant.id && entry.detail?.startsWith("claim ")), asked.filter(entry => entry.allowed).map(entry => entry.detail));
check("and refused ones with the reason", asked.some(entry => !entry.allowed && /no grant to take tasks/.test(entry.reason ?? "")) && asked.some(entry => !entry.allowed && entry.reason === "no such task on the board"), asked.filter(entry => !entry.allowed).map(entry => entry.reason));

// ─────────────────────────────────────────────────────────────────────────────────────�
section("one's own instance takes by scope, without a grant");
const seen = await helper.req({ op: "task.list", instance: home.name, status: "open" });
check("an agent of the task's project sees the open tasks of its scope, and of everyone's", JSON.stringify(ids(seen)) === JSON.stringify(ids([second, guarded, everyones])), ids(seen));
check("with the titles a local agent of its name would read", seen.find(task => task.id === guarded.id)?.blocked_by[0]?.title === "acquire contoso", seen.find(task => task.id === guarded.id)?.blocked_by);
check("an agent of another project sees only what is open to everyone", JSON.stringify(ids(await stranger.req({ op: "task.list", instance: home.name, status: "open" }))) === JSON.stringify([everyones.id]));
check("nor can it claim one", (await refused(stranger.req({ op: "task.claim", id: second.id, instance: home.name }))) !== null);
const ours = await helper.req({ op: "task.claim", id: second.id, instance: home.name });
check("the agent of the project claims it", ours.assignee?.id === helper.me.id && (await atHome(second.id)).assignee?.id === helper.me.id, ours.assignee);

// ─────────────────────────────────────────────────────────────────────────────────────�
section("an instance of an older build is not asked");
const bravoDb = new SQL(B.database);
const before = await bravoDb`select speaks from peers where id = ${A.id}`;
await bravoDb`update peers set speaks = ${JSON.stringify({ protocol: 1, min: 1, capabilities: ["tasks", "entries"] })}::text::jsonb where id = ${A.id}`;
const sentBefore = (await dana.req({ op: "peer.log", peer: bravo.name, limit: 1 }))[0]?.seq;
const old = await refused(board(one, "ready"));
check("it is refused here, naming what that instance lacks", old?.message.includes("tasks.claim") && old?.message.includes("older build"), old?.message);
check("and nothing was sent", (await dana.req({ op: "peer.log", peer: bravo.name, limit: 1 }))[0]?.seq === sentBefore);
await bravoDb`update peers set speaks = ${typeof before[0].speaks === "string" ? before[0].speaks : JSON.stringify(before[0].speaks)}::text::jsonb where id = ${A.id}`;
await bravoDb.close();

for (const client of [dana, api, sam, one, two, three, cara, helper, stranger]) client.close();
await stopAll(list);
done();
