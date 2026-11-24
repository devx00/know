/**
 * Branches: knowledge written on a feature branch is marked with it until the branch is merged or
 * dropped. `sync` works that out from the repository.
 */
import { ON_GONE, type OnGone, recordBranchSync } from "@know/config";
import type { BranchInfo } from "@know/protocol";
import type { Command, Input } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, table, when } from "../format.ts";
import { branchRefs, branchStanding, checkout, isRepository, mainBranch } from "../git.ts";
import { choice, PROJECT_FLAG, project } from "./shared.ts";

const NAME = { name: "name", description: "The branch's name." } as const;

/** What a sync did with one branch. */
export interface SyncLine {
	branch: string;
	action: "merged" | "abandoned" | "left";
	reason: string;
	/** Entries unmarked, retired, or still marked. */
	entries: number;
}

/** What the person wants done with a branch that is gone; `leave` when they do not say. */
async function askGone(ctx: Context, branch: BranchInfo, main: string): Promise<"merge" | "retire" | "leave"> {
	const question = `The branch ${branch.name} no longer exists and its recorded commit is not on ${main} (as after a squash merge). It has ${count(branch.entries, "marked entry", "marked entries")}.\n  [m]erge: they describe what is on ${main} now   [r]etire them   [l]eave for now: `;
	for (;;) {
		const answer = (await ctx.ask(question)).trim().toLowerCase();
		if (answer === "" || answer === "l" || answer === "leave") return "leave";
		if (answer === "m" || answer === "merge") return "merge";
		if (answer === "r" || answer === "retire") return "retire";
	}
}

/** One-line account of a sync, kept as a routine's result. */
export function syncSummary(lines: readonly SyncLine[]): string {
	if (lines.length === 0) return "no branches have marked content";
	const of = (action: SyncLine["action"]): number => lines.filter(line => line.action === action).length;
	return `${of("merged")} merged, ${of("abandoned")} abandoned, ${of("left")} left`;
}

/**
 * Reconciles the branch marks of the project with the repository in the working directory:
 * a branch on the main line is merged, one that still has its own commits is left, and one that
 * is gone without its commit reaching the main line is handled as `onGone` says.
 */
export async function syncBranches(ctx: Context, options: { project?: string; onGone?: OnGone }): Promise<SyncLine[]> {
	if (!(await isRepository(ctx.cwd))) {
		throw new Error("A branch sync compares the knowledge base with the repository: run it inside the project's working copy.");
	}
	const main = await mainBranch(ctx.cwd, ctx.config.branches.main);
	if (main === null || (await branchRefs(ctx.cwd, main)).length === 0) {
		throw new Error(
			`Cannot find this repository's main line${main === null ? "" : `: \`${main}\` is not a branch here`}. Name it with \`know config set branches.main <branch>\`.`,
		);
	}
	const head = await checkout(ctx.cwd);
	const projectName = await project(ctx, options.project);
	const onGone = options.onGone ?? ctx.config.branches.on_gone;
	const knowd = await ctx.knowd();
	const branches = await knowd.request({ op: "branch.list", project: projectName });
	const lines: SyncLine[] = [];
	for (const branch of branches) lines.push(await settle(ctx, knowd, { project: projectName, main, checkedOut: head?.branch ?? null, onGone }, branch));
	recordBranchSync(ctx.loaded.paths);
	return lines;
}

interface SyncSetting {
	project: string;
	main: string;
	checkedOut: string | null;
	onGone: OnGone;
}

async function settle(ctx: Context, knowd: Client, setting: SyncSetting, branch: BranchInfo): Promise<SyncLine> {
	const { project: projectName, main } = setting;
	const merge = async (reason: string): Promise<SyncLine> => {
		const result = await knowd.request({ op: "branch.merge", project: projectName, name: branch.name });
		return { branch: branch.name, action: "merged", reason, entries: result.entries };
	};
	const abandon = async (reason: string): Promise<SyncLine> => {
		const result = await knowd.request({ op: "branch.abandon", project: projectName, name: branch.name });
		return { branch: branch.name, action: "abandoned", reason, entries: result.retired };
	};
	const leave = (reason: string): SyncLine => ({ branch: branch.name, action: "left", reason, entries: branch.entries });

	if (branch.name === main) return merge("it is the main line");
	// A branch just created has no commits of its own yet and would pass for merged.
	if (branch.name === setting.checkedOut) return leave("it is checked out here, so it is still being worked on");
	const standing = await branchStanding(ctx.cwd, main, branch.name, branch.commit);
	if (standing === "merged") return merge(`it is on ${main}`);
	if (standing === "open") return leave(`it has commits that ${main} lacks`);

	const gone = `it no longer exists and its recorded commit is not on ${main}`;
	let decision: OnGone | "leave" = setting.onGone;
	if (decision === "ask") {
		if (!ctx.interactive || ctx.json) {
			return leave(`${gone}; decide with \`know branches merge ${branch.name}\` or \`know branches abandon ${branch.name}\`, or set \`branches.on_gone\``);
		}
		decision = await askGone(ctx, branch, main);
	}
	if (decision === "merge") return merge(`${gone}; treated as merged`);
	if (decision === "retire") return abandon(`${gone}; treated as abandoned`);
	return leave(`${gone}; left as asked`);
}

