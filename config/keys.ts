/**
 * The one table of configuration keys. Reading a layer, `get`/`set`/`unset` and the help text all
 * work from it, so a key is described exactly once.
 *
 * This package is loaded by the omp extension as plain TypeScript without installed dependencies:
 * it imports nothing but Node and Bun built-ins, and validates by hand.
 */

/** A configuration mistake the caller can fix; the message says how. */
export class ConfigError extends Error {
	override name = "ConfigError";
}

/** Why a string is not acceptable, completing "expected ...", or null when it is. */
export type Check = (value: string) => string | null;

/** One kind of string a key can hold. */
export interface Syntax {
	/** For help and messages, e.g. "scope selector". */
	what: string;
	check: Check;
}

function pattern(what: string, regex: RegExp, max: number, expected: string): Syntax {
	return { what, check: value => (value.length <= max && regex.test(value) ? null : expected) };
}

// The patterns below restate those of protocol/index.ts, which this package cannot import at run time.
export const SLUG = pattern(
	"name",
	/^[a-z0-9][a-z0-9._-]*$/,
	80,
	"lowercase letters, digits, `.`, `_` or `-`, e.g. know or code-reviewer",
);
export const TOPIC = pattern(
	"topic",
	/^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/,
	120,
	"dot-separated lowercase segments, e.g. project.area",
);
export const TYPE_NAME: Syntax = { what: "type name", check: TOPIC.check };
export const TAG = pattern("tag", /^[a-z0-9][a-z0-9_-]*$/, 60, "a lowercase tag, e.g. perf or api-v2");
export const SELECTOR = pattern(
	"scope selector",
	/^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*))$/,
	170,
	"`*`, `<project>/*`, `<project>/<name>` or `@<group>`",
);
export const BRANCH = pattern("branch name", /^[^\s~^:?*[\\]+$/, 200, "a branch name");

/**
 * What names a routine, a concept or an ingestion: no dots, because `routines.<name>.every`
 * addresses a field of the entry called `<name>`.
 */
export const NAME = pattern(
	"name",
	/^[a-z0-9][a-z0-9_-]*$/,
	60,
	"lowercase letters, digits, `_` or `-`, e.g. weekly-scan",
);

const PROJECT: Syntax = {
	what: "project name",
	check: value => SLUG.check(value) ?? (value === "user" ? "a project name other than `user`, which is reserved for people" : null),
};

const DAEMON_URL: Syntax = {
	what: "WebSocket URL",
	check: value => {
		const expected = "a ws:// or wss:// URL, e.g. ws://127.0.0.1:7575/ws";
		if (!URL.canParse(value)) return expected;
		const { protocol } = new URL(value);
		return protocol === "ws:" || protocol === "wss:" ? null : expected;
	},
};

/** Any text that is not blank and not longer than `max`. */
export function freeText(what: string, max: number): Syntax {
	return {
		what,
		check: value => (value.trim() !== "" && value.length <= max ? null : `${what} of 1 to ${max} characters`),
	};
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const DURATION_PATTERN = /^([1-9][0-9]{0,5})([mhdw])$/;

/** Milliseconds of a duration such as `30m`, `12h`, `7d` or `2w`; null when `value` is not one. */
export function durationMs(value: string): number | null {
	const match = DURATION_PATTERN.exec(value);
	const unit = match?.[2] === undefined ? undefined : UNIT_MS[match[2]];
	return match === null || unit === undefined ? null : Number(match[1]) * unit;
}

const DURATION: Syntax = {
	what: "duration",
	check: value => (durationMs(value) === null ? "a duration: a number and m, h, d or w, e.g. 12h or 7d" : null),
};

export const BRANCHES_SYNC = "branches-sync";
const INGEST_PREFIX = "ingest:";

/** What running a routine means. */
export type RoutineAction =
	/** Reconcile the knowledge base's branch marks with the repository; the `know` command does it itself. */
	| { kind: "branches-sync" }
	/** An agent follows the ingestion instructions of that name. */
	| { kind: "ingest"; name: string }
	/** An agent follows this text. */
	| { kind: "instructions"; text: string };

export function routineAction(run: string): RoutineAction {
	if (run === BRANCHES_SYNC) return { kind: "branches-sync" };
	if (run.startsWith(INGEST_PREFIX)) return { kind: "ingest", name: run.slice(INGEST_PREFIX.length) };
	return { kind: "instructions", text: run };
}

const RUN: Syntax = {
	what: "`branches-sync`, `ingest:<name>` or instructions for an agent",
	check: value => {
		if (value.startsWith(INGEST_PREFIX)) {
			const problem = NAME.check(value.slice(INGEST_PREFIX.length));
			return problem === null ? null : `\`ingest:<name>\` with the name of an ingestion (${problem})`;
		}
		return value.trim() !== "" && value.length <= 4000 ? null : "`branches-sync`, `ingest:<name>` or up to 4000 characters of instructions";
	},
};

export const BRANCH_MODES = ["mark", "isolate", "off"] as const;
export type BranchMode = (typeof BRANCH_MODES)[number];
export const ON_GONE = ["ask", "merge", "retire"] as const;
export type OnGone = (typeof ON_GONE)[number];

/** A value one layer sets as a whole. */
export type ValueSpec =
	| { kind: "string"; syntax: Syntax }
	| { kind: "enum"; values: readonly string[] }
	| { kind: "list"; syntax: Syntax; max: number };

export interface FieldDef {
	name: string;
	spec: ValueSpec;
	required: boolean;
	description: string;
}

/**
 * Entries kept by name. Layers merge by name: a higher layer's entry replaces the lower layer's
 * entry of the same name whole, and the other entries stay.
 */
export interface MapSpec {
	kind: "map";
	/** What one entry is called in messages, e.g. "routine". */
	entry: string;
	/** How a file writes it: a mapping from name to entry, or a list of entries that carry their name in `keyField`. */
	shape: "mapping" | "list";
	/** The name's place in a `list` entry, and its label in help. */
	keyField: string;
	fields: readonly FieldDef[];
}

export interface KeyDef {
	/** Dot-separated, as written on the command line and nested in the YAML files. */
	path: string;
	spec: ValueSpec | MapSpec;
	description: string;
	/** The value when no layer sets the key; absent when nothing applies then. */
	defaultValue?: () => unknown;
	/** The default as help shows it. */
	defaultText?: string;
	/** The environment variable that sets it, above every file. */
	env?: string;
	/** Nothing works as intended without it, and nothing can stand in for it: see `requireUser`. */
	required?: boolean;
	/** Only the global file (or the environment) may set it: it describes the machine's user, which no project decides. */
	globalOnly?: boolean;
}

const string = (syntax: Syntax): ValueSpec => ({ kind: "string", syntax });
const list = (syntax: Syntax, max: number): ValueSpec => ({ kind: "list", syntax, max });
const choice = (values: readonly string[]): ValueSpec => ({ kind: "enum", values });

export const DEFAULT_DAEMON_URL = "ws://127.0.0.1:7575/ws";

/** One segment of a principal's handle from free text, by the rule the omp extension applies to repository and agent names. */
export function slugify(value: string): string {
	const cleaned = value
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.slice(0, 80);
	return cleaned || "unknown";
}

export const KEYS: readonly KeyDef[] = [
	{
		path: "daemon.url",
		spec: string(DAEMON_URL),
		description: "Where knowd listens for WebSocket connections.",
		defaultValue: () => DEFAULT_DAEMON_URL,
		defaultText: DEFAULT_DAEMON_URL,
		env: "KNOW_URL",
	},
	{
		path: "user.name",
		spec: string(SLUG),
		description:
			"Who you are: the person `user/<name>`. The `know` command acts as this person, and the agents you start belong to them, so that others can tell what you wrote from what an agent wrote.",
		required: true,
		globalOnly: true,
		env: "KNOW_USER",
	},
	{
		path: "identity.project",
		spec: string(PROJECT),
		description: "The project agent sessions here belong to, instead of the repository name.",
		defaultText: "the repository name",
		env: "KNOW_PROJECT",
	},
	{
		path: "identity.name",
		spec: string(SLUG),
		description: "The agent name sessions here take, instead of the one their client gives them.",
		defaultText: "the agent's name in its client",
		env: "KNOW_AGENT",
	},
	{
		path: "scope.entries",
		spec: list(SELECTOR, 20),
		description: "The scope of entries recorded from here when none is named.",
		defaultText: "everyone (`*`)",
	},
	{
		path: "scope.tasks",
		spec: list(SELECTOR, 20),
		description: "The scope of tasks created from here when none is named.",
		defaultText: "the creator's project for an agent, everyone for a person",
	},
	{
		path: "scope.channels",
		spec: list(SELECTOR, 20),
		description: "The scope of channels created from here when none is named.",
		defaultText: "everyone (`*`)",
	},
	{
		path: "scope.search",
		spec: list(SELECTOR, 20),
		description:
			"Scopes searched in addition to the default (`*` and those that admit the searcher). Each must be open or admit the searcher.",
		defaultValue: () => [],
		defaultText: "none",
	},
	{
		path: "topics.root",
		spec: string(TOPIC),
		description: "The topic this project's entries are filed under; their topics start with it.",
	},
	{
		path: "types.use",
		spec: list(TYPE_NAME, 200),
		description: "The knowledge-base types this project records.",
		defaultValue: () => [],
		defaultText: "none",
	},
	{
		path: "types.map",
		spec: {
			kind: "map",
			entry: "type mapping",
			shape: "list",
			keyField: "concept",
			fields: [
				{ name: "type", spec: string(TYPE_NAME), required: true, description: "The knowledge-base type the concept is recorded as." },
				{ name: "topic", spec: string(TOPIC), required: false, description: "The topic its entries are filed under." },
				{ name: "tags", spec: list(TAG, 20), required: false, description: "Tags its entries carry." },
				{ name: "notes", spec: string(freeText("notes", 2000)), required: false, description: "How to fill the type's fields from the concept." },
			],
		},
		description: "How a concept of this project maps onto a knowledge-base type.",
	},
	{
		path: "branches.mode",
		spec: choice(BRANCH_MODES),
		description:
			"What happens to knowledge written on a feature branch. `mark`: it carries the branch until that is merged. `isolate`: as `mark`, and searches leave out what other unmerged branches wrote. `off`: branches are ignored.",
		defaultValue: () => "mark",
		defaultText: "mark",
	},
	{
		path: "branches.main",
		spec: string(BRANCH),
		description: "The repository's main line: content written on it is never marked.",
		defaultText: "detected from the repository",
	},
	{
		path: "branches.on_gone",
		spec: choice(ON_GONE),
		description:
			"What a branch sync does with a branch that no longer exists and whose recorded commit is not on the main line, as after a squash merge. `ask`: ask, and leave it when nobody can be asked. `merge`: treat it as merged. `retire`: treat it as abandoned and retire its entries.",
		defaultValue: () => "ask",
		defaultText: "ask",
	},
	{
		path: "routines",
		spec: {
			kind: "map",
			entry: "routine",
			shape: "mapping",
			keyField: "name",
			fields: [
				{ name: "description", spec: string(freeText("description", 500)), required: true, description: "What the routine is for." },
				{ name: "every", spec: string(DURATION), required: true, description: "How often it is due, e.g. 12h or 7d." },
				{
					name: "run",
					spec: string(RUN),
					required: true,
					description: "`branches-sync`, `ingest:<name>` (an ingestion's instructions), or instructions for an agent.",
				},
			],
		},
		description: "Recurring work, due again once `every` has passed since it last ran.",
	},
];

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function got(value: unknown): string {
	if (value === null || value === undefined) return "nothing";
	if (Array.isArray(value)) return "a list";
	if (isRecord(value)) return "a mapping";
	// YAML reads an unquoted `123` or `true` as a number or a boolean.
	return `${typeof value} ${JSON.stringify(value)} (quote it to make it text)`;
}

/** How help names the values a spec accepts. */
export function specText(spec: ValueSpec | MapSpec): string {
	switch (spec.kind) {
		case "string":
			return spec.syntax.what;
		case "enum":
			return spec.values.join(" | ");
		case "list":
			return `list of ${spec.syntax.what}s`;
		case "map":
			return `${spec.entry}s by ${spec.keyField}: { ${spec.fields.map(field => (field.required ? field.name : `${field.name}?`)).join(", ")} }`;
	}
}

/** Why `value` cannot be the value of a key with this spec, or null when it can. */
export function checkValue(spec: ValueSpec, value: unknown): string | null {
	switch (spec.kind) {
		case "string": {
			if (typeof value !== "string") return `expected a ${spec.syntax.what}, got ${got(value)}`;
			const problem = spec.syntax.check(value);
			return problem === null ? null : `expected ${problem}`;
		}
		case "enum":
			return typeof value === "string" && spec.values.includes(value) ? null : `expected one of ${spec.values.join(", ")}`;
		case "list": {
			if (!Array.isArray(value)) return `expected a list of ${spec.syntax.what}s, got ${got(value)}`;
			if (value.length > spec.max) return `expected at most ${spec.max} ${spec.syntax.what}s`;
			for (const item of value) {
				if (typeof item !== "string") return `expected a list of ${spec.syntax.what}s; one item is ${got(item)}`;
				const problem = spec.syntax.check(item);
				if (problem !== null) return `\`${item}\` is not a ${spec.syntax.what}: expected ${problem}`;
			}
			return null;
		}
	}
}

function fieldNames(spec: MapSpec): string {
	return spec.fields.map(field => `\`${field.name}\`${field.required ? "" : " (optional)"}`).join(", ");
}

/**
 * Why `value` cannot be one entry of a keyed map, or null when it can. The entry's own name is
 * checked by the caller; a `list` entry may carry it in the key field.
 */
export function checkEntry(spec: MapSpec, value: unknown): string | null {
	if (!isRecord(value)) return `expected a ${spec.entry} with the fields ${fieldNames(spec)}, got ${got(value)}`;
	for (const name of Object.keys(value)) {
		if (name === spec.keyField && spec.shape === "list") continue;
		if (!spec.fields.some(field => field.name === name)) return `a ${spec.entry} has no field \`${name}\`; its fields are ${fieldNames(spec)}`;
	}
	for (const field of spec.fields) {
		const fieldValue = value[field.name];
		if (fieldValue === undefined || fieldValue === null) {
			if (field.required) return `a ${spec.entry} needs \`${field.name}\`: ${field.description}`;
			continue;
		}
		const problem = checkValue(field.spec, fieldValue);
		if (problem !== null) return `${field.name}: ${problem}`;
	}
	return null;
}

/** The fields of a checked entry and nothing else: no name, no empty optional fields. */
export function entryFields(spec: MapSpec, value: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const field of spec.fields) {
		const fieldValue = value[field.name];
		if (fieldValue !== undefined && fieldValue !== null) fields[field.name] = fieldValue;
	}
	return fields;
}

/** The value command-line words stand for: every word (and comma-separated part) an item of a list, else one text. */
export function coerce(spec: ValueSpec, words: readonly string[]): unknown {
	if (spec.kind !== "list") return words.join(" ");
	return words
		.flatMap(word => word.split(","))
		.map(item => item.trim())
		.filter(item => item !== "");
}

/** What a key given to `get`, `set` or `unset` addresses. */
export type Address =
	| { kind: "value"; key: string; def: KeyDef; spec: ValueSpec }
	/** A whole keyed map: readable, but set and unset one entry at a time. */
	| { kind: "map"; key: string; def: KeyDef; spec: MapSpec }
	| { kind: "entry"; key: string; def: KeyDef; spec: MapSpec; name: string }
	| { kind: "field"; key: string; def: KeyDef; spec: MapSpec; name: string; field: FieldDef };

/** Every key as help writes it: keyed maps with their `<name>` placeholder. */
export function keyNames(): string[] {
	return KEYS.map(def => (def.spec.kind === "map" ? `${def.path}.<${def.spec.keyField}>` : def.path));
}

export function resolveKey(key: string): Address {
	for (const def of KEYS) {
		const spec = def.spec;
		if (spec.kind !== "map") {
			if (key === def.path) return { kind: "value", key, def, spec };
			continue;
		}
		if (key === def.path) return { kind: "map", key, def, spec };
		if (!key.startsWith(`${def.path}.`)) continue;
		const [name = "", fieldName, ...rest] = key.slice(def.path.length + 1).split(".");
		const problem = NAME.check(name);
		if (problem !== null) throw new ConfigError(`\`${key}\`: \`${name}\` cannot name a ${spec.entry}; use ${problem}.`);
		if (fieldName === undefined) return { kind: "entry", key, def, spec, name };
		const field = spec.fields.find(candidate => candidate.name === fieldName);
		if (field === undefined || rest.length > 0) {
			throw new ConfigError(
				`\`${key}\`: a ${spec.entry} has the fields ${fieldNames(spec)}. Address one as \`${def.path}.${name}.<field>\`, or the whole ${spec.entry} as \`${def.path}.${name}\`.`,
			);
		}
		return { kind: "field", key, def, spec, name, field };
	}
	throw new ConfigError(`Unknown configuration key \`${key}\`. The keys are: ${keyNames().join(", ")}.`);
}

/** The key table as indented help text. */
export function describeKeys(): string {
	const lines: string[] = [];
	for (const def of KEYS) {
		const spec = def.spec;
		lines.push(`${spec.kind === "map" ? `${def.path}.<${spec.keyField}>` : def.path}  (${specText(spec)})`);
		lines.push(`    ${def.description}`);
		if (spec.kind === "map") {
			for (const field of spec.fields) {
				lines.push(`    ${field.name}${field.required ? "" : " (optional)"}: ${specText(field.spec)}. ${field.description}`);
			}
		}
		const extras = [
			def.required ? "Required." : null,
			def.globalOnly ? "Set it in the global configuration only." : null,
			def.defaultText === undefined ? null : `Default: ${def.defaultText}.`,
			def.env === undefined ? null : `Environment: ${def.env}.`,
		].filter(extra => extra !== null);
		if (extras.length > 0) lines.push(`    ${extras.join(" ")}`);
	}
	return lines.join("\n");
}
