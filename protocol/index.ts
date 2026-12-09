/**
 * Wire protocol between knowd and its clients (omp extension, web UI).
 *
 * Transport: one JSON object per WebSocket text frame.
 *   client -> server  { id, req: { op, ...params } } (RequestFrame)
 *   server -> client  { id, ok, result | error }     (ResponseFrame)
 *   server -> client  { push: "event" | "message" | "activity", ... } (ServerPush)
 *
 * `hello` must be the first request on a connection; it binds the connection to a session and
 * its principal. An agent session also names the person it works for, its owner.
 *
 * Identity. A principal (an agent or a person) has an `id`, a UUID that never changes and that
 * everything stored refers to, and a `handle`, `<project>/<name>` for agents and `user/<name>` for
 * people: readable, unique on this instance, and renameable (`principal.rename`). Wherever a
 * request names a principal it may give either one ({@link PrincipalRef}); results carry the
 * {@link Principal} or its id. Keep the id and show the handle: a handle kept across a rename
 * names nobody, or somebody else. Scope selectors are the exception: they are patterns over
 * handles and projects, never ids, and are matched against the handle a principal has at the time.
 *
 * Scoping. Entries and channels carry a scope: the list of selectors naming where they belong and
 * who may read them:
 *   `*`               everyone
 *   `<project>/*`     every agent of that project
 *   `<project>/<name>` the principal with that handle
 *   `@<group>`        the members of that named group
 * A selector ADMITS a reader that it names (by project, handle or group membership) or that a person
 * has granted access to it (`scope.grant`). A reader may READ an item when it is a person, the
 * item's creator, admitted by one of its selectors, or one of its selectors is OPEN: a person can
 * open a selector (`scope.set`), which keeps it a separate place to look but lets anyone who names
 * it read what is there. Every other selector is restricted.
 *
 * Searching is by scope too. `entry.query` looks only in the scopes it is given; by default those
 * are `*` and the selectors that admit the caller. Naming an open scope is always allowed; naming
 * a restricted scope that does not admit the caller is refused. So restricted and merely
 * out-of-the-way knowledge stays out of a session until it goes looking, and entries point the
 * way with `related_scopes`.
 *
 * A direct channel is readable by its participants and by people. Scoping keeps content out of
 * sessions it was not meant for; identities are self-declared, so it is not a security boundary.
 */
import { z } from "zod";

/** Dot-separated lowercase path: type names (`bug.report`) and topics (`know.daemon.schema`). */
const dottedName = z
	.string()
	.max(120)
	.regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/, "expected dot-separated lowercase segments, e.g. project.area");

export const TypeName = dottedName;
/** In `x-know-ref` and `TypeRef.type`: the reference may lead to an entry of any type. */
export const ANY_TYPE = "*";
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

/** One path segment of a principal's handle; also a group name. */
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

/** The handle of whoever declares this identity: `<project>/<name>` for agents, `user/<name>` for people. */
export function principalHandle(identity: Identity): string {
	return identity.kind === "agent" ? `${identity.project}/${identity.name}` : `user/${identity.name}`;
}

/** A principal's handle as written by a client, e.g. `accounts/main` or `user/sam`. */
export const PrincipalHandle = z
	.string()
	.max(170)
	.regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/, "expected <project>/<name>, e.g. accounts/main");

const Uuid = z.uuid();

/** Whether a string is a UUID, which is what tells a principal's id from its handle or name. */
export function isUuid(value: string): boolean {
	return Uuid.safeParse(value).success;
}

/**
 * How a request names a principal: by its `id` (a UUID) or by its handle on this instance. The
 * daemon resolves it to the principal; an id or handle it does not know is refused, with where to
 * look for the right one (`principal.list`). A handle always has a `/` and a UUID never does, so
 * the two cannot be mistaken for each other. Linked instances will add `handle@instance-name`.
 */
export const PrincipalRef = z.union([Uuid, PrincipalHandle]);

/**
 * How a filter names a person: like {@link PrincipalRef}, or by bare name (`sam` for `user/sam`).
 * A value that is a UUID is always read as an id.
 */
export const PersonRef = z.union([Uuid, PrincipalHandle, Slug]);

/**
 * The id of a Know instance: its Ed25519 public key, which is also the iroh endpoint id it is
 * dialled by. Nothing produces one until instances are linked.
 */
export type InstanceId = string;

