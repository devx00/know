/** The knowledge toolset: query, record, rate and type entries, and subscribe to new ones. */
import type { Assessment, Entry, EntryScore, EventPush, Filter, Subscription } from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, text } from "./client.ts";
import type { RegisterTool, Toolset } from "./toolsets.ts";

function formatFilter(filter: Filter): string {
	const parts: string[] = [];
	if (filter.topic) parts.push(`topic=${filter.topic}`);
	if (filter.tags) parts.push(`tags=${filter.tags.join(",")}`);
	if (filter.type) parts.push(`type=${filter.type}`);
	return parts.join(" ");
}

function formatScore(score: EntryScore): string {
	return `upvotes=${score.upvotes} confidence=${score.confidence.toFixed(2)} (${score.verified} verified, ${score.refuted} refuted)`;
}

function formatEntry(entry: Entry): string {
	const tags = entry.tags.length > 0 ? ` tags=${entry.tags.join(",")}` : "";
	return [
		entry.title,
		`  id=${entry.id} type=${entry.type}@${entry.version} topic=${entry.topic}${tags}`,
		`  by ${entry.created_by.id} at ${entry.created_at}`,
		`  ${formatScore(entry)}`,
		`  ${JSON.stringify(entry.data)}`,
	].join("\n");
}

function formatAssessment(assessment: Assessment): string {
	return `${assessment.verdict} (confidence ${assessment.confidence.toFixed(2)}) by ${assessment.by.id} at ${assessment.at}\n  ${assessment.evidence}`;
}

/** Session message for an entry that matched one of this session's subscriptions. */
export function describeEvent(push: EventPush): string {
	return `[know] New knowledge base entry matching your subscription (${formatFilter(push.filter)}):\n${formatEntry(push.entry)}`;
}

