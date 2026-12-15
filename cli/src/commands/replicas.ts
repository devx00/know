/**
 * Replication as a person sees it: standing subscriptions that pull a slice of one linked
 * instance into this one. `docs/replication.md` describes what travels and what does not.
 */
import type { Replica } from "@know/protocol";
import type { Command, FlagDef, Input } from "../args.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, listing, when } from "../format.ts";
import { choice, given, idByPrefix, INSTANCE_FORMS } from "./shared.ts";

const ON_REVOKE = ["keep", "retire", "hide"] as const;

/** One line, in every help of the group: what a subscription is, so nobody expects it to work both ways. */
const WHAT_IT_IS = "A subscription pulls one way from one linked instance; the copies it brings are read-only here, and changing one means writing to the instance it came from.";

const ID = { name: "id", description: "The subscription: its id, or the start of it (`know replicas` lists them)." } as const;

const SCOPE_FLAG: FlagDef = {
	name: "scope",
	kind: "string",
	value: "selector",
	many: true,
	description: "What to pull, read as the source reads it; give it several times. Left out: everything you may read there, which only a peer of tier `mine` may ask for.",
};

const TYPE_FLAG: FlagDef = {
	name: "type",
	kind: "string",
	value: "name",
	many: true,
	description: "Only entries of this type; give it several times. Left out: every type.",
};

const LOCAL_SCOPE_FLAG: FlagDef = {
	name: "local-scope",
	kind: "string",
	value: "selector",
	many: true,
	description: "What the copies are scoped as here; give it several times. Required for a peer of tier `peer`, whose selectors mean nothing here; left out for one of tier `mine`, whose copies keep the source's own scopes.",
};

const EVERY_FLAG: FlagDef = {
	name: "every",
	kind: "integer",
	value: "seconds",
	description: "Seconds between passes while the peer is connected, 60 to 86400; 900 when not given.",
};

const ON_REVOKE_FLAG: FlagDef = {
	name: "on-revoke",
	kind: "string",
	choices: ON_REVOKE,
	description: "What becomes of the copies when the access behind them ends: `keep` them as they are (the default), `retire` them, or `hide` them.",
};

const SETTINGS: readonly FlagDef[] = [SCOPE_FLAG, TYPE_FLAG, LOCAL_SCOPE_FLAG, EVERY_FLAG, ON_REVOKE_FLAG];

function shortId(id: string): string {
	return `${id.slice(0, 8)}…`;
}

/** `90s`, `15m`, `8h`: the interval in the largest unit that says it whole. */
function span(seconds: number): string {
	if (seconds % 3600 === 0) return `${seconds / 3600}h`;
	if (seconds % 60 === 0) return `${seconds / 60}m`;
	return `${seconds}s`;
}

function pulls(replica: Replica): string {
	const what = replica.scopes === null ? "everything you may read there" : replica.scopes.join(", ");
	return replica.types === null ? what : `${what} · only ${replica.types.join(", ")}`;
}

/** One subscription in full, as the listing prints it. */
export function replicaBlock(replica: Replica): string {
	const lines = [
		`${bold(shortId(replica.id))}  ${replica.peer.name} (${replica.peer.tier === "mine" ? "yours" : "someone else's"})  ${replica.state}`,
		`  pulls ${pulls(replica)}`,
		`  scoped here as ${replica.local_scope.length === 0 ? "the scopes they have there" : replica.local_scope.join(", ")}`,
		`  holds ${count(replica.entries, "entry", "entries")}${replica.snapshots === 0 ? "" : `, ${replica.snapshots} of them snapshots fetched for a reference`}`,
		`  at position ${replica.cursor}, ${replica.last_at === null ? "not run yet" : `last ran ${when(replica.last_at)}`}, every ${span(replica.every_seconds)}`,
	];
	// "every 15m" alone reads as if the next pass were due on time; when something else holds it
	// back, that is what a person checking on it needs to see. `?? null`: an older knowd sends no field.
	if ((replica.waiting ?? null) !== null) lines.push(`  next pass waits for ${replica.waiting}`);
	if (replica.on_revoke !== "keep") lines.push(`  on revocation: ${replica.on_revoke === "retire" ? "the copies are retired" : "the copies are hidden"}`);
	// Why it stopped matters more than that it stopped, and so does the fact that it kept its
	// place: a person reading this is deciding whether to grant it again or to let it go.
	// `?? null`, not `!== null`: an older knowd knows nothing of stopping and sends no field at
	// all, and `undefined` would otherwise be printed as the reason.
	if ((replica.stopped_reason ?? null) !== null) {
		lines.push(`  stopped ${replica.stopped_at === null ? "" : `${when(replica.stopped_at)} `}: ${replica.stopped_reason}`);
		lines.push(`  it kept its place, so \`know replicas resume ${shortId(replica.id)}\` carries on from position ${replica.cursor}`);
	}
	if (replica.last_error !== null) lines.push(`  last error: ${replica.last_error}`);
	if (replica.skipped.length > 0) {
		lines.push(`  skipped (${replica.skipped.length}, newest first):`);
		for (const item of replica.skipped) {
			lines.push(indent(`${item.title ?? shortId(item.entry)} ${dim(`${item.entry} · ${when(item.at)}`)}\n    ${item.reason}`, "    "));
		}
	}
	lines.push(`  ${dim(`${replica.id} · set up by ${replica.created_by.handle}, ${when(replica.created_at)}`)}`);
	return lines.join("\n");
}

