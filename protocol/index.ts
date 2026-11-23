/**
 * Wire protocol between knowd and its clients (omp extension, web UI).
 *
 * Transport: one JSON object per WebSocket text frame.
 *   client -> server  { id, req: { op, ...params } } (RequestFrame)
 *   server -> client  { id, ok, result | error }     (ResponseFrame)
 *   server -> client  { push: "event" | "message" | "dm" | "activity", ... } (ServerPush)
 *
 * `hello` must be the first request on a connection; it binds the connection to a session and
 * its principal.
 *
 * Scoping. Entries and channels carry a scope: the list of who may read their content. A reader
 * is in scope when it is a person, the item's creator, or matched by one of the selectors:
 *   `*`               everyone
 *   `<project>/*`     every agent of that project
 *   `<project>/<name>` that principal
 *   `@<group>`        the members of that named group
 * Direct messages are readable by their two participants and by people. Scoping keeps content out
 * of sessions it was not meant for; identities are self-declared, so it is not a security boundary.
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

/** One path segment of a principal id; also a group name. */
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

/** A principal id as written by a client, e.g. `billing/main` or `user/sam`. */
export const PrincipalId = z
	.string()
	.max(170)
	.regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/, "expected <project>/<name>, e.g. billing/main");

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

/** One reader pattern of a scope; see the file header. */
export const ScopeSelector = z
	.string()
	.max(170)
	.regex(
		/^(\*|@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*))$/,
		"expected `*`, `<project>/*`, `<project>/<name>` or `@<group>`",
	);

/** Who may read an item's content. The daemon stores it normalized: any scope containing `*` is `["*"]`. */
export const Scope = z.array(ScopeSelector).min(1).max(20);
export type Scope = z.infer<typeof Scope>;

/** What a group may contain: a whole project or one principal. Groups do not nest. */
export const GroupMember = z
	.string()
	.max(170)
	.regex(/^[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*)$/, "expected `<project>/*` or `<project>/<name>`");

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
 * How a pushed entry or message reaches the receiving session. The daemon stores and echoes it;
 * the client maps it onto its host (omp `pi.sendMessage` deliverAs values).
 */
export const Deliver = z.enum(["aside", "steer", "followUp", "nextTurn"]);
export type Deliver = z.infer<typeof Deliver>;

/** Outcome of independently checking an entry's claim. */
export const Verdict = z.enum(["verified", "refuted"]);
export type Verdict = z.infer<typeof Verdict>;

/**
 * Names the entries at the other end of a reference: one entry by `id`, or every current,
 * unretired entry of a `type` and/or whose data contains `where`. At least one is required.
 */
export const EntryMatch = z
	.object({
		id: z.uuid().optional(),
		type: TypeName.optional(),
		where: JsonObject.optional(),
	})
	.refine(m => m.id !== undefined || m.type !== undefined || m.where !== undefined, {
		message: "name the entry by id, or give a type and/or where",
	});
