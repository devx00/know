/** Flags and small conversions that several command groups share. */
import { durationMs, isRecord } from "@know/config";
import { isUuid, type Message, type Origin, parseAddress, type RequestInput } from "@know/protocol";
import { type FlagDef, type Input, UsageError } from "../args.ts";
import { type Client, Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { sharedEntryLine } from "../format.ts";
import { checkout, mainBranch, projectName } from "../git.ts";

/** The request of one op, as a client writes it. */
export type RequestOf<O extends RequestInput["op"]> = Extract<RequestInput, { op: O }>;

export const SELECTORS = "`*` (everyone), `<project>` (its main agent), `<project>/*` (every agent of it), `<project>/<name>` or `@<group>`";

/** What a listing is called and the command that prints it, for the words of a reference that names none or several of it. */
export interface Listed<T> {
	/** The singular of what is listed: `request`, `grant`, `task`. */
	kind: string;
	/** The command that lists them, as it is written: `` `know contacts --all` ``. */
	lists: string;
	/** One line that tells one of them apart from the others, shown when a prefix names several. */
	label(item: T): string;
}

/**
 * The one of `among` that a reference names: a whole id, or the start of exactly one of them. The
 * start of an id is what the listings print and what a person types; an ambiguous one names the
 * candidates rather than guessing.
 */
export function pickById<T extends { id: string }>(ref: string, among: readonly T[], what: Listed<T>): T {
	const wanted = ref.toLowerCase();
	const exact = among.find(item => item.id === wanted);
	if (exact !== undefined) return exact;
	const started = among.filter(item => item.id.startsWith(wanted));
	const [first] = started;
	if (first === undefined) throw new UsageError(`No ${what.kind} has an id that starts with \`${ref}\`. ${what.lists} lists them.`);
	if (started.length === 1) return first;
	throw new UsageError(
		[`\`${ref}\` is the start of several ${what.kind} ids: give more of it, or the whole one.`, ...started.map(item => `  ${item.id}  ${what.label(item)}`)].join("\n"),
	);
}

/** The whole id a reference names among what `load` lists; knowd is asked only when it is not a whole id already. */
export async function idByPrefix<T extends { id: string }>(ref: string, what: Listed<T>, load: () => Promise<readonly T[]>): Promise<string> {
	if (isUuid(ref)) return ref;
	return pickById(ref, await load(), what).id;
}

/** How an argument or flag may name a principal; knowd resolves each form, and `know resolve` shows what one names. */
export const PRINCIPAL_FORMS =
	"an address (`@sam`: a person, or the main agent of a project of that name; `@accounts/review`: another agent here; `@sam:laptop`: a person at a linked instance; `@sam:laptop/accounts`: an agent of theirs there), a handle (`accounts`, `accounts/review`, `user/sam`; `accounts@laptop` for one of a linked instance) or an id (a UUID; `know agents --ids`)";

/** The linked instance a principal reference names, by the name it has here; null for one of this instance or an id. */
export function instanceOf(ref: string): string | null {
	const address = parseAddress(ref);
	if (address !== null) return address.kind === "person_at" || address.kind === "agent_at" ? address.instance : null;
	const at = ref.lastIndexOf("@");
	return at > 0 ? ref.slice(at + 1) : null;
}

/** `--for`, `--expires` and the like as seconds: `30m`, `8h`, `7d`, `2w`. Undefined when not given. */
export function seconds(value: string | undefined, flag: string): number | undefined {
	if (value === undefined) return undefined;
	const ms = durationMs(value);
	if (ms === null) throw new UsageError(`--${flag} takes a length of time, e.g. 30m, 8h, 7d or 2w; got \`${value}\`.`);
	return ms / 1000;
}

/** `on`/`off` (also `yes`/`no`, `true`/`false`) as a boolean; undefined when not given. */
export function onOff(value: string | undefined, what: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (/^(on|yes|true)$/i.test(value)) return true;
	if (/^(off|no|false)$/i.test(value)) return false;
	throw new UsageError(`${what} is \`on\` or \`off\`; got \`${value}\`.`);
}

export function scopeFlag(description: string): FlagDef {
	return { name: "scope", kind: "string", value: "selector", many: true, description: `${description} A selector is ${SELECTORS}.` };
}

export function limitFlag(max: number, fallback: number): FlagDef {
	return { name: "limit", kind: "integer", value: "n", description: `How many to return, 1 to ${max}; ${fallback} when not given.` };
}

/** How an argument or flag names a linked instance. */
export const INSTANCE_FORMS = "the name it has here, its id, or the start of its id (`know peers` lists them)";

/**
 * An entry as the command line names it: its id, with `@<instance>` appended when it is held by a
 * linked instance (as results print it), or with that instance given by `--instance` (`flag`).
 */
export function entryRef(value: string, flag: string | undefined): { id: string; instance: string | undefined } {
	const at = value.indexOf("@");
	if (at === -1) return { id: value, instance: flag };
	const instance = value.slice(at + 1);
	if (instance === "") throw new UsageError(`\`${value}\` names no instance after the \`@\`: write <id>@<instance>, or the id alone for an entry of this instance.`);
	if (flag !== undefined && flag !== instance) throw new UsageError(`\`${value}\` says the entry is on ${instance} and --instance says ${flag}: give one of them.`);
	return { id: value.slice(0, at), instance };
}

/** The name each of these linked instances has here, by id; asked of knowd only when there are any. */
export async function instanceNames(knowd: Client, ids: readonly (string | null | undefined)[]): Promise<Map<string, string>> {
	const wanted = new Set(ids.filter(id => id !== null && id !== undefined));
	if (wanted.size === 0) return new Map();
	const peers = await knowd.request({ op: "peer.list" });
	return new Map(peers.filter(peer => wanted.has(peer.id)).map(peer => [peer.id, peer.name]));
}

/**
 * Runs a request that names principals. A principal of a linked instance (`@sam:laptop`,
 * `accounts@laptop`) is known here only once that instance has shown it, so when knowd does not
 * know one, the instances named are asked for their directories and the request is made once more.
 */
export async function seeing<T>(knowd: Client, refs: readonly string[], run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		const instances = [...new Set(refs.map(instanceOf).filter(instance => instance !== null))];
		if (instances.length === 0 || !(err instanceof Error) || !/^unknown principal/.test(err.message)) throw err;
		const asked = await Promise.allSettled(instances.map(peer => knowd.request({ op: "peer.directory", peer })));
		const failed = asked.find((result): result is PromiseRejectedResult => result.status === "rejected");
		return await run().catch((again: unknown) => {
			if (!(again instanceof Error) || !/^unknown principal/.test(again.message)) throw again;
			const reason: unknown = failed?.reason;
			const why =
				failed === undefined
					? "it is not among the principals that instance lets you see"
					: `the instance could not be asked (${(reason instanceof Error ? reason.message : String(reason)).split(/[;\n]/)[0]})`;
			throw new Error(`${again.message.split(";")[0]}: ${why}. \`know peers agents ${instances[0]}\` lists those it does; \`know peers\` lists the linked instances.`);
		});
	}
}

