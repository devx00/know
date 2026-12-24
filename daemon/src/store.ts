import {
	ANY_TYPE,
	type Assessment,
	type Entry,
	type EntryDetail,
	type EntryEdge,
	type EntryGraph,
	type EntryHead,
	type EntryLink,
	type EntryMatch,
	type EntryResult,
	type EntryRevision,
	type EntryScore,
	type EntryStub,
	ENTRY_MAX,
	FIELD_MAX,
	type Filter,
	isKnowdAgent,
	KNOWD_HANDLE,
	type LinkedEntry,
	NOTE_TYPE,
	type NotesMode,
	type Principal,
	principalHandle,
	type Request,
	type Results,
	type SearchStatus,
	type Subscription,
	type TagCount,
	type TopicCount,
	type TypeDef,
	type TypeRef,
	type VocabularyHint,
} from "@know/protocol";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { ENTRY_LOCK } from "./db.ts";
import { isDeskAgent } from "./desk.ts";
import { EmbeddingUnavailable, embeddingProblem, embedQuery, nudgeEmbedding } from "./embed.ts";
import { checkKey, dataLinks, describeKey, sameKey, schemaRefs } from "./refs.ts";
import { type Content, type Draft, type Outcome, type Recorded, record } from "./recording.ts";
import { normalizeRelated, normalizeScope, requireFreeName, type ScopeSearch, searchedScopes } from "./scopes.ts";
import { vocabularyHints } from "./vocabulary.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** An error whose message is safe and useful to return to the client. */
export class KnowError extends Error { }

/**
 * Compiled validators by `name@version`. Type versions are immutable, so entries never go stale.
 * Each schema compiles in its own Ajv instance: a shared one would register `$id`s and reject a
 * second type that reuses one.
 */
const validators = new Map<string, ValidateFunction>();

function compile(schema: Record<string, unknown>): ValidateFunction {
	const ajv = new Ajv2020({ allErrors: true, strict: false });
	addFormats(ajv);
	return ajv.compile(schema);
}

function validatorFor(type: TypeDef): ValidateFunction {
	const name = `${type.name}@${type.version}`;
	let validate = validators.get(name);
	if (!validate) {
		validate = compile(type.schema);
		validators.set(name, validate);
	}
	return validate;
}

/**
 * The `principals` columns as every read path selects them:
 * `p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind, p.project as principal_project,
 * p.name as principal_name, p.owner as principal_owner, p.home as principal_home`.
 */
export interface PrincipalColumns {
	principal_id: string;
	principal_handle: string;
	principal_kind: Principal["kind"];
	principal_project: string | null;
	principal_name: string;
	principal_owner: string | null;
	/** Null for a principal of this instance. */
	principal_home: string | null;
}

export function toPrincipal(r: PrincipalColumns): Principal {
	return {
		id: r.principal_id,
		handle: r.principal_handle,
		kind: r.principal_kind,
		project: r.principal_project,
		name: r.principal_name,
		owner: r.principal_owner,
		home: r.principal_home,
	};
}

// ─── The person this instance belongs to ────────────────────────────────────────────────────

/** The owner, as the refusals below and `instance.get` need them. */
export interface Owner {
	id: string;
	name: string;
}

/**
 * Who this instance belongs to; null where that has still to be chosen: a database from before
 * migration 038 that holds more than one person, and one nobody has connected to yet.
 */
export async function instanceOwner(sql: SQL): Promise<Owner | null> {
	const rows: Owner[] = await sql`select p.id, p.name from instance i join principals p on p.id = i.owner`;
	return rows[0] ?? null;
}

/** The people of this instance: the owner alone, unless the owner has still to be chosen. */
export async function localPeople(sql: SQL): Promise<Principal[]> {
	const rows: PrincipalColumns[] = await sql`
		select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from principals p where p.home is null and p.kind = 'user' order by p.name`;
	return rows.map(toPrincipal);
}

/**
 * What a session is told when it says it is, or works for, somebody who is not the owner. The
 * owner's name is in it: whoever gets this far is on the loopback, the name is on the instance's
 * own discovery card already, and without it there is nothing to act on.
 */
function notTheOwner(owner: string, said: string, agent: boolean): KnowError {
	return new KnowError(
		agent
			? `this instance is ${owner}'s: an agent here works for ${owner}, not for ${said}. Set \`user.name\` to ${owner} (\`know config set --global user.name ${owner}\`), or rename the owner on this instance with \`know owner <name>\``
			: `this instance is ${owner}'s: a Know instance has one person. Connect as \`user/${owner}\`, or rename the owner on this instance with \`know owner <name>\``,
	);
}

/**
 * What a session is told when it says it is, or works for, somebody this instance has never heard
 * of while its owner is still to be chosen. The people to choose between are in it: on a database
 * from before an instance had one person there is nothing to act on without them.
 */
function noOwnerYet(people: string[], said: string): KnowError {
	return new KnowError(
		`this instance's person has still to be chosen: its database holds ${people.join(", ")}, from before an instance had one person, and ${said} is none of them. Choose which of them it belongs to with \`know owner <name>\` on the machine running knowd, or connect as one of them; connecting as somebody new would only add a person to choose between`,
	);
}

/**
 * The principal a session says it was given before (`principal` of `hello`), if it may have it
 * again: it exists, is of the kind the session declares, and for an agent works for the person
 * the session names or for nobody yet. Null otherwise, and the declared identity decides.
 */
export async function heldPrincipal(sql: SQL, req: Req<"hello">): Promise<Principal | null> {
	if (req.principal === undefined) return null;
	const worksFor = req.identity.kind === "agent" && req.owner !== undefined ? `user/${req.owner}` : null;
	const rows: PrincipalColumns[] = await sql`
		select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from principals p left join principals o on o.id = p.owner
		where p.id = ${req.principal}::uuid and p.kind = ${req.identity.kind} and p.home is null
			and (p.owner is null or o.handle = ${worksFor}::text)`;
	const [row] = rows;
	return row ? toPrincipal(row) : null;
}

/**
 * Records who is behind a connection: the principal with the id `held` (see {@link heldPrincipal}),
 * else the one with the declared identity, created on first sight. The session is created or,
 * when it was seen before, re-pointed at that principal. An agent session also says whom it works
 * for: that person becomes the agent's owner, replacing whoever an earlier session named.
 */
export async function identify(sql: SQL, req: Req<"hello">, held: string | null): Promise<Caller> {
	const { identity } = req;
	if (isDeskAgent(identity)) {
		throw new KnowError("`know/desk` is the desk's own agent: it creates the tasks reports become, and no session connects as it. Connect under another name");
	}
	if (isKnowdAgent(identity)) {
		throw new KnowError(
			`\`${KNOWD_HANDLE}\` is knowd's own agent: it writes the instance's own notices, and no session connects as it. Connect under another name`,
		);
	}
	const worksFor = identity.kind === "agent" ? req.owner : undefined;
	if (identity.kind === "agent" && worksFor === undefined) {
		throw new KnowError(
			"an agent session has to name the person it works for: the client must send `owner` with hello, the name of whoever runs this agent. Clients take it from `user.name` in the global Know config (`know config set --global user.name <name>`) or from the KNOW_USER environment variable; set one of them and connect again",
		);
	}
	// One person per instance: whoever this session says it is, or works for, has to be the owner.
	// Checked here for the message, and again under a lock below, where it is settled.
	const belongs = await instanceOwner(sql);
	const says = identity.kind === "agent" ? worksFor : identity.name;
	if (belongs !== null && says !== undefined && says !== belongs.name) throw notTheOwner(belongs.name, says, identity.kind === "agent");
	const project = identity.kind === "agent" ? identity.project : null;
	// A session that kept its principal is that principal, whatever it declares.
	if (held === null && identity.kind === "agent") await requireFreeName(sql, { project: identity.project });
	if (worksFor !== undefined) await requireFreeName(sql, { person: worksFor });
	else if (held === null && identity.kind === "user") await requireFreeName(sql, { person: identity.name });
	const row: PrincipalColumns = await sql.begin(async tx => {
		// One person per instance, settled here under a lock on the instance row: two sessions
		// cannot settle different people, and nobody can be added to a database whose owner is
		// still to be chosen while that choice is being made.
		const locked: { owner: string | null }[] = await tx`select owner from instance for update`;
		const settled = locked[0]?.owner ?? null;
		if (settled === null && says !== undefined) {
			// A database from before 038 with several people: one of them is to be chosen, and a
			// `hello` under any other name would add a person to choose between instead. Refused
			// before anything is written, so that trying a name leaves no principal behind.
			const here: { name: string }[] = await tx`select name from principals where home is null and kind = 'user' order by name`;
			if (here.length > 1 && !here.some(one => one.name === says)) throw noOwnerYet(here.map(one => one.name), says);
		}
		let owner: string | null = null;
		if (worksFor !== undefined) {
			// The person need not have connected: their agent's word makes them a principal, so that
			// they can take part in its direct channels from the start. The update changes nothing;
			// it is there so that an existing person's id is returned too.
			const people: { id: string }[] = await tx`
				insert into principals (kind, project, name) values ('user', null, ${worksFor})
				on conflict (handle) do update set name = excluded.name
				returning id`;
			owner = people[0]?.id ?? null;
			if (owner === null) throw new Error(`person ${worksFor} was not read back`);
		}
		// By id for a session that kept its principal. Otherwise by handle, which is what a session
		// declares; the id is the principal's from its first session on and comes back with the row.
		const principals: PrincipalColumns[] =
			held !== null
				? await tx`
					update principals set last_seen = now(), owner = ${owner}::uuid
					where id = ${held}::uuid
					returning id as principal_id, handle as principal_handle, kind as principal_kind,
						home as principal_home,
						project as principal_project, name as principal_name, owner as principal_owner`
				: await tx`
					insert into principals (kind, project, name, owner)
					values (${identity.kind}, ${project}, ${identity.name}, ${owner}::uuid)
					on conflict (handle) do update set last_seen = now(), owner = excluded.owner
					returning id as principal_id, handle as principal_handle, kind as principal_kind,
						home as principal_home,
						project as principal_project, name as principal_name, owner as principal_owner`;
		const [declared] = principals;
		if (!declared) throw new Error(`principal ${held ?? principalHandle(identity)} was not read back`);
		// The same for a session that says it kept the desk's or knowd's principal: nothing on this
		// machine speaks as either.
		const kept = { kind: declared.principal_kind, project: declared.principal_project, name: declared.principal_name };
		if (isDeskAgent(kept)) {
			throw new KnowError("`know/desk` is the desk's own agent, and no session connects as it");
		}
		if (isKnowdAgent(kept)) {
			throw new KnowError(`\`${KNOWD_HANDLE}\` is knowd's own agent, and no session connects as it`);
		}
		// The person this session is or works for, and with it the instance's owner: the first
		// session settles it, under the lock taken at the top of this transaction. A database from
		// before 038 with several people is left unsettled — `know owner <name>` chooses one — and a
		// session that kept the principal of somebody who is not the owner is refused here, where
		// its name is known.
		const person = owner ?? (declared.principal_kind === "user" ? declared.principal_id : null);
		if (person !== null) {
			if (settled === null) {
				const people: { n: number }[] = await tx`select count(*)::int as n from principals where home is null and kind = 'user'`;
				if ((people[0]?.n ?? 0) <= 1) await tx`update instance set owner = ${person}::uuid`;
			} else if (settled !== person) {
				const rows: { name: string }[] = await tx`select name from principals where id = ${settled}::uuid`;
				const name = rows[0]?.name;
				if (name === undefined) throw new Error(`the owner ${settled} was not read back`);
				throw notTheOwner(name, owner === null ? declared.principal_name : (worksFor ?? ""), owner !== null);
			}
		}
		await tx`
			insert into sessions (id, principal_id, cwd)
			values (${req.session}, ${declared.principal_id}, ${req.cwd ?? null})
			on conflict (id) do update
				set principal_id = excluded.principal_id, cwd = excluded.cwd, last_seen = now()`;
		return declared;
	});
	const principal = toPrincipal(row);
	return { session: req.session, principal };
}

