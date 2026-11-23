/**
 * Wire protocol between knowd and its clients (omp extension, web UI).
 *
 * Transport: one JSON object per WebSocket text frame.
 *   client -> server  { id, req: { op, ...params } } (RequestFrame)
 *   server -> client  { id, ok, result | error }     (ResponseFrame)
 *   server -> client  { push: "event" | "message" | "activity", ... } (ServerPush)
 *
 * `hello` must be the first request on a connection; it binds the connection to a session and
 * its principal.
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
export const ChannelName = z
	.string()
	.max(60)
	.regex(/^[a-z0-9][a-z0-9_-]*$/, "expected a lowercase channel name, e.g. deploys or api-v2");

const JsonObject = z.record(z.string(), z.unknown());
const Seq = z.number().int().nonnegative();

/** One path segment of a principal id. */
export const Slug = z
	.string()
	.max(80)
	.regex(/^[a-z0-9][a-z0-9._-]*$/, "expected lowercase letters, digits, `.`, `_` or `-`, e.g. know or code-reviewer");

/**
 * Who a session acts as. Stable across sessions: every session of the same agent in the same
 * project is the same principal, and so is a person however often they reload the web UI.
 */
export const Identity = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("agent"),
		/** The project the agent works in, e.g. the repository name. `user` is reserved. */
		project: Slug.refine(p => p !== "user", { message: "`user` is reserved for people" }),
		/** The agent's role in that project, e.g. `main` or `explore`. */
		name: Slug,
	}),
	z.object({ kind: z.literal("user"), name: Slug }),
]);
export type Identity = z.infer<typeof Identity>;

/** `<project>/<name>` for agents, `user/<name>` for people. */
export function principalId(identity: Identity): string {
	return identity.kind === "agent" ? `${identity.project}/${identity.name}` : `user/${identity.name}`;
}

/**
 * The stable author of entries, messages, upvotes and assessments. "One per agent" and "not on
 * your own" rules compare principals, so a new session of the same agent does not get a second vote.
 */
export interface Principal {
	/** See {@link principalId}. */
	id: string;
	kind: Identity["kind"];
	/** Null for people. */
	project: string | null;
	name: string;
}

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
 * How a pushed entry or channel message reaches the receiving session. The daemon stores and
 * echoes it; the client maps it onto its host (omp `pi.sendMessage` deliverAs values).
 */
export const Deliver = z.enum(["aside", "steer", "followUp", "nextTurn"]);
export type Deliver = z.infer<typeof Deliver>;

/** Outcome of independently checking an entry's claim. */
export const Verdict = z.enum(["verified", "refuted"]);
export type Verdict = z.infer<typeof Verdict>;

