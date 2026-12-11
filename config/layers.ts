/**
 * The configuration layers, lowest to highest: built-in defaults, the global file
 * (`~/.know/config.yaml`), the project file (`<root>/.know/config.yaml`, committed), the
 * project-local file (`<root>/.know/config.local.yaml`, personal) and the environment. A higher
 * layer's value replaces a lower one's; keyed maps (`routines`, `types.map`) merge by name.
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { errorText, isDirectory, parseYaml, readText, toYaml, writeAtomic } from "./files.ts";
import {
	type Address,
	BRANCH_MODES,
	type BranchMode,
	checkEntry,
	checkValue,
	coerce,
	ConfigError,
	DEFAULT_CURATION,
	DEFAULT_HANDOFF,
	DEFAULT_NOTIFY,
	NOTIFY_BACKENDS,
	type NotifyBackend,
	DEFAULT_DAEMON_URL,
	DEFAULT_INFERENCE,
	DEFAULT_SUGGEST,
	DEFAULT_WORK,
	INTEGRATIONS,
	type Integration,
	describeKeys,
	entryFields,
	isRecord,
	INFERENCE_PROVIDERS,
	type InferenceProvider,
	isStringList,
	type KeyDef,
	KEYS,
	type MapSpec,
	NAME,
	ON_GONE,
	type OnGone,
	resolveKey,
} from "./keys.ts";

export const LAYERS = ["default", "global", "project", "local", "env"] as const;
export type Layer = (typeof LAYERS)[number];
/** The layers that are files, and so can be written. */
export const FILE_LAYERS = ["global", "project", "local"] as const;
export type FileLayer = (typeof FILE_LAYERS)[number];

/** The directory that holds Know's files, in the home directory and in a project. */
export const DIR = ".know";

export type Env = Record<string, string | undefined>;

export interface ConfigPaths {
	/** The global directory: `~/.know`, or what `KNOW_HOME` names. */
	home: string;
	/** The project root: the nearest ancestor of the working directory with a `.know/` directory. Null outside a project. */
	root: string | null;
}

/** The global directory: `~/.know`, or what `KNOW_HOME` names. */
export function globalDir(env: Env = process.env): string {
	return resolve(env.KNOW_HOME || join(homedir(), DIR));
}

export function findPaths(cwd: string = process.cwd(), env: Env = process.env): ConfigPaths {
	const home = globalDir(env);
	let dir = resolve(cwd);
	for (;;) {
		const candidate = join(dir, DIR);
		// `~/.know` is the global directory: it does not make the home directory a project.
		if (candidate !== home && isDirectory(candidate)) return { home, root: dir };
		const parent = dirname(dir);
		if (parent === dir) return { home, root: null };
		dir = parent;
	}
}

/** The file of a layer; null for the project layers outside a project. */
export function configFile(paths: ConfigPaths, layer: FileLayer): string | null {
	if (layer === "global") return join(paths.home, "config.yaml");
	if (paths.root === null) return null;
	return join(paths.root, DIR, layer === "project" ? "config.yaml" : "config.local.yaml");
}

/** The file of a layer, or an error that says how to get one when there is no project here. */
export function requireConfigFile(paths: ConfigPaths, layer: FileLayer): string {
	const file = configFile(paths, layer);
	if (file === null) {
		throw new ConfigError(
			`There is no project here (no ${DIR}/ directory in the working directory or above it), so there is no ${layer} configuration. Create the project with \`know init\`, or use the global configuration.`,
		);
	}
	return file;
}

/** Something in a layer that was left out of the effective configuration, and why. */
export interface ConfigProblem {
	/** The file, or `environment`. */
	source: string;
	/** The key at fault; null when the whole source is. */
	key: string | null;
	message: string;
}

/** One effective value. `key` is a key of the table, or `<map key>.<name>` for one entry of a keyed map. */
export interface ConfigEntry {
	key: string;
	value: unknown;
	/** The layer the value came from. */
	origin: Layer;
}

export interface LayerFile {
	layer: FileLayer;
	path: string;
	exists: boolean;
}

export interface TypeMapping {
	concept: string;
	type: string;
	topic: string | null;
	tags: string[];
	notes: string | null;
}