/** Row shape of the latest-version lookup in {@link defineType}. */
interface LatestTypeRow {
	version: number;
	key: string[] | null;
	/** Whether the request defines exactly this version again. */
	same: boolean;
}

/** Row shape of single-column `name` lookups on `types`. */
interface TypeNameRow {
	name: string;
}

/**
 * Idempotent: re-defining a type with its current schema, key and settings returns the existing
 * version. The key is what makes two recordings the same entry, so it is fixed once entries exist.
 */
export async function defineType(sql: SQL, caller: Caller, req: Req<"type.define">): Promise<Results["type.define"]> {
	if (req.name === NOTE_TYPE) {
		throw new KnowError(
			`\`${NOTE_TYPE}\` is the built-in type of notes and cannot be redefined; leave a note with note.add, or define a type under another name`,
		);
	}
	if (req.schema.type !== "object") throw new KnowError('schema root must declare type: "object"');
	try {
		compile(req.schema);
	} catch (err) {
		throw new KnowError(`invalid JSON Schema (draft 2020-12): ${(err as Error).message}`);
	}
	const refs = schemaRefs(req.schema);
	const key = req.key ?? null;
	if (key !== null) checkKey(req.schema, key);
	const schema = JSON.stringify(req.schema);
	const keyColumn = key === null ? null : sql.array(key, "TEXT");
	return sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(hashtextextended(${req.name}, 0))`;
		const versions: LatestTypeRow[] = await tx`
			select version, key,
				(schema = ${schema}::text::jsonb and key is not distinct from ${keyColumn}::text[]
					and embed = ${req.embed}::boolean and notify = ${req.notify}::boolean) as same
			from types where name = ${req.name} order by version desc limit 1`;
		const latest = versions[0];
		if (latest?.same) return { name: req.name, version: latest.version, created: false };
		if (latest !== undefined && !sameKey(latest.key, key)) {
			const used: unknown[] = await tx`select 1 from entries where type_name = ${req.name} limit 1`;
			if (used.length > 0) {
				const fixed = latest.key === null ? "they have no key" : `their key is [${latest.key.join(", ")}]`;
				throw new KnowError(
					`${req.name} already has entries, and ${fixed}: the key of a type cannot change once entries exist. Keep it as it is, or define a type with another name for things identified differently`,
				);
			}
		}
		// A type may reference itself, also in its first version.
		const referenced = [...new Set(refs.map(ref => ref.type))].filter(name => name !== req.name && name !== ANY_TYPE);
		if (referenced.length > 0) {
			const known: TypeNameRow[] = await tx`
				select distinct name from types where name = any(${sql.array(referenced, "TEXT")})`;
			const missing = referenced.filter(name => !known.some(row => row.name === name));
			if (missing.length > 0) {
				throw new KnowError(
					`\`x-know-ref\` names unknown type ${missing.join(", ")}; list types for the right name, or define the referenced type first`,
				);
			}
		}
		const version: number = (latest?.version ?? 0) + 1;
		await tx`
			insert into types (name, version, description, schema, key, refs, embed, notify, created_by)
			values (${req.name}, ${version}, ${req.description}, ${schema}::text::jsonb, ${keyColumn}::text[],
				${JSON.stringify(refs)}::text::jsonb, ${req.embed}, ${req.notify}, ${caller.principal.id})`;
		return { name: req.name, version, created: true };
	});
}

/** Latest version of every type. */
export async function listTypes(sql: SQL): Promise<Results["type.list"]> {
	return sql`
		select distinct on (name) name, version, description
		from types order by name, version desc`;
}

/** Row shape of the select list in {@link getType}. */
interface TypeRow {
	name: string;
	version: number;
	description: string;
	schema: Record<string, unknown>;
	key: string[] | null;
	refs: TypeRef[];
	embed: boolean;
	notify: boolean;
	created_at: Date;
}

export async function getType(sql: SQL, name: string, version?: number): Promise<TypeDef> {
	const rows: TypeRow[] = await sql`
		select name, version, description, schema, key, refs, embed, notify, created_at
		from types
		where name = ${name} and (${version ?? null}::int is null or version = ${version ?? null})
		order by version desc limit 1`;
	const row = rows[0];
	if (!row) {
		throw new KnowError(`unknown type ${name}${version ? `@${version}` : ""}; list types or define it first`);
	}
	return { ...row, created_at: row.created_at.toISOString() };
}

/**
 * The type version a recording is made under. One key space per type name: a version that
 * identifies entries by other fields than the latest one (possible only for versions defined
 * before the type had entries) would file its entries under keys that mean something else.
 */
async function recordingType(sql: SQL, name: string, version?: number): Promise<TypeDef> {
	const type = await getType(sql, name, version);
	if (version === undefined) return type;
	const latest = await getType(sql, name);
	if (!sameKey(type.key, latest.key)) {
		const fields = (key: string[] | null): string => (key === null ? "no key" : `the key [${key.join(", ")}]`);
		throw new KnowError(
			`${name}@${type.version} has ${fields(type.key)}, but the type's entries are identified as in ${name}@${latest.version}, with ${fields(latest.key)}; record with version ${latest.version}`,
		);
	}
	return type;
}

/**
 * Refuses text no client can be expected to render. Checked on every write, local or carried from
 * a linked instance; an entry recorded before the limits existed stays readable, and a revision of
 * it only has to come under them.
 */
export function checkSize(where: string, content: Content, before?: Record<string, unknown>): void {
	// An entry recorded before the limits existed stays editable: only text this revision brings,
	// and a total it makes worse, are measured, so a title-only update of a long entry goes
	// through while a revision that grows the long field does not.
	const unchanged = (value: string, path: string): boolean => {
		if (before === undefined) return false;
		let at: unknown = before;
		for (const step of path.replace(/\[(\d+)\]/g, ".$1").split(".").slice(1)) {
			if (at === null || typeof at !== "object") return false;
			at = (at as Record<string, unknown>)[step];
		}
		return at === value;
	};
	const walk = (value: unknown, path: string): void => {
		if (typeof value === "string") {
			if (unchanged(value, path)) return;
			if (value.length > FIELD_MAX) {
				throw new KnowError(
					`${where}${path} is ${value.length} characters; a field of an entry takes at most ${FIELD_MAX}. Record the long text where it belongs (a file, a link) and keep in the entry what a reader needs`,
				);
			}
			return;
		}
		if (Array.isArray(value)) {
			value.forEach((item, index) => walk(item, `${path}[${index}]`));
			return;
		}
		if (value !== null && typeof value === "object") {
			for (const [key, item] of Object.entries(value)) walk(item, path === "data" ? `data.${key}` : `${path}.${key}`);
		}
	};
	walk(content.data, "data");
	const total = JSON.stringify(content.data).length;
	const was = before === undefined ? 0 : JSON.stringify(before).length;
	if (total > ENTRY_MAX && total > was) {
		throw new KnowError(`${where}the entry's data is ${total} characters of JSON; one entry takes at most ${ENTRY_MAX}. Record it as several entries, or keep the bulk outside the knowledge base`);
	}
}

/** Checks one entry of a recording request against its type; `where` starts the error when it does not fit. */
export function toDraft(type: TypeDef, index: number, where: string, id: string | null, content: Content, before?: Record<string, unknown>): Draft {
	checkSize(where, content, before);
	const validate = validatorFor(type);
	if (!validate(content.data)) {
		const problems = (validate.errors ?? []).map(e => `${e.instancePath || "/"} ${e.message}`).join("; ");
		throw new KnowError(`${where}data does not match ${type.name}@${type.version}: ${problems}`);
	}
	return {
		...content,
		index,
		where,
		id,
		key: type.key === null ? null : type.key.map(field => content.data[field]),
		links: dataLinks(type.refs, content.data, where),
	};
}

/**
 * The revisions at these log positions as `reader` gets them, oldest first. For what the reader
 * has just written or was just found able to read: a revision it cannot read is a bug here.
 */
export async function readableRevisions(sql: SQL, reader: Principal, seqs: number[]): Promise<Entry[]> {
	const found = await selectEntries(sql, { seqs, reader, order: "newest", limit: seqs.length });
	const entries = found.filter((entry): entry is Entry => !entry.restricted);
	if (entries.length !== seqs.length) {
		throw new Error(`${seqs.length - entries.length} of the revisions at seq ${seqs.join(", ")} are not readable by ${reader.handle}`);
	}
	return entries.reverse();
}

/**
 * The revisions at these log positions in full, oldest first, whoever may read them. For the hub,
 * which uses them to wake the feeds they concern (every feed reads what it delivers itself, as its
 * own reader), and for the writer of a curated entry reading back what it has just recorded in
 * another principal's name.
 */
export async function committedRevisions(sql: SQL, reader: Principal, seqs: number[]): Promise<Entry[]> {
	if (seqs.length === 0) return [];
	const found = await selectEntries(sql, { seqs, reader, unrestricted: true, order: "newest", limit: seqs.length });
	return found.filter((entry): entry is Entry => !entry.restricted).reverse();
}

/**
 * The vocabulary hints owed for a recording: `recorded` is what became of `drafts`, in the same
 * order. The recording has committed by now, so a failure here is logged and not thrown: reported
 * to the writer it would read as "nothing was recorded", and a repeat would be refused as a duplicate.
 */
async function hintsFor(sql: SQL, drafts: Draft[], recorded: Recorded[]): Promise<VocabularyHint[]> {
	const filed = recorded.flatMap((made, i) => {
		const draft = drafts[i];
		return draft === undefined || made.outcome === "unchanged"
			? []
			: [{ id: made.id, revision: made.revision, topic: draft.topic, tags: draft.tags }];
	});
	try {
		return await vocabularyHints(sql, filed);
	} catch (err) {
		console.error("vocabulary hints failed:", err);
		return [];
	}
}

/** How a write differs when it is not simply the writer's own: see `federation.ts`. */
export interface PutAs {
	/** The id of the entry, if this creates one. */
	createAs?: string;
	/** A local principal accepted the write for the writer: its access stands in for the writer's, and it reads the result back. */
	acceptedBy?: Principal;
}

/**
 * Refuses a write to a copy, naming where the original is. A copy is read-only here for content in
 * every mode replication has: the entry belongs to the instance it came from, a local revision
 * would be overwritten by the next pull without a word, and a local retirement would be undone by
 * it. `entry.scope` is the exception and is not checked here: re-scoping a copy is how the owner
 * fixes one that names a project this instance does not have, and the import path keeps it.
 */
