/**
 * Checks what a task waits for and what it touches (docs/concepts.md, "Order and collisions")
 * against one knowd on a scratch database: readiness, dependency refusals, areas, the claim race,
 * forced claims, the order `task.list status=ready` returns, and the notice a work queue that
 * takes open tasks is woken with.
 *
 *   KNOWD=ws://127.0.0.1:7631/ws bun daemon/test/tasks.check.ts
 *
 * It creates tasks under its own people and agents and never deletes anything: point it at a
 * scratch knowd, never at one in use.
 */
import type { Task } from "@know/protocol";
import { Client } from "../../cli/src/client.ts";

/** Time for the daemon to deliver what a change pushes. */
function settle(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

const url = process.env.KNOWD ?? "ws://127.0.0.1:7631";
const cwd = process.cwd();
/** Every run uses fresh identities, so a database that was checked before does not confuse it. */
const run = Math.random().toString(36).slice(2, 8);

let passed = 0;
const failed: string[] = [];
function check(what: string, ok: boolean, seen?: unknown): void {
	if (ok) passed++;
	else failed.push(`${what}${seen === undefined ? "" : `\n      saw: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`}`);
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
}

/** The message a request is refused with; fails the check when it is not refused. */
async function refusal(what: string, act: () => Promise<unknown>, expect: RegExp): Promise<void> {
	try {
		const result = await act();
		check(what, false, result);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		check(what, expect.test(message), message);
	}
}

const person = await Client.connect({ url, user: `tasks-${run}`, cwd });
const alice = await Client.connect({ url, user: `tasks-${run}`, cwd, agent: { project: `work${run}`, title: "task check A" } });
const bob = await Client.connect({ url, user: `tasks-${run}`, cwd, agent: { project: `work${run}`, name: "bob", title: "task check B" } });
const stranger = await Client.connect({ url, user: `tasks-${run}`, cwd, agent: { project: `other${run}`, title: "task check C" } });

const SCOPE = [`work${run}/*`];
let made = 0;
const make = (title: string, extra: { blocked_by?: string[]; areas?: string[]; assignee?: string } = {}): Promise<Task> =>
	alice.request({ op: "task.create", title: `${title} #${++made}`, description: `what to do for ${title}`, scope: SCOPE, ...extra });
const get = (who: Client, id: string) => who.request({ op: "task.get", id });

// ─── Ready and blocked ──────────────────────────────────────────────────────────────────────
const a = await make("A");
check("a task with nothing in its way is ready", a.ready && a.waiting_for === null, a);
const b = await make("B", { blocked_by: [a.id] });
check("a task that waits for another is not ready", !b.ready, b);
check("it says which task it waits for", b.waiting_for?.tasks[0]?.id === a.id && b.waiting_for.tasks[0]?.status === "open", b.waiting_for);
check("the task it waits for knows what waits for it", (await get(alice, a.id)).blocks.some(link => link.id === b.id));
await refusal("claiming a blocked task is refused with the reason", () => bob.request({ op: "task.claim", id: b.id }), /is not ready.*waits for task/s);

// ─── A chain becomes ready one task at a time ───────────────────────────────────────────────
const c = await make("C", { blocked_by: [b.id] });
await alice.request({ op: "task.claim", id: a.id });
await alice.request({ op: "task.complete", id: a.id, result: "A done" });
check("the next task in a chain is ready once its blocker is done", (await get(alice, b.id)).ready);
check("the one after it is still blocked", !(await get(alice, c.id)).ready);
await bob.request({ op: "task.claim", id: b.id });
await bob.request({ op: "task.complete", id: b.id, result: "B done" });
check("the last task in the chain is ready once the middle one is done", (await get(alice, c.id)).ready);

// ─── Refusals ───────────────────────────────────────────────────────────────────────────────
await refusal("a task cannot wait for itself", () => alice.request({ op: "task.depend", id: c.id, add: [c.id] }), /cannot wait for itself/);
const d = await make("D", { blocked_by: [c.id] });
await refusal("a cycle is refused", () => alice.request({ op: "task.depend", id: c.id, add: [d.id] }), /already waits for task/);
const hidden = await stranger.request({ op: "task.create", title: `hidden #${run}`, description: "out of scope", scope: [`other${run}/*`] });
await refusal(
	"a dependency on a task the caller cannot read is refused",
	() => alice.request({ op: "task.depend", id: c.id, add: [hidden.id] }),
	/cannot be waited for/,
);
await refusal("an agent that did not create the task cannot change what it waits for", () => bob.request({ op: "task.depend", id: c.id, add: [d.id] }), /only .* can change what it waits for|already waits/);

// ─── A cancelled blocker keeps the dependent blocked ────────────────────────────────────────
const e = await make("E");
const f = await make("F", { blocked_by: [e.id] });
await alice.request({ op: "task.cancel", id: e.id, reason: "not needed" });
const blockedByCancelled = await get(alice, f.id);
check("a cancelled blocker does not unblock the task that waits for it", !blockedByCancelled.ready, blockedByCancelled.waiting_for);
check("it says the blocker was cancelled", blockedByCancelled.waiting_for?.text.includes("cancelled") === true, blockedByCancelled.waiting_for?.text);
await alice.request({ op: "task.depend", id: f.id, remove: [e.id] });
check("taking the cancelled dependency off makes it ready", (await get(alice, f.id)).ready);

// ─── Areas ──────────────────────────────────────────────────────────────────────────────────
const g = await make("G", { areas: ["Daemon/Peers"] });
check("areas are kept lower-case", g.areas[0] === "daemon/peers", g.areas);
const h = await make("H", { areas: ["daemon/peers"] });
check("two open tasks that share an area are both ready while nobody holds it", g.ready && h.ready);
await bob.request({ op: "task.claim", id: g.id });
const held = await get(alice, h.id);
check("a task whose area is held by a claimed task is not ready", !held.ready, held.waiting_for);
check("it names the task that holds the area", held.waiting_for?.areas[0]?.held_by.id === g.id, held.waiting_for?.areas);
await refusal("claiming it is refused naming that task", () => alice.request({ op: "task.claim", id: h.id }), new RegExp(`area daemon/peers is held by task ${g.id}`));
await bob.request({ op: "task.release", id: g.id });
check("releasing the holder frees the area", (await get(alice, h.id)).ready);
await bob.request({ op: "task.claim", id: g.id });
await bob.request({ op: "task.complete", id: g.id, result: "G done" });
check("completing the holder frees the area", (await get(alice, h.id)).ready);
const i = await make("I", { areas: ["web/board"] });
const j = await make("J", { areas: ["web/board"] });
await bob.request({ op: "task.claim", id: i.id });
check("another pair: the second is blocked while the first is claimed", !(await get(alice, j.id)).ready);
await alice.request({ op: "task.cancel", id: i.id, reason: "dropped" });
check("cancelling the holder frees the area", (await get(alice, j.id)).ready);
check("a task with no area is not held back by anything claimed", (await get(alice, c.id)).ready);

// ─── Claiming is atomic ─────────────────────────────────────────────────────────────────────
const race = await make("race");
const racers = await Promise.allSettled([alice.request({ op: "task.claim", id: race.id }), bob.request({ op: "task.claim", id: race.id })]);
check("two workers racing for one task: exactly one wins", racers.filter(result => result.status === "fulfilled").length === 1, racers.map(r => r.status));
const k = await make("K", { areas: ["cli/args"] });
const l = await make("L", { areas: ["cli/args"] });
const shared = await Promise.allSettled([alice.request({ op: "task.claim", id: k.id }), bob.request({ op: "task.claim", id: l.id })]);
check("two tasks that share an area: exactly one claim wins", shared.filter(result => result.status === "fulfilled").length === 1, shared.map(r => r.status));

// ─── Forcing ────────────────────────────────────────────────────────────────────────────────
const m = await make("M", { blocked_by: [d.id] });
await refusal("an agent cannot force a claim", () => bob.request({ op: "task.claim", id: m.id, force: true }), /only a person can force/);
const forced = await person.request({ op: "task.claim", id: m.id, force: true });
check("a person can force a claim", forced.status === "claimed", forced.status);
const history = await get(person, m.id);
check(
	"the forced claim is recorded in the history",
	history.events.some(event => event.kind === "claimed" && (event.body ?? "").startsWith("forced by")),
	history.events.filter(event => event.kind === "claimed"),
);

// ─── Listing ────────────────────────────────────────────────────────────────────────────────
const ready = await alice.request({ op: "task.list", status: "ready", scope: SCOPE, limit: 200 });
check("task.list status=ready returns only open tasks that can be started", ready.every(task => task.status === "open" && task.ready));
check("it leaves out the blocked ones", !ready.some(task => task.id === d.id));
const blocked = await alice.request({ op: "task.list", status: "blocked", scope: SCOPE, limit: 200 });
check("task.list status=blocked returns open tasks that cannot be started, with a reason", blocked.length > 0 && blocked.every(task => task.status === "open" && !task.ready && task.waiting_for !== null));
// Three ready tasks created in a known order, the last of which unblocks two others.
const first = await make("order first");
const second = await make("order second");
const hub = await make("order hub");
await alice.request({ op: "task.create", title: `waits 1 #${run}`, description: "x", scope: SCOPE, blocked_by: [hub.id] });
await alice.request({ op: "task.create", title: `waits 2 #${run}`, description: "x", scope: SCOPE, blocked_by: [hub.id] });
const ordered = (await alice.request({ op: "task.list", status: "ready", scope: SCOPE, limit: 200 })).map(task => task.id);
const [firstAt, secondAt, hubAt] = [ordered.indexOf(first.id), ordered.indexOf(second.id), ordered.indexOf(hub.id)];
check("ready tasks that unblock the most others come first", hubAt < firstAt && hubAt < secondAt, ordered.slice(0, 4));
check("among the rest the oldest comes first", firstAt < secondAt, { firstAt, secondAt });

// ─── Rewriting what a task asks for ─────────────────────────────────────────────────────────
const told: string[] = [];
bob.onPush(push => {
	if (push.push === "message" && push.message.task !== null) told.push(`${push.message.task}\n${push.message.body}`);
});
const amended = await make("amended");
await bob.request({ op: "task.claim", id: amended.id });
await refusal(
	"an agent that is neither the creator nor a person cannot rewrite a task",
	() => bob.request({ op: "task.edit", id: amended.id, title: `bob's wording #${run}` }),
	/only .* can rewrite what it asks for/,
);
const rewritten = await alice.request({ op: "task.edit", id: amended.id, title: `amended again #${run}`, description: "what to do instead" });
check(
	"its creator can rewrite a claimed task, which keeps its id and its assignee",
	rewritten.id === amended.id && rewritten.title === `amended again #${run}` && rewritten.description === "what to do instead" && rewritten.status === "claimed",
	rewritten,
);
const rewrote = (await get(alice, amended.id)).events.find(event => event.kind === "edited");
check(
	"the history keeps the title and the description as they stood",
	rewrote?.body?.includes(amended.title) === true && rewrote.body.includes(amended.description),
	rewrote,
);
await settle(400);
const toldOfEdit = told.find(text => text.startsWith(amended.id) && text.includes("rewrote"));
check("the assignee is told that the task it holds says something else", toldOfEdit !== undefined, told);
check("the notice names the task without carrying the new text", toldOfEdit?.includes("what to do instead") !== true, toldOfEdit);
await bob.request({ op: "task.complete", id: amended.id, result: "done as rewritten" });
await refusal(
	"a finished task cannot be rewritten",
	() => alice.request({ op: "task.edit", id: amended.id, description: "too late" }),
	/is done; what it asked for is what was done/,
);

// ─── A rewrite at the edges of what a task may legally say ──────────────────────────────────
// The longest pair a task can hold, each ending in a mark of its own: the history has to keep both
// whole and to the last character, not a readable part of them.
const longestTitle = `edge ${run} `.padEnd(290, "t") + " titletail";
const longestDescription = `edge ${run} `.padEnd(7991, "d") + "descrtail";
const edge = await alice.request({ op: "task.create", title: longestTitle, description: longestDescription, scope: SCOPE });
await alice.request({ op: "task.edit", id: edge.id, title: `edge rewritten #${run}`, description: "shorter now" });
const keptEdge = (await get(alice, edge.id)).events.find(event => event.kind === "edited");
check(
	"the history keeps the longest title and description a task may have, both whole",
	keptEdge?.body === `Title was: ${longestTitle}\n\nDescription was:\n${longestDescription}`,
	{ title: longestTitle.length, description: longestDescription.length, body: keptEdge?.body?.length, tail: keptEdge?.body?.slice(-20) },
);
// A field nobody rewrote is the field the task had, spaces and all: no client may tidy it on the way.
const padded = "  spaces around what has to be done  ";
const untouched = await alice.request({ op: "task.create", title: `  padded ${run}  `, description: padded, scope: SCOPE });
const titleOnly = await alice.request({ op: "task.edit", id: untouched.id, title: `padded no longer #${run}` });
check("a rewrite of the title alone leaves the description exactly as it was", titleOnly.description === padded, JSON.stringify(titleOnly.description));
const broken = await make("rewritten over two lines");
await bob.request({ op: "task.claim", id: broken.id });
await alice.request({ op: "task.edit", id: broken.id, title: `first line #${run}\nsecond line` });
await settle(400);
const overTwoLines = told.find(text => text.startsWith(broken.id) && text.includes("first line"));
check(
	"a title written over several lines still reaches the assignee as one line",
	overTwoLines !== undefined && overTwoLines.split("\n").length === 2,
	overTwoLines,
);
await bob.request({ op: "task.release", id: broken.id });

// ─── Narrowing what a task collides with ────────────────────────────────────────────────────
const narrow = await make("narrowing", { areas: ["cli/narrow", "daemon/narrow"] });
await refusal(
	"an agent that neither created the task nor holds it cannot touch its areas",
	() => bob.request({ op: "task.area", id: narrow.id, areas: ["cli/narrow"] }),
	/only .* can change its areas, and its assignee can only drop areas of a task it holds/,
);
await bob.request({ op: "task.claim", id: narrow.id });
const dropped = await bob.request({ op: "task.area", id: narrow.id, areas: ["cli/narrow"] });
check("the assignee can drop one of the areas of the task it holds", dropped.areas.join(", ") === "cli/narrow", dropped.areas);
await refusal(
	"the assignee cannot give its task another area",
	() => bob.request({ op: "task.area", id: narrow.id, areas: ["cli/narrow", "web/narrow"] }),
	/yours to narrow, not to widen/,
);
check("and the areas are as they were after the refusal", (await get(bob, narrow.id)).areas.join(", ") === "cli/narrow");
const emptied = await bob.request({ op: "task.area", id: narrow.id, areas: [] });
check("the assignee can drop every area of the task it holds", emptied.areas.length === 0, emptied.areas);
const given = await alice.request({ op: "task.area", id: narrow.id, areas: ["daemon/narrow"] });
check("its creator can still give a claimed task an area", given.areas.join(", ") === "daemon/narrow", given.areas);
const takenBack = await alice.request({ op: "task.area", id: narrow.id, areas: [] });
check("and can drop it again", takenBack.areas.length === 0, takenBack.areas);
const recorded = (await get(alice, narrow.id)).events.filter(event => event.kind === "area").map(event => event.body ?? "");
check(
	"every change says in the history what the areas were and what they are now",
	recorded.includes("cli/narrow (was cli/narrow, daemon/narrow)") && recorded.includes("no areas (was cli/narrow)"),
	recorded,
);
const lotOfAreas = await make("dropping the lot", { areas: ["protocol/narrow"] });
const none = await alice.request({ op: "task.area", id: lotOfAreas.id, areas: [] });
check("no labels at all drops the areas rather than leaving them as they were", none.areas.length === 0 && (await get(alice, lotOfAreas.id)).areas.length === 0, none.areas);

// ─── A client that knows nothing of any of this ─────────────────────────────────────────────
const plain = await make("plain");
const claimed = await bob.request({ op: "task.claim", id: plain.id });
check("a client that sends none of the new fields claims an unblocked task as before", claimed.status === "claimed" && claimed.assignee !== null, claimed.status);
await bob.request({ op: "task.release", id: plain.id });
await refusal(
	"and is refused a blocked one with a message it can show",
	() => bob.request({ op: "task.claim", id: d.id }),
	/not ready.*list the tasks that can be started now/is,
);

// ─── A work queue that takes open tasks is woken when one becomes ready ─────────────────────
const worker = await Client.connect({ url, user: `tasks-${run}`, cwd, agent: { project: `work${run}`, name: "worker", title: "task check worker" } });
const woken: string[] = [];
worker.onPush(push => {
	if (push.push === "message" && push.message.task !== null) woken.push(`${push.message.task}\n${push.message.body}`);
});
await worker.request({ op: "session.update", workqueue: "take anything in this scope", workqueue_open: true });
const blocker = await make("queue blocker");
const waiting = await make("queue waiting", { blocked_by: [blocker.id] });
await settle(400);
check("a work queue is not woken for a task that is not ready", !woken.some(text => text.startsWith(waiting.id)), woken);
check("nor for a task it did not become ready by", woken.filter(text => text.startsWith(blocker.id)).length <= 1);
const beforeBlockerDone = woken.length;
await alice.request({ op: "task.claim", id: blocker.id });
await alice.request({ op: "task.complete", id: blocker.id, result: "done" });
await settle(600);
const notice = woken.find(text => text.startsWith(waiting.id));
check("it is woken when the task becomes ready", notice !== undefined, woken.slice(beforeBlockerDone));
check("the notice says the task is ready and to claim it", notice?.includes("is ready") === true && notice.includes("Claim it"), notice);
const taken = await worker.request({ op: "task.claim", id: waiting.id });
check("the woken worker can claim it", taken.status === "claimed");

for (const client of [person, alice, bob, stranger, worker]) client.close();
console.log(`\n${passed} passed, ${failed.length} failed`);
if (failed.length > 0) {
	console.log(failed.map(line => `  - ${line}`).join("\n"));
	process.exit(1);
}
