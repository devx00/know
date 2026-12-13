/**
 * Provider `openai`: a service with an OpenAI-compatible chat-completions API and tool calling
 * does the thinking, and the agent loop runs here. The model is offered the Know operations
 * curation needs as functions; each call is carried out against knowd as the curator and its
 * result handed back, until the note is resolved or the model stops.
 *
 * One conversation per note: what the model has to keep in mind stays small, and a note it
 * cannot get through costs that note's steps and nothing else.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fromNoteRefusal, isRecord, isStringList, OLDER_KNOWD } from "@know/config";
import type { Note } from "@know/protocol";
import { Unreachable } from "../client.ts";
import { noteBrief, noticeOnce, type Pass, type Problem, type Provider, pause, stopped, took } from "./pass.ts";

/** Model requests one note may take. Reading its entries, a few searches, a type, a write and the resolution fit several times over. */
const STEPS_PER_NOTE = 30;
/** What of one tool result the model is given: a broad search must not crowd out the note. */
const TOOL_RESULT_MAX = 8000;
const REQUEST_TIMEOUT_MS = 180_000;
/** How often one request is tried when the service is busy, failing or unreachable. */
const ATTEMPTS = 6;
/** A service that asks for a longer wait than this is not coming back within this pass. */
const RETRY_WAIT_MAX_MS = 5 * 60_000;

/** How long a reachability probe waits for any answer at all. */
const PROBE_TIMEOUT_MS = 5_000;

/** The pass cannot go on: the service or knowd is not there, or it was interrupted. The message says which. */
class Stop extends Error {
	override name = "Stop";
	/** The service could not be reached at all, rather than refusing or failing to answer properly. */
	down = false;
}

/**
 * Whether the service answers at all. Any answer counts, a refusal included: what is asked is
 * whether it can be reached, not whether it would do the work. `--watch` asks this while it holds
 * off after a pass that could not reach it, so that a VPN coming back up starts a pass at once.
 */
export async function openaiReachable(inference: Pass["inference"]): Promise<boolean> {
	const { url } = inference;
	if (url === null) return false;
	try {
		const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		if (response.body !== null) await response.body.cancel().catch(() => {});
		return true;
	} catch {
		return false;
	}
}

/** A tool call that was not carried out; the message tells the model what to change. */
class Refusal extends Error {
	override name = "Refusal";
}

interface ToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

type ChatMessage =
	| { role: "system" | "user"; content: string }
	| { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
	| { role: "tool"; tool_call_id: string; content: string };

type Args = Record<string, unknown>;

/** What a tool call works with: the pass, the note this conversation is about, and whether it has been resolved. */
interface Turn {
	pass: Pass;
	note: Note;
	resolved: boolean;
}

interface Tool {
	name: string;
	description: string;
	/** JSON Schema of the arguments. */
	parameters: Record<string, unknown>;
	run(args: Args, turn: Turn): Promise<string>;
}

function text(args: Args, name: string): string | undefined {
	const value = args[name];
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string") throw new Refusal(`\`${name}\` must be a string`);
	return value;
}

function need(args: Args, name: string): string {
	const value = text(args, name);
	if (value === undefined) throw new Refusal(`\`${name}\` is required`);
	return value;
}

function texts(args: Args, name: string): string[] | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (!isStringList(value)) throw new Refusal(`\`${name}\` must be a list of strings`);
	return value.length === 0 ? undefined : value;
}

function number(args: Args, name: string): number | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number") throw new Refusal(`\`${name}\` must be a number`);
	return value;
}

function object(args: Args, name: string): Record<string, unknown> | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (!isRecord(value)) throw new Refusal(`\`${name}\` must be a JSON object`);
	return value;
}

function oneOf<T extends string>(allowed: readonly T[], args: Args, name: string): T | undefined {
	const value = text(args, name);
	if (value === undefined) return undefined;
	const found = allowed.find(candidate => candidate === value);
	if (found === undefined) throw new Refusal(`\`${name}\` must be one of ${allowed.join(", ")}`);
	return found;
}

const string = (description: string): Record<string, unknown> => ({ type: "string", description });
const strings = (description: string): Record<string, unknown> => ({ type: "array", items: { type: "string" }, description });
const parameters = (properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});