export async function refuseWriteToCopy(sql: SQL, id: string | undefined, doing: string): Promise<void> {
	if (id === undefined) return;
	// Only while a subscription holds it. A copy made by hand (`entry.import`), or one whose
	// subscription has been removed, is this instance's to do with as it likes: nothing is coming
	// to overwrite it, and refusing would leave it impossible to retire here for ever.
	const rows: { name: string }[] = await sql`
		select pe.name from entry_origins o join peers pe on pe.id = o.instance
		where o.entry_id = ${id}::uuid and exists (select 1 from replica_holdings h where h.entry_id = o.entry_id)`;
	const copy = rows[0];
	if (copy === undefined) return;
	throw new KnowError(
		`entry ${id} is a copy of ${copy.name}'s, kept up to date by a subscription, so ${doing} here would be undone by the next pull: write it on ${copy.name} instead (the entry ops take \`instance\`), or change what this instance holds with entry.scope`,
	);
}

/** The data of the entry a revision will land on: the one named by `id`, else the one holding the type's key. */
async function currentData(sql: SQL, type: TypeDef, id: string | undefined, data: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
	const rows: { data: Record<string, unknown> }[] =
		id !== undefined
			? await sql`select data from entry_revisions where entry_id = ${id}::uuid and current`
			: type.key === null
				? []
				: await sql`
					select r.data from entries en join entry_revisions r on r.entry_id = en.id and r.current
					where en.type_name = ${type.name} and en.key = ${JSON.stringify(type.key.map(field => data[field]))}::text::jsonb`;
	return rows[0]?.data;
}

/** The type and checked content of an `entry.put`; throws what makes it unrecordable whatever the database holds. */
export async function putDraft(sql: SQL, req: Req<"entry.put">, as: PutAs = {}): Promise<{ type: TypeDef; draft: Draft }> {
	if (req.type === NOTE_TYPE) throw notesHaveTheirOwnOps("recorded or revised");
	if (!req.update && (req.id !== undefined || req.change !== undefined)) {
		throw new KnowError(
			"`id` and `change` belong to an update: add `update: true` to revise that entry, or leave both out to record a new one. Nothing was recorded",
		);
	}
	if (req.update && req.change === undefined) {
		throw new KnowError("an update needs `change`: say what changed and why; it is kept in the entry's history");
	}
	if (req.update && req.scope !== undefined) {
		throw new KnowError(
			"an update does not change who may read the entry: leave `scope` out, and replace the entry's scope separately (entry.scope) if it should change",
		);
	}
	if (req.update && req.related_scopes !== undefined) {
		throw new KnowError(
			"an update does not change where the entry points: leave `related_scopes` out, and replace them separately (entry.relate) if they should change",
		);
	}
	const type = await recordingType(sql, req.type, req.version);
	if (req.update && req.id === undefined && type.key === null) {
		throw new KnowError(`${type.name} has no key that could find the entry to update; name it with \`id\``);
	}
	// What the entry says now, when this revises one: the text it already holds is not this
	// revision's doing, and an entry from before the limits must stay editable in its other fields.
	// Found as the recording finds it, by `id` when one is given and otherwise by the type's key, so
	// that a revision by key is allowed exactly as the same revision by id is.
	const before = req.update ? await currentData(sql, type, req.id, req.data) : undefined;
	return {
		type,
		draft: {
			...toDraft(
				type,
				0,
				"",
				req.id ?? null,
				{
					title: req.title,
					data: req.data,
					topic: req.topic,
					tags: req.tags ?? [],
					// An empty summary is how one is cleared; left out it is null here and kept below.
					summary: req.summary === undefined || req.summary === "" ? null : req.summary,
				},
				before,
			),
			createAs: as.createAs,
			// What an update does not mention it does not change: a revision that gives neither keeps both.
			keep: req.update ? { summary: req.summary === undefined, tags: req.tags === undefined } : undefined,
		},
	};
}

/**
 * Records a new entry or, with `update`, a new revision of the entry named by `id` or found by the
 * key in `data`. Never both by accident: without `update` an existing key is refused, and with it
 * a missing entry is. `notify` is whether the type wants its revisions pushed; `hints` name
 * existing topics and tags that a newly introduced one resembles. `attributed` is the note's
 * writer when the write came from a note, whom it was recorded as.
 */
export async function putEntry(
	sql: SQL,
	caller: Caller,
	req: Req<"entry.put">,
	as: PutAs = {},
): Promise<{ entry: Entry; outcome: Outcome; notify: boolean; hints: VocabularyHint[]; attributed: Principal | null }> {
	if (req.update) await refuseWriteToCopy(sql, req.id, "revising it");
	const { type, draft } = await putDraft(sql, req, as);
	// The note is passed on, not resolved here: who wrote it, and whether it may still be curated,
	// is read inside the transaction that writes the revision (`record`), so that a resolution
	// committing in between cannot leave an attribution standing on a note that is no longer pending.
	const curated = req.from_note === undefined ? undefined : { note: req.from_note };
	// A single update never creates, so it needs neither.
	const scope = req.update ? [] : await normalizeScope(sql, req.scope ?? ["*"]);
	const relatedScopes = req.update ? [] : await normalizeRelated(sql, req.related_scopes ?? []);
	const [written] = await record(sql, caller, {
		type,
		update: req.update,
		createMissing: false,
		change: req.change ?? null,
		scope,
		relatedScopes,
		origin: req.origin ?? null,
		confidence: req.confidence ?? null,
		toUpdate: "repeat this with `update: true` and a `change` note",
		trusted: as.acceptedBy !== undefined,
		curated,
		drafts: [draft],
	});
	if (!written) throw new Error("recording one draft returned no result");
	// A curated entry belongs to the note's writer and may lie outside the curator's own scopes, so
	// it is read back whoever may read it: this is the caller's own write, just recorded, and the
	// answer and the push carry nothing the caller did not send.
	const [entry] =
		curated === undefined
			? await readableRevisions(sql, as.acceptedBy ?? caller.principal, [written.seq])
			: await committedRevisions(sql, caller.principal, [written.seq]);
	if (!entry) throw new Error(`revision at seq ${written.seq} was not read back`);
	return {
		entry,
		outcome: written.outcome,
		notify: type.notify,
		hints: await hintsFor(sql, [draft], [written]),
		// Whom the entry's current revision is recorded as, which is what the curator is shown. For
		// a write that recorded something it is the note's writer; for `unchanged` nothing was
		// recorded, so it is whoever already held that revision — the answer says what is there,
		// and does not claim an attribution that was never made.
		attributed: curated === undefined ? null : entry.revised_by,
	};
}

/**
 * Records a batch of entries of one type in one transaction. `published` holds the revisions the
 * batch made, oldest first, for the caller to push; none for a type that does not notify.
 */
export async function putEntries(
	sql: SQL,
	caller: Caller,
	req: Req<"entry.bulk">,
): Promise<{ result: Results["entry.bulk"]; published: Entry[] }> {
	if (req.type === NOTE_TYPE) throw notesHaveTheirOwnOps("recorded or revised");
	const update = req.mode === "update";
	if (update && req.change === undefined) {
		throw new KnowError(
			'a batch with `mode: "update"` needs `change`: say what the batch is, e.g. "re-scan of 2026-11-23"; it is kept in the history of every entry the batch revises',
		);
	}
	if (!update && req.change !== undefined) {
		throw new KnowError(
			'`change` describes revisions, and `mode: "create"` makes none: leave it out, or use `mode: "update"` to revise the entries whose keys already exist',
		);
	}
	const type = await recordingType(sql, req.type, req.version);
	const key = type.key;
	if (update && key === null) {
		throw new KnowError(
			`${type.name} has no key, so a batch cannot tell which entries its items would update; use \`mode: "create"\` for new entries and update existing ones one at a time by id`,
		);
	}
	const drafts = req.items.map((item, index) =>
		toDraft(type, index, `items[${index}]: `, null, {
			title: item.title,
			data: item.data,
			topic: item.topic ?? req.topic,
			tags: item.tags ?? req.tags,
			summary: item.summary ?? null,
		}),
	);
	if (key !== null) {
		const first = new Map<string, number>();
		for (const draft of drafts) {
			const values = JSON.stringify(draft.key);
			const earlier = first.get(values);
			if (earlier !== undefined) {
				throw new KnowError(
					`items[${earlier}] and items[${draft.index}] have the same key (${describeKey(key, draft.key ?? [])}); a batch records each thing once, so remove one of them`,
				);
			}
			first.set(values, draft.index);
		}
	}
	const scope = await normalizeScope(sql, req.scope ?? ["*"]);
	const recorded = await record(sql, caller, {
		type,
		update,
		createMissing: true,
		change: req.change ?? null,
		scope,
		relatedScopes: [],
		origin: req.origin ?? null,
		confidence: req.confidence ?? null,
		toUpdate: 'send the batch with `mode: "update"` and a `change` note',
		drafts,
	});
	const count = (outcome: Outcome): number => recorded.filter(r => r.outcome === outcome).length;
	const fresh = recorded.filter(r => r.outcome !== "unchanged").map(r => r.seq);
	return {
		result: {
			created: count("created"),
			updated: count("updated"),
			unchanged: count("unchanged"),
			ids: recorded.map(r => r.id),
			hints: await hintsFor(sql, drafts, recorded),
		},
		published: type.notify && fresh.length > 0 ? await readableRevisions(sql, caller.principal, fresh) : [],
	};
}

/**
 * The columns behind an {@link EntryHead}, as every read path selects them: the revision's own,
 * its entry's, the revision's `entry_scores` row, the entry creator's {@link PrincipalColumns},
 * the reviser's as `reviser_*` and, where the revision was curated from a note, the curator's as
 * `curator_*`.
 */
export interface EntryHeadRow extends PrincipalColumns {
	id: string;
	seq: string;
	revision: number;
	type_name: string;
	type_version: number;
	topic: string;
	tags: string[];
	created_at: Date;
	reviser_id: string;
	reviser_handle: string;
	reviser_kind: Principal["kind"];
	reviser_project: string | null;
	reviser_name: string;
	reviser_owner: string | null;
	reviser_home: string | null;
	/** The curator of this revision; all null unless it was made from a note (`entry.put` with `from_note`). */
	curator_id: string | null;
	curator_handle: string | null;
	curator_kind: Principal["kind"] | null;
	curator_project: string | null;
	curator_name: string | null;
	curator_owner: string | null;
	curator_home: string | null;
	note_id: string | null;
	revised_at: Date;
	session_id: string;
	retired: boolean;
	scope: string[];
	related_scopes: string[];
	/** The revision's branch mark; all null once merged or when written on the main line. */
	branch_project: string | null;
	branch_name: string | null;
	branch_commit: string | null;
	summary: string | null;
	upvotes: number;
	verified: number;
	refuted: number;
	stated: number;
	confidence: number;
	/** The entry's `entry_origins` row; all null unless it is an import. */
	imported_instance: string | null;
	imported_revision: number | null;
	imported_at: Date | null;
	imported_stopped: string | null;
	/** The source's handles for the original's author and the copied revision's reviser; null on a copy from before they were recorded. */
	imported_author: string | null;
	imported_reviser: string | null;
}

