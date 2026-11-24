/** How results read as text. `--json` bypasses all of it. */
import type {
	AccessRequest,
	ChannelSummary,
	EntryDetail,
	EntryHead,
	EntryResult,
	Message,
	PrincipalInfo,
	Task,
	TaskDetail,
} from "@know/protocol";

const styled = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;

export function bold(text: string): string {
	return styled ? `\x1b[1m${text}\x1b[22m` : text;
}

export function dim(text: string): string {
	return styled ? `\x1b[2m${text}\x1b[22m` : text;
}

/** Local time to the minute. */
export function when(iso: string): string {
	const at = new Date(iso);
	const two = (n: number): string => String(n).padStart(2, "0");
	return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

export function count(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

export function indent(text: string, by = "    "): string {
	return text
		.split("\n")
		.map(line => (line === "" ? line : `${by}${line}`))
		.join("\n");
}

/** Columns padded to their widest cell; the last is left ragged. */
export function table(rows: readonly (readonly string[])[]): string {
	const widths: number[] = [];
	for (const row of rows) {
		for (const [column, cell] of row.entries()) widths[column] = Math.max(widths[column] ?? 0, Bun.stringWidth(cell));
	}
	return rows
		.map(row =>
			row
				.map((cell, column) => (column === row.length - 1 ? cell : `${cell}${" ".repeat((widths[column] ?? 0) - Bun.stringWidth(cell))}`))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

/** Structured data as block YAML: easier on the eye than JSON for nested content. */
export function yaml(value: unknown): string {
	return Bun.YAML.stringify(value, null, 2).trimEnd();
}

/** The blocks of a listing, or `empty` when there are none. */
export function listing(blocks: readonly string[], empty: string, separator = "\n\n"): string {
	return blocks.length === 0 ? empty : blocks.join(separator);
}

function entryMarks(entry: EntryHead): string {
	const marks: string[] = [];
	if (entry.similarity !== undefined) marks.push(`similarity ${entry.similarity.toFixed(2)}`);
	marks.push(`confidence ${entry.confidence.toFixed(2)}`, count(entry.upvotes, "upvote"));
	if (entry.verified + entry.refuted > 0) marks.push(`${entry.verified} verified, ${entry.refuted} refuted`);
	if (entry.retired) marks.push("RETIRED");
	return marks.join(" · ");
}

/** A search result or list row: enough to decide whether to `know get` it. */
export function entryBlock(entry: EntryResult): string {
	const lines = [
		bold(entry.restricted ? `[restricted] ${entry.summary ?? "(no public summary)"}` : entry.title),
		`  ${entry.id}  ${entry.type} · ${entry.topic}${entry.tags.length > 0 ? ` · #${entry.tags.join(" #")}` : ""}`,
		`  ${entryMarks(entry)} · scope ${entry.scope.join(", ")} · revision ${entry.revision} by ${entry.revised_by.id}, ${when(entry.revised_at)}`,
	];
	if (entry.branch !== null) {
		lines.push(`  on branch ${entry.branch.branch} of ${entry.branch.project}, not merged: it may describe code the main line does not have`);
	}
	if (entry.related_scopes.length > 0) lines.push(`  related knowledge in: ${entry.related_scopes.join(", ")} (search there with --add-scope)`);
	if (entry.restricted) lines.push(`  to read it: know access request --entry ${entry.id} --reason "..."`);
	return lines.join("\n");
}

export function entryDetail(entry: EntryDetail): string {
	const parts = [entryBlock(entry)];
	if (entry.revision !== entry.latest_revision) parts.push(`This is revision ${entry.revision}; the current one is ${entry.latest_revision}.`);
	parts.push(
		`  type ${entry.type} v${entry.version} · created by ${entry.created_by.id}, ${when(entry.created_at)}${entry.summary === null ? "" : `\n  public summary: ${entry.summary}`}`,
	);
	parts.push(`Data:\n${indent(yaml(entry.data), "  ")}`);
	if (entry.links.length > 0) {
		parts.push(`References:\n${table(entry.links.map(link => [`  ${link.via}`, link.id, link.type]))}`);
	}
	parts.push(
		entry.assessments.length === 0
			? "Nobody has assessed this revision."
			: `Assessments of this revision:\n${entry.assessments
					.map(
						assessment =>
							`  ${assessment.verdict} (${assessment.confidence.toFixed(2)}) by ${assessment.by.id}, ${when(assessment.at)}\n${indent(assessment.evidence)}`,
					)
					.join("\n")}`,
	);
	return parts.join("\n\n");
}

/** Whether a channel name is a direct channel's: knowd reserves the prefix for them. */
export function isDirect(channel: string): boolean {
	return channel.startsWith("direct-");
}

export function messageLine(message: Message): string {
	const about = message.task !== null ? ` (task ${message.task})` : message.request !== null ? ` (access request ${message.request})` : "";
	const where = isDirect(message.channel) ? `directly, in ${message.channel}` : `in ${message.channel}`;
	return `${dim(`${when(message.created_at)} #${message.seq}`)} ${bold(message.created_by.id)} ${where}${about}\n${indent(message.body, "  ")}`;
}

export function channelBlock(channel: ChannelSummary): string {
	const activity = [count(channel.messages, "message"), channel.last_message_at === null ? "none yet" : `last ${when(channel.last_message_at)}`];
	if (channel.kind === "direct") {
		if (channel.unread > 0) activity.push(`${channel.unread} unread`);
		return `${bold(channel.participants.map(participant => participant.id).join(", "))}  direct · ${activity.join(" · ")}\n  ${dim(channel.name)}`;
	}
	const facts = [`scope ${channel.scope.join(", ")}`, count(channel.members, "member"), ...activity];
	if (channel.restricted) facts.push("restricted: not readable by you");
	return `${bold(channel.name)}  ${facts.join(" · ")}\n  ${channel.description}`;
}

export function principalBlock(principal: PrincipalInfo): string {
	const owner = principal.owner === null ? "" : ` · works for ${principal.owner}`;
	const lines = [`${bold(principal.id)}  ${principal.online ? "online" : `offline, last seen ${when(principal.last_seen)}`}${owner}`];
	for (const session of principal.sessions) {
		const facts = [session.title ?? "(untitled session)"];
		if (session.cwd !== null) facts.push(session.cwd);
		lines.push(`  ${facts.join(" · ")}`);
		if (session.workqueue !== null) lines.push(`    runs a work queue: ${session.workqueue}`);
	}
	if (!principal.online && principal.last_title !== null) lines.push(`  last worked on: ${principal.last_title}`);
	return lines.join("\n");
}

export function taskLine(task: Task): string {
	const who = task.assignee === null ? "unassigned" : `assigned to ${task.assignee.id}`;
	return `${bold(task.title)}\n  ${task.id}  ${task.status} · ${who} · scope ${task.scope.join(", ")} · by ${task.created_by.id} · updated ${when(task.updated_at)}`;
}

export function taskDetail(task: TaskDetail): string {
	const events = task.events.map(event => {
		const head = `  ${dim(when(event.at))} ${event.kind} by ${event.by.id}`;
		if (event.body === null) return head;
		return event.kind === "assigned" ? `${head}: ${event.body}` : `${head}\n${indent(event.body)}`;
	});
	return [taskLine(task), indent(task.description, "  "), `History:\n${events.join("\n")}`].join("\n\n");
}

export function requestBlock(request: AccessRequest): string {
	const wants =
		request.entry !== null
			? `to read entry ${request.entry.id} (${request.entry.type} · ${request.entry.topic}${request.entry.summary === null ? "" : `: ${request.entry.summary}`})`
			: `access to the scope ${request.scope}`;
	const answered =
		request.resolved_by !== null && request.resolved_at !== null ? ` by ${request.resolved_by.id}, ${when(request.resolved_at)}` : "";
	return [
		`${bold(request.requester.id)} asks ${wants}`,
		`  ${request.id}  ${request.status}${answered} · asked ${when(request.created_at)}`,
		indent(request.reason, "  "),
	].join("\n");
}