const NOTES_MODES = ["exclude", "include", "only"] as const;
const NOTE_STATUSES = ["pending", "resolved", "all"] as const;
const OUTCOMES = ["promoted", "merged", "discarded"] as const;

const TOOLS: readonly Tool[] = [
	{
		name: "know_vocabulary",
		description:
			"The vocabulary in use: the topics with how many entries are filed exactly at each, the tags with how many entries carry each, and the entry types. With `topic`, only that branch of the topic tree; with `type`, only entries of that type.",
		parameters: parameters({ topic: string("Only the topics at and below this one, and the tags used there."), type: string("Only entries of this type.") }),
		async run(args, { pass }) {
			const filter = { topic: text(args, "topic"), type: text(args, "type") };
			const [topics, tags, types] = await Promise.all([
				pass.curator.request({ op: "entry.topics", ...filter }),
				pass.curator.request({ op: "entry.tags", ...filter }),
				pass.curator.request({ op: "type.list" }),
			]);
			return [
				topics.length === 0 ? "Topics: none." : `Topics (entries filed exactly there):\n${topics.map(topic => `${topic.topic}: ${topic.entries}`).join("\n")}`,
				tags.length === 0 ? "Tags: none." : `Tags (entries that carry each): ${tags.map(tag => `${tag.tag}: ${tag.entries}`).join(", ")}`,
				`Entry types:\n${types.map(type => `${type.name}: ${type.description}`).join("\n")}`,
			].join("\n\n");
		},
	},
	{
		name: "know_types",
		description:
			"Without `name`: every entry type with its description. With `name`: that type's definition, as JSON: the schema of its data (each field's description says what belongs there; `x-know-ref` marks a field that holds the id of another entry), `key` (the fields that identify an entry: one live entry exists per key) and `refs`.",
		parameters: parameters({ name: string("The type to show in full.") }),
		async run(args, { pass }) {
			const name = text(args, "name");
			if (name === undefined) return (await pass.curator.request({ op: "type.list" })).map(type => `${type.name}: ${type.description}`).join("\n");
			const type = await pass.curator.request({ op: "type.get", name });
			return JSON.stringify({ name: type.name, version: type.version, description: type.description, key: type.key, refs: type.refs, schema: type.schema });
		},
	},
	{
		name: "know_query",
		description:
			"Search the knowledge base. `semantic` ranks by closeness in meaning and leaves out what is not close; `text` matches words (web-search syntax) and is what finds names, identifiers and entries recorded a moment ago. The other fields narrow. Returns one line per entry: id, type, topic, tags, scope and title; `know_get` reads one in full. An entry you may not read shows as restricted.",
		parameters: parameters({
			semantic: string("What to look for, by meaning: a statement or question in plain words."),
			text: string("Words to match in titles and content."),
			type: string("Only entries of this type."),
			topic: string("Only entries under this topic."),
			tags: strings("Only entries with all of these tags."),
			where: { type: "object", description: "Only entries whose data contains this JSON object, e.g. {\"name\": \"BusyBox\"}." },
			notes: { type: "string", enum: NOTES_MODES, description: "`include` returns unreviewed notes with the entries, `only` nothing else; left out, notes are not returned." },
			limit: { type: "integer", description: "How many to return, 1 to 20; 10 when not given." },
		}),
		async run(args, { pass }) {
			const semantic = text(args, "semantic");
			const results = await pass.curator.request({
				op: "entry.query",
				semantic,
				// The floor an ordinary search by meaning applies: without one everything comes back, merely ordered.
				min_similarity: semantic === undefined ? undefined : 0.55,
				text: text(args, "text"),
				type: text(args, "type"),
				topic: text(args, "topic"),
				tags: texts(args, "tags"),
				where: object(args, "where"),
				notes: oneOf(NOTES_MODES, args, "notes"),
				limit: Math.min(20, Math.max(1, Math.trunc(number(args, "limit") ?? 10))),
			});
			if (results.length === 0) return "No entries match.";
			return results
				.map(entry => {
					const facts = [entry.id, entry.type, entry.topic, entry.tags.map(tag => `#${tag}`).join(" "), `scope ${entry.scope.join(",")}`];
					if (entry.similarity !== undefined) facts.push(`similarity ${entry.similarity.toFixed(2)}`);
					if (entry.retired) facts.push("RETIRED");
					const title = entry.restricted ? `[restricted: you may not read it] ${entry.summary ?? ""}` : entry.title;
					return `${facts.filter(fact => fact !== "").join(" · ")} · ${title}`;
				})
				.join("\n");
		},
	},
	{
		name: "know_get",
		description: "One entry in full, as JSON: its type, topic, tags, title, scope, data and the entries it references (`links`). What an update has to start from.",
		parameters: parameters({ id: string("The entry's id.") }, ["id"]),
		async run(args, { pass }) {
			const entry = await pass.curator.request({ op: "entry.get", id: need(args, "id") });
			if (entry.restricted) return `Entry ${entry.id} (${entry.type}, ${entry.topic}) is restricted: you may not read it.${entry.summary === null ? "" : ` Its public summary: ${entry.summary}`}`;
			return JSON.stringify({
				id: entry.id,
				type: entry.type,
				version: entry.version,
				topic: entry.topic,
				tags: entry.tags,
				title: entry.title,
				scope: entry.scope,
				summary: entry.summary,
				confidence: entry.confidence,
				revision: entry.revision,
				retired: entry.retired,
				data: entry.data,
				links: entry.links,
			});
		},
	},
	{
		name: "know_put",
		description:
			"Record a new entry, or with `update` a new revision of an existing one. An update replaces the whole entry (title, data, topic, tags): give everything again, starting from what `know_get` shows, and say in `change` what changed. A new entry gets the scope of the note you are curating unless you state another. What you record is attributed to the writer of the note it comes from, which `from_note` names.",
		parameters: parameters(
			{
				type: string("The entry's type (`know_types`)."),
				topic: string("Where it is filed: dot-separated lowercase segments."),
				title: string("For a named thing its name and nothing else; for a finding, decision or the like the statement itself."),
				data: { type: "object", description: "The fields of the type's schema. A reference field holds the id of another entry." },
				tags: strings("Lowercase tags; reuse the ones in use."),
				scope: strings("Who may read a new entry: `*` (everyone), `<project>` (its main agent), `<project>/*` (every agent of it), `<project>/<name>` or `@<group>`. The note's scope when left out. Not for an update."),
				summary: string("For an entry that is not readable by everyone: what others are shown instead. It must give nothing away."),
				confidence: {
					type: "number",
					description:
						"How sure you are that it is correct, 0 to 1. For a new entry: a note is someone's word, so 0.7 unless the knowledge base bears it out. For an update: what the entry had (`know_get` shows it), unless the note puts the entry itself in doubt.",
				},
				update: { type: "boolean", description: "Revise an existing entry instead of recording a new one." },
				id: string("With `update`: the entry to revise."),
				change: string("With `update`, required: what was added or corrected, and that it came from a note."),
				from_note: string("The id of the note you are curating: what is recorded is its writer's knowledge, with you as its curator."),
			},
			["type", "topic", "title", "data", "from_note"],
		),
		async run(args, { pass, note }) {
			const update = args.update === true;
			const data = object(args, "data");
			if (data === undefined) throw new Refusal("`data` is required: the fields of the type's schema");
			const from = text(args, "from_note");
			// Everything a pass records comes of the note it is curating; recorded without it, the
			// knowledge base would read as the curator's own work. The rule itself is `@know/config`'s,
			// so that this provider and the extension the `omp` one records through refuse alike.
			const refusal = fromNoteRefusal(from, [note.id]);
			if (refusal !== null) throw new Refusal(refusal);
			const written = await pass.curator.request({
				op: "entry.put",
				type: need(args, "type"),
				topic: need(args, "topic"),
				title: need(args, "title"),
				data,
				tags: texts(args, "tags"),
				// What comes of a note is as widely readable as the note, unless the model decides otherwise.
				scope: update ? undefined : (texts(args, "scope") ?? note.scope),
				summary: text(args, "summary"),
				confidence: number(args, "confidence"),
				update,
				id: text(args, "id"),
				change: text(args, "change"),
				from_note: from,
			});
			// A knowd from before attribution drops the field and records the entry as the curator's.
			// Nothing is wrong with the pass, and the person hears it once rather than per entry.
			if (written.attributed_to === undefined) noticeOnce(pass, OLDER_KNOWD);
			const hints = written.hints.map(hint => `New ${hint.kind} \`${hint.value}\`: did you mean ${hint.similar.join(" or ")}? If so, update the entry with the existing one.`);
			// `unchanged` recorded no revision, so nothing was attributed to anyone: the answer says
			// whose the entry's current revision is, rather than letting the model read its write back
			// out of an attribution that was never made.
			const standing =
				written.outcome === "unchanged"
					? ` Nothing was recorded and nothing was attributed: that revision stays ${written.attributed_to?.handle ?? "its writer"}'s. The note is already in the knowledge base; resolve it as merged, naming this entry.`
					: "";
			return [`${written.outcome} ${written.id} (revision ${written.revision})${standing}`, ...hints].join("\n");
		},
	},
	{
		name: "know_notes",
		description: "The notes you may read, most recently written or resolved first: id, state, and text. For telling whether another note says the same as the one you are curating.",
		parameters: parameters({
			status: { type: "string", enum: NOTE_STATUSES, description: "`pending` when not given." },
			limit: { type: "integer", description: "How many to return, 1 to 50; 20 when not given." },
		}),
		async run(args, { pass }) {
			const notes = await pass.curator.request({
				op: "note.list",
				status: oneOf(NOTE_STATUSES, args, "status"),
				limit: Math.min(50, Math.max(1, Math.trunc(number(args, "limit") ?? 20))),
			});
			if (notes.length === 0) return "No notes.";
			return notes
				.map(found => {
					const state = found.resolution === null ? "pending" : `${found.resolution.outcome}${found.resolution.entries.length > 0 ? ` (${found.resolution.entries.join(", ")})` : ""}`;
					return `${found.id} · ${state} · ${found.text.replace(/\s+/g, " ").slice(0, 300)}`;
				})
				.join("\n");
		},
	},
	{
		name: "know_note_resolve",
		description:
			"Resolve the note you are curating, once its entries are written. `promoted`: you recorded new entries from it. `merged`: you added what it says to existing entries. Both name those entries. `discarded`: it fails the test, repeats what is recorded, or is wrong; no entries. A resolution cannot be changed.",
		parameters: parameters(
			{
				id: string("The note's id."),
				outcome: { type: "string", enum: OUTCOMES },
				entries: strings("The ids of the entries it was promoted to or merged into. None for `discarded`."),
				reason: string("A sentence or two: what it became, or why it was not kept."),
			},
			["id", "outcome", "reason"],
		),
		async run(args, turn) {
			const id = need(args, "id");
			// One note per conversation: another note's turn comes, with its own reading of the knowledge base.
			if (id !== turn.note.id) throw new Refusal(`this conversation is about note ${turn.note.id}: resolve that one, and leave ${id} to its own turn`);
			const outcome = oneOf(OUTCOMES, args, "outcome");
			if (outcome === undefined) throw new Refusal(`\`outcome\` is required: one of ${OUTCOMES.join(", ")}`);
			const resolved = await turn.pass.curator.request({ op: "note.resolve", id, outcome, entries: texts(args, "entries"), reason: need(args, "reason") });
			turn.resolved = true;
			return `Resolved note ${resolved.id} as ${outcome}. This note is done.`;
		},
	},
];

