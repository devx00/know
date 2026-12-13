/**
 * `/workers`: a pool of agent sessions that work through the ready tasks of a scope, and one
 * orchestrator that reviews what they finish and puts it into the main line.
 *
 * Each session is started by one configurable command (`work.command`), as a hand-off is, with the
 * brief as its last argument and an environment that says who it is, where, on what and with which
 * model. A started session recognises its role by that environment and runs a Know work queue with
 * the same brief, so a resume or a compaction restates it.
 *
 * Why an orchestrator at all: a task that waits for another becomes ready the moment that one is
 * done, so a worker must not complete a task whose work is still only on a branch — the next
 * worker would branch from a main line without it. A worker hands its task on instead
 * (`task.hand`): the task stays claimed, its areas stay held, and only the orchestrator completes
 * it, once the work is really in the main line or its pull request is merged.
 */
import type { PrincipalInfo, Task } from "@know/protocol";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Integration } from "../config/index.ts";
import type { Client } from "./client.ts";
import { errorText, field, form, SCOPE_SELECTOR, SELECTOR_MAX, showOutput, UsageError } from "./commands.ts";
import { formatTaskLine } from "./tasks.ts";
import type { Work } from "./work.ts";

const USAGE =
	"/workers <count 1-16> [<scope>] [--model <model>] [--orchestrator-model <model>] | /workers status | /workers stop (scope: a task scope selector such as accounts/*, @group or * ; default this project)";

/** Most sessions one pool may run; each is a model with a shell of its own. */
const MAX_WORKERS = 16;
/** How long the git and gh questions about this repository may take. */
const PROBE_MS = 10_000;
/** How much of a task title or a session's state one status line shows. */
const CLIP = 70;

export type Role = "worker" | "orchestrator";

/** What one session of the pool is started with: the environment of `work.command` and its brief. */
export interface Launch {
	role: Role;
	/** 1-based worker number; null for the orchestrator. */
	index: number | null;
	/** `<project>/worker-<n>` or `<project>/orchestrator`. */
	handle: string;
	project: string;
	/** Which tasks the pool takes: one scope selector. */
	scope: string;
	/** The model the wrapper is to start the session on; null to leave that to the wrapper. */
	model: string | null;
	/** Where the session starts: the main checkout. */
	cwd: string;
	orchestrator: string;
	integration: Integration;
	/** The branch workers branch from and the orchestrator integrates into. */
	base: string;
}


/**
 * The environment `work.command` is run with. KNOW_PROJECT and KNOW_AGENT are what the Know
 * extension of the started session reads its identity from; the KNOW_WORK_* variables are for the
 * wrapper (the model and the directory) and for that session's own extension, which rebuilds its
 * brief from them.
 */
export function environment(launch: Launch): Record<string, string> {
	return {
		KNOW_WORK_ROLE: launch.role,
		KNOW_WORK_INDEX: launch.index === null ? "" : String(launch.index),
		KNOW_WORK_PROJECT: launch.project,
		KNOW_WORK_SCOPE: launch.scope,
		KNOW_WORK_MODEL: launch.model ?? "",
		KNOW_WORK_CWD: launch.cwd,
		KNOW_WORK_ORCHESTRATOR: launch.orchestrator,
		KNOW_WORK_INTEGRATION: launch.integration,
		KNOW_WORK_BASE: launch.base,
		KNOW_PROJECT: launch.project,
		KNOW_AGENT: launch.role === "orchestrator" ? "orchestrator" : `worker-${String(launch.index)}`,
	};
}

/**
 * Starts one session with `command`, which gets the brief as its one argument and is run in the
 * launch's directory. The session outlives this one: the child is released at once and nothing
 * waits for it, as a hand-off does.
 */
export function startSession(command: string, launch: Launch): void {
	const child = Bun.spawn(["sh", "-c", `${command} "$1"`, "know-workers", brief(launch)], {
		cwd: launch.cwd,
		env: { ...process.env, ...environment(launch) },
		stdin: "ignore",
		// The pool's sessions have terminals of their own; anything written here would land in this one's UI.
		stdout: "ignore",
		stderr: "ignore",
	});
	child.unref();
}

/** What one run of `/workers <count>` starts, and which workers it tells to stop. */
export interface PoolPlan {
	/** One per session to start: the orchestrator first, when there is none yet. */
	launches: Launch[];
	/** Worker numbers to tell to stop; their sessions stay open. */
	stop: number[];
}