function replicaId(ctx: Context, ref: string): Promise<string> {
	return idByPrefix(
		ref,
		{ kind: "subscription", lists: "`know replicas`", label: replica => `${replica.peer.name} · ${replica.state}` },
		async () => (await ctx.knowd()).request({ op: "replica.list" }),
	);
}

async function list(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const replicas = await knowd.request({ op: "replica.list" });
	ctx.show(replicas, () =>
		listing(replicas.map(replicaBlock), "Nothing is replicated here. `know replicas add <peer> --scope <selector> --local-scope <selector>` starts a subscription."),
	);
}

async function add(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const replica = await knowd.request({
		op: "replica.create",
		peer: input.arg("peer"),
		scopes: given(input.texts("scope")),
		types: given(input.texts("type")),
		local_scope: given(input.texts("local-scope")),
		every_seconds: input.number("every"),
		on_revoke: choice(ON_REVOKE, input.text("on-revoke")) ?? "keep",
	});
	ctx.show(replica, () => `Subscribed to ${replica.peer.name}. The first pass runs as soon as it is connected.\n${replicaBlock(replica)}`);
}

async function set(ctx: Context, input: Input): Promise<void> {
	const id = await replicaId(ctx, input.arg("id"));
	const knowd = await ctx.knowd();
	const replica = await knowd.request({
		op: "replica.set",
		id,
		scopes: given(input.texts("scope")),
		// `--all-types` is the only way to go back to every type: an empty `--type` list means "unchanged".
		types: input.on("all-types") ? null : given(input.texts("type")),
		local_scope: given(input.texts("local-scope")),
		every_seconds: input.number("every"),
		on_revoke: choice(ON_REVOKE, input.text("on-revoke")),
		run: input.on("run") ? true : undefined,
		stopped: input.on("stop") ? true : input.on("resume") ? false : undefined,
	});
	ctx.show(replica, () => replicaBlock(replica));
}

async function remove(ctx: Context, input: Input): Promise<void> {
	const id = await replicaId(ctx, input.arg("id"));
	await ctx.confirm("Stop this subscription? What it has copied stays here as it is, and nothing more arrives.");
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "replica.remove", id });
	ctx.show(result, () => "Stopped. What it copied stays here; `know entries` still finds those entries, and they are still read-only.");
}

async function replay(ctx: Context, input: Input): Promise<void> {
	const id = await replicaId(ctx, input.arg("id"));
	const knowd = await ctx.knowd();
	const replica = await knowd.request({ op: "replica.replay", id });
	ctx.show(replica, () => `Set back to the start; the next pass asks ${replica.peer.name} for the whole slice again.\n${replicaBlock(replica)}`);
}

export const REPLICAS: readonly Command[] = [
	{
		path: ["replicas"],
		summary: "List what this instance replicates: what each subscription pulls, from whom, how far it has got, and what it skipped.",
		details: WHAT_IT_IS,
		run: list,
	},
	{ path: ["replicas", "list"], summary: "The same listing as `know replicas`.", details: WHAT_IT_IS, run: list },
	{
		path: ["replicas", "add"],
		summary: "Subscribe to a slice of a linked instance: its entries are copied here and kept in step.",
		details: `${WHAT_IT_IS} Both instances need the \`replication\` capability, and this one needs the read grant that covers what it asks for.`,
		args: [{ name: "peer", description: `The instance to pull from: ${INSTANCE_FORMS}.` }],
		flags: SETTINGS,
		run: add,
	},
	{
		path: ["replicas", "set"],
		summary: "Change what a subscription pulls, how it is scoped here, or how often it runs.",
		details: `${WHAT_IT_IS} What is not given is left as it is; widening the scopes brings what was missed on the next pass.`,
		args: [ID],
		flags: [
			...SETTINGS,
			{ name: "all-types", kind: "boolean", description: "Pull every type again, undoing an earlier `--type`." },
			{ name: "run", kind: "boolean", description: "Run a pass now instead of waiting for the interval." },
			{ name: "stop", kind: "boolean", description: "Stop it: nothing more is pulled, what was copied is dealt with as `--on-revoke` says, and its place is kept." },
			{ name: "resume", kind: "boolean", description: "Start a stopped subscription again, from the place it kept." },
		],
		run: set,
	},
	{
		path: ["replicas", "stop"],
		summary: "Stop a subscription: nothing more is pulled, and what it copied is dealt with as its `--on-revoke` says.",
		details: "Its place is kept, so `know replicas resume` carries on rather than copying the slice again. `know replicas remove` forgets it altogether.",
		args: [ID],
		run: async (ctx, input) => {
			const knowd = await ctx.knowd();
			const replica = await knowd.request({ op: "replica.set", id: await replicaId(ctx, input.arg("id")), stopped: true });
			ctx.show(replica, () => replicaBlock(replica));
		},
	},
	{
		path: ["replicas", "resume"],
		summary: "Start a stopped subscription again, from the place it kept.",
		args: [ID],
		run: async (ctx, input) => {
			const knowd = await ctx.knowd();
			const replica = await knowd.request({ op: "replica.set", id: await replicaId(ctx, input.arg("id")), stopped: false });
			ctx.show(replica, () => replicaBlock(replica));
		},
	},
	{
		path: ["replicas", "replay"],
		summary: "Pull a subscription's whole slice again, from the beginning.",
		details:
			"Its place is set back to the start of what the source has and a pass is queued, so everything it pulls is asked for again, including what an earlier pass moved past. A subscription that pulls everything, with no `--scope` to change, has no other way of doing this.",
		args: [ID],
		run: replay,
	},
	{
		path: ["replicas", "remove"],
		summary: "Stop a subscription. What it has copied stays here as it is.",
		args: [ID],
		run: remove,
	},
];
