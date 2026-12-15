/** Showing a plan as the person will read it before agreeing, and carrying it out. */
import { ensureConfigFile, setValue } from "@know/config";
import { STARTER_TYPES } from "../starter.ts";
import type { Host, Knowd } from "./host.ts";
import { type Action, backupPath, commandLine } from "./plan.ts";
import { healthUrl, type State, serviceCommand } from "./state.ts";

/** A time for the name of this run's backup directory: local, as the other backups in `~/.know/backups` are named. */
export function stampOf(now: Date): string {
	const two = (value: number): string => String(value).padStart(2, "0");
	return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** The steps the wizard carries out itself; the rest is said to the person. */
export function doable(actions: readonly Action[]): Action[] {
	return actions.filter(action => action.kind !== "manual");
}

function title(action: Action, state: State): string {
	switch (action.kind) {
		case "config":
			return `set ${action.key} = ${action.value} in ${state.configFile}`;
		case "write":
			return `write ${action.path}`;
		case "secret":
			return `write ${action.path} (mode 600; the key is not shown)`;
		case "remove":
			return `delete ${action.path}`;
		case "run":
			return `run ${commandLine(action.argv)}${action.cwd === undefined ? "" : `  (in ${action.cwd})`}`;
		case "knowd":
			switch (action.request) {
				case "discovery-default":
					return `ask knowd to make ${action.listed ? "listed" : "hidden"} the default for your agents and people`;
				case "starter-types":
					return `ask knowd to define the types ${action.names.join(", ")}`;
				case "discovery":
				case "pairing":
					return `ask knowd that ${action.what}`;
			}
			break;
		case "manual":
			return action.what;
	}
}

/** The files a plan rewrites or deletes that are there now: each is copied before the first change. */
function backedUp(host: Host, state: State, actions: readonly Action[]): string[] {
	const paths = actions.flatMap(action => (action.kind === "config" ? [state.configFile] : action.kind === "write" || action.kind === "remove" ? [action.path] : []));
	return [...new Set(paths)].filter(path => host.mode(path) !== null);
}

/** The plan in the order it is carried out, every file and command named. */
export function describe(host: Host, state: State, actions: readonly Action[], stamp: string): string {
	const steps = doable(actions);
	const manual = actions.filter(action => action.kind === "manual");
	const lines: string[] = [];
	const kept = backedUp(host, state, steps);
	steps.forEach((action, index) => {
		const replaces = (action.kind === "write" || action.kind === "remove") && kept.includes(action.path);
		lines.push(`${String(index + 1).padStart(2)}. ${title(action, state)}${replaces && action.kind === "write" ? "  (replaces the one there)" : ""}`);
		if (action.kind === "write") {
			// A login service's file is shown by the command it runs, which its `what` names; any other file line by line.
			const command = serviceCommand(action.content);
			lines.push(`      ${action.what}`);
			if (command === null) lines.push(...action.content.trimEnd().split("\n").map(line => `      | ${line}`));
		} else if (action.kind === "run" || action.kind === "secret" || action.kind === "remove") {
			lines.push(`      ${action.what}`);
		}
		if (action.kind === "run" && action.stack === true) lines.push("      THIS RESTARTS THE COMPOSE STACK.");
	});
	if (kept.length > 0) lines.push("", "Copied first, as they are now:", ...kept.map(path => `    ${path} -> ${backupPath(state, stamp, path)}`));
	if (manual.length > 0) lines.push("", "Left to you:", ...manual.map(action => `  - ${title(action, state)}`));
	return lines.join("\n");
}

export interface Outcome {
	action: Action;
	/** Why it failed; null when it was done. */
	failure: string | null;
}

const RETRY_MS = 1000;
/** How long a knowd that was just started, or a file the endpoint is about to write, is waited for. */
const PATIENCE = 60;

async function eventually(host: Host, tries: number, ready: () => Promise<boolean>): Promise<boolean> {
	for (let attempt = 0; attempt < tries; attempt++) {
		if (await ready()) return true;
		await host.sleep(RETRY_MS);
	}
	return false;
}

/**
 * Carries out the steps in order and reports each as it goes. A step that fails does not stop
 * the ones after it: they are independent more often than not, and the report says what is left.
 */
export async function apply(host: Host, state: State, actions: readonly Action[], stamp: string, log: (text: string) => void): Promise<Outcome[]> {
	const steps = doable(actions);
	const kept = new Set(backedUp(host, state, steps));
	const backup = (path: string): void => {
		if (!kept.delete(path)) return;
		host.copy(path, backupPath(state, stamp, path));
	};
	const user = steps.flatMap(action => (action.kind === "config" && action.key === "user.name" ? [String(action.value)] : [])).at(-1) ?? state.config.user.name;
	let knowd: Knowd | null = null;
	const connected = async (): Promise<Knowd> => {
		if (knowd !== null) return knowd;
		if (user === null) throw new Error("there is no `user.name` to ask knowd as");
		const url = healthUrl(state.daemon.url);
		if (!(await eventually(host, PATIENCE, async () => (await host.unhealthy(url)) === null))) throw new Error(`knowd does not answer at ${state.daemon.url}`);
		knowd = await host.knowd(state.daemon.url, user);
		return knowd;
	};
	const carry = async (action: Action): Promise<void> => {
		switch (action.kind) {
			case "config": {
				const paths = { home: state.knowHome, root: null };
				backup(state.configFile);
				// A file made here starts with the comments that explain the layers and the keys, as `know config edit` makes it.
				ensureConfigFile(paths, "global");
				setValue(paths, "global", action.key, [String(action.value)]);
				return;
			}
			case "write":
				backup(action.path);
				host.write(action.path, action.content, action.mode);
				return;
			case "secret":
				host.write(action.path, `${action.secret.reveal()}\n`, 0o600);
				return;
			case "remove":
				backup(action.path);
				host.remove(action.path);
				return;
			case "run": {
				const { needs } = action;
				if (needs !== undefined && !(await eventually(host, PATIENCE, async () => host.mode(needs) !== null))) throw new Error(`${needs} is not there`);
				let ran = await host.run(action.argv, action.cwd);
				for (let retry = 0; ran.code !== 0 && retry < (action.retries ?? 0); retry++) {
					await host.sleep(RETRY_MS);
					ran = await host.run(action.argv, action.cwd);
				}
				if (ran.code !== 0) throw new Error(`exit code ${ran.code}${ran.stderr.trim() === "" ? "" : `: ${ran.stderr.trim().split("\n").slice(-3).join(" / ")}`}`);
				return;
			}
			case "knowd": {
				const client = await connected();
				switch (action.request) {
					case "discovery-default":
						await client.request({ op: "discovery.set", listed: action.listed });
						return;
					case "discovery":
						await client.request({ op: "discovery.configure", ...action.change });
						return;
					case "pairing":
						await client.request({ op: "pairing.configure", ...action.change });
						return;
					case "starter-types": {
						const there = new Set((await client.request({ op: "type.list" })).map(type => type.name));
						// A type of that name is somebody's own design: defining over it would give it a new version with another schema.
						for (const type of STARTER_TYPES) if (action.names.includes(type.name) && !there.has(type.name)) await client.request({ op: "type.define", ...type });
						return;
					}
				}
				return;
			}
			case "manual":
				return;
		}
	};
	const outcomes: Outcome[] = [];
	try {
		for (const [index, action] of steps.entries()) {
			const label = `${String(index + 1).padStart(2)}. ${title(action, state)}`;
			try {
				await carry(action);
				outcomes.push({ action, failure: null });
				log(`done    ${label}`);
			} catch (err) {
				const failure = err instanceof Error ? err.message : String(err);
				outcomes.push({ action, failure });
				log(`FAILED  ${label}\n        ${failure}`);
			}
		}
	} finally {
		// TypeScript does not follow the assignment inside `connected`.
		(knowd as Knowd | null)?.close();
	}
	return outcomes;
}
