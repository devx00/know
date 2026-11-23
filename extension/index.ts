/**
 * omp extension: connects each agent session to knowd.
 *
 * - Registers the `know_*` tools (query, put, types, define type, subscriptions).
 * - Holds one WebSocket per session, identified by the session id, so subscriptions and their
 *   cursors survive restarts and resumes.
 * - Turns subscription pushes into session messages via `pi.sendMessage`, which can wake an idle
 *   agent or steer a running one, depending on the subscription's `deliver` mode.
 *
 * Imports from `@know/protocol` are type-only: omp loads this file as-is, with no dependencies.
 */
import type { Agent, Entry, EventPush, Filter, RequestInput, ResponseFrame, Results, Subscription } from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const KNOWD_URL = process.env.KNOW_URL ?? "ws://127.0.0.1:7575/ws";
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** `customType` of the session messages this extension injects. */
const EVENT_MESSAGE = "know.event";

interface Pending {
	resolve(result: unknown): void;
	reject(err: Error): void;
	timer: Timer;
}

function formatFilter(filter: Filter): string {
	const parts: string[] = [];
	if (filter.topic) parts.push(`topic=${filter.topic}`);
	if (filter.tags) parts.push(`tags=${filter.tags.join(",")}`);
	if (filter.type) parts.push(`type=${filter.type}`);
	return parts.join(" ");
}

function formatEntry(entry: Entry): string {
	const tags = entry.tags.length > 0 ? ` tags=${entry.tags.join(",")}` : "";
	return [
		entry.title,
		`  id=${entry.id} type=${entry.type}@${entry.version} topic=${entry.topic}${tags}`,
		`  by ${entry.created_by.name} in ${entry.created_by.cwd} at ${entry.created_at}`,
		`  ${JSON.stringify(entry.data)}`,
	].join("\n");
}

/** One session's connection to knowd. */
class Client {
	readonly #pi: ExtensionAPI;
	#ctx: ExtensionContext | null = null;
	#agent: Agent | null = null;
	#ws: WebSocket | null = null;
	/** Settles once `hello` is answered on the current socket. */
	#ready: Promise<void> | null = null;
	readonly #pending = new Map<number, Pending>();
	#nextId = 1;
	/** Reconnect in the background: set for main sessions and any session holding subscriptions. */
	#persistent = false;
	#shutDown = false;
	#retryMs = RECONNECT_MIN_MS;
	#retryTimer: Timer | null = null;
	/** Highest seq delivered per subscription, to drop at-least-once redeliveries. */
	readonly #delivered = new Map<string, number>();

	constructor(pi: ExtensionAPI) {
		this.#pi = pi;
	}

	/** Points the client at `ctx`'s session; a changed session id drops the old connection. */
	bind(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId();
		const id = ctx.agent.kind === "sub" ? `${sessionId}/${ctx.agent.id}` : sessionId;
		this.#ctx = ctx;
		if (this.#agent?.id === id) return;
		this.#agent = { id, name: ctx.agent.name, cwd: ctx.cwd };
		this.#reset("the session changed");
	}

	/** Connects now and keeps reconnecting, so pushes arrive without a tool call first. */
	start(): void {
		this.#persistent = true;
		this.#shutDown = false;
		void this.#connect().catch(() => {});
	}

	shutdown(): void {
		this.#shutDown = true;
		if (this.#retryTimer !== null) this.#ctx?.clearTimer(this.#retryTimer);
		this.#retryTimer = null;
		this.#reset("the session shut down");
	}

	async request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		await this.#connect();
		return this.#send(req);
	}

	#send<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`not connected to knowd at ${KNOWD_URL}`));
		const id = this.#nextId++;
		// The daemon answers each request with that op's result type (see @know/protocol Results).
		const { promise, resolve, reject } = Promise.withResolvers<Results[R["op"]]>();
		const timer = setTimeout(() => {
			this.#pending.delete(id);
			reject(new Error(`knowd did not answer ${req.op} within ${REQUEST_TIMEOUT_MS / 1000}s`));
		}, REQUEST_TIMEOUT_MS);
		this.#pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer });
		ws.send(JSON.stringify({ id, req }));
		return promise;
	}

