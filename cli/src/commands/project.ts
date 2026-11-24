/** The project on disk: `know init`, configuration, ingestion instructions, routines, and `know status`. */
import { resolve } from "node:path";
import {
	ConfigError,
	type ConfigEntry,
	type ConfigProblem,
	createIngest,
	describeKeys,
	ensureConfigFile,
	FILE_LAYERS,
	type FileLayer,
	getValue,
	initProject,
	isStringList,
	LAYERS,
	lastBranchSync,
	listIngests,
	listRoutines,
	loadConfig,
	markRoutine,
	type RoutineStatus,
	readIngest,
	readLayer,
	requireConfigFile,
	setValue,
	resolveKey,
	unsetValue,
} from "@know/config";
import type { AccessRequest } from "@know/protocol";
import { type Command, type FlagDef, type Input, UsageError } from "../args.ts";
import { Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, listing, requestBlock, table, when, yaml } from "../format.ts";
import { checkout, mainBranch, projectName, topLevel } from "../git.ts";
import { syncBranches, syncSummary, syncText } from "./branches.ts";

const LAYER_FLAGS: readonly FlagDef[] = [
	{ name: "global", kind: "boolean", description: "The global configuration: ~/.know/config.yaml." },
	{ name: "project", kind: "boolean", description: "The project's shared configuration: <root>/.know/config.yaml. The default inside a project." },
	{ name: "local", kind: "boolean", description: "Your personal configuration for this project: <root>/.know/config.local.yaml." },
];

function chosenLayer(input: Input): FileLayer | undefined {
	const chosen = FILE_LAYERS.filter(layer => input.on(layer));
	if (chosen.length > 1) throw new UsageError("Give one of --global, --project and --local.");
	return chosen[0];
}

/**
 * The layer a change goes to when none is named: the project's inside a project, else the global
 * one; and always the global one for a key only that layer may set.
 */
function writeLayer(ctx: Context, input: Input, key?: string): FileLayer {
	const chosen = chosenLayer(input);
	if (chosen !== undefined) return chosen;
	if (key !== undefined && resolveKey(key).def.globalOnly) return "global";
	return ctx.loaded.paths.root === null ? "global" : "project";
}

function noteProblems(ctx: Context, problems: readonly ConfigProblem[]): void {
	for (const problem of problems) {
		ctx.note(`know: ignoring ${problem.key === null ? "" : `\`${problem.key}\` in `}${problem.source}: ${problem.message}`);
	}
}

/** A configuration value on one line. */
function inline(value: unknown): string {
	return typeof value === "string" ? value : Bun.YAML.stringify(value);
}

async function init(ctx: Context, input: Input): Promise<void> {
	const dir = input.optionalArg("dir");
	const result = initProject(dir === undefined ? await topLevel(ctx.cwd) : resolve(ctx.cwd, dir));
	const outer = ctx.loaded.paths.root;
	if (outer !== null && outer !== result.root) {
		ctx.note(`know: ${result.root} is inside the project at ${outer}; from here down the new project applies instead.`);
	}
	ctx.show(result, () =>
		[
			...result.created.map(path => `created  ${path}`),
			...result.kept.map(path => `kept     ${path}`),
			"",
			"Commit .know/config.yaml, .know/.gitignore and what you add under .know/ingest/.",
			"Then set what the project needs, e.g. `know config set topics.root <topic>`; `know config --help` lists the keys.",
		].join("\n"),
	);
}

async function configList(ctx: Context, input: Input): Promise<void> {
	const layer = chosenLayer(input);
	let entries: readonly ConfigEntry[] = ctx.loaded.entries;
	if (layer !== undefined) {
		const read = readLayer(ctx.loaded.paths, layer);
		entries = read.entries;
	}
	ctx.show(entries, () =>
		entries.length === 0
			? "Nothing is set there."
			: table(entries.map(entry => (input.on("show-origin") ? [entry.origin, entry.key, inline(entry.value)] : [entry.key, inline(entry.value)]))),
	);
}

async function configGet(ctx: Context, input: Input): Promise<void> {
	const key = input.arg("key");
	const layer = chosenLayer(input);
	const found = getValue(layer === undefined ? ctx.loaded.entries : readLayer(ctx.loaded.paths, layer).entries, key);
	if (found === null) throw new Error(`\`${key}\` is not set${layer === undefined ? "" : ` in the ${layer} configuration`}.`);
	ctx.show({ key, ...found }, () => {
		if (typeof found.value === "string") return found.value;
		return isStringList(found.value) ? found.value.join("\n") : yaml(found.value);
	});
}

