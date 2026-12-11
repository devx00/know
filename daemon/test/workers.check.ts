/**
 * Checks `/workers` (extension/workers.ts) and the hand-over it rests on (`task.hand`): what one
 * run of the command starts, how a second run adjusts a pool that is already running, and that a
 * task whose work is only on a branch does not make the tasks that wait for it ready until the
 * agent that integrates completes it.
 *
 *   KNOWD=ws://127.0.0.1:7641/ws bun daemon/test/workers.check.ts
 *
 * Sessions are never really started: `work.command` here is a script that appends its argument and
 * its environment to a file, so nothing but that file is written. The worker and the orchestrator
 * are scripted clients, as in tasks.check.ts. It creates tasks under its own people and agents and
 * never deletes anything: point it at a scratch knowd, never at one in use.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@know/protocol";
import { Client } from "../../cli/src/client.ts";
import { brief, environment, type Launch, type Pool, poolLaunches, startSession } from "../../extension/workers.ts";

const url = process.env.KNOWD ?? "ws://127.0.0.1:7641/ws";
const cwd = process.cwd();
const run = Math.random().toString(36).slice(2, 8);
const project = `wk${run}`;

let passed = 0;
const failed: string[] = [];
function check(what: string, ok: boolean, detail?: unknown): void {
	if (ok) passed++;
	else failed.push(`${what}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
}

/** The message a request is refused with; fails the check when it is not refused. */
async function refusal(what: string, call: () => Promise<unknown>, expect: RegExp): Promise<void> {
	try {
		await call();
		check(what, false, "it was allowed");
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		check(what, expect.test(message), message);
	}
}

// ─── What one run of /workers starts ────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "know-workers-"));
const log = join(dir, "started.txt");
const fake = join(dir, "fake-harness");
writeFileSync(
	fake,
	`#!/bin/sh\nprintf '%s\\n' "AGENT=$KNOW_AGENT PROJECT=$KNOW_PROJECT ROLE=$KNOW_WORK_ROLE INDEX=$KNOW_WORK_INDEX SCOPE=$KNOW_WORK_SCOPE MODEL=$KNOW_WORK_MODEL CWD=$KNOW_WORK_CWD PWD=$PWD BASE=$KNOW_WORK_BASE INTEGRATION=$KNOW_WORK_INTEGRATION BRIEF=\${1%%\n*}" >>"${log}"\n`,
	{ mode: 0o755 },
);
const pool: Pool = { project, scope: "accounts/*", cwd, orchestrator: `${project}/orchestrator`, integration: "pr", base: "master" };
const started = (): string[] => readFileSync(log, "utf8").split("\n").filter(line => line !== "");
const launchAll = async (launches: readonly Launch[]): Promise<void> => {
	for (const launch of launches) startSession(fake, launch);
	// The children are released at once; give them a moment to write.
	await Bun.sleep(300);
};

const first = poolLaunches({ count: 3, scope: "accounts/*", model: "x", orchestratorModel: "" }, pool, [], false);
check(
	"/workers 3 accounts/* --model x starts three workers and one orchestrator",
	first.launches.map(launch => launch.handle).join(" ") === `${project}/orchestrator ${project}/worker-1 ${project}/worker-2 ${project}/worker-3`,
	first.launches.map(launch => launch.handle),
);
check("the orchestrator takes the workers' model when none of its own is given", first.launches[0]?.model === "x", first.launches[0]?.model);
await launchAll(first.launches);
const lines = started();
check("the launch command ran once per session", lines.length === 4, lines.length);
check(
	"each session is given its identity, role, scope, model and directory",
	lines.includes(`AGENT=orchestrator PROJECT=${project} ROLE=orchestrator INDEX= SCOPE=accounts/* MODEL=x CWD=${cwd} PWD=${cwd} BASE=master INTEGRATION=pr BRIEF=You are ${project}/orchestrator, the orchestrator of the ${project} pool in ${cwd}. Workers hand you finished branches of tasks in accounts/*; you review each and put it into master. One at a time.`) &&
		lines.includes(`AGENT=worker-2 PROJECT=${project} ROLE=worker INDEX=2 SCOPE=accounts/* MODEL=x CWD=${cwd} PWD=${cwd} BASE=master INTEGRATION=pr BRIEF=You are ${project}/worker-2, a worker of the ${project} pool in ${cwd}. Work through the ready tasks of accounts/*, one at a time.`),
	lines,
);
check("the brief is the command's last argument and the session's whole instruction", brief(first.launches[1] as Launch).includes('know_task_update op "hand"'));
check("KNOW_PROJECT and KNOW_AGENT are the identity the session takes", environment(first.launches[3] as Launch).KNOW_AGENT === "worker-3");

const fewer = poolLaunches({ count: 2, scope: "accounts/*", model: "x", orchestratorModel: "" }, pool, [1, 2, 3], true);
check("running it again with 2 starts nothing", fewer.launches.length === 0, fewer.launches);
check("it tells the third worker to stop", fewer.stop.join(",") === "3", fewer.stop);
const more = poolLaunches({ count: 4, scope: "accounts/*", model: "x", orchestratorModel: "" }, pool, [1, 2, 3], true);
check("running it with 4 starts the one worker that is missing", more.launches.map(launch => launch.handle).join(" ") === `${project}/worker-4`, more.launches.map(launch => launch.handle));
check("it never starts a second orchestrator", more.launches.every(launch => launch.role === "worker"));
await launchAll(more.launches);
check("the second run started one more session and no other", started().length === 5, started().length);
rmSync(dir, { recursive: true, force: true });

