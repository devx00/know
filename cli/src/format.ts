/** How results read as text. `--json` bypasses all of it. */
import { type Delivery, deliveryOf, readsMessages, sessionRoleText } from "@know/protocol";
import type {
	AccessRequest,
	Activity,
	ActivityPush,
	Block,
	ChannelSummary,
	ContactRequest,
	EntryDetail,
	EntryHead,
	EntryResult,
	EntryScore,
	Found,
	Message,
	Note,
	PeerInfo,
	Policy,
	PrincipalInfo,
	SearchStatus,
	SessionInfo,
	Task,
	TaskDetail,
	TaskLink,
	TopicCount,
	VocabularyHint,
} from "@know/protocol";
import { parties, partyLabel, type Principal } from "@know/protocol";
import type { PeopleInstanceRow, PeopleOverview, PeoplePerson } from "./commands/people.ts";

/**
 * Who a direct channel is with, one name per party: a person with a person key is one participant
 * however many instances of theirs take part. `me`, when given, leaves the reader out, their own
 * other instances included; everyone is named when that would leave nobody.
 */
export function partyNames(participants: readonly Principal[], me?: string): string[] {
	const all = parties(participants);
	const others = me === undefined ? all : all.filter(party => party.instances.every(principal => principal.id !== me));
	return (others.length > 0 ? others : all).map(party => partyLabel(party));
}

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

function indexed(n: number): string {
	return `${count(n, "entry", "entries")} ${n === 1 ? "is" : "are"} still being indexed and cannot be found by meaning yet`;
}

/** What a search by meaning could not see, or null when it saw everything it can. */
export function searchCaveat(status: SearchStatus): string | null {
	if (!status.available) return `Search by meaning is unavailable${status.problem === null ? "" : ` (${status.problem})`}: \`--exact\` searches for the words.`;
	return status.pending > 0 ? `${indexed(status.pending)}: \`--exact\` finds them by their words.` : null;
}

/** Whether search by meaning works and how much it covers, as `know status` shows it. */
export function searchStatusLine(status: SearchStatus): string {
	if (!status.available) {
		return `search by meaning: ${bold("UNAVAILABLE")}${status.problem === null ? "" : ` (${status.problem})`}; \`know search --exact\` searches for the words`;
	}
	const parts = [`${count(status.embedded, "entry", "entries")} indexed`];
	if (status.pending > 0) parts.push(indexed(status.pending));
	if (status.excluded > 0) parts.push(`${status.excluded} of types that are not indexed`);
	return `search by meaning: available · ${parts.join(" · ")}`;
}

/**
 * An entry's confidence with what stands behind it: until someone else assesses the revision the
 * number is only what its writer said, which a reader must not take for a checked one.
 */
export function confidenceText(score: EntryScore): string {
	const basis =
		score.verified + score.refuted === 0
			? "writer's own, unchecked"
			: `${score.verified} verified, ${score.refuted} refuted; writer stated ${score.stated.toFixed(2)}`;
	return `confidence ${score.confidence.toFixed(2)} (${basis})`;
}

function entryMarks(entry: EntryHead): string {
	const marks: string[] = [];
	if (entry.similarity !== undefined) marks.push(`similarity ${entry.similarity.toFixed(2)}`);
	marks.push(confidenceText(entry), count(entry.upvotes, "upvote"));
	if (entry.retired) marks.push("RETIRED");
	return marks.join(" · ");
}

// Restated from @know/protocol (`NOTE_TYPE`), which the CLI takes only types from.
const NOTE_TYPE = "note";

/**
 * A handle the source of a copy gave one of its principals, written the way this instance writes
 * a principal of a linked one: `user/sam@acme`, so that nobody takes it for `user/sam` here. One
 * that ends in `@<instance>` already is the source's handle for a principal of a third instance,
 * named by the source's name for it, and is shown as the source gave it.
 */
export function sourceHandle(handle: string, from: string): string {
	return handle.includes("@") ? handle : `${handle}@${from}`;
}

/**
 * Who wrote the original of a copy and who made the revision that was copied, at the source; null
 * when neither is known. The copy's own author and reviser are whoever here imported it, so these
 * are the only names of the people behind its content.
 */
export function sourceWriters(imported: NonNullable<EntryHead["imported"]>, from: string): string | null {
	// `?? null`: a knowd from before these were sent leaves them out, and a copy from before they were recorded has neither.
	const author = imported.author ?? null;
	const reviser = imported.reviser ?? null;
	const parts: string[] = [];
	if (author !== null) parts.push(`written by ${sourceHandle(author, from)}`);
	if (reviser !== null) parts.push(`revision ${imported.revision} by ${sourceHandle(reviser, from)}`);
	return parts.length === 0 ? null : parts.join(", ");
}

/** The name each linked instance has here, by its id: what `home` and `imported` of an entry and `home` of a task are printed with. */
export type Instances = ReadonlyMap<string, string>;
const NO_INSTANCES: Instances = new Map();

