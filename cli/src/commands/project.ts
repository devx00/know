/** The project on disk: `know init`, configuration, conventions for agents, ingestion instructions, routines, and `know status`. */
import { resolve } from "node:path";
import {
	ConfigError,
	type ConfigEntry,
	type ConfigProblem,
	createIngest,
	describeKeys,
	ensureConfigFile,
	ensureGuide,
	FILE_LAYERS,
	type FileLayer,
	type GuideFile,
	getValue,
	initProject,
	isStringList,
	LAYERS,
	lastBranchSync,
	listGuides,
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
import type { AccessRequest, InstanceInfo, NoteStatus, PeerInfo, Principal, SearchStatus } from "@know/protocol";
import { type Command, type FlagDef, type Input, UsageError } from "../args.ts";
import { Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { failingText, readFailing } from "../curate/pass.ts";
import { bold, count, dim, indent, listing, partyNames, requestBlock, searchStatusLine, table, when, yaml } from "../format.ts";
import { checkout, mainBranch, projectName, topLevel } from "../git.ts";
import { syncBranches, syncSummary, syncText } from "./branches.ts";
import { defineStarter, type StarterResult, starterText } from "./knowledge.ts";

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

/** The starter types of a new project, or why they could not be defined now. */
type InitTypes = ({ defined: true } & StarterResult) | { defined: false; reason: string };

async function init(ctx: Context, input: Input): Promise<void> {
	const dir = input.optionalArg("dir");
	const result = initProject(dir === undefined ? await topLevel(ctx.cwd) : resolve(ctx.cwd, dir));
	const outer = ctx.loaded.paths.root;
	if (outer !== null && outer !== result.root) {
		ctx.note(`know: ${result.root} is inside the project at ${outer}; from here down the new project applies instead.`);
	}
	let types: InitTypes | null = null;
	if (!input.on("no-types")) {
		// The project is made whether or not knowd can be asked: only the types need it.
		const refusal = await ctx.knowd().then(
			() => null,
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
		types =
			refusal === null
				? { defined: true, ...(await defineStarter(ctx, { home: ctx.loaded.paths.home, root: result.root })) }
				: { defined: false, reason: refusal };
	}
	ctx.show({ ...result, types }, () => {
		const lines = [...result.created.map(path => `created  ${path}`), ...result.kept.map(path => `kept     ${path}`)];
		if (types !== null) {
			lines.push("", "Starter types:");
			if (types.defined) lines.push(indent(starterText(types), "  "));
			else lines.push(`  not defined, because knowd could not be asked: ${types.reason.split("\n")[0]}`, "  Define them later with `know types starter`.");
		}
		lines.push(
			"",
			"Commit .know/config.yaml, .know/guide.md, .know/.gitignore and what you add under .know/ingest/.",
			"Next: write the project's conventions for agents with `know guide edit`, and set what the project needs,",
			"e.g. `know config set topics.root <topic>`; `know config --help` lists the keys.",
		);
		return lines.join("\n");
	});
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

/** Opens `path` in the person's editor and returns once the editor has exited normally. */
async function openEditor(path: string): Promise<void> {
	const editor = (process.env.VISUAL || process.env.EDITOR || "vi").split(/\s+/).filter(word => word !== "");
	let code: number;
	try {
		code = await Bun.spawn([...editor, path], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exited;
	} catch (err) {
		throw new Error(`Could not start the editor \`${editor.join(" ")}\` (${err instanceof Error ? err.message : String(err)}). Set EDITOR, or edit ${path} yourself.`);
	}
	if (code !== 0) throw new Error(`The editor exited with code ${code}; ${path} may not have been saved.`);
}

async function configEdit(ctx: Context, input: Input): Promise<void> {
	if (!ctx.interactive) throw new UsageError("`know config edit` opens an editor, which needs a terminal. Change values with `know config set <key> <value>` instead.");
	const layer = writeLayer(ctx, input);
	const { path } = ensureConfigFile(ctx.loaded.paths, layer);
	await openEditor(path);
	const { problems } = readLayer(ctx.loaded.paths, layer);
	noteProblems(ctx, problems);
	if (problems.length > 0) throw new Error(`${path} has ${count(problems.length, "problem")}: what is at fault is ignored until it is fixed.`);
	ctx.print(`Saved ${path}`);
}

/** How a guide file stands, in a few words. */
function guideState(file: GuideFile): string {
	if (!file.exists) return "not there";
	return file.text === "" ? "nothing written yet: agents are given nothing from it" : `given to agents (${count(file.text.split("\n").length, "line")})`;
}

async function guideShow(ctx: Context): Promise<void> {
	const files = listGuides(ctx.loaded.paths);
	ctx.show(files, () => {
		const blocks = files.map(file => {
			const head = `${bold(`${file.layer} conventions`)}  ${dim(file.path)}`;
			if (file.text !== "") return `${head}\n\n${file.text}`;
			const start = `know guide edit${file.layer === "global" ? " --global" : ""}`;
			return `${head}\n  ${file.exists ? `Nothing is written under its headings yet, so agents are given nothing from it. \`${start}\` opens it.` : `Not there. \`${start}\` starts it from a template.`}`;
		});
		if (ctx.loaded.paths.root === null) blocks.push("No project here (no .know/ directory in the working directory or above it), so no project conventions.");
		return blocks.join("\n\n");
	});
}

async function guideEdit(ctx: Context, input: Input): Promise<void> {
	const layer = input.on("global") ? "global" : "project";
	if (!ctx.interactive) {
		throw new UsageError("`know guide edit` opens an editor, which needs a terminal. `know guide path` says where the files are, to write them by other means.");
	}
	const { path, created } = ensureGuide(ctx.loaded.paths, layer);
	if (created) ctx.note(`know: created ${path} from the template.`);
	await openEditor(path);
	const file = listGuides(ctx.loaded.paths).find(candidate => candidate.layer === layer);
	ctx.print(
		file === undefined || file.text === ""
			? `Saved ${path}. Agents are given nothing from it yet: write under its headings, outside the <!-- comments -->.`
			: `Saved ${path}. \`know guide\` shows what agents are given; sessions read it when they start.`,
	);
}

async function guidePath(ctx: Context): Promise<void> {
	const files = listGuides(ctx.loaded.paths);
	ctx.show(
		files.map(({ layer, path, exists }) => ({ layer, path, exists })),
		() => table(files.map(file => [file.layer, file.path, `(${guideState(file)})`])),
	);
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
			principal: Principal;
			search_scopes: string[];
			search: SearchStatus;
			access_requests: AccessRequest[];
			/** The pending notes you may read, which as a person is all of them. */
			notes: NoteStatus;
			/** This instance, the instances it is linked with, and how many of their requests wait for an answer. */
			instance: InstanceInfo;
			peers: Pick<PeerInfo, "id" | "name" | "tier" | "status" | "connected" | "undelivered">[];
			contact_requests: number;
			/** Writes from linked instances that wait for someone here to accept them. */
			proposals: number;
			/** The channels with messages you have not read. */
			unread: { channel: string; kind: "topic" | "direct"; participants: Principal[]; unread: number }[];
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
			principal: knowd.hello.principal,
			search_scopes: knowd.hello.scopes,
			search: await knowd.request({ op: "search.status" }),
			access_requests: await knowd.request({ op: "access.list", status: "pending" }),
			notes: await knowd.request({ op: "note.status" }),
			instance: await knowd.request({ op: "instance.get" }),
			peers: (await knowd.request({ op: "peer.list" })).map(({ id, name, tier, status, connected, undelivered }) => ({ id, name, tier, status, connected, undelivered })),
			contact_requests: (await knowd.request({ op: "contact.list", status: "pending" })).length,
			proposals: (await knowd.request({ op: "proposal.list", direction: "received", status: "pending", limit: 200 })).length,
			unread: channels
				.filter(channel => channel.unread > 0)
				.map(channel => ({
					channel: channel.name,
					kind: channel.kind,
					participants: channel.participants,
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
	const failing = readFailing(loaded.paths.home);
	const report = {
		/** Why curation is failing on this machine, as the curator left it behind; null when it is not. */
		curation: failing === null ? null : failingText(failing),
		user: config.user.name === null ? null : `user/${config.user.name}`,
		daemon: { url: config.daemon.url, ...daemon },
		project: {
			name: await projectName(config, loaded.paths.root, ctx.cwd),
			root: loaded.paths.root,
			repository: head === null ? null : { branch: head.branch, main },
			branches: { mode: config.branches.mode, last_sync: lastBranchSync(loaded.paths) },
			work: { ...config.work, base: config.work.base ?? config.branches.main ?? main },
		},
		config: { files: loaded.files, problems: loaded.problems },
		guides: listGuides(loaded.paths).map(({ layer, path, exists, text }) => ({ layer, path, exists, applies: text !== "" })),
		routines,
	};
	ctx.show(report, () => {
		const lines = [
			report.user === null
				? `You are ${bold("not identified")}: \`user.name\` is not set`
				: `You are ${bold(report.user)} ${dim(`(user.name from the ${loaded.entries.find(entry => entry.key === "user.name")?.origin} layer)`)}`,
		];
		if (daemon.connected) {
			lines.push(
				`knowd: connected at ${config.daemon.url}`,
				`  you search by default in: ${daemon.search_scopes.join(", ")}`,
				`  ${searchStatusLine(daemon.search)}`,
			);
		} else {
			lines.push(`knowd: ${bold("NOT connected")}`, indent(daemon.error, "  "));
		}
		lines.push("");
		if (loaded.paths.root === null) lines.push("Project: none here (no .know/ directory in the working directory or above it); `know init` creates one.");
		else lines.push(`Project: ${bold(report.project.name)} at ${loaded.paths.root}`);
		if (head === null) lines.push("  not in a git repository");
		else lines.push(`  on ${head.branch === null ? "a detached HEAD" : `branch ${head.branch}`}; main line: ${main ?? "not found (set `branches.main`)"}`);
		lines.push(`  branches: mode ${config.branches.mode}, last synced ${report.project.branches.last_sync === null ? "never" : when(report.project.branches.last_sync)}`);
		lines.push(
			`  work: ${config.work.integration === null ? "integration not set (pull request where the repository has a GitHub remote and `gh` works, else merge)" : `integration ${config.work.integration}`}, workers branch from ${report.project.work.base ?? "the main line"}; /workers starts sessions with \`${config.work.command}\``,
		);
		lines.push("", "Configuration:", table(loaded.files.map(file => [`  ${file.layer}`, file.path, file.exists ? "" : "(not there)"])));
		for (const problem of loaded.problems) lines.push(`  problem: ${problem.key === null ? "" : `\`${problem.key}\` in `}${problem.source}: ${problem.message}`);
		lines.push("", "Conventions for agents (`know guide`):", table(listGuides(loaded.paths).map(file => [`  ${file.layer}`, file.path, `(${guideState(file)})`])));
		lines.push("");
		const due = routines.filter(routine => routine.due);
		if (routines.length === 0) lines.push("Routines: none configured");
		else if (due.length === 0) lines.push(`Routines: none of ${routines.length} due`);
		else lines.push(`Routines due (\`know routines run <name>\`):`, ...due.map(routine => `  ${bold(routine.name)}  every ${routine.every} · ${routine.last_run === null ? "never ran here" : `last ran ${when(routine.last_run)}`}`));
		if (daemon.connected) {
			lines.push("");
			if (daemon.access_requests.length === 0) lines.push("Access requests: none waiting");
			else lines.push(`Access requests waiting (\`know access grant|deny <id>\`):`, ...daemon.access_requests.map(request => indent(requestBlock(request), "  ")));
			lines.push(
				"",
				daemon.notes.pending === 0
					? "Notes: none pending"
					: `Notes: ${daemon.notes.pending} pending${daemon.notes.oldest === null ? "" : `, the oldest since ${when(daemon.notes.oldest)}`} (\`know notes\` lists them; \`know curate\` turns them into entries)`,
			);
			// Curation failing is a state of this machine, not of knowd: it is in the file the
			// curator leaves behind, which is why it is read here and not asked of the daemon.
			if (report.curation !== null) lines.push(`  ${report.curation}`);
			const { instance, peers } = daemon;
			lines.push(
				"",
				instance.id === null
					? "Instance: cannot be linked with others (no link endpoint has attached; `know instance` says how)"
					: `Instance: ${bold(instance.name ?? "(unnamed)")}, link endpoint ${instance.linked ? "attached" : bold("NOT attached")} · ${
							peers.length === 0
								? "linked with no other"
								: `linked with ${peers.map(peer => `${peer.name} (${peer.tier === "mine" ? "mine" : "someone else's"}, ${peer.status === "accepted" ? (peer.connected === true ? "connected" : "not connected") : peer.status === "pending" ? "asked, waits for you" : "asked by you"})`).join(", ")}`
						} (\`know peers\`)`,
			);
			// An instance belongs to one person. Where that is still to be chosen — a database from
			// before the rule with several people — saying so is the only way the person learns that
			// nothing refuses the others yet. A daemon from before the rule reports neither field.
			lines.push(
				instance.owner === undefined
					? `  ${dim("Whose instance this is: this instance's daemon is older and does not report an owner")}`
					: instance.owner !== null
						? `  Belongs to ${bold(instance.owner.handle)}`
						: `  ${bold("Nobody is chosen as this instance's person")}: it has ${(instance.people ?? []).map(person => person.handle).join(", ")}. \`know owner <name>\` says which of them it belongs to; until then any of them can connect`,
			);
			if (daemon.contact_requests > 0) lines.push(`  ${bold(count(daemon.contact_requests, "request"))} from other instances ${daemon.contact_requests === 1 ? "waits" : "wait"} for your answer (\`know contacts\`)`);
			if (daemon.proposals > 0) lines.push(`  ${bold(count(daemon.proposals, "proposal"))} from other instances ${daemon.proposals === 1 ? "waits" : "wait"} to be accepted or rejected (\`know proposals\`)`);
			lines.push("");
			if (daemon.unread.length === 0) lines.push("Messages: none unread");
			else {
				lines.push(
					"Unread messages (`know channels show <channel>` reads them):",
					...daemon.unread.map(
						channel =>
							`  ${channel.unread} in ${channel.channel}${channel.kind === "direct" ? ` (${partyNames(channel.participants).join(", ")})` : ""}`,
					),
				);
			}
		}
		return lines.join("\n");
	});
}

export const PROJECT: readonly Command[] = [
	{
		path: ["init"],
		summary: "Make a directory a Know project: .know/ with config.yaml, guide.md, ingest/ and a .gitignore; and define the starter types.",
		details:
			"Safe to repeat: what is already there is kept. The starter types (`know types starter`) are defined in knowd where it lacks them and listed in the project's `types.use`; when knowd cannot be reached the project is made all the same, and the types can be defined later.",
		flags: [{ name: "no-types", kind: "boolean", description: "Do not define the starter types." }],
		args: [{ name: "dir", description: "The project's root; the top of the working copy, else the working directory, when not given.", optional: true }],
		run: init,
	},
	{
		path: ["guide"],
		summary: "Show the conventions agents are given here: yours for every project, then this project's.",
		details:
			"Conventions are free text written by you for agents: when to record, what must be restricted, which topics and tags to use. They live in ~/.know/guide.md and <root>/.know/guide.md, and sessions read them when they start. Agents are given what you wrote, without comments and without headings that have nothing under them: an untouched template gives them nothing.",
		run: guideShow,
	},
	{
		path: ["guide", "edit"],
		summary: "Open the project's conventions in $VISUAL or $EDITOR, starting them from a template when there are none.",
		flags: [{ name: "global", kind: "boolean", description: "Your conventions for every project (~/.know/guide.md) instead of this project's." }],
		run: guideEdit,
	},
	{ path: ["guide", "path"], summary: "Print where the conventions files are, and whether each gives agents anything.", run: guidePath },
	{
		path: ["status"],
		summary:
			"Show who you are, whether knowd is reachable and search by meaning works, the project with its configuration and conventions files, routines that are due, access requests waiting, notes pending, and channels with unread messages.",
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
