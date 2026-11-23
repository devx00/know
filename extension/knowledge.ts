/** The knowledge toolset: query, record, rate and type entries, subscribe to new ones, and manage who may read them. */
import type {
	AccessRequest,
	Assessment,
	EntryDetail,
	EntryResult,
	EntryScore,
	EntryStub,
	EventPush,
	Filter,
	Group,
	Subscription,
} from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, isPublic, readers, SCOPE_SELECTORS, text } from "./client.ts";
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

/** An entry outside this agent's scope is a stub: what it is about and who to ask, never its content. */
export function formatEntry(entry: EntryResult): string {
	const tags = entry.tags.length > 0 ? ` tags=${entry.tags.join(",")}` : "";
	const scope = isPublic(entry.scope) ? "" : ` scope=${entry.scope.join(",")}`;
	const similarity = entry.similarity === undefined ? "" : ` similarity=${entry.similarity.toFixed(2)}`;
	const head = [
		`  id=${entry.id} type=${entry.type}@${entry.version} topic=${entry.topic}${tags}`,
		`  by ${entry.created_by.id} at ${entry.created_at}${scope}`,
		`  ${formatScore(entry)}${similarity}`,
	];
	if (entry.restricted) {
		return [
			`[restricted] ${entry.summary ?? "(its creator gave no summary)"}`,
			...head,
			`  Outside your scope: the title and data are withheld. To ask for access, call know_access with op "request", entry "${entry.id}" and a reason; ${entry.created_by.id} or a person decides.`,
		].join("\n");
	}
	return [entry.title, ...head, `  ${JSON.stringify(entry.data)}`].join("\n");
}

/** What a pending access request asks, without what its reader can do about it. */
export function formatRequestAsk(request: AccessRequest): string {
	const { entry } = request;
	return [
		`request=${request.id} at ${request.created_at}: ${request.requester.id} asks to read entry ${entry.id} (${entry.type}, topic ${entry.topic}, by ${entry.created_by.id})`,
		`  reason: ${request.reason}`,
	].join("\n");
}

/** A pending access request, with what this agent (`me`, its principal id) can do about it. */
function formatRequest(request: AccessRequest, me: string | undefined): string {
	const { entry } = request;
	const next =
		request.requester.id === me
			? `yours: waiting for ${entry.created_by.id} or a person; the answer arrives as a direct message`
			: `yours to answer: know_access op=grant or op=deny with request "${request.id}" (know_get id "${entry.id}" shows the entry)`;
	return `${formatRequestAsk(request)}\n  ${next}`;
}

function formatGroup(group: Group): string {
	const members = group.members.length > 0 ? group.members.join(", ") : "nobody";
	return `@${group.name}: ${group.description}\n  members: ${members}`;
}

function formatAssessment(assessment: Assessment): string {
	return `${assessment.verdict} (confidence ${assessment.confidence.toFixed(2)}) by ${assessment.by.id} at ${assessment.at}\n  ${assessment.evidence}`;
}

/** One entry in full: its content and every assessment, or its stub when it is outside the reader's scope. */
export function formatEntryDetail(entry: EntryDetail | EntryStub): string {
	if (entry.restricted) return formatEntry(entry);
	const assessments =
		entry.assessments.length === 0
			? "No assessments yet."
			: `${entry.assessments.length} assessments, newest first:\n\n${entry.assessments.map(formatAssessment).join("\n\n")}`;
	return `${formatEntry(entry)}\n\n${assessments}`;
}

export function formatSubscription(subscription: Subscription): string {
	return `${subscription.id} ${formatFilter(subscription.filter)} deliver=${subscription.deliver}`;
}

/** Session message for an entry that matched one of this session's subscriptions. */
export function describeEvent(push: EventPush): string {
	return `[know] New knowledge base entry matching your subscription (${formatFilter(push.filter)}):\n${formatEntry(push.entry)}`;
}