/** The key the service is called with: the variable `inference.key_env` names, else the content of `inference.key_file`; null when neither is there. */
function serviceKey(inference: Pass["inference"]): string | null {
	const fromEnv = process.env[inference.key_env]?.trim();
	if (fromEnv) return fromEnv;
	if (inference.key_file === null) return null;
	const path = inference.key_file.startsWith("~/") ? join(homedir(), inference.key_file.slice(2)) : inference.key_file;
	let key: string;
	try {
		// A key others on the machine can read is not a secret any more: refused rather than used.
		const mode = statSync(path).mode & 0o777;
		if ((mode & 0o077) !== 0) throw new Stop(`\`inference.key_file\` (${path}) is readable by others (mode ${mode.toString(8)}): \`chmod 600\` it`);
		key = readFileSync(path, "utf8").trim();
	} catch (err) {
		if (err instanceof Stop) throw err;
		throw new Stop(`\`inference.key_file\` (${path}) cannot be read: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (key === "") throw new Stop(`\`inference.key_file\` (${path}) is empty: it holds the service's key and nothing else`);
	return key;
}

/** How long a `Retry-After` header asks to wait: seconds, or a date. Null when it says nothing usable. */
function retryAfterMs(header: string | null): number | null {
	if (header === null || header.trim() === "") return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const at = Date.parse(header);
	return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

/** The assistant's message of a chat completion, or null when the answer is not one. */
function assistantOf(body: unknown): Extract<ChatMessage, { role: "assistant" }> | null {
	if (!isRecord(body) || !Array.isArray(body.choices)) return null;
	const choice: unknown = body.choices[0];
	const message = isRecord(choice) ? choice.message : undefined;
	if (!isRecord(message)) return null;
	const calls: ToolCall[] = [];
	for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
		if (!isRecord(call) || typeof call.id !== "string" || !isRecord(call.function) || typeof call.function.name !== "string") return null;
		const args = call.function.arguments;
		calls.push({ id: call.id, type: "function", function: { name: call.function.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) } });
	}
	const content = typeof message.content === "string" ? message.content : null;
	return calls.length > 0 ? { role: "assistant", content, tool_calls: calls } : { role: "assistant", content };
}