/**
 * The stable author of entries, messages, upvotes and assessments. "One per agent" and "not on
 * your own" rules compare principals, so a new session of the same agent does not get a second vote.
 */
export interface Principal {
	/**
	 * A UUID issued by the principal's home instance. It never changes, and every other mention of
	 * a principal on the wire is this (`owner`) or a whole `Principal`. Compare and keep it, not the handle.
	 */
	id: string;
	/**
	 * `<project>/<name>` for agents, `user/<name>` for people: see {@link principalHandle}. Unique
	 * on the home instance and what people and scope selectors call the principal, but renameable:
	 * show it, and never use it as a key.
	 */
	handle: string;
	kind: Identity["kind"];
	/** The first part of an agent's handle. Null for people. */
	project: string | null;
	/** The last part of the handle. */
	name: string;
	/** For an agent: the `id` of the person it works for, as its sessions declare. Null for people. */
	owner: string | null;
	/**
	 * The instance the principal belongs to, which issued its `id`; null for a principal of the
	 * instance that answers. Always null until instances are linked.
	 */
	home: InstanceId | null;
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

/** What a group may contain: a whole project or one principal, by handle. Groups do not nest. */
export const GroupMember = z
	.string()
	.max(170)
	.regex(/^[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*)$/, "expected `<project>/*` or `<project>/<name>`");

/** A selector that can be opened, restricted or granted: anything but `*`, which is always open. */
export const RestrictableSelector = ScopeSelector.refine(s => s !== "*", { message: "`*` is everyone; name a narrower scope" });

/** A git branch name. */
export const BranchName = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[^\s~^:?*[\\]+$/, "expected a branch name");

/**
 * Where content was written when that was not the project's main line: it may describe code the
 * main line does not have yet. Entries carry it as `branch` until the branch is merged
 * (`branch.merge`) or dropped (`branch.abandon`).
 */
export const Origin = z.object({
	/** The project whose repository the branch is in. */
	project: Slug,
	branch: BranchName,
	/** The commit checked out when it was written. */
	commit: z.string().regex(/^[0-9a-f]{7,64}$/, "expected a commit hash").optional(),
});
export type Origin = z.infer<typeof Origin>;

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

/**
 * What a session is doing right now, as its client reports it.
 * `working`: a turn is running. `waiting`: it cannot go on until something happens (the person
 * answers, another agent replies, a task arrives). `idle`: nothing is asked of it.
 */
export const SessionStatus = z.enum(["working", "waiting", "idle"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionState = z.object({
	status: SessionStatus,
	/** `working`: on what. `waiting`: for what or whom. One line, readable by everyone in the directory. */
	detail: z.string().max(300).optional(),
	/** The Know task this is about, if it is about one. */
	task: z.uuid().optional(),
});
export type SessionState = z.infer<typeof SessionState>;

/** A filter value, or several of which any may match. */
const anyOf = <T extends z.ZodType>(item: T) => z.union([item, z.array(item).min(1).max(20)]);

/**
 * Narrowing by who wrote something. The three conditions are ANDed; several values within one
 * are alternatives. What "wrote" means is said where these are used.
 */
const who = {
	/** This principal. */
	by: anyOf(PrincipalRef).optional(),
	/** This person, or an agent that works for them. */
	owner: anyOf(PersonRef).optional(),
	/** An agent of this project. */
	project: anyOf(Slug).optional(),
};

/**
 * What `entry.query`, `entry.topics` and `entry.graph` narrow by. Every filter also matches
 * entries outside the caller's scope, so that they can be discovered; those come back as
 * {@link EntryStub}s. Only the current revision of an entry is searched.
 */
const entryFilter = {
	/** Several types are alternatives. */
	type: anyOf(TypeName).optional(),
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
	 * The scopes to search, instead of the default (`*` and the selectors that admit the caller).
	 * Each must be `*`, open, or admit the caller; a restricted scope that does not is refused,
	 * and the caller should then repeat the query without it rather than wait for access.
	 */
	scopes: Scope.optional(),
	/** Scopes to search in addition to the default. Same rule as `scopes`; not together with it. */
	add_scopes: Scope.optional(),
	/**
	 * Leave out entries written on other, unmerged branches of this project: the caller is on
	 * this branch and their content describes code it does not have.
	 */
	on_branch: z.object({ project: Slug, name: BranchName }).optional(),
	/** Only entries whose derived confidence is at least this. */
	min_confidence: z.number().min(0).max(1).optional(),
	/** Only entries first recorded, or last revised, by a matching principal. */
	...who,
};

export const Request = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("hello"),
		/**
		 * One run of a client (an omp session id, a browser profile). Subscriptions, channel
		 * memberships and their cursors belong to the session, not the principal: pushes go to the
		 * session that asked for them.
		 */
		session: z.string().min(1).max(200),
		/**
		 * Who the session says it is, by project and name. It decides the principal unless
		 * `principal` names one: the daemon finds the principal with this handle or creates it.
		 */
		identity: Identity,
		/**
		 * The `id` of the principal this session was given before (`Results.hello.principal.id`): send
		 * it on every reconnect. When it names a principal of this instance of the same kind as
		 * `identity`, and for an agent one whose owner is the declared `owner` or that has none, the
		 * session connects as that principal whatever handle `identity` declares, and the result
		 * carries its current handle. That is how a session survives its principal being renamed;
		 * declaring the old handle alone would make a new, empty principal. An id that names no such
		 * principal is ignored, and `identity` decides as if it had not been given.
		 */
		principal: z.uuid().optional(),
		/**
		 * Ask for an identity no other connected session holds. If another session is connected as
		 * the principal this session would get (the one `principal` names, else the declared
		 * `identity`), the daemon assigns that principal's name with the lowest free numeric suffix
		 * (`main-2`, `main-3`, ...) and returns it as `principal`. The client should send the id of
		 * the assigned principal as `principal` when it reconnects, so that a session keeps the one it
		 * was given. Without `exclusive`, sessions that name the same principal share it.
		 */
		exclusive: z.boolean().default(false),
		/** Where the session runs; provenance only. */
		cwd: z.string().max(1000).optional(),
		/**
		 * Required for an agent session: the name of the person it works for (the `user.name` of
		 * whoever runs it). That person is a participant of every direct channel the agent is in, so
		 * they can read along and speak as themselves.
		 */
		owner: Slug.optional(),
		/** What the session is working on, e.g. its title in the client. Shown in the directory while it is connected. */
		title: z.string().max(200).optional(),
		/** What the session is doing as it connects; `idle` when left out. */
		state: SessionState.optional(),
		/**
		 * Set when the session runs a work queue: it is waiting for tasks assigned to its principal
		 * and works on them as they arrive. The text says what kind of work it takes and how; the
		 * directory shows it so that others know where to delegate.
		 */
		workqueue: z.string().min(1).max(2000).optional(),
	}),
	/**
	 * Changes what the directory shows about this session. A field left out is unchanged; an empty
	 * `title` clears it, and `workqueue: null` says the session no longer runs a work queue. `state`
	 * replaces the whole state: clients send it whenever what the session is doing changes.
	 */
	z.object({
		op: z.literal("session.update"),
		title: z.string().max(200).optional(),
		workqueue: z.string().min(1).max(2000).nullable().optional(),
		state: SessionState.optional(),
	}),