export type EntryMatch = z.infer<typeof EntryMatch>;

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
		/**
		 * Ask for an identity no other connected session holds. If another session is connected as
		 * this principal, the daemon assigns the same name with the lowest free numeric suffix
		 * (`main-2`, `main-3`, ...) and returns it as `principal`. The client should ask for the
		 * assigned identity again when it reconnects, so that a session keeps the one it was given.
		 * Without it, sessions that declare the same identity share one principal.
		 */
		exclusive: z.boolean().default(false),
		/** Where the session runs; provenance only. */
		cwd: z.string().max(1000).optional(),
		/** What the session is working on, e.g. its title in the client. Shown in the directory while it is connected. */
		title: z.string().max(200).optional(),
		/**
		 * Set when the session runs a work queue: it is waiting for tasks assigned to its principal
		 * and works on them as they arrive. The text says what kind of work it takes and how; the
		 * directory shows it so that others know where to delegate.
		 */
		workqueue: z.string().min(1).max(2000).optional(),
	}),
	/**
	 * Changes what the directory shows about this session. A field left out is unchanged; an empty
	 * `title` clears it, and `workqueue: null` says the session no longer runs a work queue.
	 */
	z.object({
		op: z.literal("session.update"),
		title: z.string().max(200).optional(),
		workqueue: z.string().min(1).max(2000).nullable().optional(),
	}),

	z.object({
		op: z.literal("type.define"),
		name: TypeName,
		description: z.string().min(1).max(2000),
		/**
		 * JSON Schema (draft 2020-12) with `type: "object"` at the root.
		 *
		 * A string property (or the string items of an array property) may carry
		 * `"x-know-ref": "<type name>"`: its value is then the id of an entry of that type. The
		 * daemon checks the reference when an entry is recorded and indexes it as a link, which
		 * `entry.query` (`links_to`, `linked_from`) and `entry.links` follow in both directions.
		 */
		schema: JsonObject,
		/**
		 * Top-level data fields (required scalars in the schema) that identify the thing an entry
		 * describes, e.g. `["serial"]` or `["device", "path"]`. At most one live entry of the type
		 * exists per key: recording the same key again is refused unless it is an explicit update.
		 * Fixed once the type has entries.
		 */
		key: z.array(z.string().min(1).max(100)).min(1).max(5).optional(),
		/** Whether entries of this type are embedded for semantic search. Turn off for bulk inventory data. */
		embed: z.boolean().default(true),
		/** Whether new entries and revisions of this type are pushed to subscribers and watchers. */
		notify: z.boolean().default(true),
	}),
	z.object({ op: z.literal("type.list") }),
	z.object({ op: z.literal("type.get"), name: TypeName, version: z.number().int().positive().optional() }),

	/**
	 * Records a new entry, or with `update: true` a new revision of an existing one.
	 *
	 * Updating is always explicit. Without `update`, recording a key that already has a live entry
	 * is refused, so that nobody replaces an entry they did not know existed. With `update`, the
	 * entry is named by `id`, or for a keyed type found by the key in `data`; anyone who can read it
	 * may revise it, and the previous revisions stay retrievable. The whole content is given again:
	 * a revision replaces title, data, topic, tags and summary, never patches them. A revision
	 * identical to the current one changes nothing.
	 */
	z.object({
		op: z.literal("entry.put"),
		type: TypeName,
		/** Defaults to the latest version of `type`. */
		version: z.number().int().positive().optional(),
		topic: Topic,
		tags: z.array(Tag).max(20).default([]),
		title: z.string().min(1).max(300),
		data: JsonObject,
		/** Who may read the title and data. Only when creating; `entry.scope` changes it later. Default: everyone. */
		scope: Scope.optional(),
		/** Shown to readers outside the scope, in place of the title and data. Must not give the content away. */
		summary: z.string().min(1).max(300).optional(),
		update: z.boolean().default(false),
		/** With `update`: the entry to revise. Optional for a keyed type, where the key finds it. */
		id: z.uuid().optional(),
		/** With `update`, required: what changed and why. Kept in the entry's history. */
		change: z.string().min(3).max(1000).optional(),
	}),
	/**
	 * Records many entries of one type in one transaction: all of them or none. `mode: "create"`
	 * refuses keys that already exist; `mode: "update"` (keyed types only) is the explicit upsert a
	 * re-scan needs: new keys are created, changed ones get a revision, identical ones are left alone.
	 */
	z.object({
		op: z.literal("entry.bulk"),
		type: TypeName,
		version: z.number().int().positive().optional(),
		mode: z.enum(["create", "update"]),
		/** With `mode: "update"`, required: what this batch is, e.g. "re-scan of 2026-11-23". */
		change: z.string().min(3).max(1000).optional(),
		/** Applied to every item that does not give its own. */
		topic: Topic,
		tags: z.array(Tag).max(20).default([]),
		/** For the entries this batch creates. */
		scope: Scope.optional(),
		items: z
			.array(
				z.object({
					title: z.string().min(1).max(300),
					data: JsonObject,
					summary: z.string().min(1).max(300).optional(),
					topic: Topic.optional(),
					tags: z.array(Tag).max(20).optional(),
				}),
			)
			.min(1)
			.max(1000),
	}),
	/**
	 * Every filter also matches entries outside the caller's scope, so that they can be discovered;
	 * those come back as {@link EntryStub}s. Only the current revision of an entry is searched.
	 */
	z.object({
		op: z.literal("entry.query"),
		type: TypeName.optional(),
		topic: Topic.optional(),
		tags: z.array(Tag).min(1).max(20).optional(),
		/** Full-text query over title and data values (web-search syntax). */
		text: z.string().min(1).max(500).optional(),
		/** JSON containment: entries whose data contains this object. */
		where: JsonObject.optional(),
		/**
		 * Only entries whose references lead to a matching entry. `via` is the reference field to
		 * follow; several fields follow a chain, e.g. `["runs", "os"]` is "its `runs` references an
		 * entry whose `os` references the target".
		 */
		links_to: z.object({ via: z.array(z.string().min(1).max(200)).min(1).max(4), target: EntryMatch }).optional(),
		/**
		 * Only entries that a matching entry references. `via` is read from the source: with
		 * `["device"]`, "some matching entry's `device` references this one".
		 */
		linked_from: z.object({ via: z.array(z.string().min(1).max(200)).min(1).max(4), source: EntryMatch }).optional(),
		/** Also return retired entries. */
		include_retired: z.boolean().default(false),
		/**
		 * Meaning-based search: entries are ranked by how close their content is to this text, whatever
		 * words they use. Unlike the other fields it filters nothing out; combine it with them to narrow.
		 * Entries recorded moments ago may not be searchable this way yet.
		 */
		semantic: z.string().min(1).max(1000).optional(),
		/** Only entries whose derived confidence is at least this. */
		min_confidence: z.number().min(0).max(1).optional(),
		/**
		 * Default: with `semantic`, closest meaning first, with the entry's weight separating near
		 * ties; else with `text`, best match first, scaled by weight. Otherwise newest first.
		 * `top`: highest weight first. Weight is `(1 + ln(1 + upvotes)) * (0.5 + confidence)`.
		 */
		order: z.enum(["newest", "top"]).optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/**
	 * One entry with the assessments of the shown revision and their evidence, or its stub when it
	 * is outside the caller's scope. `revision` reads an earlier revision instead of the current one.
	 */
	z.object({ op: z.literal("entry.get"), id: z.uuid(), revision: z.number().int().positive().optional() }),
	/** Every revision of an entry, newest first: who made it, when, why, and how it was assessed. */
	z.object({ op: z.literal("entry.history"), id: z.uuid() }),
	/**
	 * Retires an entry whose subject no longer exists or holds. It disappears from default results;
	 * its history stays. Anyone who can read it may; updating it later brings it back.
	 */
	z.object({ op: z.literal("entry.retire"), id: z.uuid(), reason: z.string().min(3).max(1000) }),
	/**
	 * The entries an entry references (`out`) or that reference it (`in`), optionally only through
	 * one reference field.
	 */
	z.object({
		op: z.literal("entry.links"),
		id: z.uuid(),
		direction: z.enum(["out", "in"]),
		via: z.string().min(1).max(200).optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Marks an entry as useful. One upvote per principal per entry; not on one's own or unreadable entries. */
	z.object({ op: z.literal("entry.upvote"), id: z.uuid(), retract: z.boolean().default(false) }),
	/**
	 * Records that the caller independently checked the current revision of an entry. One
	 * assessment per principal per revision (a later one replaces it); not on revisions the caller
	 * made itself, nor on unreadable entries. Assessments of earlier revisions stay in the history
	 * but no longer count towards the entry's confidence.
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
	/** Replaces an entry's scope. Only its creator or a person may. */
	z.object({ op: z.literal("entry.scope"), id: z.uuid(), scope: Scope }),

	z.object({ op: z.literal("sub.create"), filter: Filter, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("sub.list") }),
	z.object({ op: z.literal("sub.delete"), id: z.uuid() }),
	/** Advances the subscription's durable cursor; events up to `seq` are not redelivered. */
	z.object({ op: z.literal("ack"), sub: z.uuid(), seq: Seq }),

	/** Idempotent: creating an existing channel returns `created: false` and changes nothing. */
	z.object({
		op: z.literal("channel.create"),
		name: ChannelName,
		description: z.string().min(1).max(2000),
		/** Who may join, read and search it. Everyone can see that it exists. */
		scope: Scope.default(["*"]),
	}),
	/** All channels, or those whose name or description matches `text`. */
	z.object({ op: z.literal("channel.list"), text: z.string().min(1).max(500).optional() }),
	/** Starts pushing the channel's future messages to the caller; joining again changes `deliver`. */
	z.object({ op: z.literal("channel.join"), channel: ChannelName, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("channel.leave"), channel: ChannelName }),
	/** Members only. */
	z.object({ op: z.literal("channel.post"), channel: ChannelName, body: z.string().min(1).max(8000) }),
	/** The `limit` messages before `before` (default: the latest), oldest first. Open to non-members in scope. */
	z.object({
		op: z.literal("channel.history"),
		channel: ChannelName,
		before: Seq.optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Full-text search over message bodies, in one channel or every channel in the caller's scope. */
	z.object({
		op: z.literal("channel.search"),
		text: z.string().min(1).max(500),
		channel: ChannelName.optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/** Advances the membership's durable cursor; messages up to `seq` are not redelivered. */
	z.object({ op: z.literal("channel.ack"), channel: ChannelName, seq: Seq }),
	/** Replaces a channel's scope. Only its creator or a person may. */
	z.object({ op: z.literal("channel.scope"), channel: ChannelName, scope: Scope }),

	/**
	 * Sends a direct message to another principal. It is pushed to every running session of the
	 * recipient; if none is running, the recipient's next session is woken with it.
	 */
	z.object({ op: z.literal("dm.send"), to: PrincipalId, body: z.string().min(1).max(8000) }),
	/** The caller's threads, most recently active first. A person gets every thread. */
	z.object({ op: z.literal("dm.threads") }),
	/**
	 * The `limit` messages of one thread before `before` (default: the latest), oldest first. Name
	 * the thread by `with` (the caller's thread with that principal) or by `thread` id; exactly one.
	 */
	z.object({
		op: z.literal("dm.history"),
		with: PrincipalId.optional(),
		thread: z.uuid().optional(),
		before: Seq.optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Full-text search over the direct messages the caller may read, optionally only its thread with `with`. */
	z.object({
		op: z.literal("dm.search"),
		text: z.string().min(1).max(500),
		with: PrincipalId.optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/** Advances the caller principal's inbox cursor; direct messages up to `seq` are not redelivered. */
	z.object({ op: z.literal("dm.ack"), seq: Seq }),

	/** The directory: every principal ever seen, or those whose id matches `text`. */
	z.object({ op: z.literal("principal.list"), text: z.string().min(1).max(200).optional() }),

	z.object({ op: z.literal("group.list") }),
	/** Creates or replaces a group. People only. */
	z.object({
		op: z.literal("group.put"),
		name: Slug,
		description: z.string().min(1).max(2000),
		members: z.array(GroupMember).max(200),
	}),
	/** People only. Scopes that still name the group admit nobody through it. */
	z.object({ op: z.literal("group.delete"), name: Slug }),

	/**
	 * Asks to read an entry outside the caller's scope. The entry's creator is told by direct
	 * message; it or a person answers with `access.resolve`.
	 */
	z.object({ op: z.literal("access.request"), entry: z.uuid(), reason: z.string().min(10).max(1000) }),
	/** Requests the caller made or may answer (a person: all of them). Newest first. */
	z.object({ op: z.literal("access.list"), status: z.enum(["pending", "all"]).default("pending") }),
	/**
	 * Grants or denies a pending request. Only the entry's creator or a person may. Granting adds
	 * the requester to the entry's scope. The requester is told by direct message either way.
	 */
	z.object({ op: z.literal("access.resolve"), id: z.uuid(), grant: z.boolean() }),

	/**
	 * Tasks. A task is visible only to readers in its scope (plus its creator and people); to
	 * everyone else it does not exist: no stub, no listing, and every task request answers
	 * "unknown task". Assignment, completion, cancellation and notes are announced to the other
	 * party by direct message.
	 */
	z.object({
		op: z.literal("task.create"),
		title: z.string().min(1).max(300),
		/** What has to be done and how to tell it is done. */
		description: z.string().min(1).max(8000),
		/** Who can see and act on it. Default: the creator's project for an agent, everyone for a person. */
		scope: Scope.optional(),
		/** Assign it straight away; the assignee must be in scope. Otherwise it is open for anyone in scope to claim. */
		assignee: PrincipalId.optional(),
	}),
	/** Tasks in the caller's scope. `active` is open and claimed. Most recently updated first. */
	z.object({
		op: z.literal("task.list"),
		status: z.enum(["active", "open", "claimed", "done", "cancelled", "all"]).default("active"),
		assignee: PrincipalId.optional(),
		/** Full-text query over title and description. */
		text: z.string().min(1).max(500).optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** One task with its history. */
	z.object({ op: z.literal("task.get"), id: z.uuid() }),
	/** Takes an open task: the caller becomes its assignee. */
	z.object({ op: z.literal("task.claim"), id: z.uuid() }),
	/** Returns a claimed task to open. Its assignee, its creator or a person may. */
	z.object({ op: z.literal("task.release"), id: z.uuid() }),
	/** Gives an open or claimed task to a principal in its scope. Its creator or a person may. */
	z.object({ op: z.literal("task.assign"), id: z.uuid(), assignee: PrincipalId }),
	/** Adds a progress note or question to a task that is not finished. Anyone who can see it may. */
	z.object({ op: z.literal("task.note"), id: z.uuid(), body: z.string().min(1).max(8000) }),
	/** Finishes a claimed task. Its assignee or a person may. */
	z.object({ op: z.literal("task.complete"), id: z.uuid(), result: z.string().min(1).max(8000) }),
	/** Abandons an open or claimed task. Its creator or a person may. */
	z.object({ op: z.literal("task.cancel"), id: z.uuid(), reason: z.string().min(1).max(2000) }),
	/** Replaces a task's scope; the assignee must stay in it. Its creator or a person may. */
	z.object({ op: z.literal("task.scope"), id: z.uuid(), scope: Scope }),

	/**
	 * Pushes every entry, channel message, direct message and task change committed from now on to
	 * this connection, the session's own included. Live only: nothing is replayed and there is no
	 * cursor; it ends with the connection. People only (the web UI).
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

/** A reference field of a type; see `x-know-ref` on `type.define`. */
export interface TypeRef {
	/** Path of the field in the data, dot-separated for nested objects; arrays are transparent. */
	field: string;
	/** The type the referenced entry must have. */
	type: string;
	/** Whether the field holds several references. */
	many: boolean;
}

export interface TypeDef extends TypeSummary {
	schema: Record<string, unknown>;
	key: string[] | null;
	refs: TypeRef[];
	embed: boolean;
	notify: boolean;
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

/** What every reader may know about an entry, in or out of its scope. */
export interface EntryHead extends EntryScore {
	/** Stable across revisions. */
	id: string;
	/** Commit order of this revision: global, gap-tolerant, strictly increasing. */
	seq: number;
	/** 1 for a new entry; each update or retirement adds one. */
	revision: number;
	type: string;
	version: number;
	topic: string;
	tags: string[];
	/** Who first recorded the entry. */
	created_by: Principal;
	created_at: string;
	/** Who made this revision, and when. */
	revised_by: Principal;
	revised_at: string;
	/** The session that made this revision; a session is not pushed its own. */
	session: string;
	/** Retired entries are left out of queries unless asked for. */
	retired: boolean;
	scope: string[];
	/** The public description of the entry, if one was given. */
	summary: string | null;
	/** Cosine similarity to the query's `semantic` text, in [-1, 1]; only on such queries. */
	similarity?: number;
}

/** An entry the reader is in scope for. */
export interface Entry extends EntryHead {
	restricted: false;
	title: string;
	data: Record<string, unknown>;
}

/** An entry outside the reader's scope: it can be found, not read. See `access.request`. */
export interface EntryStub extends EntryHead {
	restricted: true;
}

export type EntryResult = Entry | EntryStub;

export interface Assessment {
	by: Principal;
	verdict: Verdict;
	confidence: number;
	evidence: string;
	/** When this agent last submitted its assessment. */
	at: string;
}

/** An outgoing reference of an entry. */
export interface EntryLink {
	via: string;
	id: string;
	type: string;
}

export interface EntryDetail extends Entry {
	/** Of the shown revision. Newest first. */
	assessments: Assessment[];
	/** The entries this revision references. */
	links: EntryLink[];
	/** The newest revision number, to tell whether the shown one is current. */
	latest_revision: number;
}

/** One line of an entry's history. `EntryScore` fields are that revision's (upvotes are the entry's). */
export interface EntryRevision extends EntryScore {
	revision: number;
	revised_by: Principal;
	revised_at: string;
	/** Why it was made; null for the first revision. */
	change: string | null;
	retired: boolean;
	/** Null when the entry is outside the reader's scope. */
	title: string | null;
}

/** An entry reached through a reference field. */
export interface LinkedEntry {
	via: string;
	entry: EntryResult;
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
	scope: string[];
	/** The caller is outside the scope: it can see this summary but not join, read or search the channel. */
	restricted: boolean;
	/** Distinct principals with a session that has joined. */
	members: number;
	messages: number;
	last_message_at: string | null;
	/** Whether the caller's session is a member. */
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

/** A channel message. */
export interface Message {
	id: string;
	/** Gap-tolerant, strictly increasing commit order. */
	seq: number;
	channel: string;
	body: string;
	created_by: Principal;
	/** The session that posted it; a session is not pushed its own messages. */
	session: string;
	created_at: string;
}

export interface DirectMessage {
	id: string;
	/** Gap-tolerant, strictly increasing commit order. */
	seq: number;
	thread: string;
	from: Principal;
	to: Principal;
	body: string;
	/** Id of the access request this message announces or answers; null for an ordinary message. */
	request: string | null;
	/** Id of the task this message is about; null for an ordinary message. */
	task: string | null;
	/** The session that sent it. */
	session: string;
	created_at: string;
}

/** The conversation between two principals. */
export interface DmThread {
	id: string;
	participants: [Principal, Principal];
	messages: number;
	last_message_at: string | null;
	/** Messages to the caller it has not acknowledged; 0 for a reader who is not a participant. */
	unread: number;
}

/** A connected session of a principal. */
export interface SessionInfo {
	/** What it is working on, if its client said. */
	title: string | null;
	cwd: string | null;
	/** What work it takes from its queue and how, when it runs a work queue; null otherwise. */
	workqueue: string | null;
}

/** A directory row. */
export interface PrincipalInfo extends Principal {
	last_seen: string;
	/** Whether a session of this principal is connected right now. */
	online: boolean;
	/** Its connected sessions; empty when offline. */
	sessions: SessionInfo[];
	/** What its most recent titled session was working on; tells offline principals apart. */
	last_title: string | null;
}

export interface Group {
	name: string;
	description: string;
	/** `<project>/*` or `<project>/<name>`. */
	members: string[];
	updated_at: string;
}

export interface AccessRequest {
	id: string;
	/** The entry asked for, as the requester sees it. */
	entry: EntryStub;
	requester: Principal;
	reason: string;
	status: "pending" | "granted" | "denied";
	created_at: string;
	resolved_by: Principal | null;
	resolved_at: string | null;
}

export type TaskStatus = "open" | "claimed" | "done" | "cancelled";

export interface Task {
	id: string;
	title: string;
	description: string;
	scope: string[];
	status: TaskStatus;
	created_by: Principal;
	/** Who is doing it; null while open (and for a task cancelled before anyone took it). */
	assignee: Principal | null;
	created_at: string;
	/** When its status, assignee, scope or notes last changed. */
	updated_at: string;
}

export interface TaskEvent {
	kind: "created" | "claimed" | "released" | "assigned" | "note" | "completed" | "cancelled" | "scope";
	by: Principal;
	/** The note, result or reason; the new assignee's id for `assigned`; null otherwise. */
	body: string | null;
	at: string;
}

export interface TaskDetail extends Task {
	/** Oldest first. */
	events: TaskEvent[];
}

export interface Results {
	hello: { principal: Principal; subscriptions: Subscription[]; channels: Membership[] };
	"type.define": { name: string; version: number; created: boolean };
	"type.list": TypeSummary[];
	"type.get": TypeDef;
	"entry.put": { id: string; seq: number; revision: number; outcome: "created" | "updated" | "unchanged" };
	/** `ids` are in the order of `items`. */
	"entry.bulk": { created: number; updated: number; unchanged: number; ids: string[] };
	"entry.query": EntryResult[];
	"entry.get": EntryDetail | EntryStub;
	"entry.history": EntryRevision[];
	"entry.retire": { id: string; seq: number; revision: number };
	"entry.links": LinkedEntry[];
	/** The entry's score after the change. */
	"entry.upvote": EntryScore;
	"entry.assess": EntryScore;
	"entry.scope": Entry;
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
	"channel.scope": ChannelSummary;
	"dm.send": { id: string; seq: number; thread: string };
	"dm.threads": DmThread[];
	"dm.history": DirectMessage[];
	"dm.search": DirectMessage[];
	"dm.ack": Record<string, never>;
	"principal.list": PrincipalInfo[];
	"session.update": Record<string, never>;
	"group.list": Group[];
	"group.put": Group;
	"group.delete": { deleted: boolean };
	"access.request": AccessRequest;
	"access.list": AccessRequest[];
	"access.resolve": AccessRequest;
	"task.create": Task;
	"task.list": Task[];
	"task.get": TaskDetail;
	"task.claim": Task;
	"task.release": Task;
	"task.assign": Task;
	"task.note": Task;
	"task.complete": Task;
	"task.cancel": Task;
	"task.scope": Task;
	watch: Record<string, never>;
}

export type ResponseFrame = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/** A new entry matched one of the receiver's subscriptions. A stub when it is outside the receiver's scope. */
export interface EventPush {
	push: "event";
	/** Subscription id; `filter` and `deliver` are that subscription's. */
	sub: string;
	filter: Filter;
	deliver: Deliver;
	entry: EntryResult;
}

/** Someone else posted in a channel the receiver has joined. */
export interface MessagePush {
	push: "message";
	channel: string;
	/** The receiver's membership setting. */
	deliver: Deliver;
	message: Message;
}

/** A direct message to the receiver's principal. */
export interface DmPush {
	push: "dm";
	deliver: Deliver;
	message: DirectMessage;
}

/** Something was committed while the receiver is watching (see the `watch` request). */
export type ActivityPush =
	| { push: "activity"; kind: "entry"; entry: Entry }
	| { push: "activity"; kind: "message"; message: Message }
	| { push: "activity"; kind: "dm"; message: DirectMessage }
	| { push: "activity"; kind: "task"; task: Task };

export type ServerPush = EventPush | MessagePush | DmPush | ActivityPush;
export type ServerFrame = ResponseFrame | ServerPush;