export function toEntryHead(r: EntryHeadRow): EntryHead {
	return {
		id: r.id,
		seq: Number(r.seq),
		revision: r.revision,
		type: r.type_name,
		version: r.type_version,
		topic: r.topic,
		tags: r.tags,
		created_by: toPrincipal(r),
		created_at: r.created_at.toISOString(),
		revised_by: {
			id: r.reviser_id,
			handle: r.reviser_handle,
			kind: r.reviser_kind,
			project: r.reviser_project,
			name: r.reviser_name,
			owner: r.reviser_owner,
			home: r.reviser_home,
		},
		revised_at: r.revised_at.toISOString(),
		// Left out rather than null: a revision nobody curated carries neither field.
		...(r.curator_id !== null && r.curator_handle !== null && r.curator_kind !== null && r.curator_name !== null && r.note_id !== null
			? {
				curated_by: {
					id: r.curator_id,
					handle: r.curator_handle,
					kind: r.curator_kind,
					project: r.curator_project,
					name: r.curator_name,
					owner: r.curator_owner,
					home: r.curator_home,
				},
				note: r.note_id,
			}
			: {}),
		session: r.session_id,
		retired: r.retired,
		scope: r.scope,
		related_scopes: r.related_scopes,
		branch:
			r.branch_project !== null && r.branch_name !== null
				? { project: r.branch_project, branch: r.branch_name, commit: r.branch_commit ?? undefined }
				: null,
		summary: r.summary,
		upvotes: r.upvotes,
		verified: r.verified,
		refuted: r.refuted,
		stated: r.stated,
		confidence: r.confidence,
		home: null,
		imported:
			r.imported_instance !== null && r.imported_revision !== null && r.imported_at !== null
				? {
					instance: r.imported_instance,
					revision: r.imported_revision,
					at: r.imported_at.toISOString(),
					stopped: r.imported_stopped,
					author: r.imported_author,
					reviser: r.imported_reviser,
				}
				: null,
	};
}

/**
 * Row shape of the select list in {@link selectEntries}: title and data are null unless `readable`,
 * similarity is null unless the query is semantic and the revision has an embedding.
 */
type EntryRow = EntryHeadRow & { similarity: number | null } & (
	| { readable: true; title: string; data: Record<string, unknown> }
	| { readable: false; title: null; data: null }
);

function toEntryResult(r: EntryRow): EntryResult {
	const head = r.similarity === null ? toEntryHead(r) : { ...toEntryHead(r), similarity: r.similarity };
	return r.readable ? { ...head, restricted: false, title: r.title, data: r.data } : { ...head, restricted: true };
}

/**
 * Which part of the past to read, as ISO timestamps: everything before `before`, or the one
 * millisecond that starts at `instant`.
 */
export interface When {
	before?: string;
	instant?: string;
}

/**
 * A filter that takes one value or several alternatives, as the list every query function
 * compares against: one value is a list of one, so both go down the same path.
 */
export function alternatives<T>(value: T | T[] | undefined): T[] | undefined {
	return value === undefined ? undefined : Array.isArray(value) ? value : [value];
}

/** What `activity.list` narrows messages or tasks by; entries take the same through {@link EntryFilter}. */
export interface Recent {
	/** Only by these principal ids. */
	by?: string[];
	/** Only where the scope names one of these selectors. */
	scopes?: string[];
	text?: string;
	when: When;
	limit: number;
}

/**
 * Everything that decides whether a revision matches, for a search, a count or a replay alike.
 * A subscription's single `type` arrives as `types` of one.
 */
export interface EntryFilter extends Omit<Filter, "type"> {
	/** Only entries of one of these types. */
	types?: string[];
	/** Only these entries. */
	ids?: string[];
	/** This revision of each entry instead of its current one. */
	revision?: number;
	/** Exactly the revisions at these log positions, current or not. */
	seqs?: number[];
	text?: string;
	where?: Record<string, unknown>;
	/**
	 * Only entries whose reference field `via[0]` leads, through the current revisions of the
	 * entries on the way and their fields `via[1]`..., to an entry matching `target`.
	 */
	linksTo?: { via: string[]; target: EntryMatch };
	/** Only entries that an entry matching `source` leads to, through its field `via[0]` and on as above. */
	linkedFrom?: { via: string[]; source: EntryMatch };
	/** Also retired entries. Only where current revisions are searched: a named revision or log position is returned whatever its state. */
	includeRetired?: boolean;
	/** Only retired entries; implies `includeRetired`. */
	retiredOnly?: boolean;
	/** What to do with notes. Absent: they are entries like any other, as lookups by id and replay need them. */
	notes?: NotesMode;
	/** Only entries first recorded by one of these principal ids. */
	creators?: string[];
	/** Only revisions with seq greater than this. */
	afterSeq?: number;
	/** Exclude revisions made by this session id. */
	notSession?: string;
	/** Only entries whose derived confidence is at least this. */
	minConfidence?: number;
	/** Only entries first recorded, or whose revision in view was made, by one of these principal ids. */
	writers?: string[];
	/** Only revisions made by one of these principal ids. */
	revisers?: string[];
	/** Only entries whose scope names one of these selectors. */
	inScopes?: string[];
	/** Only revisions made then. */
	revised?: When;
	/**
	 * Where to look, for a search: only entries whose scope has one of the searched selectors match,
	 * and with the default scopes also what the reader itself recorded (see {@link searchedScopes};
	 * a restricted selector the reader names is refused). Absent for replay and lookups by id, which
	 * are not limited by scope.
	 */
	search?: ScopeSearch;
	/**
	 * Leave out entries whose revision is marked with another branch of this project: the reader is
	 * on this one, and their content describes code it does not have.
	 */
	onBranch?: { project: string; name: string };
	/** Whose view this is: entries this principal cannot read come back as stubs. */
	reader: Principal;
	/** Drop what the reader cannot read instead of returning stubs. */
	readableOnly?: boolean;
	/**
	 * Link filters walk only through entries the reader can read. For a reader for whom unreadable
	 * entries must not exist at all (a principal of another instance): otherwise a filter on the
	 * far end of a link would tell it what is there.
	 */
	readableWalks?: boolean;
}

export interface EntrySelect extends EntryFilter {
	/**
	 * Rank by meaning: with `order: "relevance"` only entries that have an embedding take part,
	 * closest first. In every other order it filters nothing and only adds `similarity`.
	 */
	semantic?: string;
	/**
	 * With `semantic`: only entries at least this similar to it, in every order. An entry without
	 * an embedding has no similarity and never passes.
	 */
	minSimilarity?: number;
	/** The daemon's own view, for what never leaves it: nothing is restricted, whoever `reader` is. */
	unrestricted?: boolean;
	/**
	 * log: the event log, seq ascending (subscription replay): every revision of a type that
	 * notifies, superseded and retired ones too, each at its own position. recent: the same
	 * revisions, most recently made first. Every other order searches current revisions only.
	 * relevance: cosine similarity to `semantic` nudged by weight, or without `semantic` the rank of
	 * the `text` match scaled by weight; then newest. newest: seq descending. top: weight
	 * descending, then newest.
	 */
	order: "log" | "recent" | "relevance" | "newest" | "top";
	limit: number;
}

/** Row shape of the check in {@link checkVia}. */
interface FieldRow {
	field: string;
}

/**
 * Throws for a `via` field that no type declares as a reference: followed anyway it would match
 * nothing, and an empty result would read as "no such entries".
 */
async function checkVia(sql: SQL, via: string[]): Promise<void> {
	const unknown: FieldRow[] = await sql`
		select f.field from unnest(${sql.array(via, "TEXT")}::text[]) as f (field)
		where not exists (
			select 1 from types t cross join jsonb_array_elements(t.refs) as ref
			where ref ->> 'field' = f.field
		)
		limit 1`;
	const first = unknown[0];
	if (first) {
		throw new KnowError(
			`no type has a reference field \`${first.field}\`, so \`via\` cannot follow it; get the type whose entries hold the reference and use a \`field\` from its \`refs\``,
		);
	}
}

/** Which revisions an {@link EntryFilter} is applied to. */
interface MatchMode {
	/** Every revision of a type that notifies, each on its own; otherwise current revisions only. */
	everyRevision: boolean;
	/** Only revisions that have an embedding. */
	embedded: boolean;
}

/**
 * An {@link EntryFilter} as SQL, to be put into a statement that reads `entry_revisions e`:
 * `walks` before the select (empty without link filters), `where` as the condition.
 */
interface Matching {
	walks: SQL.Query<unknown>;
	where: SQL.Query<unknown>;
}

/** An uncorrelated subquery: PostgreSQL checks the reader once per statement, not per entry.
 * A null key set is the database's marker for a person who can read every scope. */
function readsAll(sql: SQL, reader: Principal): SQL.Query<unknown> {
	return sql`(select know_reader_keys(${reader.id}::uuid) is null)`;
}

/**
 * The one entry filter, shared by searches, counts and subscription replay so that all match
 * identically. Scope filters in three cases only: a search (`search`) looks in the scopes it names
 * and nowhere else, `inScope` asks for one scope, and `readableOnly` drops what the reader cannot
 * read. Otherwise every condition applies to all entries, so that a reader can discover what it
 * may not read; what is returned of each match is up to the statement the filter is put into.
 *
 * The two parts come wrapped in an object because a query is thenable: returned bare from an
 * async function it would be run instead of handed over.
 */
