// Rewriting a task whose assignee is on another instance: the copy over there takes the text the
// rewrite gave the task, and its history holds the pair the rewrite replaced, both whole, at the
// longest a task may legally be. Two instances: alpha (dana; agent api) and bravo (sam; agent
// webapp), held as the same person's own, so tasks pass between them.
// Run with `bun daemon/test/run.mjs rewrite`.
import { check, connect, done, instances, linkBy, section, stopAll, until } from "../harness/lib.mjs";

const { list } = await instances(["alpha", "bravo"]);
const [A, B] = list;
const dana = await connect(A.port, { kind: "user", name: "dana" });
const api = await connect(A.port, { kind: "agent", project: "api" }, { owner: "dana" });
const sam = await connect(B.port, { kind: "user", name: "sam" });
const web = await connect(B.port, { kind: "agent", project: "webapp" }, { owner: "sam" });
await linkBy(dana, sam, {}, "mine");
// The handle an agent over there answers to here is the name this instance gave that instance.
const bravo = (await dana.req({ op: "peer.list" })).find(peer => peer.id === B.id);
// A remote principal can be named here once this instance has seen it in bravo's directory.
await api.req({ op: "peer.directory", peer: bravo.name });

// The longest title and description a task may hold, each ending in a mark of its own: what the
// history keeps of a rewrite is read to the last character, not to where a sentence had room.
const longestTitle = `${"t".repeat(290)} titletail`;
const longestDescription = `${"d".repeat(7991)}descrtail`;

// ───────────────────────────────────────────────────────────────────────────────────────────
section("a task of alpha, worked on from bravo");
const task = await api.req({ op: "task.create", title: "what to do over there", description: "as it was first written", assignee: `webapp@${bravo.name}` });
check("a task is assigned to an agent of the other instance", task.assignee?.home === B.id, task.assignee);
const copy = await until(async () => (await web.req({ op: "task.list", status: "all", limit: 50 })).find(one => one.id === task.id) ?? null);
check("the assignee's instance holds the copy, with the text as it stands", copy?.title === "what to do over there" && copy?.description === "as it was first written", {
	title: copy?.title,
	description: copy?.description,
});

// ───────────────────────────────────────────────────────────────────────────────────────────
section("the rewrite, and what the copy keeps of it");
// The task is first given the longest text it may legally hold, so that the rewrite after it has
// the longest possible pair to keep: that is where a bound on a sentence used to eat the tail.
await api.req({ op: "task.edit", id: task.id, title: longestTitle, description: longestDescription });
const grown = await until(async () => {
	const got = await web.req({ op: "task.get", id: task.id });
	return got.title === longestTitle ? got : null;
});
check("the copy takes a rewrite at the longest a task may be", grown?.description === longestDescription, { description: grown?.description?.length });
await api.req({ op: "task.edit", id: task.id, title: "what it asks for now", description: "shorter than it was" });
const rewritten = await until(async () => {
	const got = await web.req({ op: "task.get", id: task.id });
	return got.title === "what it asks for now" ? got : null;
});
check("the copy takes the text the rewrite gave the task", rewritten?.description === "shorter than it was", rewritten?.description);
const expected = `Title was: ${longestTitle}\n\nDescription was:\n${longestDescription}`;
const event = rewritten?.events?.find(one => one.kind === "edited" && one.body?.startsWith("Title was: t")) ?? null;
check("and its history holds the title and description the rewrite replaced, both whole", event?.body === expected, {
	body: event?.body?.length,
	tail: event?.body?.slice(-20),
});
const here = (await api.req({ op: "task.get", id: task.id })).events.find(one => one.kind === "edited" && one.body?.startsWith("Title was: t"));
check("the two sides read the same history of it", here?.body === expected, { home: here?.body?.length, copy: event?.body?.length });

for (const client of [dana, api, sam, web]) client.close();
await stopAll(list);
done();
