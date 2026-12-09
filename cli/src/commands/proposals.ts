/**
 * Proposals: writes between linked instances that wait for acceptance. An instance that was
 * granted writing here only as proposals changes nothing by recording: what it would record is
 * kept, and someone here accepts or rejects it. The same holds for what this instance's
 * principals propose elsewhere (`know put --instance`), seen from the other side.
 */
import type { EntryDetail, Proposal } from "@know/protocol";
import type { Command, Input } from "../args.ts";
import { type Client, Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, listing, when, yaml } from "../format.ts";
import { idByPrefix, limitFlag, type Listed, pickById } from "./shared.ts";

const ID = { name: "id", description: "The proposal's id, or the start of it (`know proposals`)." } as const;

function proposalBlock(proposal: Proposal): string {
	const { put } = proposal;
	const who = proposal.direction === "received" ? `from ${proposal.proposer.handle}` : `by ${proposal.proposer.handle}, to ${proposal.peer.name}`;
	const where = proposal.direction === "received" ? "" : `@${proposal.peer.name}`;
	const what =
		proposal.base_revision === null
			? `would create a ${put.type} entry${put.scope === null ? "" : ` in ${put.scope.join(", ")}`} (as ${proposal.entry}${where})`
			: `would revise ${proposal.entry}${where}, made against its revision ${proposal.base_revision}`;
	const answered = proposal.resolved_at === null ? "" : `${proposal.resolved_by === null ? "" : ` by ${proposal.resolved_by.handle}`}, ${when(proposal.resolved_at)}`;
	const state =
		proposal.status === "pending"
			? bold("pending")
			: proposal.status === "accepted"
				? `accepted${answered}${proposal.revision === null ? "" : `: it is revision ${proposal.revision}`}`
				: `${bold("rejected")}${answered}`;
	const lines = [
		`${bold("proposal")} ${proposal.id}  ${who} · ${state} · proposed ${when(proposal.created_at)}`,
		`  ${what}`,
		`  ${bold(put.title)}`,
		`  ${put.type} · ${put.topic}${put.tags.length > 0 ? ` · #${put.tags.join(" #")}` : ""}`,
	];
	if (put.change !== null) lines.push(`  change: ${put.change}`);
	if (proposal.reason !== null) lines.push(`  ${proposal.status === "rejected" ? "reason" : "the answer said"}: ${proposal.reason}`);
	return lines.join("\n");
}

/** A value on one line, cut where it gets long. */
function brief(value: unknown): string {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "nothing");
	const line = text.replace(/\s+/g, " ");
	return line.length > 400 ? `${line.slice(0, 399)}…` : line;
}

/** What a proposal would change in the entry as it is now: one pair of lines per field that differs. */
function changes(proposal: Proposal, current: EntryDetail): string[] {
	const { put } = proposal;
	const fields: [name: string, was: unknown, would: unknown][] = [
		["title", current.title, put.title],
		["topic", current.topic, put.topic],
		["tags", current.tags, put.tags],
		["summary", current.summary, put.summary],
		...[...new Set([...Object.keys(current.data), ...Object.keys(put.data)])].sort().map((key): [string, unknown, unknown] => [`data.${key}`, current.data[key], put.data[key]]),
	];
	return fields
		.filter(([, was, would]) => !Bun.deepEquals(was, would))
		.flatMap(([name, was, would]) => [`  - ${name}: ${was === undefined || was === null ? "(not set)" : brief(was)}`, `  + ${name}: ${would === undefined || would === null ? "(not set)" : brief(would)}`]);
}

async function list(ctx: Context, input: Input): Promise<void> {
	const direction = input.on("sent") ? "sent" : "received";
	const status = input.on("all") ? "all" : "pending";
	const knowd = await ctx.knowd();
	const proposals = await knowd.request({ op: "proposal.list", direction, status, entry: input.text("entry"), limit: input.number("limit") });
	ctx.show(proposals, () => {
		const empty =
			direction === "received"
				? status === "pending"
					? "No proposals wait for an answer here."
					: "No instance has proposed anything here."
				: status === "pending"
					? "Nothing this instance proposed elsewhere is waiting."
					: "This instance has proposed nothing elsewhere.";
		const hint =
			direction === "received"
				? "`know proposals show <id>` shows what one would change; `accept` and `reject --reason` answer it."
				: "These are answered on the instance they were made on; you are told by direct message.";
		return [listing(proposals.map(proposalBlock), empty, "\n"), ...(proposals.length > 0 ? [dim(`${count(proposals.length, "proposal")}, newest first. ${hint}`)] : [])].join("\n\n");
	});
}

/** What a reference names among the proposals: the words for one that names none or several. */
const WHICH: Listed<Proposal> = {
	kind: "proposal",
	lists: "`know proposals --all` and `know proposals --sent --all`",
	label: proposal => `${proposal.direction} · ${proposal.status} · ${proposal.put.title}`,
};

