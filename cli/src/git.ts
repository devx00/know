/** What the command reads from the working repository: the project's name, the branch at hand and how branches relate to the main line. */
import { basename, dirname } from "node:path";
import { type Config, slugify } from "@know/config";

interface GitResult {
	ok: boolean;
	out: string;
}

/** Runs git in `cwd`. Not ok when git fails, is not installed, or `cwd` is not in a repository. */
export async function git(cwd: string, args: readonly string[]): Promise<GitResult> {
	try {
		const child = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
		const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		return { ok: code === 0, out: out.trim() };
	} catch {
		return { ok: false, out: "" };
	}
}

/**
 * The name of the repository `cwd` belongs to, or null outside one. Asks for the common git
 * directory, as the omp extension does: a linked worktree then reports the main repository, and
 * the command and the agents agree on the project.
 */
async function repositoryName(cwd: string): Promise<string | null> {
	const result = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (!result.ok || result.out === "") return null;
	// `<repo>/.git` for a checkout; a bare repository is its own directory, usually `<repo>.git`.
	return basename(result.out) === ".git" ? basename(dirname(result.out)) : basename(result.out).replace(/\.git$/, "");
}

/** The project this directory belongs to: `identity.project`, else the repository's name, else the project root's or the directory's. */
export async function projectName(config: Config, root: string | null, cwd: string): Promise<string> {
	if (config.identity.project !== null) return config.identity.project;
	const project = slugify((await repositoryName(cwd)) ?? basename(root ?? cwd));
	return project === "user" ? "user-project" : project;
}

export async function isRepository(cwd: string): Promise<boolean> {
	return (await git(cwd, ["rev-parse", "--git-dir"])).ok;
}

/** The directory a new project belongs in: the top of the working copy, or `cwd` outside one. */
export async function topLevel(cwd: string): Promise<string> {
	const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
	return result.ok && result.out !== "" ? result.out : cwd;
}

export interface Checkout {
	/** The branch checked out; null on a detached HEAD. */
	branch: string | null;
	/** The commit checked out; null before the first commit. */
	commit: string | null;
}

/** What is checked out in `cwd`; null outside a repository. */
export async function checkout(cwd: string): Promise<Checkout | null> {
	if (!(await isRepository(cwd))) return null;
	const [branch, commit] = await Promise.all([
		git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
		git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]),
	]);
	return { branch: branch.ok && branch.out !== "" ? branch.out : null, commit: commit.ok && commit.out !== "" ? commit.out : null };
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
	return (await git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok;
}

/** The refs a branch name may stand for here: the local branch and its copy of the remote's. */
export async function branchRefs(cwd: string, name: string): Promise<string[]> {
	const candidates = [`refs/heads/${name}`, `refs/remotes/origin/${name}`];
	const present = await Promise.all(candidates.map(ref => refExists(cwd, ref)));
	return candidates.filter((_, index) => present[index]);
}

/** The main line's name: `branches.main`, else what the remote calls its default, else the first of the usual names that exists. */
export async function mainBranch(cwd: string, configured: string | null): Promise<string | null> {
	if (configured !== null) return configured;
	const remote = await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	if (remote.ok && remote.out.startsWith("origin/")) return remote.out.slice("origin/".length);
	const preferred = await git(cwd, ["config", "--get", "init.defaultBranch"]);
	for (const name of [preferred.ok ? preferred.out : "", "main", "master"]) {
		if (name !== "" && (await branchRefs(cwd, name)).length > 0) return name;
	}
	return null;
}

/** How one branch of the knowledge base stands in the repository. */
export type BranchStanding =
	/** It, or the commit recorded for it, is on the main line. */
	| "merged"
	/** It still exists and has commits the main line lacks. */
	| "open"
	/** It no longer exists and its recorded commit is not on the main line (or none was recorded), as after a squash merge. */
	| "gone";

export async function branchStanding(cwd: string, main: string, name: string, commit: string | null): Promise<BranchStanding> {
	const mainRefs = await branchRefs(cwd, main);
	const onMain = async (ref: string): Promise<boolean> => {
		const checks = await Promise.all(mainRefs.map(mainRef => git(cwd, ["merge-base", "--is-ancestor", ref, mainRef])));
		return checks.some(check => check.ok);
	};
	const refs = await branchRefs(cwd, name);
	if (refs.length > 0) {
		const merged = await Promise.all(refs.map(onMain));
		return merged.every(Boolean) ? "merged" : "open";
	}
	return commit !== null && (await refExists(cwd, commit)) && (await onMain(commit)) ? "merged" : "gone";
}