/** One model request, tried again while the service is busy or failing. Throws `Stop` when it cannot be had. */
async function complete(pass: Pass, endpoint: string, key: string | null, model: string, messages: readonly ChatMessage[]): Promise<Extract<ChatMessage, { role: "assistant" }>> {
	const body = JSON.stringify({
		model,
		messages,
		tools: TOOLS.map(tool => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
		tool_choice: "auto",
		stream: false,
	});
	let last = "";
	// Whether the last failure was the service not answering at all, which is waited out rather than fixed.
	let unreachable = false;
	for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
		// 2s, 4s, ... when the service does not say how long.
		let wait = Math.min(60_000, 1000 * 2 ** attempt);
		try {
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { "content-type": "application/json", ...(key === null ? {} : { authorization: `Bearer ${key}` }) },
				body,
				signal: AbortSignal.any([pass.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
			});
			if (response.ok) {
				const message = assistantOf(await response.json().catch(() => null));
				if (message === null) throw new Stop(`the service at ${endpoint} answered with something that is not a chat completion. Check \`inference.url\` and \`inference.model\``);
				return message;
			}
			const said = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
			if (response.status !== 429 && response.status < 500) {
				throw new Stop(`the service refused the request (${response.status})${said === "" ? "" : `: ${said}`}. Check \`inference.url\`, \`inference.model\` and the key`);
			}
			last = `the service answered ${response.status}${said === "" ? "" : ` (${said})`}`;
			unreachable = false;
			const asked = retryAfterMs(response.headers.get("retry-after"));
			if (asked !== null && asked > RETRY_WAIT_MAX_MS) throw new Stop(`${last} and asks to wait ${took(asked)}, longer than a pass waits`);
			wait = asked ?? wait;
		} catch (err) {
			if (err instanceof Stop) throw err;
			if (pass.signal.aborted) throw new Stop("it was interrupted");
			last = `the service at ${endpoint} could not be reached (${err instanceof Error ? err.message : String(err)})`;
			unreachable = true;
		}
		if (attempt === ATTEMPTS) break;
		pass.log(`  ${last}; trying again in ${took(wait)}`);
		await pause(wait, pass.signal).catch(() => {
			throw new Stop("it was interrupted");
		});
	}
	const stop = new Stop(`${last}, ${ATTEMPTS} times in a row`);
	stop.down = unreachable;
	throw stop;
}

