/** Activity: what was committed, looking back (`know activity`) and as it happens (`know watch`). */
import { durationMs } from "@know/config";
import type { PrincipalInfo } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import { Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { activityBlock, bold, count, dim, listing, stateText, when } from "../format.ts";
import { given, instanceNames, limitFlag, ownerFlags, ownerOf, PRINCIPAL_FORMS, type RequestOf, SELECTORS, sharedEntries } from "./shared.ts";

const KINDS = ["entry", "message", "task"] as const;
/** What `activity.list` returns when no limit is given. */
const PAGE = 50;

/** `--before` as an instant: a date or time, or how long ago. */
function instant(value: string): string {
	const ago = durationMs(value);
	if (ago !== null) return new Date(Date.now() - ago).toISOString();
	// A bare date is midnight UTC to `Date`; here it is the start of the local day, as a time without a zone is local.
	const at = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value);
	if (Number.isNaN(at.getTime())) {
		throw new UsageError(
			`--before takes a date or time, e.g. 2026-11-23 or 2026-11-23T14:30 (local unless it names a zone), or how long ago, e.g. 30m, 2h or 3d; got \`${value}\`.`,
		);
	}
	return at.toISOString();
}

async function activity(ctx: Context, input: Input): Promise<void> {
	const chosen = input.texts("kind");
	const before = input.text("before");
	const limit = input.number("limit") ?? PAGE;
	// Built before connecting, so that a time that cannot be read is refused first.
	const request: RequestOf<"activity.list"> = {
		op: "activity.list",
		kinds: given(KINDS.filter(kind => chosen.includes(kind))),
		by: input.text("by"),
		...ownerOf(input),
		scope: input.text("scope"),
		text: input.text("text"),
		before: before === undefined ? undefined : instant(before),
		limit,
	};
	const knowd = await ctx.knowd();
	const items = await knowd.request(request);
	const shared = await sharedEntries(
		ctx,
		knowd,
		items.flatMap(item => (item.kind === "message" ? [item.message] : [])),
	);
	const names = await instanceNames(
		knowd,
		items.map(item => (item.kind === "task" ? item.task.home : item.kind === "entry" ? item.entry.imported?.instance : null)),
	);
	ctx.show(items, () => {
		const oldest = items.at(-1);
		// A full page may have more behind it; a short one is the end.
		const older = oldest !== undefined && items.length >= limit ? ` Older: --before ${oldest.at}` : "";
		return [listing(items.map(item => activityBlock(item, shared, names)), "Nothing matches.", "\n"), dim(`${count(items.length, "item")}, newest first.${older}`)].join("\n\n");
	});
}

/** What a principal's sessions are doing, on one line; null when it is not connected. */
function presenceOf(principal: PrincipalInfo): string | null {
	return principal.online ? principal.sessions.map(session => stateText(session.state, false)).join("; ") : null;
}

async function watch(ctx: Context, input: Input): Promise<void> {
	const presence = !input.on("no-presence");
	const knowd = await ctx.knowd();
	// A presence push carries the principal as it is now; what changed shows only against what it was before.
	const known = new Map<string, string | null>();
	if (presence && !ctx.json) {
		for (const principal of await knowd.request({ op: "principal.list" })) known.set(principal.id, presenceOf(principal));
	}
	// A message that shares an entry is printed once the entry is known; everything after it waits, to keep the order.
	let printed = Promise.resolve();
	knowd.onPush(push => {
		// A person is pushed nothing else, and nothing here is acknowledged: watching is not reading.
		if (push.push !== "activity") return;
		if (push.kind !== "presence") {
			printed = printed.then(async () => {
				// A lost connection ends the watch through `knowd.ended`; here it only costs the entry's line.
				const shared = push.kind === "message" ? await sharedEntries(ctx, knowd, [push.message]).catch(() => new Map<string, string>()) : new Map<string, string>();
				ctx.print(ctx.json ? JSON.stringify(push) : activityBlock(push, shared));
			});
			return;
		}
		if (!presence) return;
		if (ctx.json) {
			ctx.print(JSON.stringify(push));
			return;
		}
		const { principal } = push;
		// Every `know` command and browser tab is a session of a person: their coming and going says nothing.
		if (principal.kind === "user") return;
		const now = presenceOf(principal);
		const was = known.get(principal.id) ?? null;
		known.set(principal.id, now);
		// A session's title or queue changed, not what anyone is doing.
		if (now === was) return;
		const change = now === null ? "disconnected" : was === null ? `connected: ${now}` : `is ${now}`;
		const line = `${dim(when(new Date().toISOString()))} ${bold(principal.handle)} ${change}`;
		printed = printed.then(() => ctx.print(line));
	});
	await knowd.request({ op: "watch" });
	ctx.note(`Watching knowd at ${knowd.url} as ${knowd.hello.principal.handle}. Ctrl-C stops.`);
	const interrupted = Promise.withResolvers<null>();
	process.once("SIGINT", () => interrupted.resolve(null));
	process.once("SIGTERM", () => interrupted.resolve(null));
	const lost = await Promise.race([knowd.ended, interrupted.promise]);
	if (lost !== null) throw new Unreachable(lost);
}

export const ACTIVITY: readonly Command[] = [
	{
		path: ["activity"],
		summary: "List what happened, newest first: new entries and revisions, channel messages, and tasks by their latest change.",
		details:
			"The same things `know watch` shows as they happen, each only as far as you may read it. A message that shares a knowledge entry has the entry under it: title, type and id, or that it is restricted. A full page ends with the --before value that continues it.",
		flags: [
			{ name: "kind", kind: "string", choices: KINDS, many: true, description: "Only this kind; all three when not given." },
			{
				name: "by",
				kind: "string",
				value: "principal",
				description: `Only what this principal did: revised the entry, posted the message, created or is assigned the task. Takes ${PRINCIPAL_FORMS}.`,
			},
			...ownerFlags("what was done", "by"),
			{ name: "scope", kind: "string", value: "selector", description: `Only entries, tasks and topic channels whose scope names this selector (so no direct channels): ${SELECTORS}.` },
			{ name: "text", kind: "string", value: "words", description: "Only what contains these words (web-search syntax)." },
			{ name: "before", kind: "string", value: "time", description: "Only what happened before this: a date or time (2026-11-23, 2026-11-23T14:30), or how long ago (30m, 2h, 3d)." },
			limitFlag(200, PAGE),
		],
		run: activity,
	},
	{
		path: ["watch"],
		summary: "Stream what happens until interrupted: new entries, channel messages (direct ones included), task changes, and who connects or changes what they are doing.",
		details:
			"With --json, one JSON object per line, as knowd pushes it. Watching marks nothing as read: `know channels show` does that, per channel.\n\nA message that shares a knowledge entry has the entry under it: title, type and id, or that it is restricted.\n\nA presence line is printed when a principal connects, disconnects, or one of its sessions starts working, waiting or idling.",
		flags: [{ name: "no-presence", kind: "boolean", description: "Leave out who connects, disconnects and changes what they are doing." }],
		run: watch,
	},
];