async function matching(sql: SQL, q: EntryFilter, mode: MatchMode): Promise<Matching> {
	// Emit just the filters in use. In particular a generic prepared plan must still see the
	// current-revision predicate and the id lookup, not a series of nullable OR conditions.
	const terms: SQL.Query<unknown>[] = [];
	if (q.ids) terms.push(sql`e.entry_id = any(${sql.array(q.ids, "TEXT")}::text[]::uuid[])`);
	if (q.seqs) terms.push(sql`e.seq = any(${sql.array(q.seqs.map(String), "TEXT")}::text[]::bigint[])`);
	if (q.revision !== undefined) terms.push(sql`e.revision = ${q.revision}`);
	if (!mode.everyRevision && q.seqs === undefined && q.revision === undefined) {
		terms.push(sql`e.current`);
		if (!q.includeRetired && !q.retiredOnly) terms.push(sql`not e.retired`);
	}
	if (q.retiredOnly) terms.push(sql`e.retired`);
	if (q.notes === "exclude") terms.push(sql`e.type_name <> ${NOTE_TYPE}`);
	if (q.notes === "only") terms.push(sql`e.type_name = ${NOTE_TYPE}`);
	if (q.creators) terms.push(sql`exists (
		select 1 from entries en where en.id = e.entry_id and en.created_by = any(${sql.array(q.creators, "TEXT")}::text[]::uuid[]))`);
	if (mode.everyRevision) terms.push(sql`e.notify`);
	if (q.types) terms.push(sql`e.type_name = any(${sql.array(q.types, "TEXT")}::text[])`);
	if (q.topic !== undefined) terms.push(sql`(e.topic = ${q.topic} or starts_with(e.topic, ${q.topic + "."}))`);
	if (q.tags) terms.push(sql`e.tags @> ${sql.array(q.tags, "TEXT")}::text[]`);
	if (q.where) terms.push(sql`e.data @> ${JSON.stringify(q.where)}::text::jsonb`);
	if (q.text !== undefined) terms.push(sql`e.search @@ websearch_to_tsquery('english', ${q.text})`);
	if (q.afterSeq !== undefined) terms.push(sql`e.seq > ${q.afterSeq}`);
	if (q.notSession !== undefined) terms.push(sql`e.session_id <> ${q.notSession}`);
	if (mode.embedded) terms.push(sql`e.embedding is not null`);
	if (q.onBranch) terms.push(sql`(e.branch_project is distinct from ${q.onBranch.project} or e.branch_name = ${q.onBranch.name})`);
	if (q.revised?.before !== undefined) terms.push(sql`e.revised_at < ${q.revised.before}::text::timestamptz`);
	if (q.revised?.instant !== undefined) terms.push(sql`(e.revised_at >= ${q.revised.instant}::text::timestamptz
		and e.revised_at < ${q.revised.instant}::text::timestamptz + interval '1 millisecond')`);
	if (q.revisers) terms.push(sql`e.revised_by = any(${sql.array(q.revisers, "TEXT")}::text[]::uuid[])`);
	if (q.writers) {
		const writers = sql.array(q.writers, "TEXT");
		terms.push(sql`(e.revised_by = any(${writers}::text[]::uuid[]) or exists (
			select 1 from entries en where en.id = e.entry_id and en.created_by = any(${writers}::text[]::uuid[])))`);
	}
	if (q.inScopes) terms.push(sql`exists (
		select 1 from entries en where en.id = e.entry_id and en.scope && ${sql.array(q.inScopes, "TEXT")}::text[])`);
	if (q.minConfidence !== undefined) terms.push(sql`e.confidence >= ${q.minConfidence}::float8`);
	// Refused before anything is searched or embedded when it names a scope the reader may not search.
	const searchIn = q.search ? await searchedScopes(sql, q.reader, q.search) : null;
	if (searchIn) {
		terms.push(sql`exists (
			select 1 from entries en where en.id = e.entry_id
				and (en.scope && ${sql.array(searchIn.scopes, "TEXT")}::text[]
					or (${searchIn.own}::boolean and en.created_by = ${q.reader.id})
					or (en.type_name = ${NOTE_TYPE} and know_curator(${q.reader.id}))))`);
	}
	if (q.readableOnly) terms.push(sql`(${readsAll(sql, q.reader)} or exists (
		select 1 from entries en where en.id = e.entry_id
			and know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${q.reader.id})))`);
	const condition = () => terms.reduce((a, b) => sql`${a} and ${b}`);
	if (!q.linksTo && !q.linkedFrom) return { walks: sql``, where: condition() };
	const readableWalks = q.readableWalks ?? false;
	const to = q.linksTo;
	const toHops = to ? to.via.length : null;
	const toVia = to ? sql.array(to.via, "TEXT") : null;
	const toId = to?.target.id ?? null;
	const toType = to?.target.type ?? null;
	const toWhere = to?.target.where ? JSON.stringify(to.target.where) : null;
	const from = q.linkedFrom;
	const fromHops = from ? from.via.length : null;
	const fromVia = from ? sql.array(from.via, "TEXT") : null;
	const fromId = from?.source.id ?? null;
	const fromType = from?.source.type ?? null;
	const fromWhere = from?.source.where ? JSON.stringify(from.source.where) : null;
	await checkVia(sql, [...(to?.via ?? []), ...(from?.via ?? [])]);
	// Arrays let the walks drive the scan through the entry_id indexes.
	if (to) terms.push(sql`e.entry_id = any(array(select w.id from to_walk w where w.hop = 0))`);
	if (from) terms.push(sql`e.entry_id = any(array(select w.id from from_walk w where w.hop = ${fromHops}::int))`);
	return {
		// Each link filter is walked from its far end towards the entries asked for. hop counts the
		// fields of via that still lie between an entry and the result (to_walk), or that were
		// followed to reach it (from_walk). Only links of current revisions are followed.
		walks: sql`with recursive
			to_walk (id, hop) as (
				select r.entry_id, ${toHops}::int
				from entry_revisions r
				where ${toHops}::int is not null and r.current
					and (${toId}::uuid is null or r.entry_id = ${toId})
					and (${toId}::uuid is not null or not r.retired)
					and (${toType}::text is null or r.type_name = ${toType})
					and (${toWhere}::text is null or r.data @> ${toWhere}::text::jsonb)
					and (not ${readableWalks}::boolean or know_can_read_entry_id(r.entry_id, ${q.reader.id}))
				union
				select l.entry_id, w.hop - 1
				from to_walk w
				join entry_links l on l.target_id = w.id and l.current and l.field = (${toVia}::text[])[w.hop]
				where w.hop > 0
					and (not ${readableWalks}::boolean or know_can_read_entry_id(l.entry_id, ${q.reader.id}))
			),
			from_walk (id, hop) as (
				select r.entry_id, 0
				from entry_revisions r
				where ${fromHops}::int is not null and r.current
					and (${fromId}::uuid is null or r.entry_id = ${fromId})
					and (${fromId}::uuid is not null or not r.retired)
					and (${fromType}::text is null or r.type_name = ${fromType})
					and (${fromWhere}::text is null or r.data @> ${fromWhere}::text::jsonb)
					and (not ${readableWalks}::boolean or know_can_read_entry_id(r.entry_id, ${q.reader.id}))
				union
				select l.target_id, w.hop + 1
				from from_walk w
				join entry_links l on l.entry_id = w.id and l.current and l.field = (${fromVia}::text[])[w.hop + 1]
				where w.hop < ${fromHops}::int
					and (not ${readableWalks}::boolean or know_can_read_entry_id(l.target_id, ${q.reader.id}))
			)`,
		where: condition(),
	};
}

/** Only scored filters and orders pay for feedback. The view supplies the revision itself
 * so that the planner can apply selective predicates before joining the feedback totals. */
function revisionSource(sql: SQL, q: EntryFilter, ranked = false): SQL.Query<unknown> {
	return ranked || q.minConfidence !== undefined ? sql`scored_revisions` : sql`entry_revisions`;
}

/**
 * The revisions matching the filter as `reader` gets them. Scope decides what is returned of each
 * match, and it is decided in the database, after the page is cut: title and data of an
 * unreadable entry are never selected.
 */
export async function selectEntries(sql: SQL, q: EntrySelect): Promise<EntryResult[]> {
	const text = q.text ?? null;
	const byLog = q.order === "log";
	const byTime = q.order === "recent";
	const byRank = q.order === "relevance";
	const byWeight = q.order === "top";
	const unrestricted = q.unrestricted ?? false;
	const m = await matching(sql, q, {
		everyRevision: byLog || byTime,
		embedded: byRank && q.semantic !== undefined,
	});
	if (q.minSimilarity !== undefined && q.semantic === undefined) {
		throw new KnowError(
			"`min_similarity` is a floor on the similarity to `semantic`, and this query has none: add `semantic` with a description of what you are looking for, or leave `min_similarity` out",
		);
	}
	// A pgvector literal. The order below is exact: it scores every match, as text relevance does,
	// so the HNSW index is not what serves it.
	const vector = q.semantic === undefined ? null : await queryVector(q.semantic);
	// Rank narrow rows first. Joining principals, origins and full documents before the limit
	// makes a broad text match as expensive as opening every matching entry.
	const ranked = byRank || byWeight;
	const similarity = sql`1 - (e.embedding <=> ${vector}::text::vector)`;
	// Weight only separates near ties for semantic search: cosine similarities are close together.
	const score = byWeight ? sql`e.weight`
		: !byRank ? sql`null::float8`
			: vector !== null ? sql`${similarity} + 0.05 * ln(e.weight)`
				: sql`ts_rank(e.search, websearch_to_tsquery('english', ${text})) * e.weight`;
	const order = byLog ? sql`e.seq asc` : byTime ? sql`e.revised_at desc, e.seq desc`
		: ranked ? sql`score desc nulls last, e.seq desc` : sql`e.seq desc`;
	const candidates = sql`
		select e.seq, e.revised_at, ${score} as score
		from ${revisionSource(sql, q, ranked)} e
		where (${m.where})
			${q.minSimilarity === undefined ? sql`` : sql`and ${similarity} >= ${q.minSimilarity}::float8`}`;
	// An ordered index scan with a small LIMIT assumes it can stop almost immediately.
	// A rare confidence threshold can instead rescan the assessment totals for every row.
	// Plan this filter independently of the limit; keep ordinary newest-first scans streaming.
	const filtered = q.minConfidence !== undefined && !ranked
		? sql`select * from (${candidates} offset 0) e`
		: candidates;
	const page = sql`
		select e.*, page.score
		from (
			${filtered}
			order by ${order}
			limit ${q.limit}
		) page
		join entry_revisions e on e.seq = page.seq`;
	const rows: EntryRow[] = await sql`
		${m.walks}
		${entryRows(sql, q.reader, page, { unrestricted, similarity: vector === null ? sql`null::float8` : similarity })}
		order by case when ${byLog}::boolean then m.seq end asc,
			case when ${byTime}::boolean then m.revised_at end desc, m.score desc nulls last, m.seq desc`;
	return rows.map(toEntryResult);
}

/** One visibility check and projection for a page of results or a single named revision.
 * Detail-only fields must be guarded by m.readable just like title and data. */
function entryRows(
	sql: SQL, reader: Principal, revisions: SQL.Query<unknown>,
	options: { unrestricted?: boolean; similarity?: SQL.Query<unknown>; detail?: SQL.Query<unknown> },
): SQL.Query<unknown> {
	return sql`
		select m.entry_id as id, m.seq, m.revision, m.type_name, m.type_version, m.topic, m.tags,
			m.created_at, m.revised_at, m.session_id, m.retired, m.scope, m.related_scopes,
			m.branch_project, m.branch_name, m.branch_commit, m.summary,
			m.principal_id, m.principal_handle, m.principal_kind, m.principal_project, m.principal_name,
			m.principal_home, m.reviser_home,
			m.principal_owner,
			m.reviser_id, m.reviser_handle, m.reviser_kind, m.reviser_project, m.reviser_name, m.reviser_owner,
			m.curator_id, m.curator_handle, m.curator_kind, m.curator_project, m.curator_name, m.curator_owner,
			m.curator_home, m.note_id,
			m.upvotes, m.verified, m.refuted, m.stated, m.confidence,
			m.imported_instance, m.imported_revision, m.imported_at, m.imported_stopped, m.imported_author, m.imported_reviser,
			m.readable,
			case when m.readable then m.title end as title,
			case when m.readable then m.data end as data,
			m.similarity ${options.detail ?? sql``}
		from (
			select e.entry_id, e.seq, e.revision, e.type_name, e.type_version, e.topic, e.tags, e.title, e.data,
				e.revised_at, e.note_id, e.session_id, e.retired, e.summary, e.branch_project, e.branch_name, e.branch_commit,
				${options.similarity ?? sql`null::float8`} as similarity, e.score,
				en.scope, en.related_scopes, en.created_at,
				p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
				p.home as principal_home,
				p.project as principal_project, p.name as principal_name, p.owner as principal_owner,
				rp.id as reviser_id, rp.handle as reviser_handle, rp.kind as reviser_kind,
				rp.home as reviser_home,
				rp.project as reviser_project, rp.name as reviser_name, rp.owner as reviser_owner,
				cp.id as curator_id, cp.handle as curator_handle, cp.kind as curator_kind, cp.home as curator_home,
				cp.project as curator_project, cp.name as curator_name, cp.owner as curator_owner,
				s.upvotes, s.verified, s.refuted, s.stated, s.confidence,
				o.instance as imported_instance, o.revision as imported_revision, o.imported_at, o.stopped_reason as imported_stopped,
				o.source_author as imported_author, o.source_reviser as imported_reviser,
				(${options.unrestricted ?? false}::boolean or ${readsAll(sql, reader)}
					or know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${reader.id})) as readable
			from (${revisions}) e
			join entries en on en.id = e.entry_id
			-- Keep the feedback lookup local to this page, even with a large history of votes.
			cross join lateral (
				select * from entry_scores s where s.entry_id = e.entry_id and s.revision = e.revision limit 1
			) s
			join principals p on p.id = en.created_by
			join principals rp on rp.id = e.revised_by
			left join principals cp on cp.id = e.curated_by
			left join entry_origins o on o.entry_id = e.entry_id
			-- Evaluate visibility once before projecting both title and data.
			offset 0
		) m`;
}