/** Carries out one tool call and returns what the model is told, cut to `TOOL_RESULT_MAX`. */
async function call(turn: Turn, toolCall: ToolCall): Promise<string> {
	turn.pass.log(`  ${toolCall.function.name} ${toolCall.function.arguments.replace(/\s+/g, " ").slice(0, 160)}`);
	const tool = TOOLS.find(candidate => candidate.name === toolCall.function.name);
	if (tool === undefined) return `There is no tool \`${toolCall.function.name}\`. The tools are: ${TOOLS.map(candidate => candidate.name).join(", ")}.`;
	let args: unknown;
	try {
		args = JSON.parse(toolCall.function.arguments === "" ? "{}" : toolCall.function.arguments);
	} catch {
		return "Not run: the arguments are not valid JSON. Call it again with a JSON object.";
	}
	if (!isRecord(args)) return "Not run: the arguments must be a JSON object.";
	let result: string;
	try {
		result = await tool.run(args, turn);
	} catch (err) {
		// Without knowd nothing further can be done; anything else the model can act on.
		if (err instanceof Unreachable) throw new Stop(err.message.split("\n")[0] ?? "knowd cannot be reached");
		result = `${err instanceof Refusal ? "Not run" : "Refused by the knowledge base"}: ${err instanceof Error ? err.message : String(err)}`;
	}
	return result.length > TOOL_RESULT_MAX ? `${result.slice(0, TOOL_RESULT_MAX)}\n[cut: ${result.length - TOOL_RESULT_MAX} more characters; ask more narrowly]` : result;
}