/**
 * Who turned a note into this revision, beside whose knowledge it is: a curated entry is the note
 * writer's, and the curator is named so that the attribution can be followed back to the note.
 * Empty for a revision nobody curated, and for one an older knowd answered with.
 */
export function curatedMark(revision: { curated_by?: Principal; note?: string }): string {
	if (revision.curated_by === undefined || revision.note === undefined) return "";
	return ` · curated by ${revision.curated_by.handle} from note ${revision.note}`;
}

/**
 * A search result or list row: enough to decide whether to `know get` it. An entry held by a
 * linked instance is marked with it, and its id is printed as `<id>@<instance>`, which is how the
 * commands that read it take it.
 */
export function entryBlock(entry: EntryResult, instances: Instances = NO_INSTANCES): string {
	// An instance whose name is not at hand is still named exactly, by its id.
	const home = entry.home === null ? null : (instances.get(entry.home) ?? entry.home);
	// A note is nobody's checked knowledge yet, and must not be read as such among entries.
	const title = entry.restricted ? `[restricted] ${entry.summary ?? "(no public summary)"}` : entry.type === NOTE_TYPE ? `[note, unreviewed] ${entry.title}` : entry.title;
	const lines = [
		bold(home === null ? title : `[on ${home}] ${title}`),
		`  ${entry.id}${home === null ? "" : `@${home}`}  ${entry.type} · ${entry.topic}${entry.tags.length > 0 ? ` · #${entry.tags.join(" #")}` : ""}`,
		`  ${entryMarks(entry)} · scope ${entry.scope.join(", ")}${home === null ? "" : " there"} · revision ${entry.revision} by ${entry.revised_by.handle}, ${when(entry.revised_at)}${curatedMark(entry)}`,
	];
	if (entry.branch !== null) {
		lines.push(`  on branch ${entry.branch.branch} of ${entry.branch.project}, not merged: it may describe code the main line does not have`);
	}
	if (entry.imported !== null) {
		const from = instances.get(entry.imported.instance) ?? entry.imported.instance;
		lines.push(`  a local copy of ${entry.id}@${from}, last copied at its revision ${entry.imported.revision} on ${when(entry.imported.at)} (\`know import ${entry.id} --from ${from}\` copies it again)`);
		const writers = sourceWriters(entry.imported, from);
		if (writers !== null) lines.push(`  at the source: ${writers}`);
		// A copy a subscription kept in step until that subscription stopped: nothing is coming to
		// refresh it, and a reader of the entry has no other way of knowing.
		// `?? null` rather than `!== null`: against a knowd older than this field it is undefined.
		if ((entry.imported.stopped ?? null) !== null) {
			lines.push(`  the subscription that kept it in step has stopped: ${entry.imported.stopped}; nothing is coming to refresh this copy (\`know replicas\` shows the subscription)`);
		}
	}
	if (entry.related_scopes.length > 0) lines.push(`  related knowledge in: ${entry.related_scopes.join(", ")} (search there with --add-scope)`);
	if (entry.restricted) lines.push(home === null ? `  to read it: know access request --entry ${entry.id} --reason "..."` : `  ${home} does not let you read it: its owner decides what this instance may read there`);
	return lines.join("\n");
}

export function entryDetail(entry: EntryDetail, instances: Instances = NO_INSTANCES): string {
	const parts = [entryBlock(entry, instances)];
	if (entry.revision !== entry.latest_revision) parts.push(`This is revision ${entry.revision}; the current one is ${entry.latest_revision}.`);
	parts.push(
		`  type ${entry.type} v${entry.version} · created by ${entry.created_by.handle}, ${when(entry.created_at)}${entry.summary === null ? "" : `\n  public summary: ${entry.summary}`}`,
	);
	parts.push(`Data:\n${indent(yaml(entry.data), "  ")}`);
	if (entry.links.length > 0) {
		parts.push(`References:\n${table(entry.links.map(link => [`  ${link.via}`, link.id, link.type]))}`);
	}
	parts.push(
		entry.assessments.length === 0
			? "Nobody but its writer has assessed this revision: its confidence is only what they stated. `know assess` records that you checked it."
			: `Assessments of this revision:\n${entry.assessments
					.map(
						assessment =>
							`  ${assessment.verdict} (${assessment.confidence.toFixed(2)}) by ${assessment.by.handle}, ${when(assessment.at)}\n${indent(assessment.evidence)}`,
					)
					.join("\n")}`,
	);
	return parts.join("\n\n");
}

/** A knowledge entry a message shares, as the reader may see it: the line under the message. */
export function sharedEntryLine(entry: EntryResult): string {
	const title = entry.restricted ? `[restricted] ${entry.summary ?? "(no public summary)"}` : entry.title;
	const marks = `${entry.type}${entry.retired ? " · RETIRED" : ""} · ${entry.id}`;
	const how = entry.restricted ? ` · to read it: know access request --entry ${entry.id} --reason "..."` : "";
	return `${dim("entry")} ${bold(title)} ${dim(`${marks}${how}`)}`;
}