async function configSet(ctx: Context, input: Input): Promise<void> {
	const key = input.arg("key");
	const layer = writeLayer(ctx, input, key);
	const written = setValue(ctx.loaded.paths, layer, key, input.rest);
	// A higher layer that also sets the key still wins: say so instead of leaving the change looking lost.
	const effective = getValue(loadConfig({ cwd: ctx.cwd }).entries, key);
	if (effective !== null && effective.origin !== null && LAYERS.indexOf(effective.origin) > LAYERS.indexOf(layer)) {
		ctx.note(`know: \`${key}\` is also set by the ${effective.origin} layer, which overrides the ${layer} one: ${inline(effective.value)}`);
	}
	ctx.show({ key, layer, ...written }, () => `Set \`${key}\` in ${written.path}`);
}

async function configUnset(ctx: Context, input: Input): Promise<void> {
	const key = input.arg("key");
	const layer = writeLayer(ctx, input, key);
	const result = unsetValue(ctx.loaded.paths, layer, key);
	if (!result.removed) throw new Error(`\`${key}\` is not set in ${result.path}; nothing was changed. \`know config list --show-origin\` shows where a value comes from.`);
	ctx.show({ key, layer, ...result }, () => `Removed \`${key}\` from ${result.path}`);
}

async function configEdit(ctx: Context, input: Input): Promise<void> {
	if (!ctx.interactive) throw new UsageError("`know config edit` opens an editor, which needs a terminal. Change values with `know config set <key> <value>` instead.");
	const layer = writeLayer(ctx, input);
	const path = ensureConfigFile(ctx.loaded.paths, layer);
	const editor = (process.env.VISUAL || process.env.EDITOR || "vi").split(/\s+/).filter(word => word !== "");
	let code: number;
	try {
		code = await Bun.spawn([...editor, path], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
	} catch (err) {
		throw new Error(`Could not start the editor \`${editor.join(" ")}\` (${err instanceof Error ? err.message : String(err)}). Set EDITOR, or edit ${path} yourself.`);
	}
	if (code !== 0) throw new Error(`The editor exited with code ${code}; ${path} may not have been saved.`);
	const { problems } = readLayer(ctx.loaded.paths, layer);
	noteProblems(ctx, problems);
	if (problems.length > 0) throw new Error(`${path} has ${count(problems.length, "problem")}: what is at fault is ignored until it is fixed.`);
	ctx.print(`Saved ${path}`);
}

async function configPath(ctx: Context, input: Input): Promise<void> {
	const layer = chosenLayer(input);
	const { paths, files } = ctx.loaded;
	if (layer !== undefined) {
		const path = requireConfigFile(paths, layer);
		ctx.show({ layer, path }, () => path);
		return;
	}
	ctx.show({ home: paths.home, root: paths.root, files }, () =>
		[
			table(files.map(file => [file.layer, file.path, file.exists ? "" : "(not there)"])),
			paths.root === null ? "No project here: no .know/ directory in the working directory or above it." : `Project root: ${paths.root}`,
		].join("\n"),
	);
}

async function ingestList(ctx: Context): Promise<void> {
	const { ingests, problems } = listIngests(ctx.loaded.paths);
	noteProblems(ctx, problems);
	ctx.show(ingests, () =>
		listing(
			ingests.map(ingest => {
				const lines = [`${bold(ingest.name)}  ${dim(`${ingest.layer} · ${ingest.path}`)}`, `  ${ingest.description}`];
				if (ingest.types.length > 0) lines.push(`  records: ${ingest.types.join(", ")}`);
				if (ingest.sources.length > 0) lines.push(`  reads: ${ingest.sources.join(", ")}`);
				return lines.join("\n");
			}),
			"There are no ingestion instructions. `know ingest new <name>` creates one from a template.",
			"\n",
		),
	);
}

async function ingestShow(ctx: Context, input: Input): Promise<void> {
	const ingest = readIngest(ctx.loaded.paths, input.arg("name"));
	ctx.show(ingest, () =>
		[
			`${bold(ingest.name)}  ${dim(`${ingest.layer} · ${ingest.path}`)}`,
			`  ${ingest.description}${ingest.types.length > 0 ? `\n  records: ${ingest.types.join(", ")}` : ""}${ingest.sources.length > 0 ? `\n  reads: ${ingest.sources.join(", ")}` : ""}`,
			ingest.instructions,
		].join("\n\n"),
	);
}

async function ingestNew(ctx: Context, input: Input): Promise<void> {
	const name = input.arg("name");
	const path = createIngest(ctx.loaded.paths, name, input.on("global") ? "global" : "project");
	ctx.show({ name, path }, () =>
		[
			`Created ${path}`,
			"Write the instructions in it. To have it run regularly, make it a routine:",
			`  know config set routines.${name} '{description: "...", every: 7d, run: "ingest:${name}"}'`,
		].join("\n"),
	);
}

/** When a routine that has run is due next. */
function dueAgain(routine: RoutineStatus): string {
	return routine.next_due === null ? "now" : when(routine.next_due);
}

function routineBlock(routine: RoutineStatus): string {
	const due = routine.due ? bold("DUE") : `due ${dueAgain(routine)}`;
	const last =
		routine.last_run === null ? "never ran here" : `last ran ${when(routine.last_run)}${routine.result === null ? "" : `: ${routine.result}`}`;
	return [
		`${bold(routine.name)}  every ${routine.every} · ${due} · ${dim(`${routine.origin} configuration`)}`,
		`  ${routine.description}`,
		`  runs: ${routine.action.kind === "instructions" ? "instructions for an agent" : routine.run}`,
		`  ${last}`,
	].join("\n");
}

async function routinesList(ctx: Context): Promise<void> {
	const routines = listRoutines(ctx.loaded);
	ctx.show(routines, () =>
		listing(routines.map(routineBlock), "No routines are configured. Define one with `know config set routines.<name> '{description: ..., every: 12h, run: branches-sync}'`.", "\n"),
	);
}

function findRoutine(ctx: Context, name: string): RoutineStatus {
	const routines = listRoutines(ctx.loaded);
	const routine = routines.find(candidate => candidate.name === name);
	if (routine === undefined) {
		throw new UsageError(
			`There is no routine \`${name}\`. ${routines.length === 0 ? "None are configured." : `The routines are: ${routines.map(candidate => candidate.name).join(", ")}.`}`,
		);
	}
	return routine;
}

async function routinesRun(ctx: Context, input: Input): Promise<void> {
	const routine = findRoutine(ctx, input.arg("name"));
	if (routine.action.kind === "branches-sync") {
		const branches = await syncBranches(ctx, {});
		const marked = markRoutine(ctx.loaded, routine.name, syncSummary(branches));
		ctx.show({ routine: marked, branches }, () => `${syncText(branches)}\n\nRecorded the run of ${routine.name}; due again ${dueAgain(marked)}.`);
		return;
	}
	// The rest is an agent's work: this hands over the instructions and notes that it did.
	const instructions = routine.action.kind === "ingest" ? readIngest(ctx.loaded.paths, routine.action.name).instructions : routine.action.text;
	const marked = markRoutine(ctx.loaded, routine.name, "instructions handed out; not reported back yet");
	ctx.show({ routine: marked, instructions }, () =>
		[
			`Routine ${bold(routine.name)}: ${routine.description}`,
			`Carry out the instructions below, then report what was done:\n  know routines mark ${routine.name} --result "<what was done>"`,
			instructions,
		].join("\n\n"),
	);
}

async function routinesMark(ctx: Context, input: Input): Promise<void> {
	const marked = markRoutine(ctx.loaded, findRoutine(ctx, input.arg("name")).name, input.text("result") ?? null);
	ctx.show(marked, () => `Recorded the run of ${marked.name}; due again ${dueAgain(marked)}.`);
}

type DaemonStatus =
	| {
			connected: true;
			principal: string;
			search_scopes: string[];
			access_requests: AccessRequest[];
			/** The channels with messages you have not read. */
			unread: { channel: string; kind: "topic" | "direct"; participants: string[]; unread: number }[];
	  }
	/** `error` says why and what to do about it: knowd is not running, or nobody is set to ask as. */
	| { connected: false; error: string };

async function status(ctx: Context): Promise<void> {
	const { config, loaded } = ctx;
	const head = await checkout(ctx.cwd);
	const main = head === null ? null : await mainBranch(ctx.cwd, config.branches.main);
	let daemon: DaemonStatus;
	try {
		const knowd = await ctx.knowd();
		const channels = await knowd.request({ op: "channel.list" });
		daemon = {
			connected: true,
			principal: knowd.hello.principal.id,
			search_scopes: knowd.hello.scopes,
			access_requests: await knowd.request({ op: "access.list", status: "pending" }),
			unread: channels
				.filter(channel => channel.unread > 0)
				.map(channel => ({
					channel: channel.name,
					kind: channel.kind,
					participants: channel.participants.map(participant => participant.id),
					unread: channel.unread,
				})),
		};
	} catch (err) {
		// The rest is still worth showing; the exit code says what was wrong.
		if (err instanceof Unreachable) process.exitCode = 2;
		else if (err instanceof ConfigError) process.exitCode = 1;
		else throw err;
		daemon = { connected: false, error: err.message };
	}
	const routines = listRoutines(loaded);
	const report = {
		user: config.user.name === null ? null : `user/${config.user.name}`,
		daemon: { url: config.daemon.url, ...daemon },
		project: {
			name: await projectName(config, loaded.paths.root, ctx.cwd),
			root: loaded.paths.root,
			repository: head === null ? null : { branch: head.branch, main },
			branches: { mode: config.branches.mode, last_sync: lastBranchSync(loaded.paths) },
		},
		config: { files: loaded.files, problems: loaded.problems },
		routines,
	};
	ctx.show(report, () => {
		const lines = [
			report.user === null
				? `You are ${bold("not identified")}: \`user.name\` is not set`
				: `You are ${bold(report.user)} ${dim(`(user.name from the ${loaded.entries.find(entry => entry.key === "user.name")?.origin} layer)`)}`,
		];
		if (daemon.connected) {
			lines.push(`knowd: connected at ${config.daemon.url}`, `  you search by default in: ${daemon.search_scopes.join(", ")}`);
		} else {
			lines.push(`knowd: ${bold("NOT connected")}`, indent(daemon.error, "  "));
		}
		lines.push("");
		if (loaded.paths.root === null) lines.push("Project: none here (no .know/ directory in the working directory or above it); `know init` creates one.");
		else lines.push(`Project: ${bold(report.project.name)} at ${loaded.paths.root}`);
		if (head === null) lines.push("  not in a git repository");
		else lines.push(`  on ${head.branch === null ? "a detached HEAD" : `branch ${head.branch}`}; main line: ${main ?? "not found (set `branches.main`)"}`);
		lines.push(`  branches: mode ${config.branches.mode}, last synced ${report.project.branches.last_sync === null ? "never" : when(report.project.branches.last_sync)}`);
		lines.push("", "Configuration:", table(loaded.files.map(file => [`  ${file.layer}`, file.path, file.exists ? "" : "(not there)"])));
		for (const problem of loaded.problems) lines.push(`  problem: ${problem.key === null ? "" : `\`${problem.key}\` in `}${problem.source}: ${problem.message}`);
		lines.push("");
		const due = routines.filter(routine => routine.due);
		if (routines.length === 0) lines.push("Routines: none configured");
		else if (due.length === 0) lines.push(`Routines: none of ${routines.length} due`);
		else lines.push(`Routines due (\`know routines run <name>\`):`, ...due.map(routine => `  ${bold(routine.name)}  every ${routine.every} · ${routine.last_run === null ? "never ran here" : `last ran ${when(routine.last_run)}`}`));
		if (daemon.connected) {
			lines.push("");
			if (daemon.access_requests.length === 0) lines.push("Access requests: none waiting");
			else lines.push(`Access requests waiting (\`know access grant|deny <id>\`):`, ...daemon.access_requests.map(request => indent(requestBlock(request), "  ")));
			lines.push("");
			if (daemon.unread.length === 0) lines.push("Messages: none unread");
			else {
				lines.push(
					"Unread messages (`know channels show <channel>` reads them):",
					...daemon.unread.map(channel => `  ${channel.unread} in ${channel.channel}${channel.kind === "direct" ? ` (${channel.participants.join(", ")})` : ""}`),
				);
			}
		}
		return lines.join("\n");
	});
}

export const PROJECT: readonly Command[] = [
	{
		path: ["init"],
		summary: "Make a directory a Know project: .know/ with config.yaml, ingest/ and a .gitignore.",
		details: "Safe to repeat: what is already there is kept.",
		args: [{ name: "dir", description: "The project's root; the top of the working copy, else the working directory, when not given.", optional: true }],
		run: init,
	},
	{
		path: ["status"],
		summary:
			"Show who you are, whether knowd is reachable, the project and its configuration files, routines that are due, access requests waiting, and channels with unread messages.",
		run: status,
	},

	{
		path: ["config", "list"],
		summary: "List what is set: the effective configuration, or one layer's with a layer flag.",
		flags: [{ name: "show-origin", kind: "boolean", description: "Say which layer each value comes from." }, ...LAYER_FLAGS],
		run: configList,
	},
	{
		path: ["config", "get"],
		summary: "Print one value: the effective one, or one layer's with a layer flag.",
		args: [{ name: "key", description: "E.g. daemon.url, routines.<name> or routines.<name>.every." }],
		flags: LAYER_FLAGS,
		run: configGet,
	},
	{
		path: ["config", "set"],
		summary: "Set one key in one layer.",
		details:
			"A list takes one value per word (or comma-separated). A whole routine or type mapping is given as one YAML or JSON mapping:\n  know config set routines.sync '{description: \"Reconcile branch marks\", every: 12h, run: branches-sync}'\nand one of its fields as `routines.sync.every 6h`.",
		args: [
			{ name: "key", description: "E.g. daemon.url or scope.search." },
			{ name: "value", description: "The value; several words for a list.", rest: true },
		],
		flags: LAYER_FLAGS,
		run: configSet,
	},
	{
		path: ["config", "unset"],
		summary: "Remove one key from one layer.",
		args: [{ name: "key", description: "E.g. scope.search or routines.<name>." }],
		flags: LAYER_FLAGS,
		run: configUnset,
	},
	{ path: ["config", "edit"], summary: "Open one layer's file in $VISUAL or $EDITOR, then check it.", flags: LAYER_FLAGS, run: configEdit },
	{ path: ["config", "path"], summary: "Print where the configuration files are, or one layer's with a layer flag.", flags: LAYER_FLAGS, run: configPath },

	{ path: ["ingest", "list"], summary: "List the ingestion instructions that apply here: the project's and the global ones.", run: ingestList },
	{
		path: ["ingest", "show"],
		summary: "Print one ingestion's instructions.",
		args: [{ name: "name", description: "The ingestion's name (`know ingest list`)." }],
		run: ingestShow,
	},
	{
		path: ["ingest", "new"],
		summary: "Create ingestion instructions from a template.",
		args: [{ name: "name", description: "Lowercase letters, digits, `_` or `-`, e.g. team-wiki." }],
		flags: [{ name: "global", kind: "boolean", description: "For every project (~/.know/ingest/) instead of this one (<root>/.know/ingest/)." }],
		run: ingestNew,
	},

	{ path: ["routines", "list"], summary: "List the routines, when each last ran and whether it is due.", run: routinesList },
	{
		path: ["routines", "run"],
		summary: "Run a routine and record that it ran.",
		details:
			"A `branches-sync` routine is carried out here. For `ingest:<name>` and free-text routines this prints the instructions for an agent to carry out; report the outcome afterwards with `know routines mark`.",
		args: [{ name: "name", description: "The routine's name (`know routines list`)." }],
		run: routinesRun,
	},
	{
		path: ["routines", "mark"],
		summary: "Record that a routine ran now, without running it.",
		args: [{ name: "name", description: "The routine's name." }],
		flags: [{ name: "result", kind: "text", value: "text", description: "What the run did." }],
		run: routinesMark,
	},
];

/** The key table, for `know config --help`. */
export const CONFIG_KEYS_HELP = `Keys:\n${indent(describeKeys(), "  ")}\n\nLayers, lowest to highest: built-in defaults, ~/.know/config.yaml (KNOW_HOME moves the directory), <root>/.know/config.yaml, <root>/.know/config.local.yaml, the environment. A higher layer's value replaces a lower one's; routines and type mappings merge by name.`;