/**
 * How many current entries matching the filter each topic holds itself, unreadable ones included
 * as a search would find them. In byte order of the topic, which no locale reorders.
 */
export async function topicCounts(sql: SQL, q: EntryFilter): Promise<TopicCount[]> {
	const m = await matching(sql, q, { everyRevision: false, embedded: false });
	const rows: TopicCount[] = await sql`
		${m.walks}
		select e.topic, count(*)::int as entries
		from ${revisionSource(sql, q)} e
		where ${m.where}
		group by e.topic
		order by e.topic collate "C"`;
	return rows;
}

/**
 * How many current entries matching the filter carry each tag, most used first; unreadable
 * entries count as for {@link topicCounts}.
 */
export async function tagCounts(sql: SQL, q: EntryFilter): Promise<TagCount[]> {
	const m = await matching(sql, q, { everyRevision: false, embedded: false });
	const rows: TagCount[] = await sql`
		${m.walks}
		-- Count identical tag lists once before expanding them. Deduplicating each list
		-- avoids sorting every (tag, entry_id) pair, even when a tag is repeated.
		select t.tag, sum(g.n)::int as entries
		from (
			select e.tags, count(*) as n
			from ${revisionSource(sql, q)} e
			where ${m.where}
			group by e.tags
		) g
		cross join lateral (select distinct unnest(g.tags) as tag) t
		group by t.tag
		order by entries desc, t.tag collate "C"`;
	return rows;
}

/**
 * The newest `limit` entries matching the filter, as a search returns them, and the references
 * among them. A reference from an entry the reader cannot read is an edge too: that it exists is
 * what following references to its target already shows.
 */
export async function entryGraph(sql: SQL, q: EntryFilter & { limit: number }): Promise<EntryGraph> {
	// One more than asked for, to tell whether there are more.
	const found = await selectEntries(sql, { ...q, order: "newest", limit: q.limit + 1 });
	const nodes = found.slice(0, q.limit);
	const truncated = found.length > q.limit;
	if (nodes.length === 0) return { nodes, edges: [], truncated };
	const ids = sql.array(nodes.map(node => node.id), "TEXT");
	const edges: EntryEdge[] = await sql`
		select l.entry_id as "from", l.target_id as "to", l.field as via
		from entry_links l
		where l.current and l.entry_id = any(${ids}::text[]::uuid[]) and l.target_id = any(${ids}::text[]::uuid[])
		order by l.entry_id, l.field, l.target_id`;
	return { nodes, edges, truncated };
}

/**
 * How many current revisions match the filter. With `semantic`, only those at least
 * `minSimilarity` close to it count; one without an embedding has no similarity and does not.
 */
export async function countEntries(sql: SQL, q: EntryFilter & { semantic?: string; minSimilarity?: number }): Promise<number> {
	const m = await matching(sql, q, { everyRevision: false, embedded: q.semantic !== undefined });
	const vector = q.semantic === undefined ? null : await queryVector(q.semantic);
	const minSimilarity = q.minSimilarity ?? null;
	const rows: { count: number }[] = await sql`
		${m.walks}
		select count(*)::int as count
		from ${revisionSource(sql, q)} e
		where (${m.where})
			and (${vector}::text is null or ${minSimilarity}::float8 is null
				or 1 - (e.embedding <=> ${vector}::text::vector) >= ${minSimilarity}::float8)`;
	return rows[0]?.count ?? 0;
}

/** One change of a feed: an entry the asker may read, and where it stands in the order. */
export interface FeedChange {
	id: string;
	/** The log position of its current revision, for reading the revision back. */
	seq: number;
	/** Its position in the feed: the later of its revision and its last scope change. */
	position: number;
}

/** Row shape of the lookup in {@link feedWindow}; `bigint` comes back as text. */
interface FeedWindowRow {
	id: string;
	seq: string;
	position: string;
}

/**
 * The next `limit` changes of the feed after `since`, in one order over two kinds of change: a
 * new current revision (`entry_revisions.seq`) and a scope change (`entries.scope_seq`). Both
 * take their positions from one sequence, so `greatest` of the two orders them totally and no
 * change can hide behind a cursor.
 *
 * The window holds only what the asker may read and asked for, filtered before `limit` rather
 * than after it: a page is `limit` entries it gets, not `limit` positions of which it gets some.
 * Cutting over every change instead hands a narrow-grant asker an empty page for each change it
 * may not read, at an exact position, which is a count of what is outside its grant.
 *
 * Two kinds are left out altogether: a copy of another instance's entry (an `entry_origins` row),
 * since an instance serves on only what it grew itself, and a note, which does not replicate
 * (`docs/replication.md`) — unreviewed and local is the whole of what a note is.
 */
export async function feedWindow(sql: SQL, q: { reader: Principal; scopes?: string[]; since: number; limit: number }): Promise<FeedChange[]> {
	const scopes = q.scopes ? sql.array(q.scopes, "TEXT") : null;
	// Each branch of the union is a lookup by one indexed column; the position is the same for an
	// entry whichever branch found it, so the union folds the two into one row.
	const rows: FeedWindowRow[] = await sql`
		with moved (entry_id, position) as (
			select e.entry_id, greatest(e.seq, coalesce(en.scope_seq, 0))
			from entry_revisions e join entries en on en.id = e.entry_id
			where e.current and e.seq > ${q.since}
			union
			select en.id, greatest(e.seq, en.scope_seq)
			from entries en join entry_revisions e on e.entry_id = en.id and e.current
			where en.scope_seq > ${q.since}
		)
		select m.entry_id as id, e.seq::text as seq, m.position::text as position
		from moved m
			join entries en on en.id = m.entry_id
			join entry_revisions e on e.entry_id = m.entry_id and e.current
		where not exists (select 1 from entry_origins o where o.entry_id = m.entry_id)
			and en.type_name <> ${NOTE_TYPE}
			and know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${q.reader.id})
			and (${scopes}::text[] is null or en.scope && ${scopes}::text[])
		order by m.position
		limit ${q.limit}`;
	return rows.map(row => ({ id: row.id, seq: Number(row.seq), position: Number(row.position) }));
}

/** The refusal of an entry op used on a note: `done` completes "a note is not ... with this operation". */
function notesHaveTheirOwnOps(done: string): KnowError {
	return new KnowError(
		`a note is not ${done} with this operation: leave one with note.add (just \`text\`, and \`about\` with the ids of the entries it concerns), and end one with note.resolve, which records what became of it. To record proper knowledge, use the type it belongs to (type.list)`,
	);
}

async function queryVector(semantic: string): Promise<string> {
	try {
		return await embedQuery(semantic);
	} catch (err) {
		if (!(err instanceof EmbeddingUnavailable)) throw err;
		throw new KnowError(
			`semantic search is unavailable right now: ${err.message}. Search with \`text\` (exact words) meanwhile, or retry \`semantic\` in a few minutes`,
		);
	}
}

/**
 * Whether a query can be embedded right now, and how far the embeddings cover the live entries
 * (current revision, not retired) that the reader may read.
 */
export async function searchStatus(sql: SQL, reader: Principal): Promise<SearchStatus> {
	// Started first so that the model is asked while the entries are counted.
	const probing = embeddingProblem();
	// Use the two small indexes for a reader the database admits everywhere. Keep both
	// counts in one snapshot: embedding can finish while the page is open.
	const rows: Pick<SearchStatus, "embedded" | "pending" | "excluded">[] = await sql`
		with access as (select know_reader_keys(${reader.id}::uuid) is null as unrestricted)
		select (enabled - pending)::int as embedded, pending::int, excluded::int
		from (
			select count(*) filter (where embed) as enabled, count(*) filter (where not embed) as excluded,
				(select count(*) from entry_revisions
					where current and not retired and embed and embedding is null) as pending
			from entry_revisions where current and not retired
		) totals
		where (select unrestricted from access)
		union all
		select * from (
			select coalesce(sum(embedded), 0)::int, coalesce(sum(pending), 0)::int, coalesce(sum(excluded), 0)::int
			from (
				-- Only a curator can gain access through an individual entry's note links.
				-- Otherwise check each distinct set of permission inputs once, not per document.
				select en.scope, en.created_by, en.type_name,
					case when (select know_curator(${reader.id})) then en.id end as curated_id,
					count(*) filter (where r.embed and r.embedding is not null) as embedded,
					count(*) filter (where r.embed and r.embedding is null) as pending,
					count(*) filter (where not r.embed) as excluded
				from entry_revisions r join entries en on en.id = r.entry_id
				where r.current and not r.retired
				group by en.scope, en.created_by, en.type_name, curated_id
				offset 0
			) g
			where know_can_read_entry(g.scope, g.created_by, g.curated_id, g.type_name, ${reader.id})
		) visible
		where not (select unrestricted from access)`;
	const counts = rows[0];
	if (!counts) throw new Error("counting embeddings returned no row");
	const problem = await probing;
	return { available: problem === null, problem, ...counts };
}

/** Row shape of the lookup in {@link latestEntrySeq}. */
interface SeqRow {
	seq: string;
}

/** The current end of the entry log; 0 when it is empty. */
export async function latestEntrySeq(sql: SQL): Promise<number> {
	const rows: SeqRow[] = await sql`select coalesce(max(seq), 0) as seq from entry_revisions`;
	return Number(rows[0]?.seq ?? 0);
}

/** Row shape of the assessment select list in {@link getEntry}. */
interface AssessmentRow extends PrincipalColumns {
	verdict: Assessment["verdict"];
	confidence: number;
	evidence: string;
	at: string;
}

/** Row shape of current-revision lookups by entry id. */
export interface CurrentRow {
	revision: number;
	revised_by: string;
	retired: boolean;
	readable: boolean;
	/** The entry's type. */
	type: string;
}

/** The newest revision of the entry and whether `reader` is in the entry's scope; throws for an unknown entry. */
export async function currentRevision(sql: SQL, id: string, reader: Principal): Promise<CurrentRow> {
	const rows: CurrentRow[] = await sql`
		select r.revision, r.revised_by, r.retired, en.type_name as type,
			know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${reader.id}) as readable
		from entries en join entry_revisions r on r.entry_id = en.id and r.current
		where en.id = ${id}`;
	const row = rows[0];
	if (!row) throw unknownEntry(id);
	return row;
}

/**
 * The entry as of its current revision, or of `revision`, with that revision's assessments and
 * outgoing references; its stub when the caller is outside its scope.
 */