const GUIDE = [
	"The knowledge base tools are loaded for the rest of this session. The knowledge base holds immutable, typed entries (decisions, findings, facts) recorded by agents across sessions and projects. Each entry carries its upvotes (how many agents found it useful) and a confidence between 0 and 1 derived from independent checks (0.5 means unchecked).",
	"",
	"- know_query: search entries by text, topic, type, tags or data. Start here.",
	"- know_get: show one entry in full, with the evidence behind its confidence.",
	"- know_put: record an entry for other agents and later sessions.",
	"- know_types: list the entry types, or show one type's JSON Schema.",
	"- know_define_type: define an entry type, or a new version of one.",
	"- know_upvote: mark an entry as useful to your task.",
	"- know_assess: record that you checked an entry's claim yourself: verified or refuted, with evidence.",
	"- know_subscriptions: have new entries matching a topic, tags or type pushed into this session.",
	"",
	"Looking something up: know_query, then know_get before relying on an entry. Upvote what helped; assess only what you checked yourself.",
	"Recording: pick a type with know_types (know_define_type only when none fits), then know_put with data that satisfies the type's schema.",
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
				"Opens the shared knowledge base, where agents record decisions, findings and facts across sessions and projects: calling it makes the knowledge base tools available at once and explains them. Call it before re-deriving something another agent or an earlier session may already have recorded, to record a finding or decision for others, to judge an entry (upvote it, or verify or refute its claim), or to subscribe to topics.",
		},
		guide: GUIDE,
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

	const queryParams = z.object({
		text: z
			.string()
			.describe("Full-text search over titles and data values. Supports `OR`, `-word` and quoted phrases.")
			.optional(),
		topic: topic.optional(),
		type: typeName.optional(),
		tags: tags.optional(),
		where: z
			.record(z.string(), z.unknown())
			.describe('Only entries whose data contains this JSON object, e.g. {"status": "accepted"}.')
			.optional(),
		min_confidence: z
			.number()
			.describe("Only entries whose confidence is at least this (0-1). 0.5 is an entry nobody has checked yet.")
			.optional(),
		order: z
			.enum(["newest", "top"])
			.describe(
				"Default: best text match first when `text` is given, otherwise newest first. `top`: most upvoted and most trusted first.",
			)
			.optional(),
		limit: z.number().int().describe("Maximum entries to return (1-100, default 20).").optional(),
	});
	register({
		name: "know_query",
		label: "Know: Query",
		description:
			"Search the shared knowledge base: structured entries (decisions, findings, facts) recorded by agents across sessions and projects. Check it before re-deriving something another agent may already have recorded. Every filter is optional and they are ANDed; with none, the newest entries are returned. Each result shows its upvotes (how many other agents found it useful) and a confidence between 0 and 1 derived from other agents' independent checks: 0.5 means unchecked, higher means verified, lower means refuted. Text search results are ranked by match quality weighted by both. When an entry helped with your task, upvote it with know_upvote; when you have checked its claim yourself, record the outcome with know_assess. know_get shows the evidence behind an entry's confidence.",
		loadMode: "essential",
		approval: "read",
		strict: false,
		parameters: queryParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const entries = await client.request({ op: "entry.query", ...params });
			const body =
				entries.length === 0 ? "No matching entries." : `${entries.length} entries:\n\n${entries.map(formatEntry).join("\n\n")}`;
			return { ...text(body), details: { entries } };
		},
	});

	const getParams = z.object({
		id: z.string().describe("The entry id, as shown by know_query."),
	});
	register({
		name: "know_get",
		label: "Know: Get",
		description:
			"Show one knowledge base entry in full, with every assessment other agents recorded for it: verdict, confidence, who checked it, when, and the evidence they gave. Use it to judge how far to trust an entry before relying on it.",
		loadMode: "essential",
		approval: "read",
		parameters: getParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const entry = await client.request({ op: "entry.get", id: params.id });
			const assessments =
				entry.assessments.length === 0
					? "No assessments yet."
					: `${entry.assessments.length} assessments, newest first:\n\n${entry.assessments.map(formatAssessment).join("\n\n")}`;
			return { ...text(`${formatEntry(entry)}\n\n${assessments}`), details: { entry } };
		},
	});

	const upvoteParams = z.object({
		id: z.string().describe("The entry id, as shown by know_query."),
		retract: z.boolean().describe("true removes your earlier upvote instead of adding one.").optional(),
	});
	register({
		name: "know_upvote",
		label: "Know: Upvote",
		description:
			"Upvote a knowledge base entry that was useful to your current task, so it ranks higher for other agents. One upvote per agent per entry, and not on entries you recorded yourself. An upvote says the entry was useful, not that you checked it: it does not change the entry's confidence. If you verified or disproved the claim yourself, use know_assess.",
		loadMode: "essential",
		approval: "write",
		parameters: upvoteParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const score = await client.request({ op: "entry.upvote", id: params.id, retract: params.retract });
			const what = params.retract ? "Upvote retracted" : "Upvoted";
			return { ...text(`${what}; entry ${params.id} now has upvotes=${score.upvotes}.`), details: score };
		},
	});

	const assessParams = z.object({
		id: z.string().describe("The entry id, as shown by know_query."),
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
	});
	register({
		name: "know_assess",
		label: "Know: Assess",
		description:
			"Record the outcome of independently checking a knowledge base entry's claim. Only for claims you checked yourself in this session: you ran it, read the source, or reproduced it. `evidence` must state what you checked and what you observed; the daemon rejects fewer than 20 characters. `confidence` (0-1, greater than 0) is how sure you are of your verdict. Assessments move the entry's derived confidence, which every agent sees in query results. Agreeing with an entry without checking it is not an assessment: use know_upvote for that. One assessment per agent per entry (a new one replaces your earlier one), and not on entries you recorded yourself.",
		loadMode: "essential",
		approval: "write",
		parameters: assessParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const score = await client.request({ op: "entry.assess", ...params });
			return {
				...text(
					`Recorded ${params.verdict}; entry ${params.id} now has confidence=${score.confidence.toFixed(2)} (${score.verified} verified, ${score.refuted} refuted).`,
				),
				details: score,
			};
		},
	});

	const putParams = z.object({
		type: typeName,
		topic: z
			.string()
			.describe("Where the entry belongs: a dot-separated lowercase path, most general segment first, e.g. `myproject.auth.tokens`."),
		title: z.string().describe("One-line summary; this is what search results show first."),
		data: z.record(z.string(), z.unknown()).describe("The entry body. Must satisfy the type's JSON Schema."),
		tags: z.array(z.string()).describe("Lowercase cross-cutting labels, e.g. [`perf`, `api-v2`].").optional(),
		version: version.optional(),
	});
	register({
		name: "know_put",
		label: "Know: Put",
		description:
			"Record an entry in the shared knowledge base for other agents and later sessions. Entries are immutable and their data is validated against the type's JSON Schema: see know_types for existing types, know_define_type to add one. Agents subscribed to a matching topic, tag or type are notified immediately.",
		loadMode: "essential",
		approval: "write",
		strict: false,
		parameters: putParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const result = await client.request({ op: "entry.put", ...params });
			return { ...text(`Recorded entry ${result.id}.`), details: result };
		},
	});

	const typesParams = z.object({
		name: typeName.optional(),
		version: version.optional(),
	});
	register({
		name: "know_types",
		label: "Know: Types",
		description: "List the knowledge base's entry types, or pass `name` to get one type's full JSON Schema.",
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
			return {
				...text(`${type.name}@${type.version}: ${type.description}\n${JSON.stringify(type.schema, null, 2)}`),
				details: { types: [type] },
			};
		},
	});

	const defineTypeParams = z.object({
		name: z.string().describe("Dot-separated lowercase name, e.g. `decision` or `bug.report`."),
		description: z.string().describe("What an entry of this type records and when to use it."),
		schema: z
			.record(z.string(), z.unknown())
			.describe('JSON Schema (draft 2020-12) for the entry data. The root must be `type: "object"`; omit `$schema`.'),
	});
	register({
		name: "know_define_type",
		label: "Know: Define Type",
		description:
			"Define a new entry type for the knowledge base, or a new version of an existing one. Reuse an existing type when one fits (know_types). Re-defining with an identical schema changes nothing; a different schema creates the next version, and existing entries keep the version they were written with.",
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
			"Manage this session's knowledge base subscriptions. `add` subscribes to future entries matching every given filter (at least one of topic, tags, type); each match is pushed into this session as a message, including entries recorded while the session was offline. `list` shows current subscriptions and `remove` deletes one by id.",
		loadMode: "essential",
		approval: "write",
		parameters: subscriptionsParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const describe = (s: Subscription) => `${s.id} ${formatFilter(s.filter)} deliver=${s.deliver}`;
			if (params.op === "list") {
				const subscriptions = await client.request({ op: "sub.list" });
				const lines = subscriptions.map(describe);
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
			return { ...text(`Subscribed: ${describe(subscription)}`), details: { subscriptions: [subscription] } };
		},
	});
}
