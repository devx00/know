/**
 * Machine-local state, never committed: when each routine last ran and with what result, and when
 * the knowledge base's branch marks were last reconciled with the repository.
 *
 * What a project's routines did is kept in the project (`<root>/.know/state.yaml`); what the
 * routines of the global configuration did is kept in `~/.know/state.yaml`. A branch sync acts on
 * the repository at hand, so its state is the project's wherever the routine is defined.
 */
import { join } from "node:path";
import { parseYaml, readText, toYaml, writeAtomic } from "./files.ts";
import { ConfigError, durationMs, isRecord, type RoutineAction, routineAction } from "./keys.ts";
import { type ConfigPaths, DIR, type Layer, type LoadedConfig, type Routine } from "./layers.ts";

export interface RoutineState {
	/** ISO time. */
	last_run: string;
	/** What the run did, in the words of whoever ran it. */
	result: string | null;
}

export interface State {
	routines: Record<string, RoutineState>;
	branches: { last_sync: string | null };
}

const RESULT_MAX = 2000;

/** The state file of the project, or of the machine. Null for `project` outside a project. */
export function stateFile(paths: ConfigPaths, where: "project" | "global"): string | null {
	if (where === "global") return join(paths.home, "state.yaml");
	return paths.root === null ? null : join(paths.root, DIR, "state.yaml");
}

function timeOf(value: unknown): string | null {
	// A YAML reader may hand an unquoted timestamp back as a date.
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
	return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

/**
 * State only says when things last ran, so a file that is missing or cannot be understood reads
 * as "never": the routines are due again, and the next update replaces the file.
 */
export function readState(path: string): State {
	const state: State = { routines: {}, branches: { last_sync: null } };
	const text = readText(path);
	if (text === null) return state;
	let doc: unknown;
	try {
		doc = parseYaml(text, path);
	} catch (err) {
		if (err instanceof ConfigError) return state;
		throw err;
	}
	if (!isRecord(doc)) return state;
	if (isRecord(doc.routines)) {
		for (const [name, held] of Object.entries(doc.routines)) {
			const lastRun = isRecord(held) ? timeOf(held.last_run) : null;
			if (isRecord(held) && lastRun !== null) {
				state.routines[name] = { last_run: lastRun, result: typeof held.result === "string" ? held.result : null };
			}
		}
	}
	if (isRecord(doc.branches)) state.branches.last_sync = timeOf(doc.branches.last_sync);
	return state;
}

/** Applies `change` to the state in `path` and replaces the file in one step. */
export function updateState(path: string, change: (state: State) => void): State {
	const state = readState(path);
	change(state);
	writeAtomic(path, `# Written by Know: when routines last ran on this machine. Do not commit.\n${toYaml(state, path)}`);
	return state;
}

/** Where branch syncs of the repository at hand are recorded: the project's state, or the machine's outside a project. */
function branchStateFile(paths: ConfigPaths): string {
	return stateFile(paths, "project") ?? join(paths.home, "state.yaml");
}

export function lastBranchSync(paths: ConfigPaths): string | null {
	return readState(branchStateFile(paths)).branches.last_sync;
}

/** Records that the branch marks were reconciled with the repository now. Routines that run `branches-sync` count from it. */
export function recordBranchSync(paths: ConfigPaths, now: Date = new Date()): void {
	updateState(branchStateFile(paths), state => {
		state.branches.last_sync = now.toISOString();
	});
}

export interface RoutineStatus extends Routine {
	name: string;
	/** The layer that defines it. */
	origin: Layer;
	action: RoutineAction;
	/** ISO time of the last run; null when it never ran here. */
	last_run: string | null;
	result: string | null;
	due: boolean;
	/** ISO time from which it is due; null when it never ran, which makes it due now. */
	next_due: string | null;
}

function routineStateFile(paths: ConfigPaths, origin: Layer, action: RoutineAction): string {
	return origin === "global" && action.kind !== "branches-sync" ? join(paths.home, "state.yaml") : branchStateFile(paths);
}

/** Every routine of the effective configuration, with when it last ran and whether it is due. */
export function listRoutines(loaded: LoadedConfig, now: Date = new Date()): RoutineStatus[] {
	const states = new Map<string, State>();
	const stateIn = (file: string): State => {
		const known = states.get(file);
		if (known !== undefined) return known;
		const state = readState(file);
		states.set(file, state);
		return state;
	};
	return Object.entries(loaded.config.routines).map(([name, routine]) => {
		const origin = loaded.entries.find(entry => entry.key === `routines.${name}`)?.origin ?? "default";
		const action = routineAction(routine.run);
		const state = stateIn(routineStateFile(loaded.paths, origin, action));
		const own = state.routines[name];
		let lastRun = own?.last_run ?? null;
		let result = own?.result ?? null;
		// A sync run directly, not through the routine, did the routine's work all the same.
		const synced = action.kind === "branches-sync" ? state.branches.last_sync : null;
		if (synced !== null && (lastRun === null || Date.parse(synced) > Date.parse(lastRun))) {
			lastRun = synced;
			result = null;
		}
		const dueAt = lastRun === null ? null : Date.parse(lastRun) + (durationMs(routine.every) ?? 0);
		return {
			name,
			...routine,
			origin,
			action,
			last_run: lastRun,
			result,
			due: dueAt === null || dueAt <= now.getTime(),
			next_due: dueAt === null ? null : new Date(dueAt).toISOString(),
		};
	});
}

/** Records that a routine ran now, with what it did. */
export function markRoutine(loaded: LoadedConfig, name: string, result: string | null, now: Date = new Date()): RoutineStatus {
	const routine = loaded.config.routines[name];
	if (routine === undefined) {
		const names = Object.keys(loaded.config.routines);
		throw new ConfigError(
			`There is no routine \`${name}\`. ${names.length === 0 ? "No routines are configured; define one under `routines.<name>`." : `The routines are: ${names.join(", ")}.`}`,
		);
	}
	const origin = loaded.entries.find(entry => entry.key === `routines.${name}`)?.origin ?? "default";
	updateState(routineStateFile(loaded.paths, origin, routineAction(routine.run)), state => {
		state.routines[name] = { last_run: now.toISOString(), result: result === null ? null : result.slice(0, RESULT_MAX) };
	});
	const status = listRoutines(loaded, now).find(candidate => candidate.name === name);
	if (status === undefined) throw new ConfigError(`The routine \`${name}\` disappeared from the configuration while it was being marked. Run the command again.`);
	return status;
}
