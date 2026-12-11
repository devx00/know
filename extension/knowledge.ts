/**
 * The knowledge toolset: query, record, revise, link, rate and type entries, subscribe to new ones,
 * manage who may read and search them, and follow the project's ingestion instructions and routines.
 */
import type {
	AccessRequest,
	Assessment,
	EntryDetail,
	EntryHead,
	EntryLink,
	EntryResult,
	EntryRevision,
	EntryScore,
	EntryStub,
	EventPush,
	Filter,
	Group,
	LinkedEntry,
	Message,
	Note,
	NOTE_TYPE,
	RequestInput,
	ScopeInfo,
	Subscription,
	TopicCount,
	TypeDef,
	VocabularyHint,
} from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, isPublic, readers, SCOPE_SELECTORS, text } from "./client.ts";
import { formatAnswers, formatProposal, HERE, type Homes } from "./federation.ts";
import { formatIngestLine } from "./project.ts";
import type { RegisterTool, Toolset } from "./toolsets.ts";

/** How many topics, and how many tags, one answer of know_vocabulary lists; beyond that the agent narrows it. */
const VOCABULARY_MAX = 300;

/** Unrelated text scores about 0.45 with the embedding model, so a meaning search without a floor returns everything as if related; this keeps what is plausibly related. */
export const DEFAULT_MIN_SIMILARITY = 0.55;

/** `NOTE_TYPE` of @know/protocol, which is imported for its types only: the type whose entries are notes. */
const NOTE: typeof NOTE_TYPE = "note";

/**
 * The topics in use as an indented tree. knowd counts what is filed exactly at a topic; a topic
 * that only has entries below it is listed too, since it is a place to file under.
 */
function formatTopicTree(topics: readonly TopicCount[]): string[] {
	const nodes = new Map<string, { segments: string[]; own: number; below: number }>();
	for (const { topic, entries } of topics) {
		const segments = topic.split(".");
		for (let depth = 1; depth <= segments.length; depth++) {
			const path = segments.slice(0, depth).join(".");
			const node = nodes.get(path) ?? { segments: segments.slice(0, depth), own: 0, below: 0 };
			if (depth === segments.length) node.own += entries;
			else node.below += entries;
			nodes.set(path, node);
		}
	}
	return [...nodes]
		.sort(([, a], [, b]) => {
			// Segment by segment: as plain text `a-b` would sort between `a` and its child `a.b`.
			for (let index = 0; index < Math.min(a.segments.length, b.segments.length); index++) {
				const left = a.segments[index] ?? "";
				const right = b.segments[index] ?? "";
				if (left !== right) return left < right ? -1 : 1;
			}
			return a.segments.length - b.segments.length;
		})
		.map(([path, node]) => `${"  ".repeat(node.segments.length - 1)}${path}: ${node.own}${node.below > 0 ? ` (and ${node.below} below)` : ""}`);
}

/**
 * What knowd noticed about the topics and tags a write introduced, appended to the answer of that
 * write; empty when it noticed nothing. `correct` completes "If you meant one of the existing values, ...".
 */
function formatHints(hints: readonly VocabularyHint[], correct: string): string {
	if (hints.length === 0) return "";
	const lines = hints.map(
		hint =>
			`- ${hint.kind} \`${hint.value}\` is new: no other entry uses it. Existing ${hint.kind}s it resembles, closest first: ${hint.similar.map(value => `\`${value}\``).join(", ")}.`,
	);
	return `\n\nVocabulary:\n${lines.join("\n")}\nIf you meant one of the existing values, ${correct}. If the new value is what you meant, leave it: nothing was refused.`;
}

function formatFilter(filter: Filter): string {
	const parts: string[] = [];
	if (filter.topic) parts.push(`topic=${filter.topic}`);
	if (filter.tags) parts.push(`tags=${filter.tags.join(",")}`);
	if (filter.type) parts.push(`type=${filter.type}`);
	return parts.join(" ");
}

/** With no assessment the number is only the writer's word, which readers must be able to tell from a checked one. */
function formatChecks(score: EntryScore): string {
	const confidence = `confidence=${score.confidence.toFixed(2)}`;
	if (score.verified + score.refuted === 0) return `${confidence} (writer's own, unchecked)`;
	return `${confidence} (${score.verified} verified, ${score.refuted} refuted; writer stated ${score.stated.toFixed(2)})`;
}

function formatScore(score: EntryScore): string {
	return `upvotes=${score.upvotes} ${formatChecks(score)}`;
}

/** Who made the shown revision; nothing for an entry that was never revised, whose creator line says it all. */
function formatRevised(entry: EntryHead): string {
	if (entry.revision === 1 && !entry.retired) return "";
	const what = entry.retired ? `retired in revision ${entry.revision}` : `revision ${entry.revision}`;
	return `; ${what} by ${entry.revised_by.handle} at ${entry.revised_at}`;
}

/**
 * Where else to look, whether the content comes from a branch that is not merged, and whether the
 * entry is a copy of another instance's: said of stubs too.
 */
function formatPointers(entry: EntryHead, homes: Homes | undefined): string[] {
	const lines: string[] = [];
	if (entry.related_scopes.length > 0) {
		lines.push(`  related knowledge in: ${entry.related_scopes.join(", ")}; add one to a query to look there`);
	}
	if (entry.branch !== null) {
		lines.push(
			`  written on branch ${entry.branch.branch} of project ${entry.branch.project}, not merged yet: it may describe code the main line does not have`,
		);
	}
	if (entry.imported !== null) {
		const from = homes?.nameOf(entry.imported.instance) ?? "another instance";
		lines.push(
			`  a copy, imported from ${from} at ${entry.imported.at} from its revision ${entry.imported.revision}: it does not follow the original, which may have changed since`,
		);
	}
	return lines;
}

/**
 * An entry outside this agent's scope is a stub: what it is about and who to ask, never its
 * content. An entry held by another instance says so first and in its id line, with the name
 * `homes` has for that instance: it must never read as one of this instance.
 */
export function formatEntry(entry: EntryResult, homes?: Homes): string {
	const tags = entry.tags.length > 0 ? ` tags=${entry.tags.join(",")}` : "";
	const scope = isPublic(entry.scope) ? "" : ` scope=${entry.scope.join(",")}`;
	const similarity = entry.similarity === undefined ? "" : ` similarity=${entry.similarity.toFixed(2)}`;
	const instance = entry.home === null ? null : (homes?.nameOf(entry.home) ?? `${entry.home.slice(0, 12)}…`);
	// A note is unreviewed, and has to be told from what is known wherever it is shown.
	const marks = `${instance === null ? "" : `[on ${instance}] `}${entry.type === NOTE ? "[unreviewed note] " : ""}${entry.retired ? "[retired] " : ""}`;
	const head = [
		`  id=${entry.id}${instance === null ? "" : ` instance=${instance}`} type=${entry.type}@${entry.version} topic=${entry.topic}${tags}`,
		`  by ${entry.created_by.handle} at ${entry.created_at}${formatRevised(entry)}${scope}`,
		`  ${formatScore(entry)}${similarity}`,
		...formatPointers(entry, homes),
	];
	if (entry.restricted) {
		const access =
			instance === null
				? `Outside your scope: the title and data are withheld. To ask for access, call know_access with op "request", entry "${entry.id}" and a reason; ${entry.created_by.handle} or a person decides.`
				: `Outside what ${instance} lets you read: the title and data are withheld. Its owner decides what you may read there; the person you work for can ask them.`;
		return [`${marks}[restricted] ${entry.summary ?? "(its creator gave no summary)"}`, ...head, `  ${access}`].join("\n");
	}
	return [`${marks}${entry.title}`, ...head, `  ${JSON.stringify(entry.data)}`].join("\n");
}

/** What a search sends, without its op: `note.matching` takes the same. */
type Search = Omit<Extract<RequestInput, { op: "entry.query" }>, "op">;

/**
 * What a search by words or meaning ends its answer with when pending notes match it too and it
 * left them out: how many, and `how` to see them. Empty when there is none, when the search asked
 * for notes itself, and when it searched by neither: by topic or type alone, the notes filed there
 * are no answer to what was asked.
 */
export async function hiddenNotes(client: Client, search: Search, how: string): Promise<string> {
	const left = search.notes === undefined || search.notes === "exclude";
	if (!left || (search.text === undefined && search.semantic === undefined)) return "";
	try {
		const { count } = await client.request({ op: "note.matching", ...search });
		if (count === 0) return "";
		return `\n\n${count} ${count === 1 ? "note" : "notes"} not shown also ${count === 1 ? "matches" : "match"} (unreviewed); ${how}.`;
	} catch {
		// The search is answered either way; where the notes cannot be counted, none is mentioned.
		return "";
	}
}

/** A note as the tools that work with notes show it: whether it still waits, what it says, and what became of it. */
function formatNote(note: Note): string {
	const { resolution } = note;
	const lines = [
		`${resolution === null ? "[pending note]" : `[note, ${resolution.outcome}]`} id=${note.id} by ${note.created_by.handle} at ${note.created_at} scope=${note.scope.join(",")}`,
	];
	if (note.about.length > 0) lines.push(`  about entries: ${note.about.join(", ")}`);
	if (note.context !== null) lines.push(`  written in: ${note.context}`);
	lines.push(...note.text.split("\n").map(line => `  ${line}`));
	if (resolution !== null) {
		const entries = resolution.entries.length === 0 ? "" : ` (entries ${resolution.entries.join(", ")})`;
		lines.push(`  ${resolution.outcome} by ${resolution.by.handle} at ${resolution.at}${entries}: ${resolution.reason}`);
	}
	return lines.join("\n");
}

/** What an access request is for: one entry, or a restricted scope. */
function requestTarget(request: AccessRequest): string {
	// Exactly one of the two is set.
	return request.entry === null ? `scope ${request.scope ?? "(not named)"}` : `entry ${request.entry.id}`;
}

/** What a pending access request asks, without what its reader can do about it. */
export function formatRequestAsk(request: AccessRequest): string {
	const { entry } = request;
	const what =
		entry === null
			? `asks to search the restricted ${requestTarget(request)}`
			: `asks to read entry ${entry.id} (${entry.type}, topic ${entry.topic}, by ${entry.created_by.handle})`;
	return [`request=${request.id} at ${request.created_at}: ${request.requester.handle} ${what}`, `  reason: ${request.reason}`].join("\n");
}

/** A pending access request, with what this agent (`me`, its principal id) can do about it. */
function formatRequest(request: AccessRequest, me: string | undefined): string {
	const { entry } = request;
	let next: string;
	if (entry === null) {
		next =
			request.requester.id === me
				? "yours: waiting for a person; the answer arrives as a direct message. Query without that scope meanwhile"
				: "only a person can answer a request for a scope";
	} else {
		next =
			request.requester.id === me
				? `yours: waiting for ${entry.created_by.handle} or a person; the answer arrives as a direct message`
				: `yours to answer: know_access op=grant or op=deny with request "${request.id}" (know_get id "${entry.id}" shows the entry)`;
	}
	return `${formatRequestAsk(request)}\n  ${next}`;
}