/** What stands in place of a removed message's text, wherever one is shown. */
export function removedLine(message: Message): string {
	return `(removed by ${message.removed?.by.handle ?? "a person"})`;
}

/**
 * Said beside a message whose copy on the other instance was removed. This instance keeps its
 * own: a removal never crosses, and what the reader is told is that the other side no longer
 * holds the text.
 */
export function elsewhereLine(message: Message): string | null {
	return message.removed_elsewhere == null ? null : `(removed on their instance by ${message.removed_elsewhere.by.handle})`;
}

/** `shared` holds the line of each entry the messages share, by id (see `sharedEntries`). */
export function messageLine(message: Message, shared: ReadonlyMap<string, string>): string {
	const about = message.task !== null ? ` (task ${message.task})` : message.request !== null ? ` (access request ${message.request})` : "";
	// knowd reserves the `direct-` prefix for the names of direct channels.
	const where = message.channel.startsWith("direct-") ? `directly, in ${message.channel}` : `in ${message.channel}`;
	const lines = [`${dim(`${when(message.created_at)} #${message.seq}`)} ${bold(message.created_by.handle)} ${where}${about}`];
	if (message.removed != null) lines.push(indent(dim(removedLine(message)), "  "));
	else if (message.body !== "") lines.push(indent(message.body, "  "));
	const elsewhere = elsewhereLine(message);
	if (elsewhere !== null) lines.push(indent(dim(elsewhere), "  "));
	if (message.entry !== null) lines.push(`  ${shared.get(message.entry) ?? `${dim("entry")} ${message.entry}`}`);
	return lines.join("\n");
}

/**
 * Where an entry was shared, under `know get`: the messages the reader may read, newest first, and
 * how many more there are. `limit` is how many messages were asked for.
 */
export function sharedBlock(shared: { total: number; messages: readonly Message[] }, limit: number): string {
	const lines = [`Shared in channels (${count(shared.total, "message")}):`];
	for (const message of shared.messages) {
		const where = message.channel.startsWith("direct-") ? `directly, in ${message.channel}` : `in ${message.channel}`;
		lines.push(`  ${dim(`${when(message.created_at)} #${message.seq}`)} ${bold(message.created_by.handle)} ${where}`);
		if (message.removed != null) lines.push(indent(dim(removedLine(message))));
		else if (message.body !== "") lines.push(indent(message.body));
	}
	const rest = shared.total - shared.messages.length;
	if (rest > 0) {
		const why = shared.messages.length >= limit ? "older, or in channels you cannot read" : "in channels you cannot read";
		lines.push(`  ${dim(shared.messages.length === 0 ? `all ${why}` : `${rest} more ${why}`)}`);
	}
	return lines.join("\n");
}

/** The text on one line, cut to `max` characters. */
export function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** How a direct conversation is marked in a list, by what it delivers to the reader. */
const ALONG: Record<Delivery, string | null> = {
	party: null,
	observing: "observing",
	stopped: "stopped, nothing delivered to you",
	reading: "your agents', read only",
};

/** A channel in a list: what it is, what is unread in it, and its latest message. */
export function channelBlock(channel: ChannelSummary): string {
	const direct = channel.kind === "direct";
	const facts = direct ? ["direct"] : [`scope ${channel.scope.join(", ")}`, count(channel.members, "member")];
	if (direct) {
		// What is delivered, as the daemon works it out: a conversation stopped by a party to it is
		// marked as stopped rather than passing for one that is simply theirs.
		const along = ALONG[deliveryOf(channel)];
		if (along !== null) facts.push(along);
	}
	facts.push(count(channel.messages, "message"));
	if (channel.unread > 0) facts.push(bold(`${channel.unread} unread`));
	if (channel.restricted) facts.push("restricted: not readable by you");
	const lines = [
		`${bold(direct ? partyNames(channel.participants).join(", ") : channel.name)}  ${facts.join(" · ")}`,
		`  ${direct ? dim(channel.name) : channel.description}`,
	];
	const last = channel.last_message;
	if (last !== null) {
		const preview = last.removed != null ? removedLine(last) : last.body === "" && last.entry !== null ? "(shared an entry)" : oneLine(last.body, 100);
		lines.push(`  ${dim(`${when(last.created_at)} ${last.created_by.handle}:`)} ${preview}`);
	}
	return lines.join("\n");
}

/** How long ago `iso` was, in the two largest units that say something: `45s`, `12m`, `3h 5m`, `2d 4h`. */
export function elapsed(iso: string): string {
	const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
	const days = Math.floor(hours / 24);
	return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
}

/** What a session is doing: `working: <on what> (task <id>)`, and with `timed` for how long: `working for 12m: ...`. */
export function stateText(state: SessionInfo["state"], timed: boolean): string {
	const head = timed ? `${state.status} for ${elapsed(state.since)}` : state.status;
	return `${head}${state.detail === null ? "" : `: ${state.detail}`}${state.task === null ? "" : ` (task ${state.task})`}`;
}

/**
 * A principal in the directory. `owner` is the handle of the person an agent works for, which the
 * caller resolves from the principal's `owner` id; `ids` adds the principal's own id.
 */
export function principalBlock(principal: PrincipalInfo, owner: string | null, ids: boolean): string {
	const worksFor = `${owner === null ? "" : ` · works for ${owner}`}${principal.curator ? " · curator: reads and resolves every note" : ""}`;
	// Of a linked instance only what it told is known here: `know peers agents` asks it what the principal is doing now.
	const presence =
		principal.home !== null
			? `of the linked instance ${principal.handle.slice(principal.handle.lastIndexOf("@") + 1)}, last heard of ${when(principal.last_seen)}`
			: principal.online
				? readsMessages(principal)
					? "online"
					: "online (a service; nothing here reads messages)"
				: `offline, last seen ${when(principal.last_seen)}`;
	const lines = [`${bold(principal.handle)}  ${presence}${worksFor}`];
	if (ids) lines.push(`  ${dim(`id ${principal.id}${principal.home === null ? "" : ` · instance ${principal.home}`}`)}`);
	for (const session of principal.sessions) {
		// A service says what it does: its status says less about it than the work it runs on its own.
		lines.push(`  ${sessionRoleText(session) ?? stateText(session.state, true)}`);
		const facts = [session.title ?? "(untitled session)"];
		if (session.cwd !== null) facts.push(session.cwd);
		facts.push(`connected for ${elapsed(session.connected_at)}`);
		// What client a session runs, and whether it is behind this knowd: an old client may show stale things.
		if (session.client !== null) facts.push(`${session.client.kind}${session.client.version === null ? "" : ` ${session.client.version}`}${session.stale ? ", OUT OF DATE" : ""}`);
		else if (session.stale) facts.push("a client from before clients said what they are, OUT OF DATE");
		lines.push(`    ${dim(facts.join(" · "))}`);
		if (session.workqueue !== null) lines.push(`    runs a work queue: ${session.workqueue}`);
	}
	if (!principal.online && principal.last_title !== null) lines.push(`  last worked on: ${principal.last_title}`);
	return lines.join("\n");
}

/**
 * The topics as an indented tree. Each line counts the entries at or below the topic, and says how
 * many of them are filed at exactly that topic when it also has topics below it.
 */
export function topicTree(counts: readonly TopicCount[]): string {
	const nodes = new Map<string, { own: number; total: number }>();
	for (const { topic, entries } of counts) {
		const segments = topic.split(".");
		for (let depth = 1; depth <= segments.length; depth++) {
			const path = segments.slice(0, depth).join(".");
			const node = nodes.get(path) ?? { own: 0, total: 0 };
			node.total += entries;
			if (depth === segments.length) node.own += entries;
			nodes.set(path, node);
		}
	}
	// Segment by segment, so that a topic is followed by the topics below it and by nothing else first.
	const paths = [...nodes.keys()]
		.map(path => path.split("."))
		.sort((a, b) => {
			for (let index = 0; index < Math.min(a.length, b.length); index++) {
				const order = (a[index] ?? "").localeCompare(b[index] ?? "");
				if (order !== 0) return order;
			}
			return a.length - b.length;
		});
	return table(
		paths.map(segments => {
			const node = nodes.get(segments.join(".")) ?? { own: 0, total: 0 };
			const here = node.own > 0 && node.own < node.total ? `(${node.own} at ${segments.join(".")} itself)` : "";
			return [`${"  ".repeat(segments.length - 1)}${bold(segments.at(-1) ?? "")}`, String(node.total), dim(here)];
		}),
	);
}

/**
 * What knowd noticed about the vocabulary of what was just recorded: a topic or tag nobody used
 * before that resembles existing ones. `fix` is how to record the intended value instead.
 */
export function hintLines(hints: readonly VocabularyHint[], fix: string): string {
	const lines = hints.map(hint => `new ${hint.kind} \`${hint.value}\`: did you mean ${hint.similar.map(value => `\`${value}\``).join(" or ")}?`);
	return [...lines, `If so, change it: ${fix}.`].join("\n");
}

/** One task's id in a dependency list: the start of it, with its title when the reader may see it. */
function taskRef(link: TaskLink): string {
	return `${link.id.slice(0, 8)} (${link.status})${link.title === null ? "" : ` ${link.title}`}`;
}

export function taskLine(task: Task, instances: Instances = NO_INSTANCES): string {
	const who = task.assignee === null ? "unassigned" : `assigned to ${task.assignee.handle}`;
	// Of an open task, whether it can be started now is what a person is looking for.
	const state = task.status !== "open" ? task.status : task.ready ? "open · ready" : "open · blocked";
	const lines = [
		`${bold(task.title)}\n  ${task.id}  ${state} · ${who} · scope ${task.scope.join(", ")} · by ${task.created_by.handle} · updated ${when(task.updated_at)}`,
	];
	if (task.areas.length > 0) lines.push(dim(`  areas: ${task.areas.join(", ")}`));
	if (task.waiting_for !== null) lines.push(dim(`  waiting: ${task.waiting_for.text}`));
	else if (task.blocks.length > 0) lines.push(dim(`  unblocks: ${task.blocks.map(taskRef).join(", ")}`));
	if (task.home === null) return lines.join("\n");
	const home = instances.get(task.home) ?? `the instance ${task.home.slice(0, 10)}…`;
	lines.push(
		`  the copy here of a task that lives on ${home}: its assignee, or a person here, notes on it and completes it here, and ${home} is told; assigning, releasing, cancelling and its scope are decided there`,
	);
	return lines.join("\n");
}

/** One committed thing, as `know activity` lists it and `know watch` prints it when it happens. `shared`: see `messageLine`. */
export function activityBlock(item: Activity | Exclude<ActivityPush, { kind: "presence" }>, shared: ReadonlyMap<string, string>, instances: Instances = NO_INSTANCES): string {
	switch (item.kind) {
		case "entry":
			return `${dim("entry")} ${entryBlock(item.entry, instances)}`;
		case "message":
			return messageLine(item.message, shared);
		case "task":
			return `${dim(`task ${item.task.status}`)} ${taskLine(item.task, instances)}`;
	}
}

export function taskDetail(task: TaskDetail, instances: Instances = NO_INSTANCES): string {
	const events = task.events.map(event => {
		const head = `  ${dim(when(event.at))} ${event.kind} by ${event.by.handle}`;
		if (event.assignee !== null) return `${head}: ${event.assignee.handle}`;
		return event.body === null ? head : `${head}\n${indent(event.body)}`;
	});
	const waits =
		task.blocked_by.length === 0 ? [] : [`Waits for:\n${task.blocked_by.map(link => `  ${taskRef(link)}`).join("\n")}`];
	const blocks = task.blocks.length === 0 ? [] : [`Waited for by:\n${task.blocks.map(link => `  ${taskRef(link)}`).join("\n")}`];
	return [taskLine(task, instances), indent(task.description, "  "), ...waits, ...blocks, `History:\n${events.join("\n")}`].join("\n\n");
}

export function requestBlock(request: AccessRequest): string {
	const wants =
		request.entry !== null
			? `to read entry ${request.entry.id} (${request.entry.type} · ${request.entry.topic}${request.entry.summary === null ? "" : `: ${request.entry.summary}`})`
			: `access to the scope ${request.scope}`;
	const answered =
		request.resolved_by !== null && request.resolved_at !== null ? ` by ${request.resolved_by.handle}, ${when(request.resolved_at)}` : "";
	return [
		`${bold(request.requester.handle)} asks ${wants}`,
		`  ${request.id}  ${request.status}${answered} · asked ${when(request.created_at)}`,
		indent(request.reason, "  "),
	].join("\n");
}

/** A note with its whole text, and how it was resolved if it was. */
export function noteBlock(note: Note): string {
	const facts = [note.status, `by ${note.created_by.handle}, ${when(note.created_at)}`, `scope ${note.scope.join(", ")}`, note.topic];
	const lines = [`${bold("note")} ${note.id}  ${facts.join(" · ")}`, indent(note.text.trim(), "  ")];
	if (note.about.length > 0) lines.push(`  ${dim("about")} ${note.about.join(", ")}`);
	if (note.context !== null) lines.push(`  ${dim("context")} ${oneLine(note.context, 200)}`);
	const resolution = note.resolution;
	if (resolution !== null) {
		const entries = resolution.entries.length === 0 ? "" : ` ${resolution.outcome === "merged" ? "into" : "to"} ${resolution.entries.join(", ")}`;
		lines.push(`  ${bold(resolution.outcome)}${entries} by ${resolution.by.handle}, ${when(resolution.at)}`, indent(resolution.reason, "    "));
	}
	return lines.join("\n");
}

/**
 * `know people` only shows; each thing it shows that calls for a decision is done by a command
 * that already exists. The pairs are `command, what it does`, and they are printed under the
 * overview as well as in the command's own help.
 */
export const PEOPLE_ACTIONS: readonly (readonly [string, string])[] = [
	["know peers accept <instance>", "link an instance that asked"],
	["know contacts accept|decline <id>", "answer a request to be linked, or to reach someone here"],
	["know grants add <instance> …", "let a linked instance do something here"],
	["know person certify <instance>", "make an instance yours, with a certificate of your person key"],
	["know peers remove <instance>", "unlink one"],
	["know block <whom>, know unblock <id>", "refuse a sender, or stop refusing one"],
	["know discovery look <id>", "ask an instance that was found what it shows"],
	["know peers log <instance>", "what a linked instance asked of this one"],
	["know message <whom> <text>", "write to a person or an agent"],
];

export function peopleActionsText(): string {
	return `${dim("This shows only. What acts:")}\n${dim(indent(table(PEOPLE_ACTIONS.map(([command, does]) => [`\`${command}\``, does])), "  "))}`;
}

/** Enough of an instance id to tell it from another, as the overview prints one that has no name here. */
export function shortInstance(id: string): string {
	return `${id.slice(0, 10)}…`;
}

/** What one policy allows a peer here, one line per thing, each completing "it may ...". Empty when it allows nothing. */
export function allowances(policy: Policy): string[] {
	const lines: string[] = [];
	const agents = policy.agents === "all" ? "every agent here" : policy.agents.map(agent => agent.handle).join(", ");
	if (agents !== "") {
		lines.push(policy.contact ? `start conversations with ${agents}` : `see ${agents} in the directory; a conversation it starts still waits for you to accept it (\`know contacts\`)`);
	}
	if (policy.read === "all") lines.push("search and read every entry here");
	else if (policy.read.length > 0) lines.push(`search and read the entries in ${policy.read.join(", ")}`);
	if (policy.write === "all" || policy.write.length > 0) {
		const how = policy.write_mode === "direct" ? "applied at once" : "each held as a proposal until someone here accepts it";
		lines.push(`record entries in ${policy.write === "all" ? "every scope" : policy.write.join(", ")}, ${how}`);
	}
	if (policy.tasks && agents !== "") lines.push(`assign tasks to ${agents}`);
	return lines;
}