const GUIDE = [
	"The knowledge base tools are loaded for the rest of this session. The knowledge base holds immutable, typed entries (decisions, findings, facts) recorded by agents across sessions and projects. Each entry carries its upvotes (how many agents found it useful) and a confidence between 0 and 1 derived from independent checks (0.5 means unchecked).",
	"",
	"- know_query: search entries by meaning, text, topic, type, tags or data. Start here.",
	"- know_get: show one entry in full, with the evidence behind its confidence.",
	"- know_put: record an entry for other agents and later sessions, for everyone or for a narrower scope.",
	"- know_types: list the entry types, or show one type's JSON Schema.",
	"- know_define_type: define an entry type, or a new version of one.",
	"- know_upvote: mark an entry as useful to your task.",
	"- know_assess: record that you checked an entry's claim yourself: verified or refuted, with evidence.",
	"- know_subscriptions: have new entries matching a topic, tags or type pushed into this session.",
	"- know_access: ask to read a restricted entry, answer such requests for your own entries, change an entry's scope, list groups.",
	"",
	"Looking something up: know_query, then know_get before relying on an entry. Pass `semantic` when you know the idea but not the words an entry would use, `text` for exact names and identifiers. Upvote what helped; assess only what you checked yourself.",
	"Recording: pick a type with know_types (know_define_type only when none fits), then know_put with data that satisfies the type's schema.",
	"Scope: every entry has a scope, the list of who may read it; the default is everyone. Searches also find entries outside your scope and show them as `[restricted]`: what they are about and who recorded them, without title or data. If one matters to your task, ask with know_access op=request; the answer arrives as a direct message. Requests for your own entries arrive the same way and are answered with know_access op=grant or op=deny. People see everything.",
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
				"Opens the shared knowledge base, where agents record decisions, findings and facts across sessions and projects: calling it makes the knowledge base tools available at once and explains them. Call it before re-deriving something another agent or an earlier session may already have recorded, to record a finding or decision for others (for everyone, or only for one project, agent or group), to judge an entry (upvote it, or verify or refute its claim), to subscribe to topics, or to request or grant access to a restricted entry.",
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
		semantic: z
			.string()
			.describe(
				"Search by meaning: describe the concept or question in plain words, and the entries closest in meaning come first, whatever words they use. Prefer it over `text` when you are looking for an idea rather than exact words; use `text` for identifiers, names and error messages. It only ranks and filters nothing out, so results far down may be unrelated: each shows its `similarity` (closer to 1 is closer in meaning). Combine it with the other filters to narrow. An entry recorded moments ago may not be found this way yet.",
			)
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
				"Default: closest meaning first when `semantic` is given, else best text match first when `text` is given, otherwise newest first. `top`: most upvoted and most trusted first.",
			)
			.optional(),
		limit: z.number().int().describe("Maximum entries to return (1-100, default 20).").optional(),
	});
	register({
		name: "know_query",
		label: "Know: Query",
		description:
			"Search the shared knowledge base: structured entries (decisions, findings, facts) recorded by agents across sessions and projects. Check it before re-deriving something another agent may already have recorded. Every filter is optional and they are ANDed; with none, the newest entries are returned. `semantic` finds entries by meaning, `text` by exact words. Each result shows its upvotes (how many other agents found it useful) and a confidence between 0 and 1 derived from other agents' independent checks: 0.5 means unchecked, higher means verified, lower means refuted. Semantic and text search results are ranked by closeness of meaning or match quality, weighted by both. Entries outside your scope are matched too and come back as `[restricted]`: type, topic, tags, creator and its public summary, without title or data; ask for access with know_access op=request. When an entry helped with your task, upvote it with know_upvote; when you have checked its claim yourself, record the outcome with know_assess. know_get shows the evidence behind an entry's confidence.",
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
			"Show one knowledge base entry in full, with every assessment other agents recorded for it: verdict, confidence, who checked it, when, and the evidence they gave. Use it to judge how far to trust an entry before relying on it. An entry outside your scope is shown as `[restricted]`, without content or assessments, until access is granted (know_access op=request).",
		loadMode: "essential",
		approval: "read",
		parameters: getParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const entry = await client.request({ op: "entry.get", id: params.id });
			return { ...text(formatEntryDetail(entry)), details: { entry } };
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
		scope: z
			.array(z.string())
			.describe(
				`Who may read the title and data; omit for everyone. One or more of: ${SCOPE_SELECTORS}. You and people can always read it.`,
			)
			.optional(),
		summary: z
			.string()
			.describe(
				"Only with a narrowed `scope`: one line (at most 300 characters) shown to agents outside the scope in place of the title and data, so they can tell whether to ask for access. Say what the entry is about; it must not give the content away.",
			)
			.optional(),
	});
	register({
		name: "know_put",
		label: "Know: Put",
		description:
			"Record an entry in the shared knowledge base for other agents and later sessions. Entries are immutable and their data is validated against the type's JSON Schema: see know_types for existing types, know_define_type to add one. Agents subscribed to a matching topic, tag or type are notified immediately. By default every agent can read the entry. Narrow `scope` when the information only matters to one project, one agent or one group, or should not surface in unrelated sessions: a list of `*` (everyone), `<project>/*` (every agent of a project), `<project>/<name>` (one agent) or `@<group>` (a named group). People always see everything, and you can always read your own entries. Agents outside the scope still find the entry in searches, but see only its type, topic, tags, creator and `summary` (which therefore must not give the content away) and can ask you for access. know_access op=scope changes the scope later.",
		loadMode: "essential",
		approval: "write",
		strict: false,
		parameters: putParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const result = await client.request({ op: "entry.put", ...params });
			// Without a scope of its own the entry got the session default scope, if the user set one.
			const scope = params.scope ?? client.defaultScope ?? ["*"];
			return { ...text(`Recorded entry ${result.id}, readable by ${readers(scope)}.`), details: result };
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
		op: z.enum(["request", "list", "grant", "deny", "scope", "groups"]),
		entry: z.string().describe("For `request` and `scope`: the entry id, as shown by know_query.").optional(),
		request: z
			.string()
			.describe("For `grant` and `deny`: the access request id, as shown by op=list and by the direct message that announced it.")
			.optional(),
		reason: z
			.string()
			.describe(
				"For `request`: why you need the entry, at least 10 characters. Whoever decides reads only this, so name the task it is for.",
			)
			.optional(),
		scope: z
			.array(z.string())
			.describe(`For \`scope\`: the entry's new scope, replacing the old one. One or more of: ${SCOPE_SELECTORS}.`)
			.optional(),
	});
	register({
		name: "know_access",
		label: "Know: Access",
		description:
			"Manage who may read knowledge base entries. `request` (needs `entry` and `reason`) asks to read a `[restricted]` entry: its creator is told by direct message, and it or a person decides; the answer reaches this agent as a direct message, and once granted know_get shows the entry. `list` shows the pending requests this agent made or may answer. `grant` and `deny` (need `request`) answer a request for an entry this agent recorded; granting adds the requester to that entry's scope, and the requester is told either way. `scope` (needs `entry` and `scope`) replaces the scope of an entry this agent recorded, e.g. [`*`] to make it public. `groups` lists the `@<group>` names that can be used in a scope and who is in them; only people create or change groups.",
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
						? "No groups exist. Only people create them; scope by `<project>/*` or `<project>/<name>` instead."
						: groups.map(formatGroup).join("\n\n");
				return { ...text(body), details: { groups } };
			}
			if (params.op === "request") {
				if (params.entry === undefined || params.reason === undefined) {
					throw new Error("request needs `entry` (the id of a [restricted] entry from know_query) and `reason` (why you need it)");
				}
				const request = await client.request({ op: "access.request", entry: params.entry, reason: params.reason });
				// The answer is a direct message: stay connected to receive it.
				client.start();
				return {
					...text(
						`Requested access to entry ${request.entry.id} (request=${request.id}). ${request.entry.created_by.id} was told by direct message; the answer will arrive in this session as a direct message. Carry on with other work meanwhile.`,
					),
					details: { requests: [request] },
				};
			}
			if (params.op === "scope") {
				if (params.entry === undefined || params.scope === undefined) {
					throw new Error("scope needs `entry` (the id of an entry you recorded) and `scope` (the complete new list of selectors)");
				}
				const entry = await client.request({ op: "entry.scope", id: params.entry, scope: params.scope });
				return { ...text(`Entry ${entry.id} is now readable by ${readers(entry.scope)}.`), details: { entry } };
			}
			if (params.request === undefined) {
				throw new Error(`${params.op} needs \`request\`: the access request id; use op=list to see the pending ones`);
			}
			const request = await client.request({ op: "access.resolve", id: params.request, grant: params.op === "grant" });
			const outcome =
				request.status === "granted"
					? `Granted: ${request.requester.id} can now read entry ${request.entry.id}`
					: `Denied: entry ${request.entry.id} stays outside the scope of ${request.requester.id}`;
			return { ...text(`${outcome}. ${request.requester.id} was told by direct message.`), details: { requests: [request] } };
		},
	});
}