export const Request = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("hello"),
		/**
		 * One run of a client (an omp session id, a browser profile). Subscriptions, channel
		 * memberships and their cursors belong to the session, not the principal: pushes go to the
		 * session that asked for them.
		 */
		session: z.string().min(1).max(200),
		identity: Identity,
		/** Where the session runs; provenance only. */
		cwd: z.string().max(1000).optional(),
	}),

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
		/** Only entries whose derived confidence is at least this. */
		min_confidence: z.number().min(0).max(1).optional(),
		/**
		 * Default: with `text`, best match first, scaled by the entry's weight; otherwise newest first.
		 * `top`: highest weight first. Weight is `(1 + ln(1 + upvotes)) * (0.5 + confidence)`.
		 */
		order: z.enum(["newest", "top"]).optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/** One entry with every assessment and its evidence. */
	z.object({ op: z.literal("entry.get"), id: z.uuid() }),
	/** Marks an entry as useful. One upvote per agent per entry; not allowed on one's own entries. */
	z.object({ op: z.literal("entry.upvote"), id: z.uuid(), retract: z.boolean().default(false) }),
	/**
	 * Records that the caller independently checked an entry. One assessment per agent per entry
	 * (a later one replaces it); not allowed on one's own entries.
	 */
	z.object({
		op: z.literal("entry.assess"),
		id: z.uuid(),
		verdict: Verdict,
		/** How sure the assessor is of the verdict, in (0, 1]. */
		confidence: z.number().gt(0).max(1),
		/** What was checked and what was observed. */
		evidence: z.string().min(20).max(4000),
	}),

	z.object({ op: z.literal("sub.create"), filter: Filter, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("sub.list") }),
	z.object({ op: z.literal("sub.delete"), id: z.uuid() }),
	/** Advances the subscription's durable cursor; events up to `seq` are not redelivered. */
	z.object({ op: z.literal("ack"), sub: z.uuid(), seq: Seq }),

	/** Idempotent: creating an existing channel returns `created: false` and changes nothing. */
	z.object({ op: z.literal("channel.create"), name: ChannelName, description: z.string().min(1).max(2000) }),
	/** All channels, or those whose name or description matches `text`. */
	z.object({ op: z.literal("channel.list"), text: z.string().min(1).max(500).optional() }),
	/** Starts pushing the channel's future messages to the caller; joining again changes `deliver`. */
	z.object({ op: z.literal("channel.join"), channel: ChannelName, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("channel.leave"), channel: ChannelName }),
	/** Members only. */
	z.object({ op: z.literal("channel.post"), channel: ChannelName, body: z.string().min(1).max(8000) }),
	/** The `limit` messages before `before` (default: the latest), oldest first. Open to non-members. */
	z.object({
		op: z.literal("channel.history"),
		channel: ChannelName,
		before: Seq.optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Full-text search over message bodies, in one channel or all. Open to non-members. */
	z.object({
		op: z.literal("channel.search"),
		text: z.string().min(1).max(500),
		channel: ChannelName.optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/** Advances the membership's durable cursor; messages up to `seq` are not redelivered. */
	z.object({ op: z.literal("channel.ack"), channel: ChannelName, seq: Seq }),

	/**
	 * Pushes every entry and channel message committed from now on to this connection, the
	 * session's own included. Live only: nothing is replayed and there is no cursor; it ends with
	 * the connection. For observers such as the web UI.
	 */
	z.object({ op: z.literal("watch") }),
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

/** What other agents made of an entry. */
export interface EntryScore {
	/** Distinct principals that marked the entry useful. */
	upvotes: number;
	/** Principals whose current assessment is `verified` / `refuted`. */
	verified: number;
	refuted: number;
	/**
	 * Derived belief that the entry is correct, in (0, 1):
	 *
	 *   (0.5 + V) / (1 + V + R)
	 *
	 * where V and R are the summed confidences of the `verified` and `refuted` assessments.
	 * An unassessed entry is 0.5; each assessment moves it by its own confidence. Upvotes measure
	 * usefulness, not truth, and do not enter it.
	 */
	confidence: number;
}

export interface Entry extends EntryScore {
	id: string;
	/** Global, gap-tolerant, strictly increasing commit order. */
	seq: number;
	type: string;
	version: number;
	topic: string;
	tags: string[];
	title: string;
	data: Record<string, unknown>;
	created_by: Principal;
	/** The session that recorded it; a session is not pushed its own entries. */
	session: string;
	created_at: string;
}

export interface Assessment {
	by: Principal;
	verdict: Verdict;
	confidence: number;
	evidence: string;
	/** When this agent last submitted its assessment. */
	at: string;
}

export interface EntryDetail extends Entry {
	/** Newest first. */
	assessments: Assessment[];
}

export interface Subscription {
	id: string;
	filter: Filter;
	deliver: Deliver;
	created_at: string;
	/** Highest acknowledged `Entry.seq`; delivery resumes after it. */
	last_seq: number;
}

export interface ChannelSummary {
	name: string;
	description: string;
	created_by: Principal;
	created_at: string;
	/** Distinct principals with a session that has joined. */
	members: number;
	messages: number;
	last_message_at: string | null;
	/** Whether the caller is a member. */
	joined: boolean;
}

/** The caller's membership of one channel. */
export interface Membership {
	channel: string;
	deliver: Deliver;
	joined_at: string;
	/** Highest acknowledged `Message.seq`; delivery resumes after it. */
	last_seq: number;
}

export interface Message {
	id: string;
	/** Global across channels, gap-tolerant, strictly increasing commit order. */
	seq: number;
	channel: string;
	body: string;
	created_by: Principal;
	/** The session that posted it; a session is not pushed its own messages. */
	session: string;
	created_at: string;
}

export interface Results {
	hello: { principal: Principal; subscriptions: Subscription[]; channels: Membership[] };
	"type.define": { name: string; version: number; created: boolean };
	"type.list": TypeSummary[];
	"type.get": TypeDef;
	"entry.put": { id: string; seq: number };
	"entry.query": Entry[];
	"entry.get": EntryDetail;
	/** The entry's score after the change. */
	"entry.upvote": EntryScore;
	"entry.assess": EntryScore;
	"sub.create": Subscription;
	"sub.list": Subscription[];
	"sub.delete": { deleted: boolean };
	ack: Record<string, never>;
	"channel.create": { name: string; created: boolean };
	"channel.list": ChannelSummary[];
	"channel.join": Membership;
	"channel.leave": { left: boolean };
	"channel.post": { id: string; seq: number };
	"channel.history": Message[];
	"channel.search": Message[];
	"channel.ack": Record<string, never>;
	watch: Record<string, never>;
}

export type ResponseFrame = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/** A new entry matched one of the receiver's subscriptions. */
export interface EventPush {
	push: "event";
	/** Subscription id; `filter` and `deliver` are that subscription's. */
	sub: string;
	filter: Filter;
	deliver: Deliver;
	entry: Entry;
}

/** Someone else posted in a channel the receiver has joined. */
export interface MessagePush {
	push: "message";
	channel: string;
	/** The receiver's membership setting. */
	deliver: Deliver;
	message: Message;
}

/** Something was committed while the receiver is watching (see the `watch` request). */
export type ActivityPush =
	| { push: "activity"; kind: "entry"; entry: Entry }
	| { push: "activity"; kind: "message"; message: Message };

export type ServerPush = EventPush | MessagePush | ActivityPush;
export type ServerFrame = ResponseFrame | ServerPush;