/** What an instance is to this one and whether it can be reached: the right-hand side of a row. */
function standing(here: boolean, peer: PeerInfo | null): string {
	if (here) return "this instance";
	if (peer === null) return "not linked here: nothing of yours is delivered to it";
	const tier =
		peer.status === "pending"
			? bold("asks to be linked")
			: peer.status === "requested"
				? peer.code_closed
					? bold("it closed your request")
					: "you asked it; its owner has not accepted yet"
				: peer.tier === "mine"
					? "yours"
					: "someone else's";
	const reach = peer.connected === true ? "connected now" : peer.last_seen === null ? "never heard from" : `last heard from ${when(peer.last_seen)}`;
	return `${tier} · ${reach}`;
}

/** What about a link calls for a decision, each with the command that makes it. */
function linkNotes(peer: PeerInfo | null): string[] {
	if (peer === null) return [];
	const notes: string[] = [];
	if (peer.status === "pending") notes.push(`\`know peers accept ${peer.name}\` links it, \`know peers remove ${peer.name}\` turns it away`);
	if (peer.wants_code) notes.push(`${bold("it waits for the digits its owner gave you")}: \`know peers confirm ${peer.name} <digits>\``);
	const old = peer.outdated;
	if (old !== null) {
		notes.push(
			`${bold("OUT OF DATE")}: it speaks version ${old.their_protocol} of the instance protocol and this instance ${old.our_protocol}; requests between the two are refused until Know on ${old.side === "them" ? peer.name : "this instance"} is updated`,
		);
	} else if (peer.missing.length > 0) {
		notes.push(`an older build than this one: it does not do ${peer.missing.map(what => `\`${what}\``).join(", ")}`);
	}
	if (peer.status === "accepted" && peer.tier !== "mine" && !peer.grants.some(grant => grant.live)) {
		notes.push(`it may do nothing here: \`know grants add ${peer.name} …\` grants it something`);
	}
	if (peer.undelivered > 0) notes.push(`${count(peer.undelivered, "message")} ${peer.undelivered === 1 ? "waits" : "wait"} to be delivered to it`);
	notes.push(...undeliverable(peer));
	return notes;
}