	#connect(): Promise<void> {
		if (this.#ready) return this.#ready;
		const agent = this.#agent;
		if (!agent) return Promise.reject(new Error("know: no session bound yet"));
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const ws = new WebSocket(KNOWD_URL);
		this.#ws = ws;
		this.#ready = promise;
		// These callbacks run outside omp's handler isolation, where a throw is fatal to the whole
		// session, so each body is guarded.
		ws.onopen = () =>
			this.#guard(() => {
				this.#send({ op: "hello", agent }).then(
					hello => {
						this.#retryMs = RECONNECT_MIN_MS;
						if (hello.subscriptions.length > 0) this.#persistent = true;
						resolve();
					},
					err => {
						reject(err);
						ws.close();
					},
				);
			});
		ws.onmessage = event => this.#guard(() => this.#onFrame(JSON.parse(String(event.data))));
		ws.onclose = () =>
			this.#guard(() => {
				reject(new Error(`knowd is unreachable at ${KNOWD_URL} (is the know compose stack up?)`));
				// A socket replaced by #reset is no longer ours to react to.
				if (this.#ws !== ws) return;
				this.#reset("the connection to knowd was lost");
				this.#scheduleReconnect();
			});
		return promise;
	}

	/** Forgets the current socket, if any, and fails its in-flight requests. */
	#reset(reason: string): void {
		const ws = this.#ws;
		this.#ws = null;
		this.#ready = null;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error(`knowd request abandoned: ${reason}`));
		}
		this.#pending.clear();
		ws?.close();
	}

	#scheduleReconnect(): void {
		if (!this.#persistent || this.#shutDown || !this.#ctx) return;
		this.#retryTimer = this.#ctx.setTimeout(() => {
			this.#retryTimer = null;
			void this.#connect().catch(() => {});
		}, this.#retryMs);
		this.#retryMs = Math.min(this.#retryMs * 2, RECONNECT_MAX_MS);
	}

	#onFrame(frame: unknown): void {
		if (typeof frame !== "object" || frame === null) return;
		if ("push" in frame) {
			// knowd is the trusted peer; its frames follow @know/protocol.
			this.#deliver(frame as EventPush);
			return;
		}
		const response = frame as ResponseFrame;
		const pending = this.#pending.get(response.id);
		if (!pending) return;
		this.#pending.delete(response.id);
		clearTimeout(pending.timer);
		if (response.ok) pending.resolve(response.result);
		else pending.reject(new Error(response.error));
	}

	/** Injects a matched entry into the session, then advances the subscription's durable cursor. */
	#deliver(push: EventPush): void {
		const { sub, filter, deliver, entry } = push;
		if ((this.#delivered.get(sub) ?? 0) < entry.seq) {
			this.#pi.sendMessage(
				{
					customType: EVENT_MESSAGE,
					content: `[know] New knowledge base entry matching your subscription (${formatFilter(filter)}):\n${formatEntry(entry)}`,
					display: true,
					details: push,
					attribution: "agent",
				},
				deliver === "nextTurn" ? { deliverAs: "nextTurn" } : { deliverAs: deliver, triggerTurn: true },
			);
			this.#delivered.set(sub, entry.seq);
		}
		this.request({ op: "ack", sub, seq: entry.seq }).catch(err => this.#pi.logger.warn(`know: ack failed: ${err}`));
	}

	#guard(body: () => void): void {
		try {
			body();
		} catch (err) {
			this.#pi.logger.warn(`know: ${err}`);
		}
	}
}

export default function know(pi: ExtensionAPI): void {
	const z = pi.zod;
	const client = new Client(pi);

	const attach = (_event: unknown, ctx: ExtensionContext): void => {
		client.bind(ctx);
		// Subagents are short-lived: they connect on first tool use instead.
		if (ctx.agent.kind === "main") client.start();
	};
	pi.on("session_start", attach);
	pi.on("session_switch", attach);
	pi.on("session_branch", attach);
	pi.on("session_shutdown", () => client.shutdown());

	const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

	// Schemas are hoisted into consts: written inline in registerTool they infer `unknown` params.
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
		limit: z.number().int().describe("Maximum entries to return (1-100, default 20).").optional(),
	});
	pi.registerTool({
		name: "know_query",
		label: "Know: Query",
		description:
			"Search the shared knowledge base: structured entries (decisions, findings, facts) recorded by agents across sessions and projects. Check it before re-deriving something another agent may already have recorded. Every filter is optional and they are ANDed; with none, the newest entries are returned.",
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
	pi.registerTool({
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
	pi.registerTool({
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
	pi.registerTool({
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
	pi.registerTool({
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