export async function getEntry(sql: SQL, caller: Caller, id: string, revision?: number): Promise<EntryDetail | EntryStub> {
	// Read the revision, references and assessments from one snapshot. No list ranking,
	// separate round trips or join product between the two collections.
	const revisions = sql`select e.*, null::float8 as score from entry_revisions e
		where e.entry_id = ${id} and ${revision === undefined ? sql`e.current` : sql`e.revision = ${revision}`}`;
	const detail = sql`,
		case when m.readable then (
			select json_agg(a order by a.at desc) from (
				select p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
					p.home as principal_home, p.project as principal_project, p.name as principal_name,
					p.owner as principal_owner, a.verdict, a.confidence, a.evidence, a.at
				from entry_assessments a join principals p on p.id = a.principal_id
				where a.entry_id = m.entry_id and a.revision = m.revision
			) a
		) end as assessments,
		case when m.readable then (
			select json_agg(json_build_object('via', l.field, 'id', l.target_id, 'type', en.type_name) order by l.field, l.target_id)
			from entry_links l join entries en on en.id = l.target_id
			where l.entry_id = m.entry_id and l.revision = m.revision
		) end as links,
		${revision === undefined ? sql`m.revision` : sql`(select revision from entry_revisions where entry_id = m.entry_id and current)`} as latest`;
	type DetailRow = EntryRow & { assessments: AssessmentRow[] | null; links: EntryLink[] | null; latest: number };
	const [row]: DetailRow[] = await sql`${entryRows(sql, caller.principal, revisions, { detail })}`;
	if (!row) {
		if (revision === undefined) throw unknownEntry(id);
		const latest = await currentRevision(sql, id, caller.principal);
		throw new KnowError(`entry ${id} has no revision ${revision}; its newest is revision ${latest.revision}`);
	}
	const entry = toEntryResult(row);
	if (entry.restricted) return entry;
	return {
		...entry,
		assessments: (row.assessments ?? []).map(
			(r): Assessment => ({
				by: toPrincipal(r),
				verdict: r.verdict,
				confidence: r.confidence,
				evidence: r.evidence,
				at: new Date(r.at).toISOString(),
			}),
		),
		links: row.links ?? [],
		latest_revision: row.latest,
	};
}

/** Row shape of the select list in {@link entryHistory}; the principal is the reviser, `curator_*` the curator where there is one. */
interface RevisionRow extends PrincipalColumns {
	revision: number;
	revised_at: Date;
	change: string | null;
	retired: boolean;
	title: string | null;
	upvotes: number;
	verified: number;
	refuted: number;
	stated: number;
	confidence: number;
	curator_id: string | null;
	curator_handle: string | null;
	curator_kind: Principal["kind"] | null;
	curator_project: string | null;
	curator_name: string | null;
	curator_owner: string | null;
	curator_home: string | null;
	note_id: string | null;
}

/**
 * Every revision of the entry, newest first. A reader outside the entry's scope learns who revised
 * it when and how it was assessed, but neither titles nor change notes: both are content.
 * With `peer`, history is readable-only: current entry visibility and the peer's read entitlement
 * are checked in the same statement as the revisions. An empty list means missing or denied.
 */
export async function entryHistory(sql: SQL, caller: Caller, id: string, peer?: string): Promise<EntryRevision[]> {
	const rows: RevisionRow[] = await sql`
		select r.revision, r.revised_at, r.retired,
			case when v.readable then r.change end as change,
			case when v.readable then r.title end as title,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner,
			s.upvotes, s.verified, s.refuted, s.stated, s.confidence,
			cp.id as curator_id, cp.handle as curator_handle, cp.kind as curator_kind, cp.home as curator_home,
			cp.project as curator_project, cp.name as curator_name, cp.owner as curator_owner, r.note_id
		from entries en
		cross join lateral (
			select know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${caller.principal.id}) as readable
		) v
		join entry_revisions r on r.entry_id = en.id
		join entry_scores s on s.entry_id = r.entry_id and s.revision = r.revision
		join principals p on p.id = r.revised_by
		left join principals cp on cp.id = r.curated_by
		where en.id = ${id}
			and (${peer ?? null}::text is null or (v.readable and exists (
				select 1 from peers pe
				where pe.id = ${peer ?? null}::text and pe.status = 'accepted'
					and (pe.tier = 'mine' or exists (
						select 1 from peer_grants g
						where g.peer = pe.id and (g.principal_id is null or g.principal_id = ${caller.principal.id}::uuid)
							and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())
							and (g.read_all or g.write_all or cardinality(g.read_scopes) > 0 or cardinality(g.write_scopes) > 0)
					))
			)))
		order by r.revision desc`;
	if (rows.length === 0 && peer === undefined) throw unknownEntry(id);
	return rows.map(r => ({
		revision: r.revision,
		revised_by: toPrincipal(r),
		revised_at: r.revised_at.toISOString(),
		...(r.curator_id !== null && r.curator_handle !== null && r.curator_kind !== null && r.curator_name !== null && r.note_id !== null
			? {
				curated_by: {
					id: r.curator_id,
					handle: r.curator_handle,
					kind: r.curator_kind,
					project: r.curator_project,
					name: r.curator_name,
					owner: r.curator_owner,
					home: r.curator_home,
				},
				note: r.note_id,
			}
			: {}),
		change: r.change,
		retired: r.retired,
		title: r.title,
		upvotes: r.upvotes,
		verified: r.verified,
		refuted: r.refuted,
		stated: r.stated,
		confidence: r.confidence,
	}));
}

/** Row shape of the revision insert in {@link retireRevisions}. */
export interface Retirement {
	seq: string;
	/** Whether the entry's type wants the retirement pushed. */
	notify: boolean;
}

/**
 * The one retirement: each target, the current revision of an entry that is not retired, is
 * followed by a revision that repeats its content, references and branch mark included, with
 * `reason` as its change note. Call it in a transaction that holds ENTRY_LOCK and has just read
 * the targets. Returns the new revisions in log order.
 */
export async function retireRevisions(
	tx: SQL,
	caller: Caller,
	targets: { id: string; revision: number }[],
	reason: string,
): Promise<Retirement[]> {
	const v = JSON.stringify(targets);
	await tx`
		update entry_revisions r set current = false
		from jsonb_to_recordset(${v}::text::jsonb) as v (id uuid, revision int)
		where r.entry_id = v.id and r.revision = v.revision`;
	// The text that is embedded does not change, so the embedding moves on instead of being computed again.
	const inserted: Retirement[] = await tx`
		insert into entry_revisions (entry_id, revision, type_name, type_version, topic, tags, title, data, summary,
			embedding, embed, notify, branch_project, branch_name, branch_commit, stated, retired, change, revised_by,
			session_id)
		select r.entry_id, r.revision + 1, r.type_name, r.type_version, r.topic, r.tags, r.title, r.data, r.summary,
			r.embedding, r.embed, r.notify, r.branch_project, r.branch_name, r.branch_commit, r.stated,
			true, ${reason}::text, ${caller.principal.id}::uuid, ${caller.session}::text
		from entry_revisions r
		join jsonb_to_recordset(${v}::text::jsonb) as v (id uuid, revision int)
			on r.entry_id = v.id and r.revision = v.revision
		order by r.seq
		returning seq, notify`;
	await tx`
		update entry_revisions r set embedding = null
		from jsonb_to_recordset(${v}::text::jsonb) as v (id uuid, revision int)
		where r.entry_id = v.id and r.revision = v.revision and r.embedding is not null`;
	await tx`
		update entry_links l set current = false
		from jsonb_to_recordset(${v}::text::jsonb) as v (id uuid, revision int)
		where l.entry_id = v.id and l.current`;
	await tx`
		insert into entry_links (entry_id, revision, field, target_id)
		select l.entry_id, l.revision + 1, l.field, l.target_id
		from entry_links l
		join jsonb_to_recordset(${v}::text::jsonb) as v (id uuid, revision int)
			on l.entry_id = v.id and l.revision = v.revision`;
	return inserted;
}

/**
 * Marks the entry as no longer holding, with `reason` kept in its history. `notify` is whether the
 * entry's type wants the retirement pushed.
 */
export async function retireEntry(
	sql: SQL,
	caller: Caller,
	req: Req<"entry.retire">,
	/** The subscription that keeps a copy: it retires its own copies, for a retirement or a withdrawal at the source. */
	bySubscription = false,
): Promise<{ entry: Entry; notify: boolean }> {
	if (!bySubscription) await refuseWriteToCopy(sql, req.id, "retiring it");
	return sql.begin(tx => retireWithin(tx, caller, req));
}

/**
 * The retirement itself, in a transaction the caller owns rather than in one of its own.
 *
 * Replication puts a copy away by retiring it and recording, against that copy, that the
 * retirement was its doing and which revision it wrote — and the two have to be one step, or a
 * daemon that goes down between them leaves a copy retired with nothing saying who retired it,
 * which a resume can then neither undo nor safely leave alone.
 */
export async function retireWithin(tx: SQL, caller: Caller, req: Req<"entry.retire">): Promise<{ entry: Entry; notify: boolean }> {
	await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
	const current = await currentRevision(tx, req.id, caller.principal);
	if (!current.readable) {
		throw new KnowError(
			`entry ${req.id} is outside your scope, so you cannot retire it; request access to it and wait for the answer`,
		);
	}
	if (current.type === NOTE_TYPE) throw notesHaveTheirOwnOps("retired");
	if (current.retired) {
		throw new KnowError(
			`entry ${req.id} is already retired (revision ${current.revision}), so nothing changed; updating it would bring it back`,
		);
	}
	const [retired] = await retireRevisions(tx, caller, [{ id: req.id, revision: current.revision }], req.reason);
	if (!retired) throw new Error(`retiring entry ${req.id} inserted no revision`);
	// Without effect unless the retired revision inherited no embedding because none was computed yet.
	nudgeEmbedding();
	const [entry] = await readableRevisions(tx, caller.principal, [Number(retired.seq)]);
	if (!entry) throw new Error(`retirement of entry ${req.id} was not read back`);
	return { entry, notify: retired.notify };
}

/** Row shape of the link lookups in {@link entryLinks}: the field and the entry at its other end. */
interface LinkRow {
	via: string;
	id: string;
}

/**
 * The entries the entry's current revision references (`out`), or the unretired entries whose
 * current revision references it (`in`, most recently revised first): like a query, `in` leaves
 * retired entries out of what it finds. A reference to a retired entry is still shown, since it
 * is what the entry says; the target's `retired` tells. Entries outside the caller's scope come
 * back as stubs.
 */
