/**
 * The command model: one declarative table entry per command (see `commands/index.ts`), from which
 * argument checking and every help text are derived.
 */
import type { Context } from "./context.ts";

/** The command line was wrong; the message says what to write instead. Exit code 1. */
export class UsageError extends Error {
	override name = "UsageError";
}

/**
 * `text` and `json` values may be given as `-` (read standard input) or `@file` (read that file);
 * `json` is then parsed.
 */
export type FlagKind = "boolean" | "string" | "integer" | "number" | "text" | "json";

export interface FlagDef {
	/** Without the dashes. */
	name: string;
	kind: FlagKind;
	/** What help calls the value, e.g. `selector`. */
	value?: string;
	description: string;
	required?: boolean;
	/** May be given several times. */
	many?: boolean;
	/** The only values accepted. */
	choices?: readonly string[];
}

export interface ArgDef {
	name: string;
	description: string;
	optional?: boolean;
	/** Takes every remaining word as a list. Last argument only. */
	rest?: boolean;
	/** Takes every remaining word as one text; a single `-` or `@file` reads it from there. Last argument only. */
	text?: boolean;
}

export interface Command {
	/** The words after `know`: `["config", "set"]`, or `["search"]`. */
	path: readonly string[];
	summary: string;
	/** More than the summary, for the command's own help. */
	details?: string;
	args?: readonly ArgDef[];
	flags?: readonly FlagDef[];
	run(ctx: Context, input: Input): Promise<void>;
}

export const GLOBAL_FLAGS: readonly FlagDef[] = [
	{ name: "json", kind: "boolean", description: "Print the result as JSON instead of text." },
	{ name: "yes", kind: "boolean", description: "Do not ask for confirmation." },
	{ name: "help", kind: "boolean", description: "Show help for the command." },
];
const SHORT: Record<string, string> = { "-h": "--help", "-y": "--yes" };

/** Whether `word` is a global flag that may precede the command's name. */
export function isLeadingFlag(word: string): boolean {
	const long = SHORT[word] ?? word;
	return GLOBAL_FLAGS.some(flag => long === `--${flag.name}`);
}

/** How a command line is read: the global flags before the command's name, then the rest. */
export interface CommandLine {
	lead: readonly string[];
	words: readonly string[];
}

/**
 * `argv` (what follows the program's name) split into leading global flags and the command, with
 * the words of `bunOptions` taken off the front first.
 *
 * A binary compiled by bun 1.2.15 through 1.3.6 hands the words of `BUN_OPTIONS` to its own
 * `process.argv` instead of acting on them (1.2.14 and older ignore the variable in a compiled
 * binary; 1.3.7 and newer honour it and keep it out of `argv`), so under a harness that exports
 * `BUN_OPTIONS=--preload=...` every `know` invocation died with "There is no command
 * `--preload=...`". Only words that `BUN_OPTIONS` contributed, in its own order and from the
 * front, are dropped: the first word that is not one of them ends the scan, so the same flag
 * typed again by the user survives.
 */
export function commandLine(argv: readonly string[], bunOptions?: string): CommandLine {
	const rest = withoutBunOptions(argv, bunOptions);
	const split = rest.findIndex(word => !isLeadingFlag(word));
	return split === -1 ? { lead: rest, words: [] } : { lead: rest.slice(0, split), words: rest.slice(split) };
}

function withoutBunOptions(argv: readonly string[], bunOptions: string | undefined): readonly string[] {
	if (bunOptions === undefined || bunOptions.trim() === "") return argv;
	const tokens = shellWords(bunOptions);
	let next = 0;
	let dropped = 0;
	for (const word of argv) {
		// Bun leaves the separating space on the word, so `--preload x` arrives as `"--preload "`.
		const at = tokens.indexOf(word.trim(), next);
		if (at === -1) break;
		next = at + 1;
		dropped++;
	}
	return dropped === 0 ? argv : argv.slice(dropped);
}

/** `text` word-split the way a shell would: on whitespace, honouring quotes and backslashes. */
function shellWords(text: string): string[] {
	const words: string[] = [];
	let word = "";
	let started = false;
	let quote: string | undefined;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";
		if (quote === undefined && (char === " " || char === "\t" || char === "\n" || char === "\r")) {
			if (started) words.push(word);
			word = "";
			started = false;
			continue;
		}
		started = true;
		if (char === "\\" && quote !== "'" && index + 1 < text.length) {
			word += text[++index] ?? "";
		} else if (quote === undefined && (char === '"' || char === "'")) {
			quote = char;
		} else if (char === quote) {
			quote = undefined;
		} else {
			word += char;
		}
	}
	if (started) words.push(word);
	return words;
}