/**
 * The line of each knowledge entry the messages share, by entry id, for `messageLine`: asked of
 * knowd once per distinct entry. Empty with `--json`, which prints the messages as they are.
 */
export async function sharedEntries(ctx: Context, knowd: Client, messages: readonly Message[]): Promise<Map<string, string>> {
	const ids = ctx.json ? [] : [...new Set(messages.map(message => message.entry).filter(id => id !== null))];
	const lines = await Promise.all(
		ids.map(async (id): Promise<[string, string]> => {
			try {
				return [id, sharedEntryLine(await knowd.request({ op: "entry.get", id }))];
			} catch (err) {
				if (err instanceof Unreachable) throw err;
				// The messages are still worth showing when one entry they point at cannot be had.
				return [id, `entry ${id} could not be read: ${err instanceof Error ? err.message : String(err)}`];
			}
		}),
	);
	return new Map(lines);
}

export const PROJECT_FLAG: FlagDef = {
	name: "project",
	kind: "string",
	value: "name",
	description: "The project whose branches are meant; by default `identity.project`, else the repository's name.",
};

/** `--owner` and `--project`: only the `things` that `did` names a person (or an agent of theirs), or an agent of a project. */
export function ownerFlags(things: string, did: string): FlagDef[] {
	return [
		{
			name: "owner",
			kind: "string",
			value: "person",
			description: `Only ${things} ${did} this person or an agent that works for them; a name, e.g. sam, a handle (user/sam) or an id (a UUID).`,
		},
		{ name: "project", kind: "string", value: "project", description: `Only ${things} ${did} an agent of this project.` },
	];
}

/** What `ownerFlags` were given, as requests take it. */
export function ownerOf(input: Input): { owner: string | undefined; project: string | undefined } {
	return { owner: input.text("owner"), project: input.text("project") };
}

/** The list, or undefined when it is empty: an optional request field is then left out. */
export function given<T>(values: readonly T[]): T[] | undefined {
	return values.length > 0 ? [...values] : undefined;
}

/** `value` as one of `allowed`; undefined when it is not given. The flag's `choices` already refused anything else. */
export function choice<T extends string>(allowed: readonly T[], value: string | undefined): T | undefined {
	return allowed.find(candidate => candidate === value);
}

export function asObject(value: unknown, what: string): Record<string, unknown> {
	if (!isRecord(value)) throw new UsageError(`${what} must be a JSON object, e.g. '{"field": "value"}'.`);
	return value;
}

export function project(ctx: Context, named: string | undefined): Promise<string> {
	return named === undefined ? projectName(ctx.config, ctx.loaded.paths.root, ctx.cwd) : Promise.resolve(named);
}

/**
 * Where content recorded from this directory was written, when that is a branch other than the
 * main line. Undefined on the main line, outside a repository, on a detached HEAD, and when
 * `branches.mode` is `off`.
 */
export async function originHere(ctx: Context): Promise<Origin | undefined> {
	if (ctx.config.branches.mode === "off") return undefined;
	const head = await checkout(ctx.cwd);
	if (head === null || head.branch === null) return undefined;
	const main = await mainBranch(ctx.cwd, ctx.config.branches.main);
	if (main === null) {
		ctx.note(
			`know: cannot tell this repository's main line, so this is recorded without a branch mark. Name it with \`know config set branches.main <branch>\`.`,
		);
		return undefined;
	}
	if (head.branch === main) return undefined;
	return { project: await project(ctx, undefined), branch: head.branch, commit: head.commit ?? undefined };
}