/** What every session of a pool shares: where it works, on what, and how its work is taken in. */
export type Pool = Pick<Launch, "project" | "scope" | "cwd" | "orchestrator" | "integration" | "base">;

/**
 * The sessions a run of `/workers` starts. `workers` are the numbers running now, which are kept:
 * a pool of three cut to two and raised again is 1, 2, 3. A project has one orchestrator, so one
 * that is running is never started again.
 */
export function poolLaunches(asked: Asked, pool: Pool, workers: readonly number[], orchestrator: boolean): PoolPlan {
	const running = new Set(workers);
	const launches: Launch[] = orchestrator
		? []
		: [{ ...pool, role: "orchestrator", index: null, handle: pool.orchestrator, model: asked.orchestratorModel || asked.model || null }];
	for (let number = 1; number <= asked.count; number++) {
		if (running.has(number)) continue;
		launches.push({ ...pool, role: "worker", index: number, handle: `${pool.project}/worker-${String(number)}`, model: asked.model || null });
	}
	return { launches, stop: [...running].filter(number => number > asked.count).sort((a, b) => a - b) };
}

/** The worker number of a pool handle, or null when it is not one of `project`'s workers. */
export function workerNumber(handle: string, project: string): number | null {
	const match = new RegExp(`^${project}/worker-([1-9][0-9]*)$`).exec(handle);
	const number = match === null ? Number.NaN : Number(match[1]);
	return Number.isInteger(number) && number <= MAX_WORKERS ? number : null;
}

/** What the brief tells a worker to do. Kept short on purpose: the project's guide holds the rest. */
function workerBrief(launch: Launch): string {
	const { handle, scope, base, orchestrator, cwd } = launch;
	return [
		`You are ${handle}, a worker of the ${launch.project} pool in ${cwd}. Work through the ready tasks of ${scope}, one at a time.`,
		"",
		`- Find work with know_task_list, status "ready", scope "${scope}", and take them in the order it gives. Claim one (know_task_update op "claim") before you start; a refused claim means someone was first, so take the next instead.`,
		`- For each task make a git worktree of your own outside this checkout and a branch for it from the current ${base}: \`git worktree add -b work/<task-id> ../<repo>-<task-id> ${base}\`. Work only there. Never work in ${cwd} itself, and never push or commit to ${base}.`,
		"- Install or build whatever the project needs inside that worktree, and follow the project's guide (`.know/guide.md`, `know guide`) for how to test. Run its checks before you call the work done.",
		`- Then commit on the branch and hand the task to ${orchestrator} (know_task_update op "hand", assignee "${orchestrator}") with the branch name, the worktree path, what changed, and how you checked it. Do not complete it yourself: the work is not in ${base} yet, and completing it would start the tasks that wait for it.`,
		`- Keep the branch until ${orchestrator} says it has taken it; then \`git worktree remove\` yours. If a hand-over is refused because ${orchestrator} is not there, keep the task, say so in a note (op "note"), and hand it over when it is back.`,
		'- If the task turns out to need another one done first, add that with op "depend" and give yours back with op "release". If you cannot do it at all, say why in a note and release it.',
		`- ${orchestrator} may hand a task back with what to fix: fix it on the same branch and hand it over again.`,
		"- After every hand-over, look again (know_task_list, status \"ready\") and take the next. Stop only when that list comes back empty: say so in one sentence. A task that becomes ready later wakes you; do not poll.",
	].join("\n");
}