/** The checked arguments and flags of one invocation. */
export class Input {
	readonly #args: ReadonlyMap<string, string>;
	readonly #flags: ReadonlyMap<string, readonly unknown[]>;
	/** The words of the command's `rest` argument. */
	readonly rest: readonly string[];

	constructor(args: ReadonlyMap<string, string>, rest: readonly string[], flags: ReadonlyMap<string, readonly unknown[]>) {
		this.#args = args;
		this.rest = rest;
		this.#flags = flags;
	}

	/** A required argument. */
	arg(name: string): string {
		const value = this.#args.get(name);
		if (value === undefined) throw new Error(`the command reads <${name}>, which its definition does not require`);
		return value;
	}

	optionalArg(name: string): string | undefined {
		return this.#args.get(name);
	}

	on(flag: string): boolean {
		return this.#flags.get(flag)?.[0] === true;
	}

	/** Every value of a `string` or `text` flag. */
	texts(flag: string): string[] {
		return (this.#flags.get(flag) ?? []).filter(value => typeof value === "string");
	}

	text(flag: string): string | undefined {
		return this.texts(flag)[0];
	}

	/** A required `string` or `text` flag. */
	need(flag: string): string {
		const value = this.text(flag);
		if (value === undefined) throw new Error(`the command reads --${flag}, which its definition does not require`);
		return value;
	}

	number(flag: string): number | undefined {
		const value = this.#flags.get(flag)?.[0];
		return typeof value === "number" ? value : undefined;
	}

	/** The parsed value of a `json` flag; undefined when it was not given. */
	json(flag: string): unknown {
		return this.#flags.get(flag)?.[0];
	}
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** The text an argument stands for: itself, standard input for `-`, a file's content for `@file`. */
async function readText(value: string, what: string): Promise<string> {
	if (value === "-") return await Bun.stdin.text();
	if (value.startsWith("@@")) return value.slice(1);
	if (!value.startsWith("@")) return value;
	const path = value.slice(1);
	try {
		return await Bun.file(path).text();
	} catch (err) {
		throw new UsageError(
			`${what}: cannot read the file \`${path}\` (${errorText(err)}). \`@file\` reads the text from a file; to start the text itself with \`@\`, write \`@@\`.`,
		);
	}
}

function flagUse(flag: FlagDef): string {
	return flag.kind === "boolean" ? `--${flag.name}` : `--${flag.name} <${flag.value ?? flag.choices?.join("|") ?? flag.kind}>`;
}

function argUse(arg: ArgDef): string {
	const name = arg.rest ? `<${arg.name}>...` : `<${arg.name}>`;
	return arg.optional ? `[${name}]` : name;
}

/** `know put --type <name> ... [--tag <tag>]...` */
export function usageLine(command: Command): string {
	const parts = ["know", ...command.path, ...(command.args ?? []).map(argUse)];
	for (const flag of command.flags ?? []) {
		const use = flag.required ? flagUse(flag) : `[${flagUse(flag)}]`;
		parts.push(flag.many ? `${use}...` : use);
	}
	return parts.join(" ");
}

async function convert(flag: FlagDef, raw: string): Promise<unknown> {
	const what = `--${flag.name}`;
	if (flag.choices !== undefined && !flag.choices.includes(raw)) {
		throw new UsageError(`${what} must be one of ${flag.choices.join(", ")}; got \`${raw}\`.`);
	}
	switch (flag.kind) {
		case "boolean":
			return true;
		case "string":
			return raw;
		case "integer":
			if (!/^-?\d+$/.test(raw)) throw new UsageError(`${what} takes a whole number; got \`${raw}\`.`);
			return Number(raw);
		case "number":
			if (raw.trim() === "" || !Number.isFinite(Number(raw))) throw new UsageError(`${what} takes a number; got \`${raw}\`.`);
			return Number(raw);
		case "text":
			return await readText(raw, what);
		case "json": {
			const text = await readText(raw, what);
			try {
				// The daemon checks the shape; this only has to be JSON.
				return JSON.parse(text) as unknown;
			} catch (err) {
				throw new UsageError(`${what} must be JSON, given inline, as \`@file\` or as \`-\` for standard input: ${errorText(err)}.`);
			}
		}
	}
}

/** Checks `words` (what follows the command's name) against the command's definition. */
export async function parseInput(command: Command, words: readonly string[]): Promise<Input> {
	const defs = [...(command.flags ?? []), ...GLOBAL_FLAGS];
	const hint = `Usage: ${usageLine(command)}`;
	const positionals: string[] = [];
	const flags = new Map<string, unknown[]>();
	let literal = false;
	for (let index = 0; index < words.length; index++) {
		const given = words[index] ?? "";
		const word = literal ? given : (SHORT[given] ?? given);
		if (literal || !word.startsWith("--")) {
			positionals.push(word);
			continue;
		}
		if (word === "--") {
			literal = true;
			continue;
		}
		const equals = word.indexOf("=");
		const name = equals === -1 ? word.slice(2) : word.slice(2, equals);
		const def = defs.find(flag => flag.name === name);
		if (def === undefined) {
			throw new UsageError(`\`know ${command.path.join(" ")}\` has no flag --${name}. ${hint}\n(To pass text that starts with \`--\`, put \`--\` before it.)`);
		}
		let raw = equals === -1 ? undefined : word.slice(equals + 1);
		if (def.kind === "boolean") {
			if (raw !== undefined) throw new UsageError(`--${name} takes no value. ${hint}`);
			raw = "";
		} else if (raw === undefined) {
			raw = words[++index];
			if (raw === undefined) throw new UsageError(`${flagUse(def)}: the value is missing. ${hint}`);
		}
		const values = flags.get(name) ?? [];
		if (values.length > 0 && !def.many && def.kind !== "boolean") throw new UsageError(`--${name} is given twice; it takes one value. ${hint}`);
		values.push(await convert(def, raw));
		flags.set(name, values);
	}
	const input = (args: Map<string, string>, rest: string[]): Input => new Input(args, rest, flags);
	// Help is asked for with whatever else is on the line, so nothing else is checked.
	if (flags.has("help")) return input(new Map(), []);

	const args = new Map<string, string>();
	let rest: string[] = [];
	let next = 0;
	for (const arg of command.args ?? []) {
		if (arg.rest || arg.text) {
			const taken = positionals.slice(next);
			next = positionals.length;
			if (taken.length === 0) {
				if (!arg.optional) throw new UsageError(`<${arg.name}> is missing: ${arg.description} ${hint}`);
			} else if (arg.rest) {
				rest = taken;
			} else {
				const only = taken.length === 1 ? taken[0] : undefined;
				args.set(arg.name, only === undefined ? taken.join(" ") : await readText(only, `<${arg.name}>`));
			}
			continue;
		}
		const value = positionals[next];
		if (value === undefined) {
			if (!arg.optional) throw new UsageError(`<${arg.name}> is missing: ${arg.description} ${hint}`);
			continue;
		}
		args.set(arg.name, value);
		next++;
	}
	const extra = positionals[next];
	if (extra !== undefined) throw new UsageError(`Unexpected argument \`${extra}\`. ${hint}`);
	for (const flag of command.flags ?? []) {
		if (flag.required && !flags.has(flag.name)) throw new UsageError(`${flagUse(flag)} is required: ${flag.description} ${hint}`);
	}
	return input(args, rest);
}

function rows(pairs: readonly (readonly [string, string])[]): string {
	const width = Math.max(...pairs.map(([left]) => left.length));
	return pairs.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`).join("\n");
}

const TEXT_NOTE = "Text and JSON values may be given as `-` (read standard input) or `@file` (read that file; `@@` for a literal `@`).";

export function commandHelp(command: Command): string {
	const parts = [`Usage: ${usageLine(command)}`, command.details === undefined ? command.summary : `${command.summary}\n\n${command.details}`];
	const args = command.args ?? [];
	if (args.length > 0) parts.push(`Arguments:\n${rows(args.map(arg => [argUse(arg), arg.description]))}`);
	const flags = command.flags ?? [];
	if (flags.length > 0) {
		parts.push(`Flags:\n${rows(flags.map(flag => [flagUse(flag), `${flag.description}${flag.required ? " Required." : ""}${flag.many ? " Repeatable." : ""}`]))}`);
	}
	parts.push(`Everywhere:\n${rows(GLOBAL_FLAGS.map(flag => [flagUse(flag), flag.description]))}`);
	if (args.some(arg => arg.text) || flags.some(flag => flag.kind === "text" || flag.kind === "json")) parts.push(TEXT_NOTE);
	return parts.join("\n\n");
}

/** Help for a group of verbs, e.g. `know config --help`. */
export function groupHelp(name: string, summary: string, commands: readonly Command[], details?: string): string {
	const parts = [
		`know ${name}: ${summary}`,
		commands.map(command => `  ${usageLine(command)}\n      ${command.summary}`).join("\n"),
		`\`know ${name} <verb> --help\` describes one of them with its arguments and flags.`,
	];
	if (details !== undefined) parts.push(details);
	return parts.join("\n\n");
}
