/**
 * Wire protocol between knowd and its clients (omp extension, web UI).
 *
 * Transport: one JSON object per WebSocket text frame.
 *   client -> server  { id, req: { op, ...params } } (RequestFrame)
 *   server -> client  { id, ok, result | error }     (ResponseFrame)
 *   server -> client  { push: "event", ... }         (EventPush)
 *
 * `hello` must be the first request on a connection; it binds the connection to an agent.
 */
import { z } from "zod";

/** Dot-separated lowercase path: type names (`bug.report`) and topics (`know.daemon.schema`). */
const dottedName = z
	.string()
	.max(120)
	.regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/, "expected dot-separated lowercase segments, e.g. project.area");

export const TypeName = dottedName;
export const Topic = dottedName;
export const Tag = z
	.string()
	.max(60)
	.regex(/^[a-z0-9][a-z0-9_-]*$/, "expected a lowercase tag, e.g. perf or api-v2");

const JsonObject = z.record(z.string(), z.unknown());

export const Agent = z.object({
	/** Stable per agent session; subscriptions and their cursors are keyed by it. */
	id: z.string().min(1).max(200),
	name: z.string().min(1).max(200),
	cwd: z.string().max(1000),
});
export type Agent = z.infer<typeof Agent>;

/**
 * Subscription filter. Conditions are ANDed and at least one is required.
 * `topic` matches the topic itself and everything below it; `tags` must all be present.
 */
export const Filter = z
	.object({
		topic: Topic.optional(),
		tags: z.array(Tag).min(1).max(20).optional(),
		type: TypeName.optional(),
	})
	.refine(f => f.topic !== undefined || f.tags !== undefined || f.type !== undefined, {
		message: "filter needs at least one of topic, tags, type",
	});
export type Filter = z.infer<typeof Filter>;

/**
 * How a matching event reaches the subscriber's session. The daemon stores and echoes it;
 * the client maps it onto its host (omp `pi.sendMessage` deliverAs values).
 */
export const Deliver = z.enum(["aside", "steer", "followUp", "nextTurn"]);
export type Deliver = z.infer<typeof Deliver>;

export const Request = z.discriminatedUnion("op", [
	z.object({ op: z.literal("hello"), agent: Agent }),
	z.object({
		op: z.literal("type.define"),
		name: TypeName,
		description: z.string().min(1).max(2000),
		/** JSON Schema (draft 2020-12) with `type: "object"` at the root. */
		schema: JsonObject,
	}),
	z.object({ op: z.literal("type.list") }),
	z.object({ op: z.literal("type.get"), name: TypeName, version: z.number().int().positive().optional() }),
	z.object({
		op: z.literal("entry.put"),
		type: TypeName,
		/** Defaults to the latest version of `type`. */
		version: z.number().int().positive().optional(),
		topic: Topic,
		tags: z.array(Tag).max(20).default([]),
		title: z.string().min(1).max(300),
		data: JsonObject,
	}),
	z.object({
		op: z.literal("entry.query"),
		type: TypeName.optional(),
		topic: Topic.optional(),
		tags: z.array(Tag).min(1).max(20).optional(),
		/** Full-text query over title and data values (web-search syntax). */
		text: z.string().min(1).max(500).optional(),
		/** JSON containment: entries whose data contains this object. */
		where: JsonObject.optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	z.object({ op: z.literal("sub.create"), filter: Filter, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("sub.list") }),
	z.object({ op: z.literal("sub.delete"), id: z.uuid() }),
	/** Advances the subscription's durable cursor; events up to `seq` are not redelivered. */
	z.object({ op: z.literal("ack"), sub: z.uuid(), seq: z.number().int().nonnegative() }),
]);
/** Request as the daemon sees it (defaults applied). */
export type Request = z.infer<typeof Request>;
/** Request as a client writes it (defaulted fields optional). */
export type RequestInput = z.input<typeof Request>;
export type Op = Request["op"];

/** The request is nested so its own fields (e.g. `sub.delete`'s `id`) cannot shadow the frame id. */
export interface RequestFrame {
	id: number;
	req: RequestInput;
}

const FrameShape = z.looseObject({ id: z.number().int(), req: z.unknown() });

/** `id` is null when the frame cannot be correlated with a response. */
export type ParsedRequest = { id: number; req: Request } | { id: number | null; error: string };

/** Validates one decoded client frame. */
export function parseRequest(raw: unknown): ParsedRequest {
	const frame = FrameShape.safeParse(raw);
	if (!frame.success) return { id: null, error: "expected a request frame { id: number, req: {...} }" };
	const req = Request.safeParse(frame.data.req);
	if (!req.success) return { id: frame.data.id, error: z.prettifyError(req.error) };
	return { id: frame.data.id, req: req.data };
}

export interface TypeSummary {
	name: string;
	version: number;
	description: string;
}

export interface TypeDef extends TypeSummary {
	schema: Record<string, unknown>;
	created_at: string;
}

export interface Entry {
	id: string;
	/** Global, gap-tolerant, strictly increasing commit order. */
	seq: number;
	type: string;
	version: number;
	topic: string;
	tags: string[];
	title: string;
	data: Record<string, unknown>;
	created_by: { id: string; name: string; cwd: string };
	created_at: string;
}

export interface Subscription {
	id: string;
	filter: Filter;
	deliver: Deliver;
	created_at: string;
	/** Highest acknowledged `Entry.seq`; delivery resumes after it. */
	last_seq: number;
}

export interface Results {
	hello: { subscriptions: Subscription[] };
	"type.define": { name: string; version: number; created: boolean };
	"type.list": TypeSummary[];
	"type.get": TypeDef;
	"entry.put": { id: string; seq: number };
	"entry.query": Entry[];
	"sub.create": Subscription;
	"sub.list": Subscription[];
	"sub.delete": { deleted: boolean };
	ack: Record<string, never>;
}

export type ResponseFrame = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

export interface EventPush {
	push: "event";
	/** Subscription id; `filter` and `deliver` are that subscription's. */
	sub: string;
	filter: Filter;
	deliver: Deliver;
	entry: Entry;
}

export type ServerFrame = ResponseFrame | EventPush;
