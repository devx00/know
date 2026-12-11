/**
 * What the directory a session works in configures (`../config`): the layered configuration, the
 * ingestion instructions and routines of its project, and the git branch that is checked out.
 *
 * The configuration is read when a session is bound to a directory and kept until it is bound to
 * another one; ingestion files, routine state and the branch are read whenever they are asked for.
 */
import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	BRANCH,
	type Config,
	ConfigError,
	type ConfigProblem,
	DEFAULT_CURATION,
	DEFAULT_HANDOFF,
	DEFAULT_DAEMON_URL,
	DEFAULT_INFERENCE,
	DEFAULT_SUGGEST,
	DEFAULT_WORK,
	type Guide,
	type Ingest,
	type LoadedConfig,
	listIngests,
	listRoutines,
	loadConfig,
	markRoutine,
	type RoutineStatus,
	readGuides,
	readIngest,
	requireUser,
	type TypeMapping,
} from "../config/index.ts";

const GIT_TIMEOUT_MS = 5_000;
/**
 * How long the checked-out branch is believed. A burst of writes (an ingestion) asks once; a
 * `git switch` between two tool calls is seen by the next one.
 */
const BRANCH_TTL_MS = 3_000;
/** `Origin.commit` in @know/protocol. */
const COMMIT = /^[0-9a-f]{7,64}$/;

/** What applies when the configuration cannot be read at all: nothing is configured. */
const UNCONFIGURED: Config = {
	daemon: { url: DEFAULT_DAEMON_URL },
	user: { name: null },
	identity: { project: null, name: null },
	scope: { entries: null, tasks: null, channels: null, search: [] },
	topics: { root: null },
	types: { use: [], map: [] },
	branches: { mode: "off", main: null, on_gone: "ask" },
	suggest: { ...DEFAULT_SUGGEST, enabled: false },
	inference: { ...DEFAULT_INFERENCE, url: null, model: null, key_file: null },
	curation: { ...DEFAULT_CURATION, enabled: false },
	notify: { backend: "none", command: null },
	handoff: { ...DEFAULT_HANDOFF },
	work: { ...DEFAULT_WORK, integration: null, base: null },
	routines: {},
};

/** The feature branch a working directory is on. */
export interface Checkout {
	name: string;
	/** The commit checked out; undefined before the first commit. */
	commit: string | undefined;
}

function indent(body: string, by: string): string {
	return body
		.split("\n")
		.map(line => `${by}${line}`)
		.join("\n");
}

function formatProblem(problem: ConfigProblem): string {
	return `${problem.source}${problem.key === null ? "" : `, ${problem.key}`}: ${problem.message}`;
}

function formatMapping(mapping: TypeMapping): string {
	const parts = [`type \`${mapping.type}\``];
	if (mapping.topic !== null) parts.push(`topic \`${mapping.topic}\``);
	if (mapping.tags.length > 0) parts.push(`tags ${mapping.tags.map(tag => `\`${tag}\``).join(", ")}`);
	const row = `  - ${mapping.concept}: ${parts.join("; ")}`;
	return mapping.notes === null ? row : `${row}\n${indent(`notes: ${mapping.notes}`, "    ")}`;
}

/** One ingestion in a list: its name, where it comes from and what it brings in. */
export function formatIngestLine(ingest: Ingest): string {
	const lines = [`${ingest.name} (${ingest.layer}, ${ingest.path}): ${ingest.description}`];
	if (ingest.types.length > 0) lines.push(`  records: ${ingest.types.join(", ")}`);
	if (ingest.sources.length > 0) lines.push(`  reads from: ${ingest.sources.join(", ")}`);
	return lines.join("\n");
}

/** One routine with when it last ran and whether it is due. */
export function formatRoutine(routine: RoutineStatus): string {
	const due =
		routine.next_due === null ? "due: it never ran here" : routine.due ? `due since ${routine.next_due}` : `not due until ${routine.next_due}`;
	const last =
		routine.last_run === null
			? "last run: never"
			: `last run: ${routine.last_run}${routine.result === null ? "" : `\n${indent(routine.result, "    ")}`}`;
	const { action } = routine;
	const runs =
		action.kind === "instructions"
			? `runs these instructions:\n${indent(action.text, "    ")}`
			: action.kind === "ingest"
				? `runs the ingestion \`${action.name}\``
				: "runs `know branches sync`";
	return [`${routine.name} [${due}], every ${routine.every} (${routine.origin} configuration): ${routine.description}`, `  ${runs}`, `  ${last}`].join(
		"\n",
	);
}

export class Project {
	readonly #pi: ExtensionAPI;
	#cwd = process.cwd();
	#loaded: LoadedConfig | null = null;
	/** Why there is no configuration at all, when reading it failed. */
	#failure: string | null = null;
	#configured = false;
	/** Problems the user was told of: binding the same directory again is not news. */
	readonly #told = new Set<string>();
	#checkout: { at: number; value: Promise<Checkout | null> } | null = null;

	constructor(pi: ExtensionAPI) {
		this.#pi = pi;
	}