// ─── The hand-over ──────────────────────────────────────────────────────────────────────────
const SCOPE = [`${project}/*`];
const person = await Client.connect({ url, user: `workers-${run}`, cwd });
const lead = await Client.connect({ url, user: `workers-${run}`, cwd, agent: { project, title: "workers check lead" } });
const worker = await Client.connect({ url, user: `workers-${run}`, cwd, agent: { project, name: "worker-1", title: "workers check worker" } });
const orchestrator = await Client.connect({ url, user: `workers-${run}`, cwd, agent: { project, name: "orchestrator", title: "workers check orchestrator" } });
const idle = await Client.connect({ url, user: `workers-${run}`, cwd, agent: { project, name: "bystander", title: "workers check bystander" } });
const stranger = await Client.connect({ url, user: `workers-${run}`, cwd, agent: { project: `other${run}`, title: "workers check stranger" } });
// A session started by `/workers` runs the brief it was given as a work queue: that is what makes
// it a principal a task may be handed to.
await worker.request({ op: "session.update", workqueue: "worker of the pool", workqueue_open: true });
await orchestrator.request({ op: "session.update", workqueue: "orchestrator of the pool" });
await stranger.request({ op: "session.update", workqueue: "elsewhere" });

const woken: string[] = [];
orchestrator.onPush(push => {
	if (push.push === "message" && push.message.task !== null) woken.push(`${push.message.task}\n${push.message.body}`);
});

const make = (title: string, extra: { blocked_by?: string[] } = {}): Promise<Task> =>
	lead.request({ op: "task.create", title: `${title} #${run}`, description: `what to do for ${title}`, scope: SCOPE, ...extra });
const get = (who: Client, id: string) => who.request({ op: "task.get", id });

const feature = await make("feature");
const after = await make("after", { blocked_by: [feature.id] });
await worker.request({ op: "task.claim", id: feature.id });

await refusal(
	"a task cannot be handed to a person",
	() => worker.request({ op: "task.hand", id: feature.id, to: `user/workers-${run}`, body: "branch work/x" }),
	/is a person/,
);
await refusal(
	"a task cannot be handed to an agent that is taking no work",
	() => worker.request({ op: "task.hand", id: feature.id, to: `${project}/bystander`, body: "branch work/x" }),
	/not taking work/,
);
await refusal(
	"a task cannot be handed out of its scope",
	() => worker.request({ op: "task.hand", id: feature.id, to: `other${run}`, body: "branch work/x" }),
	/not in the task's scope/,
);
await refusal(
	"only the assignee can hand a task on",
	() => lead.request({ op: "task.hand", id: feature.id, to: `${project}/orchestrator`, body: "branch work/x" }),
	/only .* can hand it on/,
);

const handed = await worker.request({
	op: "task.hand",
	id: feature.id,
	to: `${project}/orchestrator`,
	body: "branch work/feature in ../know-feature; daemon/src/tasks.ts changed; bunx tsc --noEmit and bun test cli/test pass",
});
check("the hand-over makes the receiver the assignee", handed.assignee?.handle === `${project}/orchestrator`, handed.assignee?.handle);
check("the task stays claimed", handed.status === "claimed", handed.status);
check("the task that waits for it is still not ready", !(await get(lead, after.id)).ready);
const history = await get(orchestrator, feature.id);
check(
	"the hand-over is in the history, with what was handed over and to whom",
	history.events.some(event => event.kind === "handed" && event.assignee?.handle === `${project}/orchestrator` && (event.body ?? "").includes("work/feature")),
	history.events.map(event => event.kind),
);
await Bun.sleep(400);
check("the receiver was told by direct message, as of an assignment", woken.some(text => text.startsWith(feature.id) && text.includes("handed you")), woken);

await refusal(
	"the worker can no longer complete what it handed on",
	() => worker.request({ op: "task.complete", id: feature.id, result: "merged" }),
	/only .* can complete it/,
);
const back = await orchestrator.request({ op: "task.hand", id: feature.id, to: `${project}/worker-1`, body: "the tests do not cover the refusal; fix on the same branch" });
check("the orchestrator can hand a task back to its worker", back.assignee?.handle === `${project}/worker-1`, back.assignee?.handle);
await worker.request({ op: "task.hand", id: feature.id, to: `${project}/orchestrator`, body: "fixed and pushed" });

await orchestrator.request({ op: "task.complete", id: feature.id, result: "merged into master as abc1234" });
check("the dependent task becomes ready once the integrator completes it", (await get(lead, after.id)).ready);

// ─── A client that knows nothing of hand-overs ──────────────────────────────────────────────
const old = await Client.connect({ url, user: `workers-${run}`, cwd, agent: { project, name: "old-client", title: "workers check old client" } });
const seen = await get(old, feature.id);
check("an old client reads a task with a hand-over in its history", seen.status === "done" && seen.events.length > 0, seen.events.length);
const ready = await old.request({ op: "task.list", status: "ready", scope: SCOPE, limit: 50 });
check("and still finds the work that can be started now", ready.some(task => task.id === after.id), ready.map(task => task.id));
await old.request({ op: "task.claim", id: after.id });
check("and still claims and completes a task as before", (await old.request({ op: "task.complete", id: after.id, result: "done" })).status === "done");

for (const client of [person, lead, worker, orchestrator, idle, stranger, old]) client.close();
console.log(`\n${passed} passed, ${failed.length} failed`);
if (failed.length > 0) {
	console.log(failed.map(line => `  - ${line}`).join("\n"));
	process.exit(1);
}
