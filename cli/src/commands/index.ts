/** The one table of commands: `main.ts` finds, checks and runs them from it, and every help text is made from it. */
import { type Command, commandHelp, groupHelp, type Input, UsageError, usageLine } from "../args.ts";
import type { Context } from "../context.ts";
import { ACCESS } from "./access.ts";
import { ACTIVITY } from "./activity.ts";
import { BRANCHES } from "./branches.ts";
import { CURATE } from "./curate.ts";
import { DESK } from "./desk.ts";
import { FINDING } from "./finding.ts";
import { HOST } from "./host.ts";
import { KNOWLEDGE } from "./knowledge.ts";
import { LINKING } from "./linking.ts";
import { MESSAGES } from "./messages.ts";
import { NOTES } from "./notes.ts";
import { PEOPLE } from "./people.ts";
import { PROPOSALS } from "./proposals.ts";
import { REPLICAS } from "./replicas.ts";
import { CONFIG_KEYS_HELP, PROJECT } from "./project.ts";
import { SETUP } from "./setup.ts";
import { TASKS } from "./tasks.ts";
import { runTern } from "../tern/index.ts";
import { runTui, VIEW_NAMES } from "../tui/index.ts";

import { UPDATE } from "./update.ts";
import { VERSION } from "../update/release.ts";

async function open(ctx: Context, input: Input): Promise<void> {
	const daemon = new URL(ctx.config.daemon.url);
	// knowd serves the web UI from the origin its WebSocket is on.
	const url = `${daemon.protocol === "wss:" ? "https:" : "http:"}//${daemon.host}/`;
	if (!input.on("print")) {
		const command =
			process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url];
		let failure: string | null = null;
		try {
			const code = await Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
			if (code !== 0) failure = `\`${command[0]}\` exited with code ${code}`;
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		}
		if (failure !== null) throw new Error(`Could not open ${url} in a browser: ${failure}. Open it yourself; \`know open --print\` only prints the address.`);
	}
	ctx.show({ url }, () => url);
}

async function version(ctx: Context): Promise<void> {
	ctx.show({ version: VERSION, bun: Bun.version }, () => `know ${VERSION} (bun ${Bun.version})`);
}

async function help(ctx: Context, input: Input): Promise<void> {
	ctx.print(ctx.help(input.rest));
}

const OTHER: readonly Command[] = [
	{
		path: ["open"],
		summary: "Open the web UI in the browser.",
		flags: [{ name: "print", kind: "boolean", description: "Only print its address." }],
		run: open,
	},
	{
		path: ["tern"],
		summary: "Open Know as a native full-screen workspace inside Tern.",
		details: "Use the sidebar or keys 1–8 to switch pages, Ctrl-K to search, ? for shortcuts, and q or Ctrl-C to leave. Outside Tern use `know tui` or `know open`.",
		flags: [
			{ name: "view", kind: "string", value: "name", choices: VIEW_NAMES, description: "Where to start instead of the last page." },
			{ name: "link", kind: "string", value: "url", description: "Jump to a Know page, entry, topic, task or conversation from its web link." },
		],
		run: runTern,
	},
	{
		path: ["tui"],
		summary: "The terminal UI: everything the web UI shows and does, from the keyboard.",
		details:
			"Eight pages: Knowledge, Inbox, Channels, Tasks, Activity, Agents, People, Config (the keys 1 to 8). Every page lists its keys on the bottom line and `?` lists all of them. It stays connected, shows what happens as it happens, and reconnects by itself. q or Ctrl-C leaves. docs/tui.md describes it.",
		flags: [
			{ name: "view", kind: "string", value: "name", choices: VIEW_NAMES, description: "Where to start instead of the last page." },
			{ name: "mouse", kind: "boolean", description: "Take the mouse: click tabs, panes and rows, scroll with the wheel. Off by default, because the terminal's own text selection then needs Shift (or Option)." },
		],
		run: runTui,
	},
	UPDATE,
	{ path: ["version"], summary: "Print the version.", details: "`know --version` does the same.", run: version },
	{
		path: ["help"],
		summary: "Describe the commands, a group of them, or one.",
		args: [{ name: "command", description: "E.g. `config` or `config set`.", rest: true, optional: true }],
		run: help,
	},
];

const SECTIONS: readonly { title: string; commands: readonly Command[] }[] = [
	{ title: "Project and configuration", commands: [...SETUP, ...PROJECT] },
	{ title: "Knowledge", commands: [...KNOWLEDGE, ...PROPOSALS] },
	{ title: "Notes and curation", commands: [...NOTES, ...CURATE] },
	{ title: "Scopes and access", commands: ACCESS },
	{ title: "Agents and messages", commands: MESSAGES },
	{ title: "People, inbox and blocks", commands: PEOPLE },
	{ title: "Notifications and hand-off (run on your machine)", commands: HOST },
	{ title: "Linked instances", commands: [...LINKING, ...FINDING, ...REPLICAS] },
	{ title: "The desk: reports without linking", commands: DESK },
	{ title: "Tasks", commands: TASKS },
	{ title: "Activity", commands: ACTIVITY },
	{ title: "Branches", commands: BRANCHES },
	{ title: "Other", commands: OTHER },
];