export async function entryLinks(sql: SQL, caller: Caller, req: Req<"entry.links">): Promise<LinkedEntry[]> {
	const { readable } = await entryAccess(sql, req.id, caller.principal);
	const via = req.via ?? null;
	let rows: LinkRow[];
	if (req.direction === "out") {
		// What an entry references is part of its data.
		if (!readable) throw outsideScope(req.id, "listing what it references");
		rows = await sql`
			select l.field as via, l.target_id as id
			from entry_links l
			where l.entry_id = ${req.id} and l.current and (${via}::text is null or l.field = ${via})
			order by l.field, l.target_id
			limit ${req.limit}`;
	} else {
		rows = await sql`
			select l.field as via, l.entry_id as id
			from entry_links l
			join entry_revisions r on r.entry_id = l.entry_id and r.revision = l.revision
			where l.target_id = ${req.id} and l.current and not r.retired
				and (${req.notes}::text <> 'exclude' or r.type_name <> ${NOTE_TYPE})
				and (${req.notes}::text <> 'only' or r.type_name = ${NOTE_TYPE})
				and (${via}::text is null or l.field = ${via})
			order by r.seq desc, l.field
			limit ${req.limit}`;
	}
	if (rows.length === 0) return [];
	const ids = [...new Set(rows.map(row => row.id))];
	const entries = await selectEntries(sql, {
		ids,
		includeRetired: true,
		reader: caller.principal,
		order: "newest",
		limit: ids.length,
	});
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	return rows.flatMap(row => {
		const entry = byId.get(row.id);
		return entry ? [{ via: row.via, entry }] : [];
	});
}

export function unknownEntry(id: string): KnowError {
	return new KnowError(`unknown entry ${id}; query the knowledge base for the id`);
}

/** Row shape of the lookup in {@link entryAccess}. */
interface AccessRow {
	/** Id of the principal that first recorded the entry. */
	created_by: string;
	/** Its handle, for telling the reader whom to ask. */
	author: string;
	readable: boolean;
}

/** Who first recorded the entry and whether `reader` is in its scope; throws for an unknown entry. */
export async function entryAccess(sql: SQL, id: string, reader: Principal): Promise<AccessRow> {
	const rows: AccessRow[] = await sql`
		select en.created_by, p.handle as author,
			know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${reader.id}) as readable
		from entries en join principals p on p.id = en.created_by
		where en.id = ${id}`;
	const row = rows[0];
	if (!row) throw unknownEntry(id);
	return row;
}

function outsideScope(id: string, action: string): KnowError {
	return new KnowError(
		`entry ${id} is outside your scope, and ${action} needs its content; request access to it and wait for the answer`,
	);
}

/** The entry as of its current revision, for a reader that was just found able to read it. */
async function readableEntry(sql: SQL, reader: Principal, id: string): Promise<Entry> {
	const [entry] = await selectEntries(sql, { ids: [id], includeRetired: true, reader, order: "newest", limit: 1 });
	if (!entry || entry.restricted) throw new Error(`entry ${id} is not readable by ${reader.handle}`);
	return entry;
}

/** Replaces who may read the entry, all its revisions alike. Only the principal that first recorded it or a person may. */
export async function setEntryScope(sql: SQL, caller: Caller, req: Req<"entry.scope">): Promise<Entry> {
	const { created_by: creator, author } = await entryAccess(sql, req.id, caller.principal);
	if (caller.principal.kind !== "user" && creator !== caller.principal.id) {
		throw new KnowError(
			`entry ${req.id} was recorded by ${author}; only ${author} or a person can change its scope, so send ${author} a direct message to ask`,
		);
	}
	const scope = await normalizeScope(sql, req.scope);
	// A scope change is a change the feed has to carry: it takes its own position from the log's
	// sequence under ENTRY_LOCK, as every writer of a revision does, so that the order of
	// positions is the order the changes committed in.
	await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		await tx`
			update entries set scope = ${sql.array(scope, "TEXT")}, scope_seq = nextval('entry_revisions_seq_seq')
			where id = ${req.id}`;
	});
	return readableEntry(sql, caller.principal, req.id);
}

/**
 * Replaces a scope without normalising it and without asking who the caller is, in a transaction
 * the caller owns: for a copy following its source, or hidden by a stop. A selector the source has
 * and this instance does not — a project, a group — would make `normalizeScope` throw, and a copy
 * that cannot follow its source is a copy left more readable than the entry it came from. Stored as
 * given, a selector naming nobody here admits nobody but people, which is the safe reading and what
 * the first write of a copy already does.
 *
 * The caller's transaction, because replication writes the scope beside what it depends on: a stop
 * records the scope it is hiding in the same step, so that an interrupted stop cannot leave the copy
 * wearing the handle it was hidden under with nothing left to say what it wore before; a pass
 * follows the source's scope in the transaction that writes the copy's content under ENTRY_LOCK.
 */
export async function setScopeWithin(tx: SQL, id: string, scope: readonly string[]): Promise<void> {
	await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
	await tx`
		update entries set scope = ${tx.array([...scope], "TEXT")}, scope_seq = nextval('entry_revisions_seq_seq')
		where id = ${id}::uuid`;
}

/**
 * Replaces the entry's pointers to other scopes. They are advice to readers and give nothing away
 * about what those scopes hold, so anyone who can read the entry may set them.
 */
export async function relateEntry(sql: SQL, caller: Caller, req: Req<"entry.relate">): Promise<Entry> {
	await refuseWriteToCopy(sql, req.id, "saying what it relates to");
	const { readable } = await entryAccess(sql, req.id, caller.principal);
	if (!readable) throw outsideScope(req.id, "saying what it relates to");
	const related = await normalizeRelated(sql, req.scopes);
	await sql`update entries set related_scopes = ${sql.array(related, "TEXT")} where id = ${req.id}`;
	return readableEntry(sql, caller.principal, req.id);
}

/**
 * The score of the entry's current revision. Entries are never deleted and always have a current
 * revision, so there is exactly one row for an id that {@link entryAccess} accepted.
 */
async function entryScore(sql: SQL, id: string): Promise<EntryScore> {
	const rows: EntryScore[] = await sql`
		select s.upvotes, s.verified, s.refuted, s.stated, s.confidence
		from entry_revisions r join entry_scores s on s.entry_id = r.entry_id and s.revision = r.revision
		where r.entry_id = ${id} and r.current`;
	const score = rows[0];
	if (!score) throw new Error(`entry ${id} has no score row`);
	return score;
}

/**
 * One upvote per principal per entry, whichever of its sessions casts it and whichever revision
 * it saw. Idempotent in both directions: a repeated upvote or retraction changes nothing.
 */
export async function upvoteEntry(sql: SQL, caller: Caller, req: Req<"entry.upvote">): Promise<EntryScore> {
	const principal = caller.principal.id;
	const { created_by: author, readable } = await entryAccess(sql, req.id, caller.principal);
	if (req.retract) {
		// Allowed outside the scope too: an upvote cast before the scope narrowed can still be taken back.
		await sql`delete from entry_upvotes where entry_id = ${req.id} and principal_id = ${principal}`;
	} else {
		if (!readable) throw outsideScope(req.id, "an upvote");
		if (author === principal) {
			throw new KnowError(
				"this entry was recorded by you or an earlier session of yours; an upvote has to come from another agent that found it useful",
			);
		}
		await sql`
			insert into entry_upvotes (entry_id, principal_id) values (${req.id}, ${principal})
			on conflict (entry_id, principal_id) do nothing`;
	}
	return entryScore(sql, req.id);
}

/**
 * An assessment is of the entry's current revision, one per principal per revision: a later one
 * replaces the earlier, so it is never counted twice. Whoever made the revision cannot assess it.
 */
export async function assessEntry(sql: SQL, caller: Caller, req: Req<"entry.assess">): Promise<EntryScore> {
	const principal = caller.principal.id;
	const current = await currentRevision(sql, req.id, caller.principal);
	if (!current.readable) throw outsideScope(req.id, "an assessment");
	if (current.revised_by === principal) {
		throw new KnowError(
			`revision ${current.revision} of this entry, its current one, was made by you or an earlier session of yours; an assessment has to be an independent check by another agent. To correct the entry, update it`,
		);
	}
	// Only if the revision that was looked at is still the current one: the verdict is about it.
	const assessed: unknown[] = await sql`
		insert into entry_assessments (entry_id, revision, principal_id, verdict, confidence, evidence)
		select r.entry_id, r.revision, ${principal}::uuid, ${req.verdict}::text, ${req.confidence}::float8, ${req.evidence}::text
		from entry_revisions r
		where r.entry_id = ${req.id} and r.revision = ${current.revision} and r.current
		on conflict (entry_id, revision, principal_id) do update
			set verdict = excluded.verdict, confidence = excluded.confidence, evidence = excluded.evidence, at = now()
		returning revision`;
	if (assessed.length === 0) {
		throw new KnowError(
			`entry ${req.id} was revised just now, so your assessment of revision ${current.revision} was not recorded; get the entry, check its new revision and assess that`,
		);
	}
	return entryScore(sql, req.id);
}

/** In-memory twin of the filter clauses in {@link selectEntries}; used only to skip needless replay queries. */
export function matches(filter: Filter, entry: Entry): boolean {
	if (filter.type !== undefined && filter.type !== entry.type) return false;
	if (filter.topic !== undefined && entry.topic !== filter.topic && !entry.topic.startsWith(`${filter.topic}.`)) {
		return false;
	}
	return filter.tags === undefined || filter.tags.every(tag => entry.tags.includes(tag));
}

/** Row shape of the subscription select/returning lists below. */
interface SubscriptionRow {
	id: string;
	topic: string | null;
	tags: string[] | null;
	type_name: string | null;
	deliver: Subscription["deliver"];
	last_seq: string;
	created_at: Date;
}

function toSubscription(r: SubscriptionRow): Subscription {
	const filter: Filter = {};
	if (r.topic !== null) filter.topic = r.topic;
	if (r.tags !== null) filter.tags = r.tags;
	if (r.type_name !== null) filter.type = r.type_name;
	return {
		id: r.id,
		filter,
		deliver: r.deliver,
		created_at: r.created_at.toISOString(),
		last_seq: Number(r.last_seq),
	};
}

/**
 * New subscriptions start at the current end of the log: they see only revisions committed afterwards.
 * A subscription belongs to the session that created it, not to its principal.
 */
export async function createSubscription(sql: SQL, caller: Caller, req: Req<"sub.create">): Promise<Subscription> {
	const { topic, tags, type } = req.filter;
	if (type === NOTE_TYPE) {
		throw new KnowError(
			"subscriptions never deliver notes: they are unreviewed, and what a note turns into is recorded as a proper entry, which a subscription to its type or topic does deliver. To wait for notes themselves, as curation does, use note.watch",
		);
	}
	const [row] = await sql`
		insert into subscriptions (session_id, topic, tags, type_name, deliver, last_seq)
		values (${caller.session}, ${topic ?? null}, ${tags ? sql.array(tags, "TEXT") : null}::text[], ${type ?? null},
			${req.deliver}, (select coalesce(max(seq), 0) from entry_revisions))
		returning id, topic, tags, type_name, deliver, last_seq, created_at`;
	return toSubscription(row);
}

export async function listSubscriptions(sql: SQL, caller: Caller): Promise<Subscription[]> {
	const rows = await sql`
		select id, topic, tags, type_name, deliver, last_seq, created_at
		from subscriptions where session_id = ${caller.session} order by created_at`;
	return rows.map(toSubscription);
}

export async function deleteSubscription(sql: SQL, caller: Caller, id: string): Promise<boolean> {
	const rows = await sql`delete from subscriptions where id = ${id} and session_id = ${caller.session} returning id`;
	return rows.length > 0;
}

export async function ackSubscription(sql: SQL, caller: Caller, id: string, seq: number): Promise<void> {
	await sql`
		update subscriptions set last_seq = greatest(last_seq, ${seq})
		where id = ${id} and session_id = ${caller.session}`;
}