	/** Reads the configuration that applies in the working directory and returns what could not be used. Never throws. */
	#read(): string[] {
		this.#failure = null;
		try {
			// Of the environment, only the place of the files and the user's name are the configuration's
			// to read. KNOW_URL, KNOW_PROJECT and KNOW_AGENT are applied by the client, above the files
			// and by its own, more lenient rules (a KNOW_PROJECT that is not a slug is made one, where
			// the configuration would refuse it).
			const loaded = loadConfig({ cwd: this.#cwd, env: { KNOW_HOME: process.env.KNOW_HOME, KNOW_USER: process.env.KNOW_USER } });
			this.#loaded = loaded;
			this.#configured = loaded.paths.root !== null || existsSync(loaded.paths.home);
			return loaded.problems.map(formatProblem);
		} catch (err) {
			this.#loaded = null;
			this.#configured = false;
			this.#failure = err instanceof Error ? err.message : String(err);
			return [this.#failure];
		}
	}

	/**
	 * Reads the configuration that applies in `ctx.cwd`. Never throws: what cannot be used is left at
	 * its default and reported to the user once, and so is a missing `user.name`, without which the
	 * session cannot connect.
	 */
	load(ctx: ExtensionContext): void {
		this.#cwd = ctx.cwd;
		this.#checkout = null;
		const problems = this.#read().filter(problem => !this.#told.has(problem));
		const notices: string[] = [];
		if (problems.length > 0) {
			notices.push(`know: part of the configuration cannot be used and is left at its default:\n${problems.map(problem => `- ${problem}`).join("\n")}`);
		}
		const ownerless = this.#ownerless();
		if (ownerless !== null && !this.#told.has(ownerless)) {
			problems.push(ownerless);
			notices.push(`know: ${ownerless}`);
		}
		for (const problem of problems) this.#told.add(problem);
		for (const notice of notices) {
			// Subagents run in the user's session: one notice, from the session the user drives.
			if (ctx.agent.kind === "main") ctx.ui.notify(notice, "warning");
			else this.#pi.logger.warn(notice);
		}
	}

	/** Why this session has no owner and how to give it one; null when it has. */
	#ownerless(): string | null {
		const loaded = this.#loaded;
		if (loaded === null) return `Know's configuration cannot be read, so it is not known who you are: ${this.#failure ?? "no session is bound yet"}`;
		try {
			requireUser(loaded);
			return null;
		} catch (err) {
			if (!(err instanceof ConfigError)) throw err;
			const environment = err.message.includes("KNOW_USER") ? "" : " The KNOW_USER environment variable, set where omp is started, does the same.";
			return `${err.message}${environment} Until then this session stays disconnected from Know and every Know tool and command fails with this message.`;
		}
	}

	/**
	 * The name of the person this session's agent works for (`user.name`, or KNOW_USER), which
	 * `hello` requires. Throws with how to set it while it is missing; the configuration is read
	 * again each time until it is there, so that setting it is enough.
	 */
	owner(): string {
		if (this.#loaded === null || this.#loaded.config.user.name === null) this.#read();
		const name = this.#loaded?.config.user.name ?? null;
		if (name !== null) return name;
		throw new Error(this.#ownerless() ?? "Know does not know who you are");
	}

	get config(): Config {
		return this.#loaded?.config ?? UNCONFIGURED;
	}

	/**
	 * Whether Know is set up here: the directory is in a project (`.know/`), or the user has a global
	 * directory (`~/.know/`). Without either, nothing was asked of a session beyond what it did
	 * before there was a configuration, so the built-in defaults that would change that
	 * (`branches.mode`) do not apply.
	 */
	get configured(): boolean {
		return this.#configured;
	}

	/** The project root, or null outside a project. */
	get root(): string | null {
		return this.#loaded?.paths.root ?? null;
	}

	/** The configuration files in effect, lowest layer first. */
	files(): string[] {
		return (this.#loaded?.files ?? []).filter(file => file.exists).map(file => file.path);
	}

	#require(): LoadedConfig {
		if (this.#loaded !== null) return this.#loaded;
		throw new Error(`Know's configuration cannot be read in ${this.#cwd}: ${this.#failure ?? "no session is bound yet"}`);
	}

	/** Trimmed standard output of a git command in `cwd`; null when it fails, prints nothing, or git is missing. */
	async #git(cwd: string, args: string[]): Promise<string | null> {
		try {
			const result = await this.#pi.exec("git", args, { cwd, timeout: GIT_TIMEOUT_MS });
			return result.code === 0 ? result.stdout.trim() || null : null;
		} catch {
			return null;
		}
	}

	async #readBranch(cwd: string, configuredMain: string | null): Promise<Checkout | null> {
		const name = await this.#git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
		// A name the protocol would refuse cannot mark anything.
		if (name === null || BRANCH.check(name) !== null) return null;
		let main = configuredMain === null ? null : [configuredMain];
		if (main === null) {
			const remote = await this.#git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
			main = remote?.startsWith("origin/") ? [remote.slice("origin/".length)] : ["main", "master"];
		}
		if (main.includes(name)) return null;
		const commit = await this.#git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
		return { name, commit: commit !== null && COMMIT.test(commit) ? commit : undefined };
	}

	/**
	 * The feature branch checked out in the working directory, when what is written on it is to be
	 * marked. Null on the main line (`branches.main`, else what `origin/HEAD` points at, else `main`
	 * or `master`), on a detached HEAD, outside a repository, with `branches.mode: off`, and where
	 * Know is not set up.
	 */
	branch(): Promise<Checkout | null> {
		const { mode, main } = this.config.branches;
		if (!this.#configured || mode === "off") return Promise.resolve(null);
		const cached = this.#checkout;
		if (cached !== null && Date.now() - cached.at < BRANCH_TTL_MS) return cached.value;
		const value = this.#readBranch(this.#cwd, main);
		this.#checkout = { at: Date.now(), value };
		return value;
	}

	/**
	 * What this project's configuration says about recording knowledge here: the topic root, the
	 * types in use and the concept-to-type mapping. Null when it says none of that.
	 */
	#section(): string | null {
		const { topics, types } = this.config;
		const lines: string[] = [];
		if (topics.root !== null) {
			lines.push(
				`- Topic root: file this project's entries under \`${topics.root}\`. The topic of each is \`${topics.root}\` itself or starts with \`${topics.root}.\`, e.g. \`${topics.root}.<area>\`.`,
			);
		}
		if (types.use.length > 0) {
			lines.push(
				`- Types this project records: ${types.use.map(type => `\`${type}\``).join(", ")}. Use one of them where it fits (know_types with \`name\` shows its fields) before another type, and before defining one.`,
			);
		}
		if (types.map.length > 0) {
			lines.push(
				"- Concept-to-type mapping. When what you record is one of these concepts, follow its row: record it as that type, under that topic and with those tags where the row names them, and fill the type's fields as its notes say.",
				...types.map.map(formatMapping),
			);
		}
		if (lines.length === 0) return null;
		const where = this.root === null ? "" : ` (${this.root})`;
		return [`This project${where} configures how its knowledge is recorded. Follow this whenever you record something about it:`, ...lines].join("\n");
	}

	/**
	 * The conventions files in use here, the person's before the project's, as they read right now:
	 * they are edited while sessions run. A file that cannot be read is reported, not thrown.
	 */
	guides(): { guides: Guide[]; problem: string | null } {
		if (this.#loaded === null) return { guides: [], problem: null };
		try {
			return { guides: readGuides(this.#loaded), problem: null };
		} catch (err) {
			return { guides: [], problem: err instanceof Error ? err.message : String(err) };
		}
	}

	/**
	 * Everything that says how knowledge is recorded here: what the configuration sets, then the
	 * conventions of the person and of the project as they wrote them, each introduced by whose they
	 * are and nothing more: when to record is theirs to say. Null when nothing says anything.
	 */
	recording(): string | null {
		const { guides, problem } = this.guides();
		const section = this.#section();
		const parts = [
			...(section === null ? [] : [section]),
			...guides.map(
				guide =>
					`${guide.layer === "global" ? "Conventions of the person you work for" : "Conventions of this project"} (${guide.path}):\n${indent(guide.text, "  ")}`,
			),
			...(problem === null ? [] : [`The conventions written for this place could not be read, so they are not shown: ${problem}`]),
		];
		return parts.length === 0 ? null : parts.join("\n\n");
	}

	/** The ingestion instructions available here, the project's first, and the files that cannot be used. */
	ingests(): { ingests: Ingest[]; problems: ConfigProblem[] } {
		return listIngests(this.#require().paths);
	}

	/** One ingestion by name; throws with where it was looked for when there is none. */
	ingest(name: string): Ingest {
		return readIngest(this.#require().paths, name);
	}

	/** One ingestion as an agent is to follow it: its instructions, with what the project and its conventions say about recording. */
	brief(ingest: Ingest): string {
		const lines = [`Ingestion \`${ingest.name}\` (${ingest.layer === "project" ? "this project's" : "global"}, ${ingest.path}): ${ingest.description}`];
		if (ingest.types.length > 0) lines.push(`It records these types: ${ingest.types.join(", ")}.`);
		if (ingest.sources.length > 0) lines.push(`It reads from: ${ingest.sources.join(", ")}.`);
		lines.push("", "Its instructions:", indent(ingest.instructions === "" ? "(the file gives none beyond its description)" : ingest.instructions, "  "));
		const recording = this.recording();
		if (recording !== null) lines.push("", recording);
		return lines.join("\n");
	}

	/** Every routine configured here, with when it last ran on this machine and whether it is due. */
	routines(): RoutineStatus[] {
		return this.#loaded === null ? [] : listRoutines(this.#loaded);
	}

	/** Records in the state file that a routine ran now, with what it did. */
	routineDone(name: string, result: string): RoutineStatus {
		return markRoutine(this.#require(), name, result);
	}
}