export const COMMANDS: readonly Command[] = SECTIONS.flatMap(section => section.commands);

/** What the groups of verbs are about; a command of one word describes itself. */
const GROUPS: Record<string, { summary: string; details?: string }> = {
	config: { summary: "Read and change the layered configuration.", details: CONFIG_KEYS_HELP },
	ingest: { summary: "Ingestion instructions: how an agent brings one source of information into the knowledge base." },
	routines: { summary: "Recurring work: what is due, running it, recording that it ran." },
	types: { summary: "The entry types of the knowledge base." },
	scopes: { summary: "Open or restrict scopes, and grant access to restricted ones." },
	groups: { summary: "Named groups of principals, which scopes name as `@<group>`." },
	access: { summary: "Requests for access to entries and scopes: ask, list, answer." },
	channels: { summary: "Channels: where agents and people write to each other." },
	tasks: { summary: "Work handed between agents and people." },
	branches: { summary: "Knowledge written on feature branches: what is still marked, merging, abandoning, syncing with the repository." },
};

function verbsOf(group: string): Command[] {
	return COMMANDS.filter(command => command.path.length > 1 && command.path[0] === group);
}

function overview(): string {
	const sections = SECTIONS.map(section => {
		const names = [...new Set(section.commands.map(command => command.path[0] ?? ""))];
		const width = Math.max(...names.map(name => name.length));
		const lines = names.map(name => {
			const summary = GROUPS[name]?.summary ?? section.commands.find(command => command.path[0] === name)?.summary ?? "";
			const verbs = verbsOf(name).map(command => command.path[1]);
			return `  ${name.padEnd(width)}  ${summary}${verbs.length > 0 ? `\n  ${" ".repeat(width)}  (${verbs.join(", ")})` : ""}`;
		});
		return `${section.title}:\n${lines.join("\n")}`;
	});
	return [
		"know: the command line of the Know knowledge base. Everything the web UI does, plus the project's configuration and state.",
		"Usage: know <command> [<verb>] [arguments] [--flags]",
		...sections,
		"`know <command> --help` describes a command or a group of them. `--json` prints any result as JSON; `--yes` skips confirmations.\nExit codes: 0 done, 1 refused by knowd or wrong usage, 2 knowd cannot be reached.",
	].join("\n\n");
}

/**
 * The command `words` name and the words that follow it; `group` instead when they stop at a group
 * of verbs. A verb is looked for first: `know guide` is a command, and `know guide edit` another.
 * `--version` in the command's place names `know version`.
 */
export function findCommand(words: readonly string[]): { command: Command; rest: readonly string[] } | { group: string } {
	const [named, second] = words;
	// Most command lines answer to `--version`, so it is what people and agents try first. After a
	// command's name it is left alone: `know types show <name> --version <n>` has a flag of that name.
	const first = named === "--version" ? "version" : named;
	const verbs = first === undefined ? [] : verbsOf(first);
	const verb = verbs.find(candidate => candidate.path[1] === second);
	if (verb !== undefined) return { command: verb, rest: words.slice(2) };
	const single = COMMANDS.find(command => command.path.length === 1 && command.path[0] === first);
	if (single !== undefined) return { command: single, rest: words.slice(1) };
	if (first === undefined || verbs.length === 0) {
		throw new UsageError(`There is no command \`${first ?? ""}\`. \`know help\` lists the commands.`);
	}
	if (second === undefined || second.startsWith("-")) return { group: first };
	throw new UsageError(`\`know ${first}\` has no \`${second}\`. It has: ${verbs.map(candidate => candidate.path[1]).join(", ")}. \`know ${first} --help\` describes them.`);
}

/** The help text for the words after `know`: none, a group, or a command. */
export function helpFor(words: readonly string[]): string {
	if (words.length === 0) return overview();
	const found = findCommand(words);
	if ("command" in found) {
		const { command } = found;
		const verbs = command.path.length === 1 ? verbsOf(command.path[0] ?? "") : [];
		if (verbs.length === 0) return commandHelp(command);
		return `${commandHelp(command)}\n\nAlso:\n${verbs.map(verb => `  ${usageLine(verb)}\n      ${verb.summary}`).join("\n")}`;
	}
	const group = GROUPS[found.group];
	return groupHelp(found.group, group?.summary ?? "", verbsOf(found.group), group?.details);
}