export interface Routine {
	description: string;
	/** A duration such as `12h` or `7d`; see `durationMs`. */
	every: string;
	/** `branches-sync`, `ingest:<name>` or instructions for an agent; see `routineAction`. */
	run: string;
}

/** The effective configuration. Null means no layer sets the key and nothing is implied. */
export interface Config {
	daemon: { url: string };
	/** Who the machine's user is. Required: see `requireUser`. */
	user: { name: string | null };
	identity: { project: string | null; name: string | null };
	scope: { entries: string[] | null; tasks: string[] | null; channels: string[] | null; search: string[] };
	topics: { root: string | null };
	types: { use: string[]; map: TypeMapping[] };
	branches: { mode: BranchMode; main: string | null; on_gone: OnGone };
	/** Suggestions at prompt time: whether a client makes them, how close an entry has to be, how many it names, and after how many prompts it may name one again. */
	suggest: { enabled: boolean; min_similarity: number; max: number; repeat_after: number };
	/** What does the thinking for background work; see the `inference.*` keys. Null: not set, and nothing is implied. */
	inference: { provider: InferenceProvider; command: string; url: string | null; model: string | null; key_env: string; key_file: string | null };
	/** When `know curate --watch` starts a pass, and who curation acts as. `max_wait` is a duration: see `durationMs`. */
	curation: { enabled: boolean; min_notes: number; max_wait: string; agent: string };
	/** How `know notify` shows what arrived; see the `notify.*` keys. `command` null: none is set. */
	notify: { backend: NotifyBackend; command: string | null };
	/** What `know handoff --watch` starts a session with. */
	handoff: { command: string };
	/** What `/workers` starts sessions with, and how a project takes their work in; see the `work.*` keys. Null: not set, and the project decides. */
	work: { command: string; integration: Integration | null; base: string | null };
	routines: Record<string, Routine>;
}

export interface LoadedConfig {
	config: Config;
	/** Every value of `config` with the layer it came from, in the order of the key table. */
	entries: ConfigEntry[];
	paths: ConfigPaths;
	/** The file of each layer that has one here, lowest layer first. */
	files: LayerFile[];
	/** What was ignored. Loading never fails on a bad value: the rest of the configuration still applies. */
	problems: ConfigProblem[];
}

type Doc = Record<string, unknown>;
/** A layer's valid values by entry key. */
type Values = Map<string, unknown>;