/** Works through one note. Resolves with why it stayed pending, or null when it was resolved. Throws `Stop` when the pass cannot go on. */
async function curate(pass: Pass, note: Note, system: string, ask: (messages: readonly ChatMessage[]) => Promise<Extract<ChatMessage, { role: "assistant" }>>): Promise<string | null> {
	const turn: Turn = { pass, note, resolved: false };
	const messages: ChatMessage[] = [
		{ role: "system", content: system },
		{ role: "user", content: `Curate this one note, then stop.\n\n${noteBrief(note)}` },
	];
	let reminded = false;
	for (let step = 1; step <= STEPS_PER_NOTE; step++) {
		const reply = await ask(messages);
		messages.push(reply);
		if (reply.tool_calls === undefined) {
			const said = (reply.content ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
			if (reminded) return `the model left it pending${said === "" ? "" : `: ${said}`}`;
			reminded = true;
			messages.push({ role: "user", content: `Note ${note.id} is still pending. Resolve it with know_note_resolve, or say in one line why it has to stay pending.` });
			continue;
		}
		for (const toolCall of reply.tool_calls) messages.push({ role: "tool", tool_call_id: toolCall.id, content: await call(turn, toolCall) });
		if (turn.resolved) return null;
	}
	return `it was not resolved within ${STEPS_PER_NOTE} steps`;
}

export const runOpenai: Provider = async pass => {
	const { inference } = pass;
	const { url, model } = inference;
	if (url === null || model === null) {
		return stopped(`provider \`openai\` needs \`inference.url\` (the service's base URL) and \`inference.model\`: \`know config set --global inference.${url === null ? "url <url>" : "model <id>"}\``);
	}
	const endpoint = `${url.replace(/\/+$/, "")}/chat/completions`;
	const system = [
		`You are running unattended as the curator of the Know knowledge base, as the agent ${pass.curator.hello.principal.handle}. Nobody reads along and nobody can answer a question: decide, and finish.`,
		"The tools the instructions name are the functions you are given; you have no others. You are given one note at a time.",
		pass.instructions,
	].join("\n\n");
	try {
		const key = serviceKey(inference);
		if (key === null) pass.log(`  no key: $${inference.key_env} is not set and there is no \`inference.key_file\`; calling ${endpoint} without one`);
		for (const note of pass.notes) {
			pass.log(`note ${note.id}: ${note.text.replace(/\s+/g, " ").slice(0, 100)}`);
			const pending = await curate(pass, note, system, messages => complete(pass, endpoint, key, model, messages));
			if (pending !== null) pass.log(`  left pending: ${pending}`);
		}
		return null;
	} catch (err) {
		if (err instanceof Stop) return { message: err.message, down: err.down } satisfies Problem;
		throw err;
	}
};