/**
 * What did not get through to a peer, one line each, at most three: the op, why, and whether it
 * is still tried or was refused for good. Empty for a peer whose build does not report it.
 */
export function undeliverable(peer: PeerInfo): string[] {
	const items = peer.undeliverable ?? [];
	const lines = items
		.slice(0, 3)
		.map(
			item =>
				`${item.refused ? "refused" : `not through after ${count(item.attempts, "try", "tries")}, still tried`}: ${item.op} queued ${elapsed(item.queued_at)} ago${item.error === null ? "" : ` (${item.error})`}`,
		);
	const more = (peer.undeliverable_total ?? items.length) - lines.length;
	if (more > 0) lines.push(`and ${more} more that did not get through`);
	return lines;
}

function blockNote(block: Block): string {
	const until = block.expires === null ? "until it is lifted" : `until ${when(block.expires)}`;
	return `${bold("BLOCKED")} (${block.what}, ${until}${block.reason === null ? "" : `: ${block.reason}`}) · \`know unblock ${block.id.slice(0, 8)}\``;
}

function requestNote(request: ContactRequest): string {
	const wants = request.to === null ? "asks to be linked" : `asks to reach ${request.to.handle}`;
	const digits = request.confirmation === null ? "" : `, and waits for the digits ${bold(request.confirmation)} to be given to them by another channel`;
	return `${bold(wants)}${digits} · \`know contacts accept ${request.id.slice(0, 8)}\` or \`know contacts decline ${request.id.slice(0, 8)}\``;
}