/** The file's mapping; null when there is no file. */
function readDoc(path: string): Doc | null {
	const text = readText(path);
	if (text === null) return null;
	// Nothing but comments, as a fresh file is: no values, whatever a YAML reader makes of an empty document.
	if (!/^\s*[^#\s]/m.test(text)) return {};
	const doc = parseYaml(text, path);
	if (doc === null || doc === undefined) return {};
	if (!isRecord(doc)) {
		throw new ConfigError(`${path} must be a YAML mapping of configuration keys, e.g. \`daemon:\` with \`url:\` below it. Fix it in an editor.`);
	}
	return doc;
}

function readEntries(def: KeyDef, spec: MapSpec, value: unknown, values: Values, report: (key: string, message: string) => void): void {
	const named: [name: string, entry: unknown][] = [];
	if (spec.shape === "mapping") {
		if (!isRecord(value)) {
			report(def.path, `expected a mapping from ${spec.keyField} to ${spec.entry}`);
			return;
		}
		named.push(...Object.entries(value));
	} else {
		if (!Array.isArray(value)) {
			report(def.path, `expected a list of ${spec.entry}s, each with its \`${spec.keyField}\``);
			return;
		}
		for (const [index, item] of value.entries()) {
			const name: unknown = isRecord(item) ? item[spec.keyField] : undefined;
			if (typeof name === "string") named.push([name, item]);
			else report(`${def.path}[${index}]`, `expected a ${spec.entry} with its \`${spec.keyField}\``);
		}
	}
	for (const [name, entry] of named) {
		const key = `${def.path}.${name}`;
		const nameProblem = NAME.check(name);
		if (nameProblem !== null) {
			report(key, `\`${name}\` cannot name a ${spec.entry}: expected ${nameProblem}`);
			continue;
		}
		const problem = checkEntry(spec, entry);
		if (problem !== null) report(key, problem);
		else if (values.has(key)) report(key, `the ${spec.entry} \`${name}\` is given twice; the first one applies`);
		else if (isRecord(entry)) values.set(key, entryFields(spec, entry));
	}
}

/** The valid values of one parsed file; what is not valid is reported and left out. */
function flatten(doc: Doc, source: string, layer: FileLayer, problems: ConfigProblem[]): Values {
	const values: Values = new Map();
	const report = (key: string, message: string): void => {
		problems.push({ source, key, message });
	};
	const visit = (node: Doc, prefix: string): void => {
		for (const [name, value] of Object.entries(node)) {
			const path = prefix === "" ? name : `${prefix}.${name}`;
			// `key:` with nothing after it sets nothing.
			if (value === null || value === undefined) continue;
			const def = KEYS.find(candidate => candidate.path === path);
			if (def === undefined) {
				if (!KEYS.some(candidate => candidate.path.startsWith(`${path}.`))) report(path, "unknown key; `know config --help` lists the keys");
				else if (isRecord(value)) visit(value, path);
				else report(path, "expected a mapping of the keys below it");
			} else if (def.spec.kind === "map") {
				readEntries(def, def.spec, value, values, report);
			} else if (def.globalOnly && layer !== "global") {
				report(path, `belongs in the global configuration, not a project's; set it with \`know config set --global ${path} <value>\``);
			} else {
				const problem = checkValue(def.spec, value);
				if (problem === null) values.set(path, value);
				else report(path, problem);
			}
		}
	};
	visit(doc, "");
	return values;
}

/** The values of one layer file; null when there is no file. A file that cannot be read at all is a problem and sets nothing. */
function readLayerFile(path: string, layer: FileLayer, problems: ConfigProblem[]): Values | null {
	try {
		const doc = readDoc(path);
		return doc === null ? null : flatten(doc, path, layer, problems);
	} catch (err) {
		if (!(err instanceof ConfigError)) throw err;
		problems.push({ source: path, key: null, message: err.message });
		return new Map();
	}
}

function defaultValues(): Values {
	const values: Values = new Map();
	for (const def of KEYS) if (def.defaultValue !== undefined) values.set(def.path, def.defaultValue());
	return values;
}

function envValues(env: Env, problems: ConfigProblem[]): Values {
	const values: Values = new Map();
	for (const def of KEYS) {
		if (def.env === undefined || def.spec.kind === "map") continue;
		const raw = env[def.env];
		if (raw === undefined || raw === "") continue;
		const value = coerce(def.spec, [raw]);
		const problem = checkValue(def.spec, value);
		if (problem === null) values.set(def.path, value);
		else problems.push({ source: "environment", key: def.env, message: problem });
	}
	return values;
}

/** Table order, and by name within a keyed map. */
function sortEntries(entries: ConfigEntry[]): ConfigEntry[] {
	const rank = (key: string): number => KEYS.findIndex(def => key === def.path || key.startsWith(`${def.path}.`));
	return entries.sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
}

function pick<T extends string>(allowed: readonly T[], value: string | null, fallback: T): T {
	return allowed.find(candidate => candidate === value) ?? fallback;
}

function buildConfig(entries: readonly ConfigEntry[]): Config {
	const byKey = new Map(entries.map(entry => [entry.key, entry.value]));
	const text = (key: string): string | null => {
		const value = byKey.get(key);
		return typeof value === "string" ? value : null;
	};
	const list = (key: string): string[] | null => {
		const value = byKey.get(key);
		return isStringList(value) ? value : null;
	};
	const number = (key: string, fallback: number): number => {
		const value = byKey.get(key);
		return typeof value === "number" ? value : fallback;
	};
	const config: Config = {
		daemon: { url: text("daemon.url") ?? DEFAULT_DAEMON_URL },
		user: { name: text("user.name") },
		identity: { project: text("identity.project"), name: text("identity.name") },
		scope: {
			entries: list("scope.entries"),
			tasks: list("scope.tasks"),
			channels: list("scope.channels"),
			search: list("scope.search") ?? [],
		},
		topics: { root: text("topics.root") },
		types: { use: list("types.use") ?? [], map: [] },
		branches: {
			mode: pick(BRANCH_MODES, text("branches.mode"), "mark"),
			main: text("branches.main"),
			on_gone: pick(ON_GONE, text("branches.on_gone"), "ask"),
		},
		suggest: {
			enabled: byKey.get("suggest.enabled") !== false,
			min_similarity: number("suggest.min_similarity", DEFAULT_SUGGEST.min_similarity),
			max: number("suggest.max", DEFAULT_SUGGEST.max),
			repeat_after: number("suggest.repeat_after", DEFAULT_SUGGEST.repeat_after),
		},
		inference: {
			provider: pick(INFERENCE_PROVIDERS, text("inference.provider"), DEFAULT_INFERENCE.provider),
			command: text("inference.command") ?? DEFAULT_INFERENCE.command,
			url: text("inference.url"),
			model: text("inference.model"),
			key_env: text("inference.key_env") ?? DEFAULT_INFERENCE.key_env,
			key_file: text("inference.key_file"),
		},
		curation: {
			enabled: byKey.get("curation.enabled") !== false,
			min_notes: number("curation.min_notes", DEFAULT_CURATION.min_notes),
			max_wait: text("curation.max_wait") ?? DEFAULT_CURATION.max_wait,
			agent: text("curation.agent") ?? DEFAULT_CURATION.agent,
		},
		notify: { backend: pick(NOTIFY_BACKENDS, text("notify.backend"), DEFAULT_NOTIFY.backend), command: text("notify.command") },
		handoff: { command: text("handoff.command") ?? DEFAULT_HANDOFF.command },
		work: {
			command: text("work.command") ?? DEFAULT_WORK.command,
			integration: INTEGRATIONS.find(candidate => candidate === text("work.integration")) ?? null,
			base: text("work.base"),
		},
		routines: {},
	};
	for (const { key, value } of entries) {
		if (!isRecord(value)) continue;
		// Entries were checked against the key table when their layer was read.
		const field = (name: string): string | null => {
			const held = value[name];
			return typeof held === "string" ? held : null;
		};
		if (key.startsWith("types.map.")) {
			config.types.map.push({
				concept: key.slice("types.map.".length),
				type: field("type") ?? "",
				topic: field("topic"),
				tags: isStringList(value.tags) ? value.tags : [],
				notes: field("notes"),
			});
		} else if (key.startsWith("routines.")) {
			config.routines[key.slice("routines.".length)] = {
				description: field("description") ?? "",
				every: field("every") ?? "",
				run: field("run") ?? "",
			};
		}
	}
	return config;
}

/** The effective configuration for a working directory. Synchronous, and never fails on a bad value: see `problems`. */
export function loadConfig(options: { cwd?: string; env?: Env } = {}): LoadedConfig {
	const env = options.env ?? process.env;
	const paths = findPaths(options.cwd, env);
	const problems: ConfigProblem[] = [];
	const files: LayerFile[] = [];
	const effective = new Map<string, ConfigEntry>();
	const apply = (origin: Layer, values: Values): void => {
		for (const [key, value] of values) effective.set(key, { key, value, origin });
	};
	apply("default", defaultValues());
	for (const layer of FILE_LAYERS) {
		const path = configFile(paths, layer);
		if (path === null) continue;
		const values = readLayerFile(path, layer, problems);
		files.push({ layer, path, exists: values !== null });
		if (values !== null) apply(layer, values);
	}
	apply("env", envValues(env, problems));
	const entries = sortEntries([...effective.values()]);
	return { config: buildConfig(entries), entries, paths, files, problems };
}

/**
 * The name of the person this machine's user is (`user/<name>`). Nothing can stand in for it: what
 * the user writes must be told apart from what agents write, and the agents they start belong to them.
 */
export function requireUser(loaded: LoadedConfig): string {
	const name = loaded.config.user.name;
	if (name === null) {
		throw new ConfigError(
			"Know does not know who you are. Set your name once, for every project on this machine: `know config set --global user.name <name>` (lowercase letters, digits, `.`, `_` or `-`, e.g. sam). Others then see what you write as `user/<name>`.",
		);
	}
	return name;
}

/** What one layer file sets by itself, whatever the other layers say. */
export function readLayer(paths: ConfigPaths, layer: FileLayer): { path: string; entries: ConfigEntry[]; problems: ConfigProblem[] } {
	const path = requireConfigFile(paths, layer);
	const problems: ConfigProblem[] = [];
	const values = readLayerFile(path, layer, problems) ?? new Map<string, unknown>();
	return { path, entries: sortEntries([...values].map(([key, value]) => ({ key, value, origin: layer }))), problems };
}

/**
 * The value of one key among `entries` (a loaded configuration's, or one layer's), or null when
 * nothing sets it. A keyed map reads as a mapping by name, with a null origin when its entries
 * come from several layers.
 */
export function getValue(entries: readonly ConfigEntry[], key: string): { value: unknown; origin: Layer | null } | null {
	const address = resolveKey(key);
	switch (address.kind) {
		case "value":
		case "entry": {
			const entry = entries.find(candidate => candidate.key === key);
			return entry === undefined ? null : { value: entry.value, origin: entry.origin };
		}
		case "map": {
			const prefix = `${key}.`;
			const found = entries.filter(candidate => candidate.key.startsWith(prefix));
			const first = found[0];
			if (first === undefined) return null;
			return {
				value: Object.fromEntries(found.map(entry => [entry.key.slice(prefix.length), entry.value])),
				origin: found.every(entry => entry.origin === first.origin) ? first.origin : null,
			};
		}
		case "field": {
			const entry = entries.find(candidate => candidate.key === `${address.def.path}.${address.name}`);
			const value: unknown = entry !== undefined && isRecord(entry.value) ? entry.value[address.field.name] : undefined;
			return entry === undefined || value === undefined ? null : { value, origin: entry.origin };
		}
	}
}

/** The mapping at `segments`, made on the way when `create`; null when it is not there. */
function mappingAt(doc: Doc, segments: readonly string[], create: boolean, file: string): Doc | null {
	let node = doc;
	for (const [index, segment] of segments.entries()) {
		const next = node[segment];
		if (isRecord(next)) {
			node = next;
		} else if (next === undefined || next === null) {
			if (!create) return null;
			const made: Doc = {};
			node[segment] = made;
			node = made;
		} else {
			throw new ConfigError(
				`\`${segments.slice(0, index + 1).join(".")}\` in ${file} is not a mapping, so nothing can be read or set below it. Fix the file in an editor.`,
			);
		}
	}
	return node;
}

function split(path: string): [parents: string[], leaf: string] {
	const segments = path.split(".");
	return [segments.slice(0, -1), segments.at(-1) ?? path];
}

function getAt(doc: Doc, path: string, file: string): unknown {
	const [parents, leaf] = split(path);
	return mappingAt(doc, parents, false, file)?.[leaf];
}

function setAt(doc: Doc, path: string, value: unknown, file: string): void {
	const [parents, leaf] = split(path);
	const parent = mappingAt(doc, parents, true, file);
	if (parent !== null) parent[leaf] = value;
}

function deleteAt(doc: Doc, path: string, file: string): boolean {
	const [parents, leaf] = split(path);
	const parent = mappingAt(doc, parents, false, file);
	if (parent === null || parent[leaf] === undefined) return false;
	delete parent[leaf];
	// Otherwise the emptied parent stays behind as `daemon: {}`.
	if (parents.length > 0 && Object.keys(parent).length === 0) deleteAt(doc, parents.join("."), file);
	return true;
}

type EntryAddress = Extract<Address, { kind: "entry" | "field" }>;

/** The entries of a `list` map as the file has them. */
function listAt(doc: Doc, address: EntryAddress, file: string): unknown[] {
	const held = getAt(doc, address.def.path, file);
	if (held === undefined || held === null) return [];
	if (!Array.isArray(held)) {
		throw new ConfigError(`\`${address.def.path}\` in ${file} is not a list of ${address.spec.entry}s. Fix the file in an editor.`);
	}
	return held;
}

function isNamed(address: EntryAddress): (item: unknown) => boolean {
	return item => isRecord(item) && item[address.spec.keyField] === address.name;
}

function entryIn(doc: Doc, address: EntryAddress, file: string): Record<string, unknown> | null {
	const entry: unknown =
		address.spec.shape === "mapping"
			? getAt(doc, `${address.def.path}.${address.name}`, file)
			: listAt(doc, address, file).find(isNamed(address));
	return isRecord(entry) ? entry : null;
}

function putEntry(doc: Doc, address: EntryAddress, fields: Record<string, unknown>, file: string): void {
	if (address.spec.shape === "mapping") {
		setAt(doc, `${address.def.path}.${address.name}`, fields, file);
		return;
	}
	const items = [...listAt(doc, address, file)];
	const item = { [address.spec.keyField]: address.name, ...fields };
	const index = items.findIndex(isNamed(address));
	if (index === -1) items.push(item);
	else items[index] = item;
	setAt(doc, address.def.path, items, file);
}

function dropEntry(doc: Doc, address: EntryAddress, file: string): boolean {
	if (address.spec.shape === "mapping") return deleteAt(doc, `${address.def.path}.${address.name}`, file);
	const items = listAt(doc, address, file);
	const kept = items.filter(item => !isNamed(address)(item));
	if (kept.length === items.length) return false;
	if (kept.length === 0) deleteAt(doc, address.def.path, file);
	else setAt(doc, address.def.path, kept, file);
	return true;
}

/**
 * The comment block a file opens with. Rewriting a file keeps it; comments further down are lost,
 * because the parsed YAML has no place for them.
 */
function leadingComments(text: string): string {
	const lines = text.split(/\r?\n/);
	const end = lines.findIndex(line => !/^\s*(#.*)?$/.test(line));
	return (end === -1 ? lines : lines.slice(0, end)).join("\n").trim();
}

function writeDoc(path: string, doc: Doc): void {
	const head = leadingComments(readText(path) ?? "");
	const body = Object.keys(doc).length === 0 ? "" : toYaml(doc, path);
	writeAtomic(path, [head, body].filter(part => part !== "").join("\n\n").trimEnd().concat("\n"));
}

function wholeEntryHint(address: Extract<Address, { kind: "map" | "entry" | "field" }>, name: string): string {
	const example = address.spec.fields
		.filter(field => field.required)
		.map(field => `${field.name}: ...`)
		.join(", ");
	return `\`${address.def.path}.${name}\` '{${example}}'`;
}

/**
 * Sets one key in one layer's file and returns the value written. `words` are command-line words:
 * the items of a list, the words of a text, or for a whole entry of a keyed map
 * (`routines.<name>`) its fields as one YAML or JSON mapping.
 */
export function setValue(paths: ConfigPaths, layer: FileLayer, key: string, words: readonly string[]): { path: string; value: unknown } {
	const address = resolveKey(key);
	if (address.def.globalOnly && layer !== "global") {
		throw new ConfigError(`\`${key}\` is decided for this machine and its user, not by a project: set it with --global (\`know config set --global ${key} <value>\`).`);
	}
	const path = requireConfigFile(paths, layer);
	const doc = readDoc(path) ?? {};
	// A declaration, not an arrow: only then does the compiler know that code after a call is unreachable.
	function fail(problem: string): never {
		throw new ConfigError(`\`${key}\`: ${problem}.`);
	}
	let written: unknown;
	switch (address.kind) {
		case "value": {
			written = coerce(address.spec, words);
			if (address.spec.kind === "list" && words.length === 0) fail("give at least one value, or unset the key");
			const problem = checkValue(address.spec, written);
			if (problem !== null) fail(problem);
			setAt(doc, key, written, path);
			break;
		}
		case "map":
			throw new ConfigError(
				`\`${key}\` holds one ${address.spec.entry} per ${address.spec.keyField}. Set one of them: ${wholeEntryHint(address, `<${address.spec.keyField}>`)}, or one of its fields as \`${key}.<${address.spec.keyField}>.<field>\`.`,
			);
		case "entry": {
			let parsed: unknown;
			try {
				parsed = Bun.YAML.parse(words.join(" "));
			} catch (err) {
				fail(`the value is not a YAML or JSON mapping (${errorText(err)}); write it as ${wholeEntryHint(address, address.name)}`);
			}
			const problem = checkEntry(address.spec, parsed);
			if (problem !== null || !isRecord(parsed)) return fail(`${problem ?? "expected a mapping"}; write it as ${wholeEntryHint(address, address.name)}`);
			const fields = entryFields(address.spec, parsed);
			written = fields;
			putEntry(doc, address, fields, path);
			break;
		}
		case "field": {
			const entry = entryIn(doc, address, path);
			if (entry === null) {
				return fail(
					`${path} has no ${address.spec.entry} \`${address.name}\` to change. Set the whole ${address.spec.entry} first: ${wholeEntryHint(address, address.name)}`,
				);
			}
			written = coerce(address.field.spec, words);
			const next = { ...entry, [address.field.name]: written };
			const problem = checkEntry(address.spec, next);
			if (problem !== null) fail(problem);
			putEntry(doc, address, entryFields(address.spec, next), path);
			break;
		}
	}
	writeDoc(path, doc);
	return { path, value: written };
}

/** Removes one key from one layer's file. False when the file did not set it. */
export function unsetValue(paths: ConfigPaths, layer: FileLayer, key: string): { path: string; removed: boolean } {
	const address = resolveKey(key);
	const path = requireConfigFile(paths, layer);
	const doc = readDoc(path);
	if (doc === null) return { path, removed: false };
	let removed: boolean;
	switch (address.kind) {
		case "value":
		case "map":
			removed = deleteAt(doc, key, path);
			break;
		case "entry":
			removed = dropEntry(doc, address, path);
			break;
		case "field": {
			if (address.field.required) {
				throw new ConfigError(
					`\`${key}\`: a ${address.spec.entry} needs \`${address.field.name}\`. Set it to another value, or unset the whole ${address.spec.entry} \`${address.def.path}.${address.name}\`.`,
				);
			}
			const entry = entryIn(doc, address, path);
			removed = entry !== null && entry[address.field.name] !== undefined;
			if (entry !== null && removed) {
				const rest = { ...entry };
				delete rest[address.field.name];
				putEntry(doc, address, entryFields(address.spec, rest), path);
			}
			break;
		}
	}
	if (removed) writeDoc(path, doc);
	return { path, removed };
}

const FILE_INTRO: Record<FileLayer, readonly string[]> = {
	global: [
		"# Know configuration for every project of this user on this machine.",
		"# A project's .know/config.yaml overrides it, and that project's config.local.yaml overrides both.",
	],
	project: [
		"# Know configuration of this project, shared by everyone who works on it: commit this file.",
		"# Personal settings go in config.local.yaml beside it (not committed), settings for every",
		"# project in ~/.know/config.yaml. The local file overrides this one, which overrides the global one.",
	],
	local: [
		"# Personal Know configuration for this project: not committed.",
		"# It overrides the project's config.yaml, which overrides ~/.know/config.yaml.",
	],
};

/** What a fresh layer file says before anything is set: where the layers are and what the keys mean. */
function fileTemplate(layer: FileLayer): string {
	return [
		...FILE_INTRO[layer],
		"#",
		"# Change it with `know config set <key> <value>` or in an editor, where a key is nested YAML:",
		"# `daemon.url` is `url:` under `daemon:`. `know config list --show-origin` shows what applies.",
		"# `know config set` rewrites the file and keeps this comment block, but no comments below it.",
		"#",
		"# Keys:",
		...describeKeys()
			.split("\n")
			.map(line => `#   ${line}`),
		"",
	].join("\n");
}

/** The file of a layer, created with its explanatory comments when it is not there yet: something to open in an editor. */
export function ensureConfigFile(paths: ConfigPaths, layer: FileLayer): { path: string; created: boolean } {
	const path = requireConfigFile(paths, layer);
	const created = readText(path) === null;
	if (created) writeAtomic(path, fileTemplate(layer));
	return { path, created };
}