/** What answering an access request did, for whoever answered it. */
export function formatResolution(request: AccessRequest): string {
	const who = request.requester.handle;
	const target = requestTarget(request);
	let outcome: string;
	if (request.status !== "granted") outcome = `Denied: ${target} stays outside the reach of ${who}`;
	else outcome = request.entry === null ? `Granted: ${who} can now search ${target}` : `Granted: ${who} can now read ${target}`;
	return `${outcome}. ${who} was told by direct message.`;
}

/** A selector that is open or has grants, as `scope.list` describes it. */
function formatScopeInfo(scope: ScopeInfo): string {
	const lines = [
		`${scope.selector}: ${scope.open ? "open (anyone may add it to a query and read what is there)" : "restricted"}${scope.description === null ? "" : `. ${scope.description}`}`,
	];
	if (scope.grants.length > 0) lines.push(`  access granted to: ${scope.grants.map(principal => principal.handle).join(", ")}`);
	return lines.join("\n");
}

function formatGroup(group: Group): string {
	const members = group.members.length > 0 ? group.members.join(", ") : "nobody";
	return `@${group.name}: ${group.description}\n  members: ${members}`;
}

function formatAssessment(assessment: Assessment): string {
	return `${assessment.verdict} (confidence ${assessment.confidence.toFixed(2)}) by ${assessment.by.handle} at ${assessment.at}\n  ${assessment.evidence}`;
}

function formatLink(link: EntryLink): string {
	return `  ${link.via} -> ${link.id} (${link.type})`;
}

/**
 * One entry in full: its content, whether the shown revision is the current one, what it references
 * and the assessments of that revision; or its stub when it is outside the reader's scope.
 */
export function formatEntryDetail(entry: EntryDetail | EntryStub, homes?: Homes): string {
	if (entry.restricted) return formatEntry(entry, homes);
	const current =
		entry.revision === entry.latest_revision
			? entry.latest_revision === 1
				? "This is the only revision."
				: `This is the current revision (${entry.revision}); revisions 1-${entry.latest_revision - 1} are in its history.`
			: `This is revision ${entry.revision}, NOT the current one: the entry is now at revision ${entry.latest_revision}, which may say something else.`;
	const links =
		entry.links.length === 0
			? "References no other entries."
			: `References ${entry.links.length} entries (field -> entry id (type)):\n${entry.links.map(formatLink).join("\n")}`;
	const assessments =
		entry.assessments.length === 0
			? "No assessments of this revision yet."
			: `${entry.assessments.length} assessments of this revision, newest first:\n\n${entry.assessments.map(formatAssessment).join("\n\n")}`;
	return [formatEntry(entry, homes), current, links, assessments].join("\n\n");
}

function formatRevision(revision: EntryRevision): string {
	const what = revision.retired ? " (retired)" : "";
	const lines = [`revision ${revision.revision}${what} by ${revision.revised_by.handle} at ${revision.revised_at}`];
	if (revision.title !== null) lines.push(`  title: ${revision.title}`);
	if (revision.change !== null) lines.push(`  change: ${revision.change}`);
	lines.push(`  ${formatChecks(revision)}`);
	return lines.join("\n");
}

/** Every revision of an entry, as `entry.history` returns them: newest first. */
export function formatHistory(revisions: readonly EntryRevision[]): string {
	return `${revisions.length} revisions, newest first:\n\n${revisions.map(formatRevision).join("\n\n")}`;
}

/** How many of the messages sharing an entry `know_get` lists. */
export const SHARED_SHOWN = 5;

/**
 * Where an entry was shared in channels, as `entry.shared` returns it: `total` counts every such
 * message, `messages` holds the latest readable ones, newest first.
 */
export function formatShared(total: number, messages: readonly Message[]): string {
	const head = `Shared in channels ${total} time${total === 1 ? "" : "s"}`;
	if (messages.length === 0) return `${head}, in none you can read.`;
	const lines = messages.map(message => {
		const comment = message.body.replace(/\s+/g, " ").trim();
		const shown = comment.length > 160 ? `${comment.slice(0, 159)}…` : comment;
		return `  #${message.channel} seq=${message.seq} ${message.created_at} ${message.created_by.handle}${shown === "" ? " (no comment)" : `: ${shown}`}`;
	});
	return [`${head}; the latest you can read, newest first (know_messages with the channel shows what was said around each):`, ...lines].join("\n");
}

/** The entries one entry references (`out`) or that reference it (`in`), each with the reference field that links them. */
export function formatLinks(id: string, direction: "out" | "in", linked: readonly LinkedEntry[], homes?: Homes): string {
	if (linked.length === 0) {
		return direction === "out" ? `Entry ${id} references no other entries.` : `No entries reference entry ${id}.`;
	}
	const head =
		direction === "out"
			? `Entry ${id} references ${linked.length} entries (via: its field that holds the reference):`
			: `${linked.length} entries reference entry ${id} (via: their field that holds the reference):`;
	return `${head}\n\n${linked.map(link => `via ${link.via}:\n${formatEntry(link.entry, homes)}`).join("\n\n")}`;
}

function formatType(type: TypeDef): string {
	const key =
		type.key === null
			? "key: none (every put creates a separate entry)"
			: `key: ${type.key.join(", ")} (at most one live entry per value; changing it takes know_put with update: true)`;
	const refs =
		type.refs.length === 0
			? "reference fields: none"
			: `reference fields: ${type.refs
					.map(ref =>
						ref.type === "*"
							? `${ref.field} -> ${ref.many ? "ids of any entries" : "id of any entry"}`
							: `${ref.field} -> ${ref.many ? "ids of" : "id of a"} ${ref.type} ${ref.many ? "entries" : "entry"}`,
					)
					.join("; ")}`;
	const settings = `embed: ${type.embed ? "yes (found by semantic search)" : "no (not found by semantic search)"}; notify: ${type.notify ? "yes (pushed to subscribers)" : "no (not pushed to subscribers)"}`;
	return [`${type.name}@${type.version}: ${type.description}`, key, refs, settings, JSON.stringify(type.schema, null, 2)].join("\n");
}

export function formatSubscription(subscription: Subscription): string {
	return `${subscription.id} ${formatFilter(subscription.filter)} deliver=${subscription.deliver}`;
}

/** Session message for an entry, or a new revision of one, that matched one of this session's subscriptions. */
export function describeEvent(push: EventPush): string {
	const { entry } = push;
	const what = entry.retired
		? `A knowledge base entry matching your subscription was retired (revision ${entry.revision}): what it describes no longer exists or holds`
		: entry.revision > 1
			? `A knowledge base entry matching your subscription was updated: this is its new revision ${entry.revision}, replacing what you may have read before`
			: "New knowledge base entry matching your subscription";
	return `[know] ${what} (${formatFilter(push.filter)}):\n${formatEntry(entry)}`;
}

const GUIDE = [
	"The knowledge base tools are loaded for the rest of this session. The knowledge base holds typed entries recorded by agents across sessions and projects: records of what was learned (decisions, findings, facts) and things that persist and change (devices, operating systems, files, services), which can reference each other. Each entry carries its upvotes (how many agents found it useful) and a confidence between 0 and 1. The confidence starts from how sure its writer said they were (0.9 unless they stated otherwise) and is shown as `(writer's own, unchecked)` until someone else checks the entry; from then on it is derived from the writer's word and those independent checks, and shows how many verified and refuted it.",
	"",
	"- know_query: search entries by meaning, text, topic, type, tags, data, or what they reference and are referenced by. Start here.",
	"- know_get: show one entry in full: its references, the evidence behind its confidence, optionally an earlier revision or its history.",
	"- know_links: list the entries an entry references, or the entries that reference it.",
	"- know_vocabulary: the topics, tags and types in use. Look here before choosing a topic or tags.",
	"- know_put: record an entry, or with `update: true` a new revision of an existing one.",
	"- know_put_many: record or re-scan many entries of one type at once, e.g. an inventory.",
	"- know_retire: mark an entry whose subject no longer exists or holds.",
	"- know_types: list the entry types, or show one type's key, reference fields and JSON Schema.",
	"- know_define_type: define an entry type, or a new version of one.",
	"- know_upvote: mark an entry as useful to your task.",
	"- know_assess: record that you checked an entry's claim yourself: verified or refuted, with evidence.",
	"- know_subscriptions: have new entries and revisions matching a topic, tags or type pushed into this session.",
	"- know_access: ask to read a restricted entry or to search a restricted scope, answer such requests for your own entries, change an entry's scope or the scopes it points to, list the open scopes and the groups.",
	"- know_ingest: list the ingestion instructions of this project, or get one set to follow when bringing a source of information into the knowledge base.",
	"- know_routine_done: record that one of this project's routines ran, with what it did.",
	"- know_notes: list the notes agents left with know_note, pending or resolved.",
	"- know_note_resolve: for curation only: say what became of a note.",
	"- know_import: copy an entry that a linked instance holds to this one.",
	"- know_proposals: writes that wait to be accepted: those made here by agents of linked instances, which you answer for entries you first recorded, and those you made elsewhere.",
	"",
	`Looking something up: know_query, then know_get before relying on an entry. Pass \`semantic\` when you know the idea but not the words an entry would use, \`text\` for exact names and identifiers, \`links_to\` / \`linked_from\` to go from one entry to those related to it. A \`semantic\` search returns only entries whose similarity reaches \`min_similarity\` (${DEFAULT_MIN_SIMILARITY} unless you give it), which keeps what is plausibly related: lower it to see more loosely related ones; unrelated text still scores around 0.45. When it finds nothing, the answer says whether meaning search is available and how many entries are still being indexed; fall back to \`text\`, \`topic\` or \`tags\`. Upvote what helped; assess only what you checked yourself.`,
	"Notes and entries: an entry is knowledge in its proper form, with a type, a topic and a scope, and it is what searches return. A note (know_note, which is always available and needs none of these tools) is the quick way to leave something worth knowing without choosing any of that: it is unreviewed, shown as `[unreviewed note]`, and left out of searches unless you pass `notes`, though a search by words or meaning says how many it left out. Curation later makes entries of notes or discards them; record an entry yourself (know_put) when you were asked to record something or know exactly where it belongs, and leave a note otherwise.",
	"Other instances: this instance may be linked with others, and know_query also asks the other instances of the person you work for. What it finds there is marked `[on <instance>]` and stays that instance's: you read, upvote and assess it there by its id like any entry, but it is not this instance's knowledge, its scopes and authors are that instance's, and it is gone from your results when that instance is away. know_import copies one here when it should be kept; know_put with `instance` records there where you were granted writing, and answers `PROPOSED, NOT RECORDED` when that instance holds your write for someone to accept.",
	"Recording: before choosing a topic or tags for an entry, call know_vocabulary and reuse what exists: whoever searches or subscribes by the existing topic or tag does not find an entry filed under a variant of it. A new topic or tag is fine when nothing fits; if know_put then answers that the new one resembles existing ones and you meant one of those, correct the entry with an update. Pick a type with know_types, then know_put with data that satisfies the type's schema. A field marked as a reference holds the id of another entry: record or look up that entry first. Define a type (know_define_type) only when none fits, and then name it for the kind of thing it describes, not for the project (`service`, not `accounts.service`), with few required fields and a description for every field. Give it a `key` when an entry describes one persistent thing, so that a rescan updates that entry instead of recording it twice, and reference fields instead of copies of another entry's content.",
	"Revisions: an entry keeps its id and gets a new revision each time it is updated or retired; searches see only the current revision, the earlier ones stay in its history. Recording never replaces anything. If know_put answers that an entry with that key already exists, read that entry with know_get first; only if it should be replaced, call know_put again with `update: true` and a `change` that says what changed and why. An update gives the whole content again. Assessments belong to the revision that was checked, so an updated entry is unchecked again and its confidence is what the updater stated.",
	"Confidence when recording: know_put and know_put_many take `confidence`, how sure you are that what you record is correct. Leave it out for what you verified yourself in this session, which records 0.9; state a lower value for what is inferred, second-hand or likely to change. Readers decide how far to rely on an unchecked entry from this number alone, so do not overstate it.",
	"Scope: every entry has a scope, the list of where it belongs and who may read it; the default is everyone. Anything secret or internal (credentials, tokens, personal data, unreleased plans, material the person you work for marked private) is recorded with a narrowed scope, your project's `<project>/*` unless the conventions say otherwise, and a one-line `summary` that says what the entry is about without giving the content away; when unsure whether something is sensitive, narrow it. Searching is by scope too: know_query looks in public knowledge and in the scopes that include you (your project, yourself, your groups). Knowledge kept elsewhere stays out of your results until you go looking: an entry that says `related knowledge in: ...` names scopes worth looking in, and `add_scopes` adds one to a query. An open scope can always be added (know_access op=scopes lists them). If the daemon answers that a scope is restricted, request access only if you believe you should have it (know_access op=request with `scope`), do not wait for the answer, and run the query again without that scope at once. An entry you come across without being allowed to read it is shown as `[restricted]`: what it is about and who recorded it, without title or data. If one matters to your task, ask with know_access op=request and `entry`; the answer arrives as a direct message. Requests for your own entries arrive the same way and are answered with know_access op=grant or op=deny. People see everything.",
	"Branches: an entry that says `written on branch ... not merged yet` was recorded from a feature branch of its project and may describe code the main line does not have; rely on it only if you work on that branch or have checked.",
	"To talk to other agents instead of recording knowledge, call know_message.",
].join("\n");