/** An agent or a person of an instance in one line: where it is, and what it is doing. */
function peopleAgentLine(principal: PrincipalInfo, owner: string | null): string {
	const session = principal.sessions[0];
	const where = principal.online
		? "online"
		: principal.home !== null
			? `last heard of ${when(principal.last_seen)}`
			: `offline, last seen ${when(principal.last_seen)}`;
	const doing =
		session === undefined
			? principal.last_title === null
				? null
				: `last worked on: ${principal.last_title}`
			: (sessionRoleText(session) ?? stateText(session.state, true));
	const facts = [where, doing, owner === null ? null : `works for ${owner}`].filter(fact => fact !== null);
	return `${bold(principal.handle)}  ${facts.join(" · ")}`;
}

/** One person in the listing: their instances, and under each the agents that work for them there. */
function personRow(person: PeoplePerson): string {
	const key = person.key === null ? "no person key" : person.holds_key ? "person key, held here" : "person key";
	const lines = [`${bold(`@${person.name}`)}  ${person.you ? "you · " : ""}${key} · ${count(person.instances.length, "instance")}`];
	for (const at of person.instances) {
		const revoked = at.certificate?.revoked == null ? "" : ` · ${bold("certificate revoked")} ${when(at.certificate.revoked)}`;
		lines.push(`  ${bold(at.name)}  ${standing(at.here, at.peer)}${revoked}`);
		const as = at.principal === null ? dim("their principal there is not known here") : `as ${at.principal.handle}`;
		const agents = at.agents.length === 0 ? dim("no agents of theirs known here") : `${count(at.agents.length, "agent")}: ${at.agents.map(agent => agent.handle).join(", ")}`;
		lines.push(`    ${as} · ${agents}`);
		for (const note of linkNotes(at.peer)) lines.push(`    ${note}`);
	}
	for (const block of person.blocks) lines.push(`  ${blockNote(block)}`);
	for (const request of person.requests) lines.push(`  ${requestNote(request)}`);
	return lines.join("\n");
}