/** What a sync did, one line per branch. */
export function syncText(lines: readonly SyncLine[]): string {
	if (lines.length === 0) return "No branches have marked content.";
	return table(
		lines.map(line => {
			const effect =
				line.action === "merged"
					? `${count(line.entries, "entry", "entries")} unmarked`
					: line.action === "abandoned"
						? `${count(line.entries, "entry", "entries")} retired`
						: `${count(line.entries, "entry", "entries")} still marked`;
			return [bold(line.branch), line.action, effect, line.reason];
		}),
	);
}

async function list(ctx: Context, input: Input): Promise<void> {
	const projectName = await project(ctx, input.text("project"));
	const knowd = await ctx.knowd();
	const branches = await knowd.request({ op: "branch.list", project: projectName });
	ctx.show(branches, () =>
		branches.length === 0
			? `No branch of ${projectName} has marked content.`
			: table(
					branches.map(branch => [
						bold(branch.name),
						count(branch.entries, "entry", "entries"),
						branch.commit === null ? "no commit recorded" : `at ${branch.commit.slice(0, 12)}`,
						`last written ${when(branch.last_written)}`,
					]),
				),
	);
}

async function merge(ctx: Context, input: Input): Promise<void> {
	const name = input.arg("name");
	const projectName = await project(ctx, input.text("project"));
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "branch.merge", project: projectName, name });
	ctx.show(result, () => `${name} of ${projectName} is merged: ${count(result.entries, "entry is", "entries are")} main-line content now.`);
}

async function abandon(ctx: Context, input: Input): Promise<void> {
	const name = input.arg("name");
	const projectName = await project(ctx, input.text("project"));
	await ctx.confirm(`Abandon ${name} of ${projectName}? Entries whose current revision was written on it are retired.`);
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "branch.abandon", project: projectName, name });
	ctx.show(result, () => `${name} of ${projectName} is abandoned: ${count(result.retired, "entry", "entries")} retired. Their history stays.`);
}

async function sync(ctx: Context, input: Input): Promise<void> {
	const lines = await syncBranches(ctx, { project: input.text("project"), onGone: choice(ON_GONE, input.text("on-gone")) });
	ctx.show(lines, () => syncText(lines));
}

export const BRANCHES: readonly Command[] = [
	{ path: ["branches", "list"], summary: "List the project's branches that still have marked content.", flags: [PROJECT_FLAG], run: list },
	{
		path: ["branches", "merge"],
		summary: "Say that a branch was merged: its content becomes main-line content and loses the mark.",
		args: [NAME],
		flags: [PROJECT_FLAG],
		run: merge,
	},
	{
		path: ["branches", "abandon"],
		summary: "Say that a branch was dropped: entries whose current revision was written on it are retired.",
		args: [NAME],
		flags: [PROJECT_FLAG],
		run: abandon,
	},
	{
		path: ["branches", "sync"],
		summary: "Work out from the repository which marked branches were merged or dropped, and tell knowd.",
		details:
			"For each branch with marked content: on the main line (the branch, or the commit recorded for it) -> merged; still there with commits of its own, or checked out here -> left; gone, and its commit not on the main line -> what `branches.on_gone` says (`ask` asks on a terminal and otherwise leaves it). Run it in the project's working copy, after fetching.",
		flags: [
			PROJECT_FLAG,
			{ name: "on-gone", kind: "string", choices: ON_GONE, description: "For this run, instead of `branches.on_gone`." },
		],
		run: sync,
	},
];