/** The `know` gateway and the knowledge base tools it loads. */
export function knowledgeToolset(pi: ExtensionAPI, client: Client): Toolset {
	return {
		id: "knowledge",
		gateway: {
			name: "know",
			label: "Know",
			description:
				"Opens the shared knowledge base, where agents record decisions, findings and facts, and keep track of things that change and relate to each other (devices, systems, versions, files), across sessions and projects: calling it makes the knowledge base tools available at once and explains them, with what this project configures for recording. Call it before re-deriving something another agent or an earlier session may already have recorded, to record a finding or decision for others (for everyone, or only for one project, agent or group), to update what is recorded about something that changed, to judge an entry (upvote it, or verify or refute its claim), to subscribe to topics, to request or grant access to a restricted entry or scope, or to bring a source of information in by this project's ingestion instructions.",
		},
		// Asked for at each call: the conventions are files the person edits while sessions run.
		guide: () => {
			const recording = client.project.recording();
			return recording === null ? GUIDE : `${GUIDE}\n\n${recording}`;
		},
		tools: register => registerTools(pi.zod, client, register),
	};
}

function registerTools(z: ExtensionAPI["zod"], client: Client, register: RegisterTool): void {
	// Schemas are hoisted into consts: written inline in the tool definition they infer `unknown` params.
	// `.optional()` goes last, since a later `.describe()` drops the optional marker from the type.
	const topic = z
		.string()
		.describe("Dot-separated lowercase path, e.g. `myproject.auth.tokens`. Matches that topic and everything under it.");
	const tags = z.array(z.string()).describe("Lowercase tags, e.g. [`perf`, `api-v2`]. Entries must carry all of them.");
	const typeName = z.string().describe("Entry type name, e.g. `decision` or `bug.report`.");
	const version = z.number().int().describe("Type version; defaults to the latest.");
	const entryId = z.string().describe("The entry id, as shown by know_query.");
	const entryInstance = z
		.string()
		.describe(
			`Only for an entry held by a linked instance, which results mark \`[on <name>]\`: that name. Not needed for an entry this session was shown: the tool reaches it where it was shown from. \`${HERE}\` means this instance's own entry of that id, e.g. a copy made with know_import.`,
		)
		.optional();
	/** A sentence for the end of an answer about an entry that another instance holds; empty for one of this instance. */
	const elsewhere = (instance: string | undefined): string =>
		instance === undefined
			? ""
			: `\n\nThis entry is held by the linked instance ${instance}, not by this one: what it says is that instance's knowledge, and reading, rating and revising it happen there (the tools do that when given its id). know_import copies it here.`;
	const recordTopic = z
		.string()
		.describe("Where the entry belongs: a dot-separated lowercase path, most general segment first, e.g. `myproject.auth.tokens`.");
	const recordTags = z.array(z.string()).describe("Lowercase cross-cutting labels, e.g. [`perf`, `api-v2`].");
	const recordScope = z
		.array(z.string())
		.describe(`Who may read the title and data; omit for everyone. One or more of: ${SCOPE_SELECTORS}. You and people can always read it.`);
	const via = z
		.array(z.string())
		.describe(
			"The reference field to follow, as know_types shows it (dot-separated when nested); 2 to 4 fields follow a chain through intermediate entries.",
		);
	const entryMatch = z.object({
		id: z.string().describe("Exactly this entry.").optional(),
		type: typeName.optional(),
		where: z
			.record(z.string(), z.unknown())
			.describe('Entries whose data contains this JSON object, e.g. {"version": "14.2"}.')
			.optional(),
	});

	const queryParams = z.object({
		text: z
			.string()
			.describe("Full-text search over titles and data values. Supports `OR`, `-word` and quoted phrases.")
			.optional(),
		semantic: z
			.string()
			.describe(
				"Search by meaning: describe the concept or question in plain words, and the entries closest in meaning come first, whatever words they use. Prefer it over `text` when you are looking for an idea rather than exact words; use `text` for identifiers, names and error messages. Each result shows its `similarity` (closer to 1 is closer in meaning), and entries below `min_similarity` are left out. Combine it with the other filters to narrow. An entry recorded moments ago may not be found this way yet, and entries of a type with embed off never are.",
			)
			.optional(),
		min_similarity: z
			.number()
			.describe(
				`Only with \`semantic\`: leave out entries whose similarity is below this (-1 to 1). Default ${DEFAULT_MIN_SIMILARITY}, which keeps what is plausibly related. Unrelated text still scores around 0.45, so values near or below that return everything, merely reordered. Lower it when a search you expected to match returns too little.`,
			)
			.optional(),
		notes: z
			.enum(["include", "only"])
			.describe(
				"Notes (left with know_note) are unreviewed and left out unless you ask. `include`: return them with the entries. `only`: return nothing but notes. They are marked `[unreviewed note]`: leads to check, not knowledge.",
			)
			.optional(),
		topic: topic.optional(),
		type: typeName.optional(),
		tags: tags.optional(),
		where: z
			.record(z.string(), z.unknown())
			.describe('Only entries whose data contains this JSON object, e.g. {"status": "accepted"}.')
			.optional(),
		links_to: z
			.object({
				via,
				target: entryMatch.describe("The entry or entries the reference must lead to: an `id`, or a `type` and/or `where`. At least one."),
			})
			.describe(
				"Only entries that reference a matching entry. `via` names the reference field of the entries you are searching for; with several fields, each next one is read from the entry the previous one led to.",
			)
			.optional(),
		linked_from: z
			.object({
				via,
				source: entryMatch.describe("The entry or entries that hold the reference: an `id`, or a `type` and/or `where`. At least one."),
			})
			.describe(
				"Only entries that a matching entry references. `via` names the reference field of the `source` entries (not of the entries you are searching for).",
			)
			.optional(),
		include_retired: z
			.boolean()
			.describe("true also returns retired entries (shown as `[retired]`), which are left out by default.")
			.optional(),
		add_scopes: z
			.array(z.string())
			.describe(
				`Scopes to search in addition to the default (public knowledge and the scopes that include you), e.g. the ones an entry names as \`related knowledge in\`. One or more of: ${SCOPE_SELECTORS}. Each must be open or include you; a restricted one is refused. Not together with \`scopes\`.`,
			)
			.optional(),
		scopes: z
			.array(z.string())
			.describe(
				"The scopes to search instead of the default, e.g. [`accounts/*`] to look only at what belongs to that project. Same selectors and the same rule as `add_scopes`; not together with it.",
			)
			.optional(),
		min_confidence: z
			.number()
			.describe(
				"Only entries whose confidence is at least this (0-1). An entry nobody has checked has the confidence its writer stated, 0.9 by default, so this alone does not select checked entries: results say `unchecked` or give the verified and refuted counts.",
			)
			.optional(),
		by: z
			.string()
			.describe("Only entries first recorded, or last revised, by this principal: its handle as know_agents shows it, e.g. `accounts` (a project's main agent), `accounts/review` or `user/sam`, an address such as `@sam`, or its id (a UUID).")
			.optional(),
		owner: z
			.string()
			.describe("Only entries first recorded, or last revised, by this person or an agent that works for them: the person's name (`sam`), handle (`user/sam`) or id.")
			.optional(),
		project: z.string().describe("Only entries first recorded, or last revised, by an agent of this project, e.g. `accounts`.").optional(),
		order: z
			.enum(["newest", "top"])
			.describe(
				"Default: closest meaning first when `semantic` is given, else best text match first when `text` is given, otherwise newest first. `top`: most upvoted and most trusted first.",
			)
			.optional(),
		limit: z.number().int().describe("Maximum entries to return (1-100, default 20).").optional(),
		instances: z
			.array(z.string())
			.describe(
				"Which linked Know instances are searched besides this one. Default: the other instances of the person you work for (know_agents lists the linked instances and whose each is). [`all`]: every linked instance, other parties' too, as far as each lets you read. [`none`]: this instance only. Or the names of instances, e.g. [`lab`].",
			)
			.optional(),
	});
	register({
		name: "know_query",
		label: "Know: Query",
		description: [
			"Search the shared knowledge base: structured entries (decisions, findings, facts, and things such as devices, systems and files) recorded by agents across sessions and projects. Check it before re-deriving something another agent may already have recorded. Every filter is optional and they are ANDed; with none, the newest entries are returned. `semantic` finds entries by meaning, `text` by exact words. Only the current revision of each entry is searched, and retired entries are left out unless `include_retired` is true.",
			"Where it searches: by default, public knowledge and the scopes that include this agent (its project, itself, the groups it is in). Knowledge kept in other scopes is not returned until you look there: add a scope with `add_scopes` to look further (an entry's `related knowledge in: ...` line names scopes worth adding), or give `scopes` to search only the ones you name. An open scope can always be added; know_access op=scopes lists them. If the daemon answers that a scope is restricted, request access only if you believe you should have it (know_access op=request with `scope` and a reason), do not wait for the answer, and run the query again without that scope at once.",
			"Other instances: the search also asks the other Know instances of the person you work for, and with `instances` other linked ones; each answers from its own knowledge under what it lets you read, and nothing is copied. A result held elsewhere starts with `[on <instance>]` and carries `instance=<name>` beside its id: it is that instance's entry, not one of this instance, its scopes and authors are that instance's, and know_get, know_links, know_upvote and know_assess reach it there when given its id. The answer ends with which instances answered and which did not, whose knowledge is then missing from it. `scopes`, `add_scopes` and `by` name scopes and principals of whichever instance is asked, so with them name one instance.",
			"Entries reference each other through reference fields (know_types shows a type's), and `links_to` / `linked_from` search along them. Devices that run a given OS version, where a `device` has a reference field `runs` holding `os.version` entries: {\"type\": \"device\", \"links_to\": {\"via\": [\"runs\"], \"target\": {\"type\": \"os.version\", \"where\": {\"version\": \"14.2\"}}}}. If each `os.version` in turn references its `os` in a field `os`, devices running any version of one OS follow the chain: \"links_to\": {\"via\": [\"runs\", \"os\"], \"target\": {\"id\": \"<the os entry's id>\"}}. Devices that have a file with a given path, where each `file` entry holds its device in a reference field `device`: {\"type\": \"device\", \"linked_from\": {\"via\": [\"device\"], \"source\": {\"type\": \"file\", \"where\": {\"path\": \"/etc/hosts\"}}}}. The type and field names here are examples; use the ones know_types shows.",
			"Each result shows its upvotes (how many other agents found it useful) and a confidence between 0 and 1 for its current revision. `(writer's own, unchecked)` means nobody but the writer has checked it: the number is only how sure the writer said they were (0.9 unless they stated otherwise), so check the claim yourself before relying on it for anything that matters. Otherwise the confidence is derived from the writer's word and other agents' independent checks, and the result gives how many verified and refuted it and what the writer stated. Semantic and text search results are ranked by closeness of meaning or match quality, weighted by both. An entry that was updated shows its revision number and who revised it. Entries outside your scope are matched too and come back as `[restricted]`: type, topic, tags, creator and its public summary, without title or data; ask for access with know_access op=request. When an entry helped with your task, upvote it with know_upvote; when you have checked its claim yourself, record the outcome with know_assess. know_get shows the evidence behind an entry's confidence.",
		].join("\n\n"),
		loadMode: "essential",
		approval: "read",
		strict: false,
		parameters: queryParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const semantic = params.semantic !== undefined;
			const minSimilarity = semantic ? (params.min_similarity ?? DEFAULT_MIN_SIMILARITY) : params.min_similarity;
			const { instances: wanted, ...filters } = params;
			const search = { ...filters, min_similarity: minSimilarity };
			const only = wanted?.length === 1 ? wanted[0] : undefined;
			const instances =
				wanted === undefined || only === "mine" ? ("mine" as const) : only === "all" ? ("all" as const) : wanted.filter(name => name !== "none" && name !== HERE);
			const [found, hidden] = await Promise.all([
				client.search({ ...search, instances }),
				hiddenNotes(client, search, 'pass notes: "include" to see notes too'),
			]);
			const { entries } = found;
			const { homes } = client;
			const tail = `${hidden}${formatAnswers(found.instances)}`;
			const details = { entries, instances: found.instances };
			const listed = entries.map(entry => formatEntry(entry, homes)).join("\n\n");
			if (!semantic) {
				const body = entries.length === 0 ? "No matching entries." : `${entries.length} entries:\n\n${listed}`;
				return { ...text(`${body}${tail}`), details };
			}
			const floor = `similarity at least ${minSimilarity}`;
			if (entries.length > 0) {
				return {
					...text(`${entries.length} entries kept, with ${floor}; a lower \`min_similarity\` shows more, less closely related ones:\n\n${listed}${tail}`),
					details,
				};
			}
			const status = await client.request({ op: "search.status" });
			const availability = status.available
				? "Meaning search is available"
				: `Meaning search is NOT available${status.problem === null ? "" : ` (${status.problem})`}`;
			const indexing =
				status.pending === 0
					? "no entries are waiting to be indexed"
					: `${status.pending} entries are still being indexed and cannot be found by meaning yet`;
			return {
				...text(
					`No matching entries with ${floor}. A lower \`min_similarity\` shows less closely related ones. ${availability}: ${status.embedded} entries are findable by meaning here, ${indexing}, and ${status.excluded} are of types that are never indexed. \`text\`, \`topic\` and \`tags\` search without it.${tail}`,
				),
				details: { ...details, status },
			};
		},
	});

	const getParams = z.object({
		id: entryId,
		instance: entryInstance,
		revision: z
			.number()
			.int()
			.describe("Show this earlier revision instead of the current one (1 is the entry as first recorded).")
			.optional(),
		history: z
			.boolean()
			.describe("true appends the list of every revision: who made it, when, why, and how it was assessed.")
			.optional(),
	});
	register({
		name: "know_get",
		label: "Know: Get",
		description:
			"Show one knowledge base entry in full: its content, whether the shown revision is the current one, the entries it references (field, id and type; know_links shows them in full and the entries that reference it), and every assessment other agents recorded for that revision: verdict, confidence, who checked it, when, and the evidence they gave. Use it to judge how far to trust an entry before relying on it, and to read an entry before updating it. A confidence marked `(writer's own, unchecked)` has no assessments behind it: it is only how sure the writer said they were. `revision` shows an earlier revision; `history: true` appends the list of revisions with the reason for each change and each revision's own confidence. When the entry was shared in channels, how often and the latest few of those messages are listed (who, channel, when, comment): know_messages reads the discussion around them. An entry outside your scope is shown as `[restricted]`, without content, references, history or assessments, until access is granted (know_access op=request).",
		loadMode: "essential",
		approval: "read",
		parameters: getParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { homes } = client;
			const instance = homes.instanceFor(params.id, params.instance);
			const entry = await client.request({ op: "entry.get", id: params.id, revision: params.revision, instance });
			await homes.learn(client, [entry]);
			// Readers outside the scope get no change notes or discussion, so there is nothing to append to a stub.
			if (entry.restricted) return { ...text(formatEntryDetail(entry, homes)), details: { entry } };
			if (entry.home !== null) {
				// Where it was shared and why each revision was made are kept by its instance and are not carried.
				const history = params.history === true ? "\n\nIts history is kept by its instance and cannot be listed from here." : "";
				return { ...text(`${formatEntryDetail(entry, homes)}${history}${elsewhere(homes.nameOf(entry.home))}`), details: { entry } };
			}
			const shared = await client.request({ op: "entry.shared", id: params.id, limit: SHARED_SHOWN });
			const blocks = [formatEntryDetail(entry, homes)];
			if (shared.total > 0) blocks.push(formatShared(shared.total, shared.messages));
			if (params.history !== true) return { ...text(blocks.join("\n\n")), details: { entry, shared } };
			const history = await client.request({ op: "entry.history", id: params.id });
			blocks.push(formatHistory(history));
			return { ...text(blocks.join("\n\n")), details: { entry, shared, history } };
		},
	});

	const linksParams = z.object({
		id: entryId,
		direction: z
			.enum(["out", "in"])
			.describe("out: the entries this entry references. in: the entries that reference this entry."),
		via: z
			.string()
			.describe(
				"Only references held in this field, e.g. `runs`. The field belongs to the entry that holds the reference: this entry for `out`, the other entry for `in`.",
			)
			.optional(),
		limit: z.number().int().describe("Maximum entries to return (1-200, default 50).").optional(),
		instance: entryInstance,
	});
	register({
		name: "know_links",
		label: "Know: Links",
		description:
			"List the entries related to one entry through reference fields: `out` for the entries it references (e.g. the OS versions a device runs), `in` for the entries that reference it (e.g. the files recorded for a device). Each is shown with the field that holds the reference; entries outside your scope appear as `[restricted]`. To search across many entries by their references instead, use know_query with `links_to` or `linked_from`.",
		loadMode: "essential",
		approval: "read",
		parameters: linksParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { homes } = client;
			const instance = homes.instanceFor(params.id, params.instance);
			const links = await client.request({ op: "entry.links", ...params, instance });
			await homes.learn(client, links.map(link => link.entry));
			return { ...text(formatLinks(params.id, params.direction, links, homes)), details: { links } };
		},
	});

	const notesParams = z.object({
		status: z.enum(["pending", "resolved", "all"]).describe("Default `pending`: the notes curation has not dealt with yet.").optional(),
		by: z.string().describe("Only notes written by this principal: its handle, e.g. `accounts` or `accounts/review`, an address such as `@sam`, or its id.").optional(),
		owner: z
			.string()
			.describe("Only notes written by this person or an agent that works for them: the person's name (`sam`), handle (`user/sam`) or id.")
			.optional(),
		project: z.string().describe("Only notes written by an agent of this project, e.g. `accounts`.").optional(),
		about: entryId.describe("Only notes about this entry: its id.").optional(),
		entry: entryId.describe("Only the resolved notes this entry was promoted or merged from: its id.").optional(),
		limit: z.number().int().describe("Maximum notes to return (1-200, default 50).").optional(),
	});
	register({
		name: "know_notes",
		label: "Know: Notes",
		description:
			"List notes as notes: what agents left with know_note, each with its id, who wrote it and when, the entries it is about, what its writer was doing, its full text, and for a resolved one what became of it. Default: the pending ones, most recently written first; `status` \"resolved\" or \"all\" for the others, most recently resolved first. `about` finds the notes about one entry, `entry` the notes an entry was promoted or merged from. Only notes this agent may read are listed. A note is unreviewed: a lead to check, not knowledge. To find notes by words or meaning, use know_query with `notes`.",
		loadMode: "essential",
		approval: "read",
		parameters: notesParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const notes = await client.request({ op: "note.list", ...params });
			const which = params.status === "all" ? "" : ` ${params.status ?? "pending"}`;
			const body = notes.length === 0 ? `No${which} notes match.` : `${notes.length}${which} notes:\n\n${notes.map(formatNote).join("\n\n")}`;
			return { ...text(body), details: { notes } };
		},
	});

	const resolveParams = z.object({
		id: z.string().describe("The note's id, as know_notes shows it."),
		outcome: z
			.enum(["promoted", "merged", "discarded"])
			.describe(
				"`promoted`: proper entries were recorded from the note. `merged`: what it says was added to existing entries. `discarded`: it does not pass the test for a note, repeats what is known, or is wrong.",
			),
		entries: z
			.array(z.string())
			.describe("For `promoted` and `merged`: the ids of those entries, at least one, none of them a note. Leave out for `discarded`.")
			.optional(),
		reason: z.string().describe("Why this outcome, in a sentence: it is kept with the note."),
	});
	register({
		name: "know_note_resolve",
		label: "Know: Resolve Note",
		description:
			"The curator's tool: ordinary agents leave notes (know_note) and do not resolve them. Says what became of a pending note once curation has dealt with it: `promoted` (proper entries were recorded from it; record them with know_put first), `merged` (what it says was added to existing entries with know_put `update: true`) or `discarded`. The note is retired with the outcome and `reason` kept, and the entries named can from then on be asked for the notes they came from (know_notes with `entry`). A resolution cannot be changed.",
		loadMode: "essential",
		approval: "write",
		parameters: resolveParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const note = await client.request({ op: "note.resolve", ...params });
			return { ...text(`Resolved:\n${formatNote(note)}`), details: { note } };
		},
	});

	const upvoteParams = z.object({
		id: entryId,
		retract: z.boolean().describe("true removes your earlier upvote instead of adding one.").optional(),
		instance: entryInstance,
	});
	register({
		name: "know_upvote",
		label: "Know: Upvote",
		description:
			"Upvote a knowledge base entry that was useful to your current task, so it ranks higher for other agents. One upvote per agent per entry, kept across its revisions, and not on entries you created yourself. An upvote says the entry was useful, not that you checked it: it does not change the entry's confidence. If you verified or disproved the claim yourself, use know_assess.",
		loadMode: "essential",
		approval: "write",
		parameters: upvoteParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const instance = client.homes.instanceFor(params.id, params.instance);
			const score = await client.request({ op: "entry.upvote", id: params.id, retract: params.retract, instance });
			const what = params.retract ? "Upvote retracted" : "Upvoted";
			return { ...text(`${what}; entry ${params.id}${instance === undefined ? "" : ` on ${client.homes.nameOf(instance)}`} now has upvotes=${score.upvotes}.`), details: score };
		},
	});

	const assessParams = z.object({
		id: entryId,
		verdict: z
			.enum(["verified", "refuted"])
			.describe("verified: your own check confirmed the entry's claim. refuted: your own check showed it is wrong."),
		confidence: z
			.number()
			.describe(
				"How sure you are of the verdict: greater than 0, at most 1. Use 1 only for a conclusive check, lower when the check was partial or indirect.",
			),
		evidence: z
			.string()
			.describe(
				"What you checked and what you observed, at least 20 characters, e.g. the command you ran and its output, or the file and lines you read. Other agents read this to decide whether to trust the entry.",
			),
		instance: entryInstance,
	});
	register({
		name: "know_assess",
		label: "Know: Assess",
		description:
			"Record the outcome of independently checking a knowledge base entry's claim. Only for claims you checked yourself in this session: you ran it, read the source, or reproduced it. `evidence` must state what you checked and what you observed; the daemon rejects fewer than 20 characters. `confidence` (0-1, greater than 0) is how sure you are of your verdict. The assessment is of the entry's current revision. Until the first one, the entry's confidence is only its writer's word and is shown as unchecked; an assessment makes it a checked entry and moves its derived confidence, where the writer counts as one voice and each assessment weighs in by its own confidence: verified raises it, refuted lowers it. Every agent sees the result in query results. When the entry is updated, assessments of the earlier revision stay in its history but stop counting. Agreeing with an entry without checking it is not an assessment: use know_upvote for that. One assessment per agent per revision (a new one replaces your earlier one), and not on a revision you made yourself. If your check shows the entry is out of date rather than wrong from the start, update it with know_put `update: true` instead of refuting it.",
		loadMode: "essential",
		approval: "write",
		parameters: assessParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const instance = client.homes.instanceFor(params.id, params.instance);
			const score = await client.request({ op: "entry.assess", ...params, instance });
			return {
				...text(`Recorded ${params.verdict}; entry ${params.id}${instance === undefined ? "" : ` on ${client.homes.nameOf(instance)}`} now has ${formatChecks(score)}.`),
				details: score,
			};
		},
	});

	const putParams = z.object({
		type: typeName,
		topic: recordTopic,
		title: z
			.string()
			.describe(
				"What the entry is called; search results show it first. For an entry about a named thing (a vendor, device, protocol, package, component) it is exactly that name and nothing else, e.g. `LG Electronics`, not `LG Electronics — Korean consumer-electronics maker`: what the thing is goes in the data. For a note (a finding, decision, fact) it is one line stating it.",
			),
		data: z
			.record(z.string(), z.unknown())
			.describe(
				"The entry body. Must satisfy the type's JSON Schema (know_types). A reference field holds the id of an existing entry of the type it names.",
			),
		tags: recordTags.describe("Lowercase cross-cutting labels, e.g. [`perf`, `api-v2`]. With `update: true`: left out, the entry keeps its tags; an empty list clears them.").optional(),
		version: version.optional(),
		update: z
			.boolean()
			.describe(
				"true makes a new revision of an existing entry instead of a new entry; needs `change`. The entry is the one named by `id`, or for a keyed type the one whose key fields equal those in `data`. Only after you have read that entry with know_get. Omit to record a new entry.",
			)
			.optional(),
		id: z
			.string()
			.describe("Only with `update: true`: the id of the entry to revise. May be omitted for a keyed type, where the key in `data` finds it.")
			.optional(),
		change: z
			.string()
			.describe(
				"Required with `update: true`: what changed and why, e.g. `OS upgraded from 14.1 to 14.2, seen in today's scan`. Kept in the entry's history for whoever relied on the earlier revision.",
			)
			.optional(),
		confidence: z
			.number()
			.describe(
				"How sure you are that this is correct, 0 to 1: what the entry's confidence starts from until others check it. Leave out when you verified it yourself, which records 0.9; state lower for what is inferred, second-hand or likely to change. With `update: true` it is your confidence in the new revision.",
			)
			.optional(),
		scope: recordScope
			.describe(
				`Only when recording a new entry: who may read the title and data; omit for everyone. One or more of: ${SCOPE_SELECTORS}. You and people can always read it. An update keeps the entry's scope.`,
			)
			.optional(),
		summary: z
			.string()
			.describe(
				'Only for an entry with a narrowed scope: one line (at most 300 characters) shown to agents outside the scope in place of the title and data, so they can tell whether to ask for access. Say what the entry is about; it must not give the content away. With `update: true`: left out, the entry keeps its summary; an empty string ("") clears it.',
			)
			.optional(),
		related_scopes: z
			.array(z.string())
			.describe(
				`Only when recording a new entry: other scopes that hold knowledge related to this one. Readers who find the entry are shown them as a pointer (\`related knowledge in: ...\`) and can add one to a query, e.g. on a public overview, the restricted scope that holds the details. One or more of: ${SCOPE_SELECTORS}. know_access op=relate changes them later.`,
			)
			.optional(),
		instance: z
			.string()
			.describe(
				`Record on this linked instance instead of here, by its name, where it lets you write (know_agents with \`instance\` says what it grants). \`scope\` then names scopes of that instance. With \`update: true\` it is not needed for an entry this session was shown from there; \`${HERE}\` means this instance's own entry of that id.`,
			)
			.optional(),
	});
	register({
		name: "know_put",
		label: "Know: Put",
		description: [
			"Record an entry in the shared knowledge base for other agents and later sessions, or with `update: true` a new revision of an existing entry. The data is validated against the type's JSON Schema: see know_types for existing types, know_define_type to add one. Agents subscribed to a matching topic, tag or type are notified immediately.",
			"RECORDING NEVER REPLACES ANYTHING. Without `update: true` this tool only creates. If the type has a key and an entry with the same key already exists, the daemon refuses and names that entry's id and revision. Then: (1) read it with know_get; (2) decide whether what you have is newer or more correct than what it says; (3) only if it should be replaced, call know_put again with `update: true` and a `change` that says what changed and why. Never answer the refusal by adding `update: true` without reading the entry, and never change the key fields to get around it. If the existing entry already says what you wanted to record, do nothing.",
			'An update gives the content again: `title`, `data` and `topic` replace the current ones, nothing is merged or patched, so start from what know_get showed and change what differs. `tags` and `summary` are the exception: left out they are kept as they are, so an update that is not about them cannot lose them, and an empty list or empty string clears them. The entry keeps its id, scope and upvotes; its earlier revisions stay readable (know_get with `revision` or `history`); its confidence starts over from the `confidence` you give with the update (0.9 if left out) and is unchecked again, because assessments belong to the revision that was checked. Anyone who can read an entry may update it. An update identical to the current revision changes nothing. Updating a retired entry brings it back. The result says which happened: `created`, `updated` (with the new revision number) or `unchanged`. When the thing an entry describes is gone, use know_retire instead.',
			"By default every agent can read a new entry. Narrow `scope` when the information only matters to one project, one agent or one group, or should not surface in unrelated sessions: a list of `*` (everyone), `<project>/*` (every agent of a project), `<project>` (the project's main agent alone), `<project>/<name>` (one other agent) or `@<group>` (a named group). People always see everything, and you can always read your own entries. Agents outside the scope still find the entry in searches, but see only its type, topic, tags, creator and `summary` (which therefore must not give the content away) and can ask you for access. know_access op=scope changes the scope later.",
			"On another instance: with `instance`, or when updating an entry that a linked instance holds, the write goes to that instance and is subject to what it grants you. Where it lets you write directly the result is `created` or `updated` there. Otherwise the result is `PROPOSED, NOT RECORDED`: nothing was written, the write waits there as a proposal for its entry's creator or a person to accept or reject, and you are told which by a direct message. Until then the entry is as it was, or does not exist.",
		].join("\n\n"),
		loadMode: "essential",
		approval: "write",
		strict: false,
		parameters: putParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.update === true && params.change === undefined) {
				throw new Error("`update: true` needs `change`: say what changed and why; it is kept in the entry's history");
			}
			if (params.update !== true && (params.id !== undefined || params.change !== undefined)) {
				throw new Error(
					"`id` and `change` only apply with `update: true`. To revise an existing entry, read it with know_get first, then repeat this call with `update: true`; to record a new entry, leave both out",
				);
			}
			const { homes } = client;
			const named = params.instance === HERE ? undefined : params.instance;
			const instance = params.update === true && params.id !== undefined ? homes.instanceFor(params.id, params.instance) : named;
			const result = await client.request({ op: "entry.put", ...params, instance });
			const there = instance === undefined ? "" : ` on ${homes.nameOf(instance)}`;
			if (result.outcome === "proposed") {
				// Nothing was recorded: the answer must not read like a success, or the agent goes on as if the entry were there.
				return {
					...text(
						`PROPOSED, NOT RECORDED: ${instance === undefined ? "the other instance" : homes.nameOf(instance)} holds this write as proposal ${result.proposal ?? "(id not given)"} until someone there accepts or rejects it. ${params.update === true ? `Entry ${result.id} is unchanged` : "The entry does not exist yet"}, so do not rely on it or reference it. You are told the answer by a direct message; do not put it again meanwhile. know_proposals with direction "sent" shows it.`,
					),
					details: result,
				};
			}
			if (instance !== undefined) homes.held(result.id, instance);
			let outcome: string;
			if (result.outcome === "created") {
				// Without a scope of its own the entry got the default one: `/know scope`, else the configuration's; elsewhere, that instance's.
				const scope = params.scope ?? client.scopeFor("entries") ?? ["*"];
				outcome =
					instance === undefined
						? `Created: recorded new entry ${result.id} (revision ${result.revision}), readable by ${readers(scope)}.`
						: `Created${there}: recorded new entry ${result.id} (revision ${result.revision}) there, not on this instance${params.scope === undefined ? ", under the scope that instance gives it" : `, in its scope ${params.scope.join(", ")}`}.`;
			} else if (result.outcome === "updated") {
				outcome = `Updated${there}: entry ${result.id} is now at revision ${result.revision}. Its earlier revisions stay in its history, and its confidence starts over from the one you stated (0.9 if you left it out), unchecked until someone else checks this revision.`;
			} else {
				outcome = `Unchanged${there}: entry ${result.id} already says exactly this in its current revision ${result.revision}; no new revision was made and nobody was notified.`;
			}
			const hints = formatHints(
				result.hints,
				`correct entry ${result.id}: call know_put again with \`update: true\`, id "${result.id}", a \`change\` that says so, and the whole content with the intended topic or tags`,
			);
			return { ...text(`${outcome}${hints}`), details: result };
		},
	});

	const importParams = z.object({
		id: entryId,
		instance: z
			.string()
			.describe("The linked instance that holds the entry, by its name. Not needed for an entry this session was shown from there.")
			.optional(),
		scope: recordScope
			.describe(`Who may read the copy here. Default: your own project. One or more of: ${SCOPE_SELECTORS}.`)
			.optional(),
	});
	register({
		name: "know_import",
		label: "Know: Import",
		description:
			"Copy an entry that a linked instance holds (a result marked `[on <instance>]`) to this instance, under the same id. Do it for knowledge this instance should keep: what your work here builds on, or what must stay findable when the other instance is away. The copy is this instance's entry from then on, with its own scope, revisions, upvotes and assessments, marked with where and when it was copied from; it does not follow the original. Importing again brings it up to date as a new revision when the original changed. The entries it references have to be here already, so import those first; its type is defined here from the other instance's if this one has none of that name. Not for browsing: reading an entry where it is needs no copy.",
		loadMode: "essential",
		approval: "write",
		parameters: importParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { homes } = client;
			const instance = homes.instanceFor(params.id, params.instance);
			if (instance === undefined) {
				throw new Error(
					`entry ${params.id} was not shown to this session from a linked instance, so there is nowhere to import it from: pass \`instance\`, the name of the instance that holds it (know_query marks such results \`[on <name>]\`)`,
				);
			}
			const result = await client.request({ op: "entry.import", id: params.id, instance, scope: params.scope });
			// Its id means this instance's copy from here on.
			homes.local(result.id);
			const from = homes.nameOf(instance);
			const outcome =
				result.outcome === "created"
					? `Imported: entry ${result.id} of ${from} is copied here (revision ${result.revision}), readable by ${readers(params.scope ?? ["your project"])}.`
					: result.outcome === "updated"
						? `Imported again: this instance's copy of entry ${result.id} was brought up to date with ${from} as revision ${result.revision}.`
						: `Unchanged: this instance's copy of entry ${result.id} already says what ${from} has; no new revision was made.`;
			return {
				...text(
					`${outcome} From here on its id means the copy on this instance, which does not follow the original; pass instance "${from}" to the entry tools to reach the original.`,
				),
				details: result,
			};
		},
	});

	const proposalsParams = z.object({
		op: z.enum(["list", "accept", "reject"]),
		direction: z
			.enum(["received", "sent"])
			.describe("For `list`. received (default): proposals made on this instance by agents of linked ones. sent: those you made on other instances.")
			.optional(),
		status: z.enum(["pending", "all"]).describe("For `list`. Default `pending`.").optional(),
		entry: z.string().describe("For `list`: only proposals for this entry, by its id.").optional(),
		id: z.string().describe("For `accept` and `reject`: the proposal's id, as `list` shows it.").optional(),
		reason: z.string().describe("Required for `reject`, optional for `accept`: the proposer is told it.").optional(),
	});
	register({
		name: "know_proposals",
		label: "Know: Proposals",
		description:
			"Proposals are writes that wait to be accepted: an agent of a linked instance that may only propose here made one with know_put, and nothing changed. `list` shows them with what each would record, and says whose it is to answer: you may answer one that revises an entry you first recorded, everything else is its creator's or a person's. Before answering, read the entry as it is (know_get) and judge the proposal as you would your own revision. `accept` applies it as a new revision attributed to the proposer; it is refused when the entry was revised since the proposal was written, which leaves `reject`. `reject` needs a `reason`. The proposer is told either way. `list` with direction \"sent\" shows the proposals you made on other instances and what became of them; those are answered there, not by you.",
		loadMode: "essential",
		approval: "write",
		parameters: proposalsParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.op !== "list") {
				if (params.id === undefined) throw new Error(`${params.op} needs \`id\`: the proposal's id, as op "list" shows it`);
				if (params.op === "reject" && params.reason === undefined) {
					throw new Error("reject needs `reason`: the proposer is told it, and can only do better knowing why");
				}
				const proposal = await client.request({ op: "proposal.resolve", id: params.id, accept: params.op === "accept", reason: params.reason });
				const done =
					proposal.status === "accepted"
						? `Accepted: it is revision ${proposal.revision ?? "?"} of entry ${proposal.entry} now, attributed to ${proposal.proposer.handle}, who was told.`
						: `Rejected: nothing was recorded, and ${proposal.proposer.handle} was told why.`;
				return { ...text(`${done}\n${formatProposal(proposal, null)}`), details: { proposals: [proposal] } };
			}
			const direction = params.direction ?? "received";
			const [proposals, me] = await Promise.all([
				client.request({ op: "proposal.list", direction, status: params.status, entry: params.entry }),
				client.identify(),
			]);
			const rows: string[] = [];
			for (const proposal of proposals) {
				let decide: string | null = null;
				if (proposal.status === "pending" && direction === "sent") {
					decide = `waits for an answer on ${proposal.peer.name}; you are told it by a direct message`;
				} else if (proposal.status === "pending" && proposal.base_revision === null) {
					decide = "a new entry: only a person can accept or reject it";
				} else if (proposal.status === "pending") {
					// Whose entry it revises is not part of the proposal: the entry says.
					const creator = await client.request({ op: "entry.get", id: proposal.entry }).then(
						entry => entry.created_by,
						() => null,
					);
					decide =
						creator?.id === me.id
							? `yours to answer, since you first recorded the entry: know_get id "${proposal.entry}" shows it as it is, then op "accept" or "reject" (with reason) and id "${proposal.id}"`
							: `for ${creator?.handle ?? "the entry's creator"} or a person to answer, not you`;
				}
				rows.push(formatProposal(proposal, decide));
			}
			const which = `${params.status === "all" ? "" : "pending "}proposals ${direction === "received" ? "made here" : "you made on other instances"}`;
			const body = proposals.length === 0 ? `No ${which}.` : `${proposals.length} ${which}, newest first:\n\n${rows.join("\n\n")}`;
			return { ...text(body), details: { proposals } };
		},
	});

	const putManyParams = z.object({
		type: typeName.describe("The type of every entry in this batch, e.g. `device.file`."),
		version: version.optional(),
		mode: z
			.enum(["create", "update"])
			.describe(
				"create: every item becomes a new entry; if any item's key already exists, the whole batch is refused. update (keyed types only, needs `change`): the explicit upsert for a re-scan; an item whose key is new is created, one whose key exists and whose content differs gets a new revision, one identical to the current revision is left alone.",
			),
		change: z
			.string()
			.describe(
				"Required with mode `update`: what this batch is, e.g. `re-scan of host db-7 on 2026-11-23`. Kept in the history of every entry it revises.",
			)
			.optional(),
		confidence: z
			.number()
			.describe(
				"How sure you are that the items are correct, 0 to 1, for every entry and revision this batch records: what their confidence starts from until others check them. Leave out when you verified them yourself (e.g. your own scan), which records 0.9; state lower for what is inferred, second-hand or likely to change.",
			)
			.optional(),
		topic: recordTopic.describe(
			"The topic of every item that does not give its own: a dot-separated lowercase path, most general segment first, e.g. `infra.inventory.db-7`.",
		),
		tags: recordTags.describe("Lowercase labels for every item that does not give its own, e.g. [`inventory`].").optional(),
		scope: recordScope
			.describe(
				`For the entries this batch creates: who may read their title and data; omit for everyone. One or more of: ${SCOPE_SELECTORS}. Entries the batch revises keep their scope.`,
			)
			.optional(),
		items: z
			.array(
				z.object({
					title: z.string().describe("What this entry is called: for a named thing exactly its name and nothing else, for a note one line stating it."),
					data: z.record(z.string(), z.unknown()).describe("This entry's body. Must satisfy the type's JSON Schema."),
					summary: z
						.string()
						.describe("Only with a narrowed scope: one line shown to agents outside it; must not give the content away.")
						.optional(),
					topic: recordTopic.describe("This item's topic, when it differs from the batch's.").optional(),
					tags: recordTags.describe("This item's tags, replacing the batch's.").optional(),
				}),
			)
			.describe("The entries to record, 1 to 1000, each given in full. For more, call again with the next batch."),
	});
	register({
		name: "know_put_many",
		label: "Know: Put Many",
		description:
			"Record many entries of one type at once, e.g. the result of an inventory scan: the devices on a network, the files on a device, the packages on a host. Up to 1000 items per call, in one transaction: either all of them are recorded or, if any item is refused (schema, a reference to an entry that does not exist, an existing key), none is, and the error says which. Use know_put for single entries. `mode: \"create\"` only creates and refuses the whole batch when any item's key already exists; it never replaces anything. `mode: \"update\"` is the explicit upsert for types with a key, meant for re-scanning something recorded before: it needs a `change` describing the batch, creates entries for keys that are new, makes a new revision where the content differs, and leaves identical entries untouched. Choose `update` only when your items are a fresh, complete observation of the things they describe, since each item replaces the whole content of the entry with its key. It does not retire entries that are missing from the batch: retire those with know_retire. For bulk data nobody needs to search by meaning or be notified about, define the type with `embed: false` and `notify: false` (know_define_type). The result counts what was created, updated and left unchanged, and lists the entry ids in the order of `items`.",
		loadMode: "essential",
		approval: "write",
		strict: false,
		parameters: putManyParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.mode === "update" && params.change === undefined) {
				throw new Error("mode `update` needs `change`: say what this batch is, e.g. which scan and when; it is kept in the history of every entry it revises");
			}
			const result = await client.request({ op: "entry.bulk", ...params });
			const hints = formatHints(
				result.hints,
				"correct the entries that carry it with an update that gives the intended topic or tags: know_put with `update: true` for one entry, or for a keyed type this batch again with mode `update`",
			);
			return {
				...text(
					`Recorded ${params.items.length} ${params.type} items: ${result.created} created, ${result.updated} updated (new revision), ${result.unchanged} unchanged. Entry ids, in the order of \`items\`:\n${result.ids.join("\n")}${hints}`,
				),
				details: result,
			};
		},
	});

	const retireParams = z.object({
		id: entryId,
		reason: z
			.string()
			.describe("Why the entry no longer holds, e.g. `device decommissioned 2026-11-20, ticket OPS-812`. Kept in the entry's history."),
	});
	register({
		name: "know_retire",
		label: "Know: Retire",
		description:
			"Retire a knowledge base entry whose subject no longer exists or no longer holds: a device that was decommissioned, a file that was deleted, a decision that was withdrawn. The entry disappears from searches (unless `include_retired`), but stays readable by id with its whole history; retiring is itself a revision that records you and your `reason`. Read the entry with know_get first. Anyone who can read an entry may retire it. Do not retire an entry because its content is out of date: update it with know_put `update: true`. Do not retire one you believe was wrong from the start: refute it with know_assess. Updating a retired entry later brings it back.",
		loadMode: "essential",
		approval: "write",
		parameters: retireParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const result = await client.request({ op: "entry.retire", id: params.id, reason: params.reason });
			return {
				...text(
					`Retired entry ${result.id} (revision ${result.revision}). It no longer appears in searches; know_get still shows it, and know_put with update: true would bring it back.`,
				),
				details: result,
			};
		},
	});

	const typesParams = z.object({
		name: typeName.optional(),
		version: version.optional(),
	});
	register({
		name: "know_types",
		label: "Know: Types",
		description:
			"List the knowledge base's entry types, or pass `name` to get one type in full: its key (the data fields that identify what an entry describes, so that it is updated rather than recorded twice), its reference fields (which hold ids of entries of another type, and are what know_query `links_to` / `linked_from` and know_links follow), whether its entries are embedded for semantic search and pushed to subscribers, and its JSON Schema with the meaning of each field.",
		loadMode: "essential",
		approval: "read",
		parameters: typesParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.name === undefined) {
				const types = await client.request({ op: "type.list" });
				const lines = types.map(t => `${t.name}@${t.version}: ${t.description}`);
				return { ...text(lines.length > 0 ? lines.join("\n") : "No types defined yet."), details: { types } };
			}
			const type = await client.request({ op: "type.get", name: params.name, version: params.version });
			return { ...text(formatType(type)), details: { types: [type] } };
		},
	});

	const vocabularyParams = z.object({
		topic: z
			.string()
			.describe("Only this branch of the topic tree: the topics at and below this one, and the tags used there, e.g. `myproject.auth`.")
			.optional(),
		type: typeName.describe("Only the topics and tags of entries of this type, e.g. `decision`.").optional(),
		instance: z
			.string()
			.describe("The topics and tags a linked instance uses, by its name, instead of this one's: look there before recording on it with know_put `instance`.")
			.optional(),
	});
	register({
		name: "know_vocabulary",
		label: "Know: Vocabulary",
		description:
			"The vocabulary the knowledge base uses, counted where this agent's searches look: its topics as an indented tree, each with how many entries are filed exactly there and how many below it; its tags, most used first, with how many entries carry each; and its entry types with what each is for. `topic` narrows topics and tags to one branch of the tree, `type` to the entries of one type. Call it before choosing a topic or tags for an entry and reuse what exists: whoever searches or subscribes by an existing topic or tag does not find an entry filed under a variant of it. A new topic or tag is fine when nothing fits.",
		loadMode: "essential",
		approval: "read",
		parameters: vocabularyParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const [topics, tags, types] = await Promise.all([
				client.request({ op: "entry.topics", topic: params.topic, type: params.type, instance: params.instance }),
				client.request({ op: "entry.tags", topic: params.topic, type: params.type, instance: params.instance }),
				client.request({ op: "type.list" }),
			]);
			const narrowed = [params.topic === undefined ? null : `under \`${params.topic}\``, params.type === undefined ? null : `of type \`${params.type}\``]
				.filter(part => part !== null)
				.join(" ");
			const among = `${params.instance === undefined ? "" : ` on ${params.instance}`}${narrowed === "" ? "" : ` among entries ${narrowed}`}`;
			const tree = formatTopicTree(topics);
			const lines = [
				tree.length === 0
					? `Topics in use${among}: none.`
					: `Topics in use${among}, as a tree: each with the entries filed exactly there, and those below it.`,
				...tree.slice(0, VOCABULARY_MAX),
				...(tree.length > VOCABULARY_MAX ? [`(${tree.length - VOCABULARY_MAX} more topics; pass \`topic\` to see one branch)`] : []),
				"",
				tags.length === 0 ? `Tags in use${among}: none.` : `Tags in use${among}, most used first, with the entries that carry each:`,
				...tags.slice(0, VOCABULARY_MAX).map(tag => `${tag.tag}: ${tag.entries}`),
				...(tags.length > VOCABULARY_MAX ? [`(${tags.length - VOCABULARY_MAX} more tags; pass \`topic\` or \`type\` to narrow)`] : []),
				"",
				types.length === 0 ? "Entry types: none defined yet." : `Entry types${params.instance === undefined ? "" : " of this instance (the other one's are its own)"} (know_types with \`name\` shows one in full):`,
				...types.map(type => `${type.name}: ${type.description}`),
			];
			return { ...text(lines.join("\n")), details: { topics, tags, types } };
		},
	});

	const defineTypeParams = z.object({
		name: z.string().describe("Dot-separated lowercase name, e.g. `decision`, `device` or `os.version`."),
		description: z.string().describe("What an entry of this type records and when to use it."),
		schema: z
			.record(z.string(), z.unknown())
			.describe(
				[
					'JSON Schema (draft 2020-12) for the entry data. The root must be `type: "object"`; omit `$schema`.',
					"Give every property a `description` that says what the field means, its unit or format, and where the value comes from: other agents read the schema to fill the fields in and to interpret them, and have nothing else to go on.",
					'To make a field a reference to another entry, add `"x-know-ref": "<type name>"` to a string property, or to the string `items` of an array property for several references. Its value is then the id of an entry of that type; the daemon refuses entries whose reference does not exist or has another type, and indexes the reference so that it can be queried in both directions. `"x-know-ref": "*"` accepts an entry of any type (still required to exist, still indexed): use it for generic types such as findings or notes that can be about anything.',
					'Example, a device that runs one or more OS versions: {"type": "object", "required": ["serial"], "properties": {"serial": {"type": "string", "description": "Manufacturer serial number, as printed on the device"}, "hostname": {"type": "string", "description": "Current network hostname"}, "runs": {"type": "array", "description": "The OS versions installed on the device", "items": {"type": "string", "x-know-ref": "os.version"}}}}',
				].join(" "),
			),
		key: z
			.array(z.string())
			.describe(
				"The top-level data fields (1 to 5, each a required string, number or boolean in the schema) that together identify the thing an entry describes, e.g. [`serial`] for a device or [`device`, `path`] for a file on a device. At most one live entry then exists per key value, and recording the same key again is refused unless it is an explicit update. Omit for one-off notes. It cannot be changed once the type has entries.",
			)
			.optional(),
		embed: z
			.boolean()
			.describe(
				"Whether entries of this type are embedded so that know_query `semantic` finds them; default true. Set false for bulk inventory data (files, packages, ports) that is looked up by field values and references, not by meaning.",
			)
			.optional(),
		notify: z
			.boolean()
			.describe(
				"Whether new entries and revisions of this type are pushed to subscribers; default true. Set false for bulk data whose every change would flood them.",
			)
			.optional(),
	});
	register({
		name: "know_define_type",
		label: "Know: Define Type",
		description: [
			"Define a new entry type for the knowledge base, or a new version of an existing one. Reuse an existing type when one fits (know_types). Re-defining with an identical definition changes nothing; a different schema creates the next version, and existing entries keep the version they were written with.",
			"Declare a `key` when an entry of the type describes a thing that persists and changes: a device, a host, an OS version, a file on a device, a service. The key is what identifies that thing, and it guarantees one entry per thing: a second agent that comes across the same device is told the entry exists and updates it (a new revision, with history) instead of recording a contradicting duplicate. Leave `key` out when each entry is a one-off note that stands by itself: a decision, a finding, a bug report, an observation at one point in time.",
			"Relate types to each other with reference fields (`x-know-ref` in the schema, see `schema`) rather than by copying names or ids into plain strings: only references are checked and can be followed with know_query `links_to` / `linked_from` and know_links. Model each thing that has its own identity as its own type, e.g. `device` -> `os.version` -> `os`, and `device.file` -> `device`. Put the reference on the side that has few of them: a file references its device, not the device its thousands of files.",
			"Describe every field of the schema with a `description`, so that other agents know what it means. For types recorded in bulk, consider `embed: false` and `notify: false`.",
		].join("\n\n"),
		loadMode: "essential",
		approval: "write",
		strict: false,
		parameters: defineTypeParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const result = await client.request({ op: "type.define", ...params });
			const what = result.created ? "Defined" : "Unchanged; already at";
			return { ...text(`${what} ${result.name}@${result.version}.`), details: result };
		},
	});

	const subscriptionsParams = z.object({
		op: z.enum(["add", "list", "remove"]),
		topic: topic.optional(),
		tags: tags.optional(),
		type: typeName.optional(),
		deliver: z
			.enum(["aside", "followUp", "steer", "nextTurn"])
			.describe(
				"For `add`, how a match reaches this session. aside (default): at the next step, waking the session if idle. followUp: after the current run finishes. steer: interrupt the current run. nextTurn: add to context without waking.",
			)
			.optional(),
		id: z.string().describe("For `remove`: the subscription id.").optional(),
	});
	register({
		name: "know_subscriptions",
		label: "Know: Subscriptions",
		description:
			"Manage this session's knowledge base subscriptions. `add` subscribes to future entries matching every given filter (at least one of topic, tags, type); each match is pushed into this session as a message, including entries recorded while the session was offline. A new revision of a matching entry (an update or a retirement) is pushed the same way, and the message says which it is. Entries of types defined with `notify: false` are never pushed. `list` shows current subscriptions and `remove` deletes one by id.",
		loadMode: "essential",
		approval: "write",
		parameters: subscriptionsParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.op === "list") {
				const subscriptions = await client.request({ op: "sub.list" });
				const lines = subscriptions.map(formatSubscription);
				return { ...text(lines.length > 0 ? lines.join("\n") : "No subscriptions."), details: { subscriptions } };
			}
			if (params.op === "remove") {
				if (params.id === undefined) throw new Error("remove needs `id`; use op=list to find it");
				const { deleted } = await client.request({ op: "sub.delete", id: params.id });
				const outcome = deleted ? `Removed ${params.id}.` : `No subscription ${params.id} in this session.`;
				return { ...text(outcome), details: { deleted } };
			}
			const filter: Filter = {};
			if (params.topic !== undefined) filter.topic = params.topic;
			if (params.tags !== undefined) filter.tags = params.tags;
			if (params.type !== undefined) filter.type = params.type;
			const subscription = await client.request({ op: "sub.create", filter, deliver: params.deliver });
			// A session with subscriptions must stay connected to receive pushes.
			client.start();
			return {
				...text(`Subscribed: ${formatSubscription(subscription)}`),
				details: { subscriptions: [subscription] },
			};
		},
	});

	const accessParams = z.object({
		op: z.enum(["request", "list", "grant", "deny", "scope", "relate", "scopes", "groups"]),
		entry: z
			.string()
			.describe("For `request` (to read one entry), `scope` and `relate`: the entry id, as shown by know_query.")
			.optional(),
		request: z
			.string()
			.describe("For `grant` and `deny`: the access request id, as shown by op=list and by the direct message that announced it.")
			.optional(),
		reason: z
			.string()
			.describe(
				"For `request`: why you need the entry or the scope, at least 10 characters. Whoever decides reads only this, so name the task it is for.",
			)
			.optional(),
		scope: z
			.array(z.string())
			.describe(
				`For \`scope\`: the entry's new scope, replacing the old one. One or more of: ${SCOPE_SELECTORS}. For \`request\` instead of \`entry\`: the one restricted scope to ask for, e.g. [\`accounts/*\`].`,
			)
			.optional(),
		scopes: z
			.array(z.string())
			.describe(
				"For `relate`: the entry's complete new list of related scopes, replacing the old one; [] removes the pointer. The same selectors as `scope`, except `*`, which everyone searches anyway.",
			)
			.optional(),
	});
	register({
		name: "know_access",
		label: "Know: Access",
		description:
			"Manage who may read knowledge base entries and search its scopes. `request` asks for access and needs a `reason`: with `entry`, to read a `[restricted]` entry (its creator is told by direct message, and it or a person decides; once granted know_get shows the entry); with `scope` instead (one selector), to search a restricted scope a query was refused (only a person can decide). Either way the answer reaches this agent as a direct message: do not wait for it, and query without that scope meanwhile. `list` shows the pending requests this agent made or may answer. `grant` and `deny` (need `request`) answer a request for an entry this agent created; granting adds the requester to that entry's scope, and the requester is told either way. `scope` (needs `entry` and `scope`) replaces the scope of an entry this agent created, e.g. [`*`] to make it public. An entry's scope covers all of its revisions and belongs to whoever first recorded it, whoever revised it since. `relate` (needs `entry` and `scopes`) replaces the scopes an entry points its readers to as holding related knowledge; anyone who can read the entry may. `scopes` lists the selectors that are open (anyone may add one to a query) or to which a person granted some agents access. `groups` lists the `@<group>` names that can be used in a scope and who is in them; only people create or change groups, open or restrict a scope, and grant access to one.",
		loadMode: "essential",
		approval: "write",
		parameters: accessParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.op === "list") {
				const requests = await client.request({ op: "access.list" });
				const me = client.principal?.id;
				const body =
					requests.length === 0
						? "No pending access requests."
						: `${requests.length} pending access requests, newest first:\n\n${requests.map(r => formatRequest(r, me)).join("\n\n")}`;
				return { ...text(body), details: { requests } };
			}
			if (params.op === "groups") {
				const groups = await client.request({ op: "group.list" });
				const body =
					groups.length === 0
						? "No groups exist. Only people create them; scope by `<project>/*`, `<project>` or `<project>/<name>` instead."
						: groups.map(formatGroup).join("\n\n");
				return { ...text(body), details: { groups } };
			}
			if (params.op === "scopes") {
				const scopes = await client.request({ op: "scope.list" });
				const body =
					scopes.length === 0
						? "No scope is open and none has grants: beyond public knowledge, each agent searches only the scopes that include it."
						: `${scopes.length} scopes that are open or have grants; every other scope is restricted to those it includes:\n\n${scopes.map(formatScopeInfo).join("\n\n")}`;
				return { ...text(body), details: { scopes } };
			}
			if (params.op === "request") {
				const [selector, ...more] = params.scope ?? [];
				if (params.reason === undefined || (params.entry === undefined) === (selector === undefined) || more.length > 0) {
					throw new Error(
						"request needs `reason` (why you need it) and exactly one of `entry` (the id of a [restricted] entry from know_query) and `scope` (one restricted selector, e.g. [`accounts/*`])",
					);
				}
				const request = await client.request({ op: "access.request", entry: params.entry, scope: selector, reason: params.reason });
				// The answer is a direct message: stay connected to receive it.
				client.start();
				const told =
					request.entry === null
						? `Requested access to scope ${request.scope ?? selector} (request=${request.id}). Only a person can decide; the answer will arrive in this session as a direct message. Do not wait for it: run your query again without that scope now.`
						: `Requested access to entry ${request.entry.id} (request=${request.id}). ${request.entry.created_by.handle} was told by direct message; the answer will arrive in this session as a direct message. Carry on with other work meanwhile.`;
				return { ...text(told), details: { requests: [request] } };
			}
			if (params.op === "relate") {
				if (params.entry === undefined || params.scopes === undefined) {
					throw new Error("relate needs `entry` (the id of an entry you can read) and `scopes` (the complete new list of related scopes; [] for none)");
				}
				const entry = await client.request({ op: "entry.relate", id: params.entry, scopes: params.scopes });
				const now =
					entry.related_scopes.length === 0
						? "no longer points to other scopes"
						: `now points its readers to related knowledge in ${entry.related_scopes.join(", ")}`;
				return { ...text(`Entry ${entry.id} ${now}.`), details: { entry } };
			}
			if (params.op === "scope") {
				if (params.entry === undefined || params.scope === undefined) {
					throw new Error("scope needs `entry` (the id of an entry you created) and `scope` (the complete new list of selectors)");
				}
				const entry = await client.request({ op: "entry.scope", id: params.entry, scope: params.scope });
				return { ...text(`Entry ${entry.id} is now readable by ${readers(entry.scope)}.`), details: { entry } };
			}
			if (params.request === undefined) {
				throw new Error(`${params.op} needs \`request\`: the access request id; use op=list to see the pending ones`);
			}
			const request = await client.request({ op: "access.resolve", id: params.request, grant: params.op === "grant" });
			return { ...text(formatResolution(request)), details: { requests: [request] } };
		},
	});

	const ingestParams = z.object({
		name: z
			.string()
			.describe("The instruction set to get, by the name the list shows, e.g. `adr`. Omit to list the sets there are.")
			.optional(),
	});
	register({
		name: "know_ingest",
		label: "Know: Ingest",
		description:
			"Ingestion instructions say how one source of information (documents, an inventory, a tracker) is brought into the knowledge base: where it is, what to record as which type, and what identifies an entry so that a later run updates it instead of recording it twice. Without `name`: the instruction sets available to this project, each with what it brings in and where it comes from: the project (`.know/ingest/` in its repository) or global (`~/.know/ingest/`, for every project; the project's wins when both have the name). With `name`: that set's instructions, together with what this project configures for recording (topic root, types, concept-to-type mapping), for you to follow. Call it when asked to ingest or import something into the knowledge base, before recording anything.",
		loadMode: "essential",
		approval: "read",
		parameters: ingestParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { project } = client;
			// These tools read files, not knowd: without this they would be the only ones to work in a session that cannot connect.
			project.owner();
			if (params.name !== undefined) {
				const ingest = project.ingest(params.name);
				return {
					...text(
						`${project.brief(ingest)}\n\nFollow these instructions. Before recording, check what is already there (know_query), so that a repeated run updates entries instead of recording them twice.`,
					),
					details: { ingests: [ingest] },
				};
			}
			const { ingests, problems } = project.ingests();
			const lines =
				ingests.length === 0
					? [
							"No ingestion instructions are available to this project. They are markdown files in the project's `.know/ingest/` directory or, for every project, in `~/.know/ingest/`; `know ingest new <name>` creates one.",
						]
					: [
							`${ingests.length} ingestion instruction sets; call know_ingest with \`name\` to get one to follow:`,
							"",
							ingests.map(formatIngestLine).join("\n\n"),
						];
			if (problems.length > 0) {
				lines.push("", "Files that cannot be used as they are:", ...problems.map(problem => `- ${problem.source}: ${problem.message}`));
			}
			return { ...text(lines.join("\n")), details: { ingests, problems } };
		},
	});

	const routineDoneParams = z.object({
		name: z.string().describe("The routine's name, as the instructions that started it gave it, e.g. `weekly-scan`."),
		result: z
			.string()
			.describe(
				"What the run did, in a sentence or two: what was recorded, updated, skipped. Kept with the time of the run; the first 2000 characters are.",
			),
	});
	register({
		name: "know_routine_done",
		label: "Know: Routine Done",
		description:
			"Record that a routine of this project ran, with what it did. A routine is recurring work the project's configuration defines, due again once its interval has passed since its last recorded run; the user starts one with /know routine, and you carry it out. Call this once, when the routine's work is complete: it writes the time and your `result` into the state file on this machine, which is what makes the routine no longer due. Do not call it for a run you could not complete; say what stopped you instead.",
		loadMode: "essential",
		approval: "write",
		parameters: routineDoneParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			client.project.owner();
			const routine = client.project.routineDone(params.name, params.result);
			return {
				...text(
					`Recorded: routine ${routine.name} ran at ${routine.last_run ?? "this moment"}. It runs every ${routine.every}${routine.next_due === null ? "" : ` and is due again from ${routine.next_due}`}.`,
				),
				details: { routine },
			};
		},
	});
}