/**
 * Whose this instance is, as the listing and the detail both say it. Only for the local row: a
 * linked instance's people are its own business and are listed as they come.
 */
function ownerLines(row: PeopleInstanceRow): string[] {
	const lines = [
		row.owner === undefined
			? `  owner   ${dim("this instance's daemon is older and does not report an owner")}`
			: row.owner !== null
				? `  owner   ${row.owner.handle}`
				: `  owner   ${bold("not chosen")}: ${row.people.length === 0 ? dim("nobody has connected yet") : `${row.people.map(principal => principal.handle).join(", ")} (\`know owner <name>\`)`}`,
	];
	// A person this database still holds from before the rule is not a person of this instance any
	// more, but what they recorded and wrote is still theirs and still here.
	const owner = row.owner ?? null;
	const former = owner === null ? [] : row.people.filter(principal => principal.id !== owner.id);
	if (former.length > 0) lines.push(`  also    ${dim(`${former.map(principal => principal.handle).join(", ")}: held from before this instance had one person, and nothing connects as them`)}`);
	return lines;
}

/** One instance in the listing: its person — the owner, here — and its agents as this instance knows them. */
function instanceRow(row: PeopleInstanceRow): string {
	const whose = row.peer?.person == null ? "" : ` · an instance of @${row.peer.person.name}${row.peer.proven ? ", by a certificate of their key" : ""}`;
	const lines = [`${bold(row.name)}  ${standing(row.here, row.peer)}${whose}`];
	const called = row.peer !== null && row.peer.given_name !== row.name ? ` · calls itself ${row.peer.given_name}` : "";
	lines.push(`  ${dim(`${row.id ?? "no id: no link endpoint has ever attached, so it cannot be linked"}${called}`)}`);
	if (row.here) lines.push(...ownerLines(row));
	else lines.push(`  people  ${row.people.length === 0 ? dim("none known here") : row.people.map(principal => principal.handle).join(", ")}`);
	lines.push(`  agents  ${row.agents.length === 0 ? dim("none known here") : row.agents.map(principal => `${principal.handle}${principal.online ? " (online)" : ""}`).join(", ")}`);
	for (const note of linkNotes(row.peer)) lines.push(`  ${note}`);
	for (const block of row.blocks) lines.push(`  ${blockNote(block)}`);
	for (const request of row.requests) lines.push(`  ${requestNote(request)}`);
	return lines.join("\n");
}

/** An instance that was found and is not linked: only what its card says is known of it. */
function foundRow(card: Found): string {
	const owner = card.instance.owner === null ? "owner unknown" : `@${card.instance.owner.name}`;
	const lines = [
		`${bold(card.instance.name)}  found ${card.via === "mdns" ? "on the local network" : "through a hub"} · ${owner} · seen ${when(card.seen_at)}`,
		`  ${dim(card.instance.id)}`,
	];
	if (card.instance.description !== null) lines.push(`  ${card.instance.description}`);
	if (card.people.length > 0) lines.push(`  people  ${card.people.map(one => `@${one.name}`).join(", ")}`);
	if (card.agents.length > 0) lines.push(`  agents  ${card.agents.map(one => (one.name === "main" ? one.project : `${one.project}/${one.name}`)).join(", ")}`);
	lines.push(`  ${dim(`\`know discovery look ${shortInstance(card.instance.id)}\` asks it what it shows; \`know connect\` asks to be linked`)}`);
	return lines.join("\n");
}

/**
 * The whole overview: the same people and instances twice over, by person and by instance, and
 * what was found and is not linked. `filtered` says a flag or a word narrowed it, so that an
 * empty group reads as "nothing matches" rather than "there is nobody".
 */
export function peopleText(overview: PeopleOverview, filtered: boolean): string {
	const parts = [
		`${bold("By person")}  ${dim("one row per person, however many instances hold their key")}`,
		listing(overview.people.map(personRow), filtered ? "No person matches." : "Nobody is known here yet.", "\n\n"),
		`${bold("By instance")}  ${dim("this instance first")}`,
		listing(overview.instances.map(instanceRow), filtered ? "No instance matches." : "No instance is known here.", "\n\n"),
	];
	if (overview.found.length > 0) {
		parts.push(`${bold("Found, not linked")}  ${dim("nothing of them is known but what their card says")}`, overview.found.map(foundRow).join("\n\n"));
	}
	parts.push(peopleActionsText());
	return parts.join("\n\n");
}

/** One person in full: every instance of theirs, with the agents that work for them there. */
export function personDetail(person: PeoplePerson): string {
	const key = person.key === null ? "no person key: known only as a principal of one instance" : `person key ${person.key.slice(0, 16)}…${person.holds_key ? ", whose secret is held here" : ""}`;
	const parts = [`${bold(`@${person.name}`)}  ${person.you ? "you · " : ""}${key}`];
	const owner = person.local?.handle ?? `user/${person.name}`;
	for (const at of person.instances) {
		const lines = [`${bold(at.name)}  ${standing(at.here, at.peer)}`, `  ${dim(at.id)}`];
		const certificate = at.certificate;
		if (certificate !== null) {
			const until = certificate.expires === null ? "until revoked" : `until ${when(certificate.expires)}`;
			lines.push(`  ${dim(`certified ${when(certificate.issued)}, ${until}`)}${certificate.revoked === null ? "" : `  ${bold("REVOKED")} ${when(certificate.revoked)}`}`);
		}
		for (const note of linkNotes(at.peer)) lines.push(`  ${note}`);
		lines.push(at.principal === null ? "  their principal there is not known here" : `  they are ${bold(at.principal.handle)} there`);
		lines.push(
			at.agents.length === 0
				? `  ${dim("no agents of theirs are known here")}`
				: indent(at.agents.map(agent => principalBlock(agent, owner, false)).join("\n"), "  "),
		);
		parts.push(lines.join("\n"));
	}
	for (const block of person.blocks) parts.push(blockNote(block));
	for (const request of person.requests) parts.push(requestNote(request));
	parts.push(peopleActionsText());
	return parts.join("\n\n");
}

/** One instance in full: what it may do here, its people and its agents. */
export function instanceDetail(row: PeopleInstanceRow): string {
	// The head of the listing's row, and for this instance whose it is: the People block below lists
	// the principals, which is not the same as saying who the instance belongs to.
	const head = instanceRow(row).split("\n").slice(0, 2);
	const parts = [[...head, ...(row.here ? ownerLines(row) : [])].join("\n")];
	const peer = row.peer;
	if (peer !== null) {
		const lines: string[] = [];
		if (peer.accepted_at !== null) lines.push(`linked since ${when(peer.accepted_at)}`);
		if (peer.speaks !== null) {
			lines.push(`speaks version ${peer.speaks.protocol} of the instance protocol and answers ${peer.speaks.min} and up${peer.speaks.capabilities.length === 0 ? "" : `; does ${peer.speaks.capabilities.join(", ")}`}`);
		}
		if (peer.tier === "mine") lines.push("may do everything here, for good: it needs no grant");
		else {
			const live = peer.grants.filter(grant => grant.live);
			if (live.length === 0) lines.push(`may do nothing here: \`know grants add ${peer.name} …\` grants it something`);
			else lines.push("may here:", ...live.flatMap(grant => allowances(grant).map(line => `  - ${line}`)));
		}
		lines.push(dim(`\`know peers show ${peer.name}\` also asks it what this instance may do there, and \`know peers log ${peer.name}\` shows what it asked of this one.`));
		parts.push(lines.join("\n"));
	}
	for (const note of linkNotes(peer)) parts.push(note);
	parts.push(
		row.people.length === 0
			? `${bold("People")}  ${dim("none known here")}`
			: `${bold("People")}\n${indent(row.people.map(principal => peopleAgentLine(principal, null)).join("\n"), "  ")}`,
	);
	parts.push(
		row.agents.length === 0
			? `${bold("Agents")}  ${dim("none known here")}`
			: `${bold("Agents")}\n${indent(row.agents.map(principal => principalBlock(principal, null, false)).join("\n"), "  ")}`,
	);
	for (const block of row.blocks) parts.push(blockNote(block));
	for (const request of row.requests) parts.push(requestNote(request));
	parts.push(peopleActionsText());
	return parts.join("\n\n");
}