	z.object({
		op: z.literal("type.define"),
		name: TypeName,
		description: z.string().min(1).max(2000),
		/**
		 * JSON Schema (draft 2020-12) with `type: "object"` at the root.
		 *
		 * A string property (or the string items of an array property) may carry
		 * `"x-know-ref": "<type name>"`: its value is then the id of an entry of that type, or
		 * of an entry of any type when the name is `"*"` (`ANY_TYPE`). The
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
		/** Shown to readers who cannot read the entry, in place of the title and data. Must not give the content away. */
		summary: z.string().min(1).max(300).optional(),
		/**
		 * How sure the writer is that this revision is correct, in [0, 1]: what the entry's confidence
		 * starts from until others assess it. Default 0.9 for an agent, 1 for a person. State less when
		 * the content is inferred, second-hand or likely to change.
		 */
		confidence: z.number().min(0).max(1).optional(),
		/**
		 * Other scopes that hold knowledge related to this entry: a pointer for readers who find it,
		 * e.g. a public overview naming the restricted scope with the details. Only when creating;
		 * `entry.relate` changes it later.
		 */
		related_scopes: z.array(ScopeSelector).max(20).optional(),
		/** The repository branch the content was written on, when not the main line. See {@link Origin}. */
		origin: Origin.optional(),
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
		/** For every entry and revision this batch records. */
		origin: Origin.optional(),
		/** The writer's confidence for every revision this batch records; see `entry.put`. */
		confidence: z.number().min(0).max(1).optional(),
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
	/** Entries matching the filters; see {@link entryFilter}. */
	z.object({
		op: z.literal("entry.query"),
		...entryFilter,
		/**
		 * Meaning-based search: entries are ranked by how close their content is to this text, whatever
		 * words they use. Unlike the other fields it filters nothing out; combine it with them to narrow.
		 * Entries recorded moments ago may not be searchable this way yet.
		 */
		semantic: z.string().min(1).max(1000).optional(),
		/**
		 * With `semantic`: leave out entries whose similarity is below this. Unrelated text still scores
		 * around 0.45 with the model in use, so without a floor a meaning search returns everything,
		 * merely reordered; 0.55 keeps what is plausibly related.
		 */
		min_similarity: z.number().min(-1).max(1).optional(),
		/**
		 * Default: with `semantic`, closest meaning first, with the entry's weight separating near
		 * ties; else with `text`, best match first, scaled by weight. Otherwise newest first.
		 * `top`: highest weight first. Weight is `(1 + ln(1 + upvotes)) * (0.5 + confidence)`.
		 */
		order: z.enum(["newest", "top"]).optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/**
	 * How many entries matching the filters each topic holds, by exact topic (not counting the
	 * topics below it), in topic order. What a topic tree is built from.
	 */
	z.object({ op: z.literal("entry.topics"), ...entryFilter }),
	/** How many entries matching the filters carry each tag, most used first. With `entry.topics`, the vocabulary in use. */
	z.object({ op: z.literal("entry.tags"), ...entryFilter }),
	/**
	 * Whether meaning-based search works right now and how much it covers: entries are embedded in
	 * the background after they are recorded, and until then `semantic` cannot find them.
	 */
	z.object({ op: z.literal("search.status") }),
	/**
	 * The entries matching the filters, newest first, and the references between them: an edge for
	 * each reference field of a returned entry that points at another returned entry.
	 */
	z.object({
		op: z.literal("entry.graph"),
		...entryFilter,
		limit: z.number().int().min(1).max(500).default(200),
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
	/**
	 * Where an entry was shared in channels (`channel.post` with `entry`): how many messages share
	 * it in all, and those the caller may read, newest first.
	 */
	z.object({ op: z.literal("entry.shared"), id: z.uuid(), limit: z.number().int().min(1).max(200).default(50) }),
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
	/** Replaces an entry's `related_scopes`. Anyone who can read the entry may. */
	z.object({ op: z.literal("entry.relate"), id: z.uuid(), scopes: z.array(ScopeSelector).max(20) }),

	/**
	 * Branches. Content written on a feature branch is marked with it (see {@link Origin}) until
	 * the branch is merged. Any agent of the project, or a person, may run these.
	 */
	/** The project's branches that still have marked content. */
	z.object({ op: z.literal("branch.list"), project: Slug }),
	/** The branch was merged: its content becomes main-line content and loses the mark. */
	z.object({ op: z.literal("branch.merge"), project: Slug, name: BranchName }),
	/**
	 * The branch was dropped without merging: entries whose current revision was written on it are
	 * retired (their history stays), and the mark is removed.
	 */
	z.object({ op: z.literal("branch.abandon"), project: Slug, name: BranchName }),

	z.object({ op: z.literal("sub.create"), filter: Filter, deliver: Deliver.default("aside") }),
	z.object({ op: z.literal("sub.list") }),
	z.object({ op: z.literal("sub.delete"), id: z.uuid() }),
	/** Advances the subscription's durable cursor; events up to `seq` are not redelivered. */
	z.object({ op: z.literal("ack"), sub: z.uuid(), seq: Seq }),

	/**
	 * Channels come in two kinds. A topic channel has a name and a purpose; sessions join it to be
	 * pushed its messages. A direct channel has no purpose beyond letting its participants message
	 * each other: it is found or made with `channel.direct`, its participants are fixed, and every
	 * session of a participant is pushed its messages (one sent while a participant has no session
	 * running wakes its next one). People may read and post in every channel.
	 */
	/** Creates a topic channel. Idempotent: an existing name returns `created: false` and changes nothing. */
	z.object({
		op: z.literal("channel.create"),
		/** Names starting with `direct-` are reserved for direct channels. */
		name: ChannelName,
		description: z.string().min(1).max(2000),
		/** Who may join, read and search it. Everyone can see that it exists. */
		scope: Scope.default(["*"]),
	}),
	/**
	 * The direct channel between the caller and `with`, created if there is none yet. Its
	 * participants are those principals plus the person each agent among them works for.
	 */
	z.object({ op: z.literal("channel.direct"), with: z.array(PrincipalRef).min(1).max(10) }),
	/**
	 * Topic channels (all of them: a restricted one is listed, flagged) and the direct channels the
	 * caller takes part in (a person: every direct channel). `text` matches name or description, and
	 * for direct channels the participants; `kind` keeps one kind. Most recently active first.
	 */
	z.object({
		op: z.literal("channel.list"),
		text: z.string().min(1).max(500).optional(),
		kind: z.enum(["topic", "direct"]).optional(),
	}),
	/** Topic channels only: starts pushing its future messages to the caller's session; joining again changes `deliver`. */
	z.object({ op: z.literal("channel.join"), channel: ChannelName, deliver: Deliver.default("aside") }),
	/** Topic channels only. */
	z.object({ op: z.literal("channel.leave"), channel: ChannelName }),
	/**
	 * For a session that joined the topic channel, a participant of the direct channel, or a person.
	 * `entry` shares a knowledge entry the poster can read: the message points at it and clients
	 * show it as a card. `body` may then be empty; otherwise it is required. Sharing changes nobody's
	 * access: a reader outside the entry's scope sees its stub.
	 */
	z.object({
		op: z.literal("channel.post"),
		channel: ChannelName,
		body: z.string().max(8000).default(""),
		entry: z.uuid().optional(),
	}),
	/**
	 * The `limit` messages before `before` (default: the latest), oldest first. Topic channels: open
	 * to non-members in scope. Direct channels: participants and people.
	 */
	z.object({
		op: z.literal("channel.history"),
		channel: ChannelName,
		before: Seq.optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** Full-text search over message bodies, in one channel or every channel the caller may read. */
	z.object({
		op: z.literal("channel.search"),
		text: z.string().min(1).max(500),
		channel: ChannelName.optional(),
		limit: z.number().int().min(1).max(100).default(20),
	}),
	/**
	 * The caller has read this channel up to `seq`. Read positions are kept per channel and per
	 * principal, and are what `ChannelSummary.unread` counts from; they never move backwards.
	 * It also ends redelivery: of a direct channel's messages to the caller's principal, and of a
	 * joined topic channel's messages to the caller's session.
	 */
	z.object({ op: z.literal("channel.ack"), channel: ChannelName, seq: Seq }),
	/** Replaces a topic channel's scope. Only its creator or a person may. */
	z.object({ op: z.literal("channel.scope"), channel: ChannelName, scope: Scope }),

	/**
	 * The directory: every principal ever seen, or those whose handle, or what one of their sessions
	 * was working on, contains `text`.
	 */
	z.object({ op: z.literal("principal.list"), text: z.string().min(1).max(200).optional() }),
	/**
	 * Gives a principal another handle. Its id stays, and with it everything it wrote, takes part in
	 * or was granted. A person may rename anyone, an agent only itself. The kind is fixed: a person's
	 * handle stays `user/<name>`; both parts of an agent's `<project>/<name>` may change, and with
	 * another project it is that project's `<project>/*` selectors that admit it from then on.
	 * Selectors naming exactly the old handle (in scopes, groups, scope settings and grants) are
	 * rewritten to the new one. Refused when another principal has the handle.
	 *
	 * A session says who it is by project and name (`hello`), so one that declares the old handle
	 * afterwards becomes a new principal unless it also sends the id it was given (`principal` of
	 * `hello`); a client's configured project, agent name or user name has to follow the rename.
	 */
	z.object({ op: z.literal("principal.rename"), principal: PrincipalRef, handle: PrincipalHandle }),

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

	/** Every selector that is open or has grants, with who was granted access to it. */
	z.object({ op: z.literal("scope.list") }),
	/** Opens or restricts a selector (anything but `*`), and describes what belongs in it. People only. */
	z.object({
		op: z.literal("scope.set"),
		selector: RestrictableSelector,
		open: z.boolean(),
		description: z.string().max(2000).optional(),
	}),
	/** Admits a principal to a selector it is not otherwise named by. People only. */
	z.object({ op: z.literal("scope.grant"), selector: RestrictableSelector, principal: PrincipalRef }),
	/** People only. */
	z.object({ op: z.literal("scope.revoke"), selector: RestrictableSelector, principal: PrincipalRef }),

	/**
	 * Asks for access: to one `entry` the caller cannot read (its creator is told by direct message;
	 * it or a person answers), or to a restricted `scope` (only a person can answer). Exactly one of
	 * the two. The answer arrives as a direct message; the caller should carry on meanwhile.
	 */
	z.object({
		op: z.literal("access.request"),
		entry: z.uuid().optional(),
		scope: RestrictableSelector.optional(),
		reason: z.string().min(10).max(1000),
	}),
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
		assignee: PrincipalRef.optional(),
	}),
	/** Tasks in the caller's scope. `active` is open and claimed. Most recently updated first. */
	z.object({
		op: z.literal("task.list"),
		status: z.enum(["active", "open", "claimed", "done", "cancelled", "all"]).default("active"),
		assignee: anyOf(PrincipalRef).optional(),
		/** Full-text query over title and description. */
		text: z.string().min(1).max(500).optional(),
		created_by: anyOf(PrincipalRef).optional(),
		/** Only tasks created by or assigned to this person or an agent that works for them. */
		owner: anyOf(PersonRef).optional(),
		/** Only tasks created by or assigned to an agent of this project. */
		project: anyOf(Slug).optional(),
		/** Only tasks whose scope names this selector, or any of these. */
		scope: anyOf(ScopeSelector).optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/** One task with its history. */
	z.object({ op: z.literal("task.get"), id: z.uuid() }),
	/** Takes an open task: the caller becomes its assignee. */
	z.object({ op: z.literal("task.claim"), id: z.uuid() }),
	/** Returns a claimed task to open. Its assignee, its creator or a person may. */
	z.object({ op: z.literal("task.release"), id: z.uuid() }),
	/** Gives an open or claimed task to a principal in its scope. Its creator or a person may. */
	z.object({ op: z.literal("task.assign"), id: z.uuid(), assignee: PrincipalRef }),
	/** Adds a progress note or question to a task that is not finished. Anyone who can see it may. */
	z.object({ op: z.literal("task.note"), id: z.uuid(), body: z.string().min(1).max(8000) }),
	/** Finishes a claimed task. Its assignee or a person may. */
	z.object({ op: z.literal("task.complete"), id: z.uuid(), result: z.string().min(1).max(8000) }),
	/** Abandons an open or claimed task. Its creator or a person may. */
	z.object({ op: z.literal("task.cancel"), id: z.uuid(), reason: z.string().min(1).max(2000) }),
	/** Replaces a task's scope; the assignee must stay in it. Its creator or a person may. */
	z.object({ op: z.literal("task.scope"), id: z.uuid(), scope: Scope }),

	/**
	 * What was committed before `before` (default: now), newest first: new entries and revisions,
	 * channel messages, and tasks by their latest change, each only as far as the caller may read
	 * it. The same things `watch` pushes as they happen. `by`, `owner` and `project` match who made
	 * the revision, posted the message, or created or is assigned the task; `scope` keeps entries,
	 * tasks and topic channels whose scope names the selector (so no direct channels); `text` is a
	 * full-text query over each kind's own text.
	 */
	z.object({
		op: z.literal("activity.list"),
		kinds: z.array(z.enum(["entry", "message", "task"])).min(1).optional(),
		...who,
		scope: anyOf(ScopeSelector).optional(),
		text: z.string().min(1).max(500).optional(),
		before: z.iso.datetime({ offset: true }).optional(),
		limit: z.number().int().min(1).max(200).default(50),
	}),
	/**
	 * Pushes every entry, channel message (direct ones included) and task change committed from now on,
	 * and every change of who is connected and what their sessions are doing, to this connection,
	 * the session's own included. Live only: nothing is replayed and there is no cursor; it ends
	 * with the connection. People only (the web UI).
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
	/** The type the referenced entry must have, or "*" for any. */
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
	/** How sure whoever made the current revision said they were; see `entry.put`. */
	stated: number;
	/**
	 * Derived belief that the entry is correct, in [0, 1]:
	 *
	 *   (S + V) / (1 + V + R)
	 *
	 * where S is `stated` and V and R are the summed confidences of the `verified` and `refuted`
	 * assessments of the current revision: the writer counts as one voice, and each independent
	 * assessment moves the result by its own confidence. With `verified + refuted == 0` nobody but
	 * the writer has checked it: the value is then only their word. Upvotes measure usefulness, not
	 * truth, and do not enter it.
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
	/** Scopes that hold related knowledge; see `entry.put`. */
	related_scopes: string[];
	/** Set while the shown revision's content is from a branch that has not been merged. */
	branch: Origin | null;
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

/** How many matching entries a topic holds itself, not counting the topics below it. */
export interface TopicCount {
	topic: string;
	entries: number;
}

export interface TagCount {
	tag: string;
	entries: number;
}

export interface SearchStatus {
	/** The embedding model answers. When false, `semantic` queries are refused; `problem` says why. */
	available: boolean;
	problem: string | null;
	/** Live entries, among those the caller may read, that `semantic` can find. */
	embedded: number;
	/** Those waiting to be embedded: recorded but not findable by meaning yet. */
	pending: number;
	/** Those of types that are not embedded at all. */
	excluded: number;
}

/**
 * A topic or tag that no other live entry used before this one, with the existing ones it
 * resembles: the writer may have meant one of those. Nothing is refused; an explicit update
 * with the intended value corrects it.
 */
export interface VocabularyHint {
	kind: "topic" | "tag";
	value: string;
	/** Closest first; never empty. */
	similar: string[];
}

/** A reference from one entry to another: `from`'s field `via` holds `to`'s id. */
export interface EntryEdge {
	from: string;
	to: string;
	via: string;
}

export interface EntryGraph {
	nodes: EntryResult[];
	/** Only references between two of `nodes`. */
	edges: EntryEdge[];
	/** More entries matched than `limit` let through. */
	truncated: boolean;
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
	kind: "topic" | "direct";
	/** For a direct channel a generated line naming its participants. */
	description: string;
	created_by: Principal;
	created_at: string;
	scope: string[];
	/** The caller is outside a topic channel's scope: it can see this summary but not join, read or search the channel. */
	restricted: boolean;
	/** Direct channels: who takes part, the agents' owners included. Empty for topic channels. */
	participants: Principal[];
	/** Topic channels: distinct principals with a session that has joined. Direct channels: the participants. */
	members: number;
	messages: number;
	/** The latest message, for a preview; null when there is none or the caller may not read the channel. */
	last_message: Message | null;
	/** Whether the caller is in it: its session joined (topic) or its principal takes part (direct). */
	joined: boolean;
	/** How far the caller's principal has read this channel (see `channel.ack`); 0 if never. */
	read_seq: number;
	/** Messages by others after `read_seq`; 0 when the caller may not read the channel. */
	unread: number;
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
	/** Id of the access request this message announces or answers; null for an ordinary message. */
	request: string | null;
	/** Id of the task this message is about; null for an ordinary message. */
	task: string | null;
	/** Id of the knowledge entry this message shares; null for an ordinary message. */
	entry: string | null;
}

/** A connected session of a principal. */
export interface SessionInfo {
	/** What it is working on, if its client said. */
	title: string | null;
	cwd: string | null;
	/** What work it takes from its queue and how, when it runs a work queue; null otherwise. */
	workqueue: string | null;
	/** What it is doing right now; `idle` for a client that never said. */
	state: {
		status: SessionStatus;
		detail: string | null;
		task: string | null;
		/** When it entered this status. */
		since: string;
	};
	connected_at: string;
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
	/** `<project>/*` or the handle of one principal, `<project>/<name>`. */
	members: string[];
	updated_at: string;
}

/** A selector with settings or grants. */
export interface ScopeInfo {
	selector: string;
	open: boolean;
	description: string | null;
	/** The principals a person granted access, in handle order. */
	grants: Principal[];
}

/** A branch that still has marked content. */
export interface BranchInfo {
	name: string;
	/** Entries whose current revision was written on it. */
	entries: number;
	/** The newest commit recorded for it, if any. */
	commit: string | null;
	last_written: string;
}

export interface AccessRequest {
	id: string;
	/** The entry asked for, as the requester sees it; null for a scope request. */
	entry: EntryStub | null;
	/** The scope asked for; null for an entry request. */
	scope: string | null;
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
	/** The note, result or reason; null for the other kinds. */
	body: string | null;
	/** `assigned`: whom the task was given to. Null for the other kinds. */
	assignee: Principal | null;
	at: string;
}

export interface TaskDetail extends Task {
	/** Oldest first. */
	events: TaskEvent[];
}

export interface Results {
	hello: {
		/**
		 * Who the session acts as: the principal the request's `principal` named, else the one with
		 * the declared identity, or with `exclusive` the one assigned in its place. Its `id` is what
		 * to keep and send back as `principal` on reconnect; its handle can differ from the declared one.
		 */
		principal: Principal;
		subscriptions: Subscription[];
		channels: Membership[];
		/** The caller's default search scopes: `*` and the selectors that admit it. */
		scopes: string[];
	};
	"type.define": { name: string; version: number; created: boolean };
	"type.list": TypeSummary[];
	"type.get": TypeDef;
	"entry.put": {
		id: string;
		seq: number;
		revision: number;
		outcome: "created" | "updated" | "unchanged";
		/** Empty unless this entry introduced a topic or tag that resembles existing ones. */
		hints: VocabularyHint[];
	};
	/** `ids` are in the order of `items`; `hints` cover the whole batch, each value once. */
	"entry.bulk": { created: number; updated: number; unchanged: number; ids: string[]; hints: VocabularyHint[] };
	"entry.query": EntryResult[];
	"entry.topics": TopicCount[];
	"entry.tags": TagCount[];
	"search.status": SearchStatus;
	"entry.graph": EntryGraph;
	"entry.get": EntryDetail | EntryStub;
	"entry.history": EntryRevision[];
	"entry.retire": { id: string; seq: number; revision: number };
	"entry.links": LinkedEntry[];
	/** `total` counts every message that shares the entry, including those in channels the caller cannot read. */
	"entry.shared": { total: number; messages: Message[] };
	/** The entry's score after the change. */
	"entry.upvote": EntryScore;
	"entry.assess": EntryScore;
	"entry.scope": Entry;
	"entry.relate": Entry;
	"branch.list": BranchInfo[];
	/** How many entries lost the mark. */
	"branch.merge": { entries: number };
	"branch.abandon": { retired: number };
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
	"channel.direct": ChannelSummary;
	"principal.list": PrincipalInfo[];
	"principal.rename": Principal;
	"session.update": Record<string, never>;
	"group.list": Group[];
	"group.put": Group;
	"group.delete": { deleted: boolean };
	"scope.list": ScopeInfo[];
	"scope.set": ScopeInfo;
	"scope.grant": ScopeInfo;
	"scope.revoke": ScopeInfo;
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
	"activity.list": Activity[];
	watch: Record<string, never>;
}

export type ResponseFrame = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/**
 * A new entry or revision matched one of the receiver's subscriptions. Subscriptions deliver only
 * what the receiver may read; the `EntryStub` arm remains for entries whose scope changed since.
 */
export interface EventPush {
	push: "event";
	/** Subscription id; `filter` and `deliver` are that subscription's. */
	sub: string;
	filter: Filter;
	deliver: Deliver;
	entry: EntryResult;
}

/**
 * Someone else posted in a topic channel the receiver's session joined, or in a direct channel the
 * receiver, an agent, takes part in and has not read that far. People are not sent these: they
 * `watch`, and see what is unread in `channel.list`.
 */
export interface MessagePush {
	push: "message";
	channel: string;
	/** Whether `channel` is a direct channel; its messages are addressed to the receiver. */
	direct: boolean;
	/** The receiver's membership setting; `aside` for direct channels. */
	deliver: Deliver;
	message: Message;
}

/** One committed thing, with when it happened: an entry revision, a channel message, a task's latest change. */
export type Activity =
	| { kind: "entry"; at: string; entry: Entry }
	| { kind: "message"; at: string; message: Message }
	| { kind: "task"; at: string; task: Task };

/**
 * Something happened while the receiver is watching (see the `watch` request). `presence`: a
 * principal connected or disconnected, or one of its sessions changed its title, state or queue.
 */
export type ActivityPush =
	| { push: "activity"; kind: "entry"; entry: Entry }
	| { push: "activity"; kind: "message"; message: Message }
	| { push: "activity"; kind: "task"; task: Task }
	| { push: "activity"; kind: "presence"; principal: PrincipalInfo };

export type ServerPush = EventPush | MessagePush | ActivityPush;
export type ServerFrame = ResponseFrame | ServerPush;