/** What the brief tells the orchestrator to do. */
function orchestratorBrief(launch: Launch): string {
	const { handle, scope, base, integration, cwd } = launch;
	return [
		`You are ${handle}, the orchestrator of the ${launch.project} pool in ${cwd}. Workers hand you finished branches of tasks in ${scope}; you review each and put it into ${base}. One at a time.`,
		"",
		"- A hand-over wakes you with a direct message naming the task. Read it in full (know_task_get): the branch, the worktree, what changed and how it was checked.",
		`- Review that branch against the task's description and what it says it is done when. Run the project's own checks yourself (\`.know/guide.md\`, \`know guide\`), in a worktree of your own made from the branch: never in ${cwd}, and never in the worker's worktree, which is theirs to keep clean. Never integrate work whose checks fail.`,
		integration === "merge"
			? `- This project integrates by merging: rebase or merge the branch onto ${base}, run the checks again, then fast-forward ${base} and complete the task (op "complete") naming the commit. Never rewrite the history of ${base} and never force-push it.`
			: `- This project integrates by pull request: push the branch and open one that quotes the task (\`gh pr create\`), add its URL to the task as a note, and keep the task claimed — it is not done until the pull request is merged. You do not merge pull requests: a person does, or whoever they asked to. Look at the open pull requests whenever you are woken and again when you finish another review, at least once a turn; when one is merged, complete its task naming it. Never rewrite the history of ${base}.`,
		'- When the work is in place, tell the worker that handed it over (know_dm) that you have taken the branch, so it can remove its worktree. If the review fails, hand the task back to that worker (op "hand") with exactly what to fix; if that worker is gone, release it (op "release") with a note saying what you found.',
		"- Two branches that conflict: hand one back saying what to rebase onto, rather than resolving it for them.",
		`- Watch the board (know_task_list, status "blocked" and "claimed"): a task waiting for a cancelled one, or held for hours by a worker that is no longer online, is for the person in this session to decide. Say so here and leave it alone.`,
		"- When nothing waits for you, say so in one sentence and stop. The next hand-over wakes you; do not poll.",
	].join("\n");
}

/** The whole text a launched session is given: as the argument of `work.command`, and as the queue it runs. */
export function brief(launch: Launch): string {
	return launch.role === "orchestrator" ? orchestratorBrief(launch) : workerBrief(launch);
}

/** The launch a started session is of, read back from its own environment; null when it was not started by `/workers`. */
export function launchFromEnv(env: Record<string, string | undefined>): Launch | null {
	const role = env.KNOW_WORK_ROLE;
	const project = env.KNOW_WORK_PROJECT ?? env.KNOW_PROJECT ?? "";
	if ((role !== "worker" && role !== "orchestrator") || project === "") return null;
	const index = role === "worker" ? Number(env.KNOW_WORK_INDEX) : Number.NaN;
	if (role === "worker" && !Number.isInteger(index)) return null;
	return {
		role,
		index: role === "worker" ? index : null,
		handle: `${project}/${role === "worker" ? `worker-${String(index)}` : "orchestrator"}`,
		project,
		scope: env.KNOW_WORK_SCOPE || `${project}/*`,
		model: env.KNOW_WORK_MODEL || null,
		cwd: env.KNOW_WORK_CWD || process.cwd(),
		orchestrator: env.KNOW_WORK_ORCHESTRATOR || `${project}/orchestrator`,
		integration: env.KNOW_WORK_INTEGRATION === "merge" ? "merge" : "pr",
		base: env.KNOW_WORK_BASE || "main",
	};
}

/** What `/workers <count>` was given, once the arguments or the form have supplied it. */
export interface Asked {
	count: number;
	/** Empty: the project of this session. */
	scope: string;
	model: string;
	orchestratorModel: string;
}

function parseArgs(args: string): Asked | null {
	const words = args.trim().split(/\s+/).filter(word => word !== "");
	if (words.length === 0) return null;
	const asked: Asked = { count: 0, scope: "", model: "", orchestratorModel: "" };
	const rest: string[] = [];
	for (let index = 0; index < words.length; index++) {
		const word = words[index] ?? "";
		if (word === "--model" || word === "--orchestrator-model") {
			const value = words[++index];
			if (value === undefined || value.startsWith("--")) throw new UsageError(`${word} needs a model`);
			if (word === "--model") asked.model = value;
			else asked.orchestratorModel = value;
		} else rest.push(word);
	}
	const [count, scope, ...extra] = rest;
	if (count === undefined) throw new UsageError("give the number of workers");
	if (extra.length > 0) throw new UsageError(`"${extra.join(" ")}" is neither a count nor a scope`);
	const wanted = Number(count);
	if (!Number.isInteger(wanted) || wanted < 1 || wanted > MAX_WORKERS) {
		throw new UsageError(`"${count}" is not a number of workers: give 1 to ${MAX_WORKERS}`);
	}
	if (scope !== undefined && (scope.length > SELECTOR_MAX || !SCOPE_SELECTOR.test(scope))) {
		throw new UsageError(`"${scope}" is not a scope selector; expected \`*\`, \`<project>/*\`, \`<project>\`, \`<project>/<name>\` or \`@<group>\``);
	}
	asked.count = wanted;
	asked.scope = scope ?? "";
	return asked;
}

