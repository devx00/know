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

const HTTP_URL: Syntax = {
	what: "HTTP URL",
	check: value => {
		const expected = "an http:// or https:// URL, e.g. https://inference.example/v1";
		if (!URL.canParse(value)) return expected;
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:" ? null : expected;
	},
};

const ENV_NAME = pattern(
	"environment variable name",
	/^[A-Za-z_][A-Za-z0-9_]*$/,
	100,
	"the NAME of an environment variable, e.g. KNOW_INFERENCE_KEY (letters, digits and `_`); never the key itself",
);

const AGENT_HANDLE: Syntax = {
	what: "agent handle",
	check: value => {
		const [project = "", name, ...rest] = value.split("/");
		const fits = rest.length === 0 && PROJECT.check(project) === null && (name === undefined || SLUG.check(name) === null);
		return fits ? null : "an agent's handle: `<project>` for a project's main agent or `<project>/<name>` for another, e.g. know/curator";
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

/** What applies to suggestions at prompt time when no layer says otherwise. */
export const DEFAULT_SUGGEST = { enabled: true, min_similarity: 0.7, max: 3, repeat_after: 20 } as const;

export const INFERENCE_PROVIDERS = ["omp", "openai"] as const;
export type InferenceProvider = (typeof INFERENCE_PROVIDERS)[number];

/** What applies to inference when no layer says otherwise. */
export const DEFAULT_INFERENCE = { provider: "omp", command: "omp", key_env: "KNOW_INFERENCE_KEY" } as const;

/** What applies to curation when no layer says otherwise. */
export const DEFAULT_CURATION = { enabled: true, min_notes: 5, max_wait: "6h", agent: "know/curator" } as const;

export const NOTIFY_BACKENDS = ["auto", "terminal-notifier", "osascript", "busctl", "command", "none"] as const;
export type NotifyBackend = (typeof NOTIFY_BACKENDS)[number];

/** What applies to notifications and hand-offs on this machine when no layer says otherwise. */
export const DEFAULT_NOTIFY = { backend: "auto" } as const;
export const DEFAULT_HANDOFF = { command: "omp" } as const;

/** How a project takes a worker's finished branch into its main line; see `work.integration`. */
export const INTEGRATIONS = ["merge", "pr"] as const;
export type Integration = (typeof INTEGRATIONS)[number];

/** What `/workers` starts a worker or orchestrator session with when no layer says otherwise. */
export const DEFAULT_WORK = { command: DEFAULT_HANDOFF.command } as const;

/** A value one layer sets as a whole. */
export type ValueSpec =
	| { kind: "string"; syntax: Syntax }
	| { kind: "enum"; values: readonly string[] }
	| { kind: "list"; syntax: Syntax; max: number }
	/** `true` or `false`, as YAML reads them unquoted. */
	| { kind: "boolean" }
	/** A number from `min` to `max`, as YAML reads it unquoted; `integer`: whole numbers only. */
	| { kind: "number"; min: number; max: number; integer: boolean };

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
	/**
	 * Only the global file (or the environment) may set it: it is decided for the machine and its
	 * user, not by a project. Who the user is; and what a repository's committed configuration must
	 * not choose, such as the program `know curate` starts and where notes and a key are sent.
	 */
	globalOnly?: boolean;
}

const string = (syntax: Syntax): ValueSpec => ({ kind: "string", syntax });
const list = (syntax: Syntax, max: number): ValueSpec => ({ kind: "list", syntax, max });
const choice = (values: readonly string[]): ValueSpec => ({ kind: "enum", values });
const toggle: ValueSpec = { kind: "boolean" };
const number = (min: number, max: number, integer: boolean): ValueSpec => ({ kind: "number", min, max, integer });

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
		path: "suggest.enabled",
		spec: toggle,
		description:
			"Whether a prompt you send to an agent session is looked up by meaning in the knowledge base, and the entries closest to it are named to the agent with that prompt: titles and ids only.",
		defaultValue: () => DEFAULT_SUGGEST.enabled,
		defaultText: String(DEFAULT_SUGGEST.enabled),
	},
	{
		path: "suggest.min_similarity",
		spec: number(0, 1, false),
		description:
			"How close in meaning to the prompt an entry has to be to be suggested. Unrelated text scores around 0.45 and an ordinary search by meaning keeps what reaches 0.55; a suggestion nobody asked for has to clear more.",
		defaultValue: () => DEFAULT_SUGGEST.min_similarity,
		defaultText: String(DEFAULT_SUGGEST.min_similarity),
	},
	{
		path: "suggest.max",
		spec: number(1, 10, true),
		description: "The most entries named with one prompt.",
		defaultValue: () => DEFAULT_SUGGEST.max,
		defaultText: String(DEFAULT_SUGGEST.max),
	},
	{
		path: "suggest.repeat_after",
		spec: number(1, 1000, true),
		description:
			"After how many prompts an entry that was suggested may be suggested again. Until then it is repeated only when the conversation was compacted, the entry changed, or it matches clearly better than it did.",
		defaultValue: () => DEFAULT_SUGGEST.repeat_after,
		defaultText: String(DEFAULT_SUGGEST.repeat_after),
	},
	{
		path: "inference.provider",
		spec: choice(INFERENCE_PROVIDERS),
		description:
			"What does the thinking for background work such as curation (`know curate`). `omp`: a headless session of the omp harness on this machine, which brings its own model and the Know extension. `openai`: a service with an OpenAI-compatible chat-completions API and tool calling, at `inference.url`; Know runs the agent loop itself.",
		defaultValue: () => DEFAULT_INFERENCE.provider,
		defaultText: DEFAULT_INFERENCE.provider,
		env: "KNOW_INFERENCE_PROVIDER",
		globalOnly: true,
	},
	{
		path: "inference.command",
		spec: string(freeText("command", 500)),
		description: "Provider `omp`: the harness's program, a name found on PATH or a path to it.",
		defaultValue: () => DEFAULT_INFERENCE.command,
		defaultText: DEFAULT_INFERENCE.command,
		env: "KNOW_INFERENCE_COMMAND",
		globalOnly: true,
	},
	{
		path: "inference.url",
		spec: string(HTTP_URL),
		description: "Provider `openai`: the service's base URL, the one `/chat/completions` is appended to, e.g. https://inference.example/v1.",
		env: "KNOW_INFERENCE_URL",
		globalOnly: true,
	},
	{
		path: "inference.model",
		spec: string(freeText("model id", 200)),
		description: "The model to use. Required for `openai`; for `omp` it is passed as `--model`, and the harness's own choice applies when it is not set.",
		defaultText: "none for `openai`; the harness's own for `omp`",
		env: "KNOW_INFERENCE_MODEL",
		globalOnly: true,
	},
	{
		path: "inference.key_env",
		spec: string(ENV_NAME),
		description:
			"Provider `openai`: the NAME of the environment variable that holds the service's key. The key itself is never written to a configuration file.",
		defaultValue: () => DEFAULT_INFERENCE.key_env,
		defaultText: DEFAULT_INFERENCE.key_env,
		globalOnly: true,
	},
	{
		path: "inference.key_file",
		spec: string(freeText("path", 500)),
		description:
			"Provider `openai`: a file that holds the key and nothing else, readable by you alone (mode 0600), for a service whose key is issued once. `~/` is your home directory. Used when the variable `inference.key_env` names is not set.",
		env: "KNOW_INFERENCE_KEY_FILE",
		globalOnly: true,
	},
	{
		path: "curation.enabled",
		spec: toggle,
		description:
			"Whether `know curate --watch` starts curation passes by itself. When false it stays up and waits; `know curate` by hand runs a pass either way.",
		defaultValue: () => DEFAULT_CURATION.enabled,
		defaultText: String(DEFAULT_CURATION.enabled),
		env: "KNOW_CURATION_ENABLED",
		globalOnly: true,
	},
	{
		path: "curation.min_notes",
		spec: number(1, 200, true),
		description: "`know curate --watch` starts a pass once this many notes are pending.",
		defaultValue: () => DEFAULT_CURATION.min_notes,
		defaultText: String(DEFAULT_CURATION.min_notes),
		env: "KNOW_CURATION_MIN_NOTES",
		globalOnly: true,
	},
	{
		path: "curation.max_wait",
		spec: string(DURATION),
		description: "`know curate --watch` starts a pass once the oldest pending note has waited this long, however few there are.",
		defaultValue: () => DEFAULT_CURATION.max_wait,
		defaultText: DEFAULT_CURATION.max_wait,
		env: "KNOW_CURATION_MAX_WAIT",
		globalOnly: true,
	},
	{
		path: "curation.agent",
		spec: string(AGENT_HANDLE),
		description:
			"The agent curation acts as, `<project>/<name>`: what it records and resolves is this principal's, and it works for you (`user.name`).",
		defaultValue: () => DEFAULT_CURATION.agent,
		defaultText: DEFAULT_CURATION.agent,
		env: "KNOW_CURATION_AGENT",
		globalOnly: true,
	},
	{
		path: "notify.backend",
		spec: choice(NOTIFY_BACKENDS),
		description:
			"How `know notify` tells you that something arrived for you. `auto`: `notify.command` when it is set, else `terminal-notifier` when it is installed, else `osascript` (macOS's own `display notification`), else `busctl` (the desktop's own notifications on Linux, over D-Bus). `terminal-notifier`, `osascript`, `busctl` or `command`: that one, and a failure is reported instead of trying another. `none`: nothing is shown; the inbox (`know inbox`) still holds it.",
		defaultValue: () => DEFAULT_NOTIFY.backend,
		defaultText: DEFAULT_NOTIFY.backend,
		env: "KNOW_NOTIFY_BACKEND",
		globalOnly: true,
	},
	{
		path: "notify.command",
		spec: string(freeText("command", 1000)),
		description:
			"A command of your own that `know notify` runs for each notification, through `sh -c`. It gets KNOW_NOTIFY_TITLE, KNOW_NOTIFY_BODY, KNOW_NOTIFY_KIND, KNOW_NOTIFY_FROM and KNOW_NOTIFY_ID in its environment and the whole notification as JSON on standard input. A non-zero exit counts as not delivered.",
		env: "KNOW_NOTIFY_COMMAND",
		globalOnly: true,
	},
	{
		path: "handoff.command",
		spec: string(freeText("command", 1000)),
		description:
			"What `know handoff --watch` runs to start an agent session for a message you handed to a new session, through `sh -c`, with the brief appended as one argument: by default `omp \"<brief>\"`, in the directory the hand-off names. Name the harness by its path when a login service runs the watcher, and wrap it when the session needs a terminal of its own: `know setup notifications` offers a Tern tab, which is handed the directory and the project by name. It gets KNOW_HANDOFF_ID, KNOW_HANDOFF_CWD, KNOW_HANDOFF_PROJECT and KNOW_HANDOFF_BRIEF in its environment.",
		defaultValue: () => DEFAULT_HANDOFF.command,
		defaultText: DEFAULT_HANDOFF.command,
		env: "KNOW_HANDOFF_COMMAND",
		globalOnly: true,
	},
	{
		path: "work.command",
		spec: string(freeText("command", 1000)),
		description:
			"What `/workers` runs to start each worker and the orchestrator, through `sh -c`, with that session's brief appended as one argument: by default the same harness a hand-off uses. It gets KNOW_WORK_ROLE (worker or orchestrator), KNOW_WORK_INDEX, KNOW_WORK_PROJECT, KNOW_WORK_SCOPE, KNOW_WORK_MODEL, KNOW_WORK_CWD, KNOW_WORK_ORCHESTRATOR, KNOW_PROJECT and KNOW_AGENT in its environment, and is run in KNOW_WORK_CWD. Wrap it when a session needs a terminal of its own (e.g. `tern new tab -- omp`), and pass the model on as `--model \"$KNOW_WORK_MODEL\"`. Grant the session no more than you would grant yourself: it acts on task text written by other agents.",
		defaultValue: () => DEFAULT_WORK.command,
		defaultText: DEFAULT_WORK.command,
		env: "KNOW_WORK_COMMAND",
		globalOnly: true,
	},
	{
		path: "work.integration",
		spec: choice(INTEGRATIONS),
		description:
			"How a branch handed to the orchestrator of `/workers` reaches this project's main line. `merge`: it rebases or merges onto the main line, runs the checks again and fast-forwards it. `pr`: it pushes the branch and opens a pull request, and the task stays claimed until that is merged. Unset: `pr` when the repository has a GitHub remote and `gh` works, else `merge`.",
		defaultText: "pr with a GitHub remote and a working `gh`, else merge",
	},
	{
		path: "work.base",
		spec: string(BRANCH),
		description: "The branch workers of `/workers` branch from and the orchestrator integrates into. Unset: `branches.main`, else the repository's main line.",
		defaultText: "`branches.main`, else detected from the repository",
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
		case "boolean":
			return "true | false";
		case "number":
			return `${spec.integer ? "whole number" : "number"} from ${spec.min} to ${spec.max}`;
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
		case "boolean":
			return typeof value === "boolean" ? null : `expected true or false, got ${JSON.stringify(value)}`;
		case "number": {
			const fits = typeof value === "number" && value >= spec.min && value <= spec.max && (!spec.integer || Number.isInteger(value));
			return fits ? null : `expected a ${specText(spec)}, got ${JSON.stringify(value)}`;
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

/**
 * The value command-line words stand for: every word (and comma-separated part) an item of a list,
 * `true` or `false` and a number as themselves, else one text. What is no boolean or number where
 * one is expected stays text, for `checkValue` to refuse with what was expected.
 */
export function coerce(spec: ValueSpec, words: readonly string[]): unknown {
	if (spec.kind === "list") {
		return words
			.flatMap(word => word.split(","))
			.map(item => item.trim())
			.filter(item => item !== "");
	}
	const word = words.join(" ");
	if (spec.kind === "boolean") return word === "true" ? true : word === "false" ? false : word;
	if (spec.kind === "number") return word.trim() !== "" && Number.isFinite(Number(word)) ? Number(word) : word;
	return word;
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
