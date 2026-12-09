/** Flags and small conversions that several command groups share. */
import { isRecord } from "@know/config";
import type { Message, Origin, RequestInput } from "@know/protocol";
import { type FlagDef, type Input, UsageError } from "../args.ts";
import { type Client, Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { sharedEntryLine } from "../format.ts";
import { checkout, mainBranch, projectName } from "../git.ts";

/** The request of one op, as a client writes it. */
export type RequestOf<O extends RequestInput["op"]> = Extract<RequestInput, { op: O }>;

export const SELECTORS = "`*` (everyone), `<project>/*`, `<project>/<name>` or `@<group>`";

/** How an argument or flag may name a principal; knowd resolves either form. */
export const PRINCIPAL_FORMS = "a handle, e.g. accounts/main or user/sam, or an id (a UUID; `know agents --ids` lists both)";

export function scopeFlag(description: string): FlagDef {
	return { name: "scope", kind: "string", value: "selector", many: true, description: `${description} A selector is ${SELECTORS}.` };
}

export function limitFlag(max: number, fallback: number): FlagDef {
	return { name: "limit", kind: "integer", value: "n", description: `How many to return, 1 to ${max}; ${fallback} when not given.` };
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