export interface WorkersDeps {
	client: Client;
	/** This session's work queue: a started session adopts the brief it was launched with as one. */
	work: Work;
}

/** Registers `/workers`, and makes a session started by it run the brief it was given. */
export function registerWorkers(pi: ExtensionAPI, deps: WorkersDeps): void {
	const { client } = deps;

	const run = async (ctx: ExtensionCommandContext, body: () => Promise<void>): Promise<void> => {
		try {
			client.bind(ctx);
			await body();
		} catch (err) {
			if (err instanceof UsageError) ctx.ui.notify(`${err.message}. Usage: ${USAGE}`, "warning");
			else ctx.ui.notify(errorText(err), "error");
		}
	};

	/** Trimmed standard output of a command in `cwd`; null when it fails or prints nothing. */
	const output = async (command: string, args: string[], cwd: string): Promise<string | null> => {
		try {
			const result = await pi.exec(command, args, { cwd, timeout: PROBE_MS });
			return result.code === 0 ? result.stdout.trim() || null : null;
		} catch {
			return null;
		}
	};

	/** The branch workers branch from: `work.base`, else `branches.main`, else what the repository says. */
	const baseBranch = async (cwd: string): Promise<string> => {
		const { work, branches } = client.project.config;
		if (work.base !== null) return work.base;
		if (branches.main !== null) return branches.main;
		const head = await output("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd);
		return head?.startsWith("origin/") === true ? head.slice("origin/".length) : "main";
	};

	/** `work.integration`, else `pr` when the repository has a GitHub remote and `gh` works. */
	const integrationOf = async (cwd: string): Promise<Integration> => {
		const set = client.project.config.work.integration;
		if (set !== null) return set;
		const remotes = await output("git", ["remote", "-v"], cwd);
		if (remotes === null || !remotes.includes("github.com")) return "merge";
		return (await output("gh", ["auth", "status"], cwd)) === null ? "merge" : "pr";
	};

	/** The linked worktrees of the checkout, as paths: what a pool leaves behind on disk. */
	const worktrees = async (cwd: string): Promise<string[]> => {
		const listed = await output("git", ["worktree", "list", "--porcelain"], cwd);
		if (listed === null) return [];
		const paths = listed
			.split("\n")
			.filter(line => line.startsWith("worktree "))
			.map(line => line.slice("worktree ".length));
		const [main] = paths;
		return paths.filter(path => path !== main);
	};

	const direct = async (to: string, body: string): Promise<void> => {
		const channel = await client.request({ op: "channel.direct", with: [to] });
		await client.request({ op: "channel.post", channel: channel.name, body });
	};

	/** The pool of `project` as the directory has it: its workers by number, and its orchestrator. */
	const pool = async (project: string): Promise<{ workers: Map<number, PrincipalInfo>; orchestrator: PrincipalInfo | null }> => {
		const principals = await client.directory();
		const workers = new Map<number, PrincipalInfo>();
		let orchestrator: PrincipalInfo | null = null;
		for (const principal of principals) {
			if (principal.kind !== "agent" || principal.home !== null) continue;
			if (principal.handle === `${project}/orchestrator`) orchestrator = principal;
			const number = workerNumber(principal.handle, project);
			if (number !== null) workers.set(number, principal);
		}
		return { workers, orchestrator };
	};

	/** Only a connected session is part of the pool: a principal that is offline runs nothing. */
	const running = (principal: PrincipalInfo | undefined | null): boolean => principal?.online === true;

	const identity = async (): Promise<{ id: string; project: string }> => {
		const me = await client.identify();
		if (me.project === null || me.kind !== "agent") {
			throw new UsageError("this session has no project, so there is no pool to run: /workers belongs in an agent session of the project whose tasks are to be worked on");
		}
		return { id: me.id, project: me.project };
	};

	const start = async (ctx: ExtensionCommandContext, asked: Asked): Promise<void> => {
		const me = await identity();
		const { cwd } = ctx;
		const { workers, orchestrator } = await pool(me.project);
		const live = [...workers].filter(([, principal]) => running(principal)).map(([number]) => number);
		const command = client.project.config.work.command;
		const plan = poolLaunches(
			asked,
			{
				project: me.project,
				scope: asked.scope === "" ? `${me.project}/*` : asked.scope,
				cwd,
				orchestrator: `${me.project}/orchestrator`,
				integration: await integrationOf(cwd),
				base: await baseBranch(cwd),
			},
			live,
			running(orchestrator),
		);
		const started: string[] = [];
		for (const launch of plan.launches) {
			startSession(command, launch);
			started.push(`${launch.handle}${launch.role === "orchestrator" ? " (orchestrator)" : ""}${launch.model === null ? "" : ` · model ${launch.model}`}`);
		}
		const first = plan.launches[0] ?? null;
		const scope = asked.scope === "" ? `${me.project}/*` : asked.scope;
		const told: string[] = [];
		for (const number of plan.stop) {
			const principal = workers.get(number);
			if (principal === undefined) continue;
			await direct(principal.id, stopText(`${me.project}/orchestrator`));
			told.push(principal.handle);
		}
		showOutput(
			pi,
			ctx,
			`/workers ${asked.count}${asked.scope === "" ? "" : ` ${asked.scope}`}`,
			[
				started.length === 0
					? `Nothing to start: ${asked.count} worker${asked.count === 1 ? "" : "s"} and the orchestrator are already running.`
					: `Started with \`${command}\` in ${cwd}:\n${started.map(line => `  ${line}`).join("\n")}`,
				first === null
					? `They take the ready tasks of ${scope}.`
					: `They take the ready tasks of ${scope}, each in a git worktree of its own branched from ${first.base}, and hand them to ${first.orchestrator}, which integrates by ${first.integration === "pr" ? "pull request" : "merging"}.`,
				...(told.length === 0 ? [] : [`Told to finish and stop taking work: ${told.join(", ")}. Their sessions stay open.`]),
				...(running(orchestrator) ? [`${me.project}/orchestrator was already running; a project has one orchestrator.`] : []),
				"A session appears in /workers status once it has connected to knowd. What each may do unasked is what your `work.command` grants it.",
			].join("\n"),
		);
	};

	/** What a worker is told when the pool shrinks or stops: it finishes, it does not drop anything. */
	const stopText = (orchestrator: string): string =>
		`[/workers stop] Take no more tasks. Finish the one you hold and hand it to ${orchestrator} as usual, or release it (know_task_update op "release") if it is not far enough along, then say what you leave behind and stop. Keep every worktree and branch whose work is not merged yet.`;

	const statusText = async (ctx: ExtensionCommandContext): Promise<string> => {
		const me = await identity();
		const { workers, orchestrator } = await pool(me.project);
		const held = async (principal: PrincipalInfo): Promise<string[]> => {
			const tasks: Task[] = await client.request({ op: "task.list", assignee: principal.id, status: "claimed", limit: 50 });
			return tasks.map(task => `    ${formatTaskLine(task, client.principal)}`);
		};
		const describe = async (principal: PrincipalInfo, what: string): Promise<string[]> => {
			const [session] = principal.sessions;
			const doing = session === undefined ? "no session connected" : `${session.state.status}${session.state.detail === null ? "" : `: ${session.state.detail.slice(0, CLIP)}`}`;
			return [`  ${principal.handle} · ${what} · ${principal.online ? doing : `offline, last seen ${principal.last_seen}`}`, ...(await held(principal))];
		};
		const lines: string[] = [];
		const live = [...workers.entries()].filter(([, principal]) => running(principal));
		lines.push(
			live.length === 0 && !running(orchestrator)
				? `No pool runs for ${me.project}. /workers <count> starts one.`
				: `Pool of ${me.project}: ${live.length} worker${live.length === 1 ? "" : "s"} and ${running(orchestrator) ? "an orchestrator" : "no orchestrator"}.`,
		);
		for (const [number, principal] of [...workers.entries()].sort(([a], [b]) => a - b)) {
			lines.push(...(await describe(principal, `worker ${number}`)));
		}
		if (orchestrator !== null) {
			lines.push(...(await describe(orchestrator, "orchestrator · what it holds waits for review or for its pull request")));
		}
		const left = await worktrees(ctx.cwd);
		lines.push(left.length === 0 ? "Worktrees of this checkout: none besides the main one." : `Worktrees of this checkout:\n${left.map(path => `  ${path}`).join("\n")}`);
		return lines.join("\n");
	};

	const stop = async (ctx: ExtensionCommandContext): Promise<void> => {
		const me = await identity();
		const { workers, orchestrator } = await pool(me.project);
		const told: string[] = [];
		for (const [, principal] of [...workers.entries()].sort(([a], [b]) => a - b)) {
			if (!running(principal)) continue;
			await direct(principal.id, stopText(`${me.project}/orchestrator`));
			told.push(principal.handle);
		}
		if (running(orchestrator) && orchestrator !== null) {
			await direct(
				orchestrator.id,
				`[/workers stop] The workers are finishing. Take in what they hand you, or hand it back, then say what is still unmerged and stop. Do not abandon a branch or a pull request that is already open.`,
			);
			told.push(orchestrator.handle);
		}
		const left = await worktrees(ctx.cwd);
		showOutput(
			pi,
			ctx,
			"/workers stop",
			[
				told.length === 0 ? `No session of the ${me.project} pool is connected; nothing to tell.` : `Told to finish and stop taking work: ${told.join(", ")}.`,
				"Their sessions stay open and nothing on disk is touched: end a session where it runs, once it says it is done.",
				left.length === 0 ? "No worktree of this checkout besides the main one is left." : `Left on disk (remove each with \`git worktree remove\` once its work is merged):\n${left.map(path => `  ${path}`).join("\n")}`,
			].join("\n"),
		);
	};

	const ask = async (ctx: ExtensionCommandContext, project: string): Promise<Asked | undefined> => {
		const data = await form(
			ctx,
			"give the number of workers",
			() =>
				`<form><p>Each worker is an agent session of its own that takes ready tasks, works in a git worktree, and hands the result to ${Bun.escapeHTML(project)}/orchestrator, which reviews and integrates it.</p><label>Workers <input name="count" type="number" min="1" max="${MAX_WORKERS}" value="2" required></label><label>Scope of the tasks they take <input name="scope" placeholder="${Bun.escapeHTML(`${project}/*`)}"></label><label>Model for the workers <input name="model" placeholder="the harness default"></label><label>Model for the orchestrator <input name="orchestrator" placeholder="the workers' model"></label></form>`,
		);
		if (data === undefined) return undefined;
		const count = field(data, "count");
		if (count === "") return undefined;
		return parseArgs([count, field(data, "scope"), ...(field(data, "model") === "" ? [] : ["--model", field(data, "model")]), ...(field(data, "orchestrator") === "" ? [] : ["--orchestrator-model", field(data, "orchestrator")])].join(" ")) ?? undefined;
	};

	pi.registerCommand("workers", {
		description: "Start a pool of agent sessions that take the ready tasks of a scope, each in its own worktree, with one orchestrator that reviews and integrates what they finish (status, stop)",
		getArgumentCompletions: prefix => {
			if (prefix === "" || /\s/.test(prefix)) return null;
			const items = [
				{ value: "status", label: "status", description: "the pool's sessions, what each holds, and what waits for review" },
				{ value: "stop", label: "stop", description: "tell the pool to finish what it holds and take no more work" },
			].filter(item => item.label.startsWith(prefix.toLowerCase()));
			return items.length > 0 ? items : null;
		},
		handler: (args, ctx) =>
			run(ctx, async () => {
				const text = args.trim();
				if (text === "status") return showOutput(pi, ctx, "/workers status", await statusText(ctx));
				if (text === "stop") return stop(ctx);
				const asked = parseArgs(text) ?? (await ask(ctx, (await identity()).project));
				if (asked !== undefined) await start(ctx, asked);
			}),
	});

	// A session this command started recognises itself by its environment and runs the brief it was
	// given as its work queue, so that a resume or a compaction restates it and knowd shows what it
	// takes. Only the main session: subagents inherit the environment but are not of the pool.
	const adopt = (_event: unknown, ctx: ExtensionContext): void => {
		if (ctx.agent.kind !== "main") return;
		const launch = launchFromEnv(process.env);
		if (launch === null) return;
		client.bind(ctx);
		void deps.work
			.adoptQueue(brief(launch), launch.role === "worker")
			.catch((err: unknown) => pi.logger.warn(`know: /workers could not set up this ${launch.role} session: ${errorText(err)}`));
	};
	pi.on("session_start", adopt);
	pi.on("session_switch", adopt);
}