/** The latest proposals made here and those this instance made elsewhere. */
async function listed(knowd: Client): Promise<Proposal[]> {
	const directions = await Promise.all(
		(["received", "sent"] as const).map(direction => knowd.request({ op: "proposal.list", direction, status: "all", limit: 200 })),
	);
	return directions.flat();
}

/** The proposal a reference names, made here or made elsewhere by this instance: a whole id, or the start of one. */
async function find(ctx: Context, ref: string): Promise<Proposal> {
	const knowd = await ctx.knowd();
	return pickById(ref, await listed(knowd), WHICH);
}

async function show(ctx: Context, input: Input): Promise<void> {
	const proposal = await find(ctx, input.arg("id"));
	const knowd = await ctx.knowd();
	// What it would change shows against the entry as it is now, read where the entry is; a proposal is still worth showing without.
	let current: EntryDetail | null = null;
	let unread: string | null = null;
	if (proposal.base_revision !== null && proposal.status === "pending") {
		try {
			const entry = await knowd.request({ op: "entry.get", id: proposal.entry, instance: proposal.direction === "sent" ? proposal.peer.id : undefined });
			if (entry.restricted) unread = "you may not read it";
			else current = entry;
		} catch (err) {
			if (err instanceof Unreachable) throw err;
			unread = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
		}
	}
	ctx.show({ ...proposal, current }, () => {
		const parts = [proposalBlock(proposal), `It would record:\n${indent(yaml(proposal.put.data), "  ")}`];
		if (current !== null) {
			const moved = current.latest_revision !== proposal.base_revision;
			const differing = changes(proposal, current);
			parts.push(
				[
					`Against the entry as it is now (revision ${current.latest_revision}):`,
					...(differing.length === 0 ? ["  nothing differs: the entry already says this"] : differing),
					...(moved
						? [
								`The entry was revised since the proposal was made (it was made against revision ${proposal.base_revision}), so it can no longer be accepted: reject it with the reason, and its proposer can propose again from the current revision.`,
							]
						: []),
				].join("\n"),
			);
		} else if (unread !== null) {
			parts.push(`The entry it would revise could not be read for comparison: ${unread}`);
		}
		if (proposal.status === "pending" && proposal.direction === "received") {
			parts.push(dim(`know proposals accept ${proposal.id}    know proposals reject ${proposal.id} --reason "..."`));
		}
		return parts.join("\n\n");
	});
}

async function accept(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const proposal = await knowd.request({ op: "proposal.resolve", id: await idByPrefix(input.arg("id"), WHICH, () => listed(knowd)), accept: true, reason: input.text("reason") });
	ctx.show(
		proposal,
		() =>
			`Accepted: it is ${proposal.base_revision === null ? "a new entry" : `revision ${proposal.revision ?? "?"} of the entry`}, ${proposal.entry}, recorded as written by ${proposal.proposer.handle}, who was told.\n${proposalBlock(proposal)}`,
	);
}

async function reject(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const proposal = await knowd.request({ op: "proposal.resolve", id: await idByPrefix(input.arg("id"), WHICH, () => listed(knowd)), accept: false, reason: input.need("reason") });
	ctx.show(proposal, () => `Rejected: nothing was recorded. ${proposal.proposer.handle} was told, with the reason.\n${proposalBlock(proposal)}`);
}

export const PROPOSALS: readonly Command[] = [
	{
		path: ["proposals"],
		summary: "List the writes from linked instances that wait for someone here to accept them; with --sent, what this instance proposed elsewhere.",
		details:
			"A linked instance that was granted writing here as proposals (`know grants add <peer> --write <scope>`, without `--write-mode direct`) records nothing by writing: each write is kept as a proposal until someone here accepts it, which applies it as written by its proposer, or rejects it with a reason. The proposer is told either way.\n\nThe other way round, `know put --instance <peer>` on an instance that lets you write only as proposals makes one there; --sent lists those and how each was answered.",
		flags: [
			{ name: "sent", kind: "boolean", description: "What principals of this instance proposed on other instances, instead of what was proposed here." },
			{ name: "all", kind: "boolean", description: "Accepted and rejected ones too." },
			{ name: "entry", kind: "string", value: "id", description: "Only proposals for this entry." },
			limitFlag(200, 50),
		],
		run: list,
	},
	{
		path: ["proposals", "show"],
		summary: "Show one proposal whole: what it would record, and for a revision what that changes in the entry as it is now.",
		args: [ID],
		run: show,
	},
	{
		path: ["proposals", "accept"],
		summary: "Accept a proposal made here: it is applied as a new entry or revision, recorded as written by its proposer.",
		details: "Refused when the entry was revised since the proposal was made: reject it then, and the proposer can propose again from the current revision.",
		args: [ID],
		flags: [{ name: "reason", kind: "text", value: "text", description: "Something to tell the proposer with the acceptance." }],
		run: accept,
	},
	{
		path: ["proposals", "reject"],
		summary: "Reject a proposal made here: nothing is recorded, and its proposer is told why.",
		args: [ID],
		flags: [{ name: "reason", kind: "text", value: "text", required: true, description: "Why not; the proposer is shown it (at least 3 characters)." }],
		run: reject,
	},
];
