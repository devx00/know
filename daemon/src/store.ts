import {
	type Assessment,
	type Entry,
	type EntryDetail,
	type EntryHead,
	type EntryResult,
	type EntryScore,
	type EntryStub,
	type Filter,
	type Principal,
	principalId,
	type Request,
	type Results,
	type Subscription,
	type TypeDef,
} from "@know/protocol";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { ENTRY_LOCK } from "./db.ts";
import { EmbeddingUnavailable, embedQuery, nudgeEmbedding } from "./embed.ts";
import { normalizeScope } from "./scopes.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** An error whose message is safe and useful to return to the client. */
export class KnowError extends Error {}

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

/**
 * The `principals` columns as every read path selects them:
 * `p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name`.
 */
export interface PrincipalColumns {
	principal_id: string;
	principal_kind: Principal["kind"];
	principal_project: string | null;
	principal_name: string;
}

export function toPrincipal(r: PrincipalColumns): Principal {
	return { id: r.principal_id, kind: r.principal_kind, project: r.principal_project, name: r.principal_name };
}

/**
 * Records who is behind a connection. The principal is created on first sight; the session is
 * created or, when it was seen before, re-pointed at the principal it now declares.
 */
export async function identify(sql: SQL, req: Req<"hello">): Promise<Caller> {
	const { identity } = req;
	const principal: Principal = {
		id: principalId(identity),
		kind: identity.kind,
		project: identity.kind === "agent" ? identity.project : null,
		name: identity.name,
	};
	await sql.begin(async tx => {
		await tx`
			insert into principals (id, kind, project, name)
			values (${principal.id}, ${principal.kind}, ${principal.project}, ${principal.name})
			on conflict (id) do update set last_seen = now()`;
		await tx`
			insert into sessions (id, principal_id, cwd) values (${req.session}, ${principal.id}, ${req.cwd ?? null})
			on conflict (id) do update
				set principal_id = excluded.principal_id, cwd = excluded.cwd, last_seen = now()`;
	});
	return { session: req.session, principal };
}

/** Idempotent: re-defining a type with its current schema returns the existing version. */
export async function defineType(sql: SQL, caller: Caller, req: Req<"type.define">): Promise<Results["type.define"]> {
	if (req.schema.type !== "object") throw new KnowError('schema root must declare type: "object"');
	try {
		compile(req.schema);
	} catch (err) {
		throw new KnowError(`invalid JSON Schema (draft 2020-12): ${(err as Error).message}`);
	}
	const schema = JSON.stringify(req.schema);
	return sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(hashtextextended(${req.name}, 0))`;
		const [latest] = await tx`
			select version, schema = ${schema}::text::jsonb as same
			from types where name = ${req.name} order by version desc limit 1`;
		if (latest?.same) return { name: req.name, version: latest.version, created: false };
		const version: number = (latest?.version ?? 0) + 1;
		await tx`
			insert into types (name, version, description, schema, created_by)
			values (${req.name}, ${version}, ${req.description}, ${schema}::text::jsonb, ${caller.principal.id})`;
		return { name: req.name, version, created: true };
	});
}

/** Latest version of every type. */
export async function listTypes(sql: SQL): Promise<Results["type.list"]> {
	return sql`
		select distinct on (name) name, version, description
		from types order by name, version desc`;
}

export async function getType(sql: SQL, name: string, version?: number): Promise<TypeDef> {
	const [row] = await sql`
		select name, version, description, schema, created_at
		from types
		where name = ${name} and (${version ?? null}::int is null or version = ${version ?? null})
		order by version desc limit 1`;
	if (!row) {
		throw new KnowError(`unknown type ${name}${version ? `@${version}` : ""}; list types or define it first`);
	}
	return { ...row, created_at: row.created_at.toISOString() };
}

export async function putEntry(sql: SQL, caller: Caller, req: Req<"entry.put">): Promise<Entry> {
	const type = await getType(sql, req.type, req.version);
	const key = `${type.name}@${type.version}`;
	let validate = validators.get(key);
	if (!validate) {
		validate = compile(type.schema);
		validators.set(key, validate);
	}
	if (!validate(req.data)) {
		const problems = (validate.errors ?? []).map(e => `${e.instancePath || "/"} ${e.message}`).join("; ");
		throw new KnowError(`data does not match ${key}: ${problems}`);
	}
	const scope = await normalizeScope(sql, req.scope);
	const summary = req.summary ?? null;
	const [row] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		return tx`
			insert into entries (type_name, type_version, topic, tags, title, data, scope, summary, created_by, session_id)
			values (${type.name}, ${type.version}, ${req.topic}, ${sql.array(req.tags, "TEXT")}, ${req.title},
				${JSON.stringify(req.data)}::text::jsonb, ${sql.array(scope, "TEXT")}, ${summary},
				${caller.principal.id}, ${caller.session})
			returning id, seq, created_at`;
	});
	nudgeEmbedding();
	return {
		id: row.id,
		seq: Number(row.seq),
		type: type.name,
		version: type.version,
		topic: req.topic,
		tags: req.tags,
		scope,
		summary,
		// The creator is in every scope of its own entry.
		restricted: false,
		title: req.title,
		data: req.data,
		created_by: caller.principal,
		session: caller.session,
		created_at: row.created_at.toISOString(),
		// What the entry_scores view yields for an entry without feedback.
		upvotes: 0,
		verified: 0,
		refuted: 0,
		confidence: 0.5,
	};
}

/**
 * The columns behind an {@link EntryHead}, as every read path selects them: the entry's own, its
 * `entry_scores` row and its creator's {@link PrincipalColumns}.
 */
export interface EntryHeadRow extends PrincipalColumns {
	id: string;
	seq: string;
	type_name: string;
	type_version: number;
	topic: string;
	tags: string[];
	created_at: Date;
	session_id: string;
	scope: string[];
	summary: string | null;
	upvotes: number;
	verified: number;
	refuted: number;
	confidence: number;
}

export function toEntryHead(r: EntryHeadRow): EntryHead {
	return {
		id: r.id,
		seq: Number(r.seq),
		type: r.type_name,
		version: r.type_version,
		topic: r.topic,
		tags: r.tags,
		created_by: toPrincipal(r),
		session: r.session_id,
		created_at: r.created_at.toISOString(),
		scope: r.scope,
		summary: r.summary,
		upvotes: r.upvotes,
		verified: r.verified,
		refuted: r.refuted,
		confidence: r.confidence,
	};
}

/**
 * Row shape of the select list in {@link selectEntries}: title and data are null unless `readable`,
 * similarity is null unless the query is semantic and the entry has an embedding.
 */
type EntryRow = EntryHeadRow & { similarity: number | null } & (
		| { readable: true; title: string; data: Record<string, unknown> }
		| { readable: false; title: null; data: null }
	);

function toEntryResult(r: EntryRow): EntryResult {
	const head = r.similarity === null ? toEntryHead(r) : { ...toEntryHead(r), similarity: r.similarity };
	return r.readable ? { ...head, restricted: false, title: r.title, data: r.data } : { ...head, restricted: true };
}

export interface EntrySelect extends Filter {
	/** Only this entry. */
	id?: string;
	text?: string;
	where?: Record<string, unknown>;
	/**
	 * Rank by meaning: with `order: "relevance"` only entries that have an embedding take part,
	 * closest first. In every other order it filters nothing and only adds `similarity`.
	 */
	semantic?: string;
	/** Only entries with seq greater than this. */
	afterSeq?: number;
	/** Exclude entries recorded by this session id. */
	notSession?: string;
	/** Only entries whose derived confidence is at least this. */
	minConfidence?: number;
	/** Whose view this is: entries outside this principal's scope come back as stubs. */
	reader: Principal;
	/**
	 * log: seq ascending (subscription replay). relevance: cosine similarity to `semantic` nudged
	 * by weight, or without `semantic` the rank of the `text` match scaled by weight; then newest.
	 * newest: seq descending. top: weight descending, then newest.
	 */
	order: "log" | "relevance" | "newest" | "top";
	limit: number;
}

/**
 * The one entry filter, shared by ad-hoc queries and subscription replay so both match identically.
 * Scope does not filter: every condition applies to all entries, so a reader can discover what it
 * may not read. Scope decides only what is returned for each match, and it is decided in the
 * database, after the page is cut: title and data of an unreadable entry are never selected.
 */
export async function selectEntries(sql: SQL, q: EntrySelect): Promise<EntryResult[]> {
	const id = q.id ?? null;
	const type = q.type ?? null;
	const topic = q.topic ?? null;
	const tags = q.tags ? sql.array(q.tags, "TEXT") : null;
	const where = q.where ? JSON.stringify(q.where) : null;
	const text = q.text ?? null;
	const afterSeq = q.afterSeq ?? null;
	const notSession = q.notSession ?? null;
	const minConfidence = q.minConfidence ?? null;
	const byLog = q.order === "log";
	const byRank = q.order === "relevance";
	const byWeight = q.order === "top";
	// A pgvector literal. The order below is exact: it scores every match, as text relevance does,
	// so the HNSW index is not what serves it.
	const vector = q.semantic === undefined ? null : await queryVector(q.semantic);
	const semantic = vector !== null;
	// When neither the order nor a filter depends on the score, the page is cut by seq inside the
	// subquery, so replay and newest-first score only the rows they return. Otherwise the inner
	// limit is null (none) and every match is scored before the outer sort.
	const pageBySeq = minConfidence === null && (byLog || q.order === "newest");
	const rows: EntryRow[] = await sql`
		select m.id, m.seq, m.type_name, m.type_version, m.topic, m.tags, m.created_at, m.session_id,
			m.scope, m.summary,
			m.principal_id, m.principal_kind, m.principal_project, m.principal_name,
			m.upvotes, m.verified, m.refuted, m.confidence,
			m.readable,
			case when m.readable then m.title end as title,
			case when m.readable then m.data end as data,
			case when ${vector}::text is not null then 1 - (m.embedding <=> ${vector}::text::vector) end as similarity
		from (
			select e.*,
				p.id as principal_id, p.kind as principal_kind, p.project as principal_project,
				p.name as principal_name,
				s.upvotes, s.verified, s.refuted, s.confidence,
				-- Similarities of unrelated texts differ by little (often under 0.1), so multiplying by
				-- weight, as for text rank, would let one upvote outrank a far better match. Weight
				-- only separates near ties here.
				case
					when ${byRank}::boolean and ${semantic}::boolean then e.rank + 0.05 * ln(s.weight)
					when ${byRank}::boolean then e.rank * s.weight
					when ${byWeight}::boolean then s.weight
				end as score,
				know_can_read(e.scope, e.created_by, ${q.reader.id}) as readable
			from (
				select e.id, e.seq, e.type_name, e.type_version, e.topic, e.tags, e.title, e.data, e.created_at,
					e.created_by, e.session_id, e.scope, e.summary, e.embedding,
					case when ${byRank}::boolean then
						case when ${vector}::text is null then ts_rank(e.search, websearch_to_tsquery('english', ${text}))
							else 1 - (e.embedding <=> ${vector}::text::vector) end
					end as rank
				from entries e
				where (${id}::uuid is null or e.id = ${id})
					and (${type}::text is null or e.type_name = ${type})
					and (${topic}::text is null or e.topic = ${topic} or starts_with(e.topic, ${topic} || '.'))
					and (${tags}::text[] is null or e.tags @> ${tags})
					and (${where}::text is null or e.data @> ${where}::text::jsonb)
					and (${text}::text is null or e.search @@ websearch_to_tsquery('english', ${text}))
					and (${afterSeq}::bigint is null or e.seq > ${afterSeq})
					and (${notSession}::text is null or e.session_id <> ${notSession})
					and (not ${byRank}::boolean or ${vector}::text is null or e.embedding is not null)
				order by case when ${byLog}::boolean then e.seq end asc, e.seq desc
				limit case when ${pageBySeq}::boolean then ${q.limit}::bigint end
			) e
			join entry_scores s on s.entry_id = e.id
			join principals p on p.id = e.created_by
			where (${minConfidence}::float8 is null or s.confidence >= ${minConfidence})
			order by case when ${byLog}::boolean then e.seq end asc, score desc nulls last, e.seq desc
			limit ${q.limit}
		) m
		order by case when ${byLog}::boolean then m.seq end asc, m.score desc nulls last, m.seq desc`;
	return rows.map(toEntryResult);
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

/** Row shape of the lookup in {@link latestEntrySeq}. */
interface SeqRow {
	seq: string;
}

/** The current end of the entry log; 0 when it is empty. */
export async function latestEntrySeq(sql: SQL): Promise<number> {
	const rows: SeqRow[] = await sql`select coalesce(max(seq), 0) as seq from entries`;
	return Number(rows[0]?.seq ?? 0);
}

/** Row shape of the assessment select list in {@link getEntry}. */
interface AssessmentRow extends PrincipalColumns {
	verdict: Assessment["verdict"];
	confidence: number;
	evidence: string;
	at: Date;
}

/** The entry with its assessments, or its stub when the caller is outside its scope. */
export async function getEntry(sql: SQL, caller: Caller, id: string): Promise<EntryDetail | EntryStub> {
	const [entry] = await selectEntries(sql, { id, reader: caller.principal, order: "newest", limit: 1 });
	if (!entry) throw unknownEntry(id);
	if (entry.restricted) return entry;
	const rows = await sql`
		select p.id as principal_id, p.kind as principal_kind, p.project as principal_project,
			p.name as principal_name, a.verdict, a.confidence, a.evidence, a.at
		from entry_assessments a join principals p on p.id = a.principal_id
		where a.entry_id = ${id}
		order by a.at desc`;
	return {
		...entry,
		assessments: rows.map(
			(r: AssessmentRow): Assessment => ({
				by: toPrincipal(r),
				verdict: r.verdict,
				confidence: r.confidence,
				evidence: r.evidence,
				at: r.at.toISOString(),
			}),
		),
	};
}

export function unknownEntry(id: string): KnowError {
	return new KnowError(`unknown entry ${id}; query the knowledge base for the id`);
}

/** Row shape of the lookup in {@link entryAccess}. */
interface AccessRow {
	created_by: string;
	readable: boolean;
}

/** Who recorded the entry and whether `reader` is in its scope; throws for an unknown entry. */
export async function entryAccess(sql: SQL, id: string, reader: Principal): Promise<AccessRow> {
	const rows: AccessRow[] = await sql`
		select created_by, know_can_read(scope, created_by, ${reader.id}) as readable
		from entries where id = ${id}`;
	const row = rows[0];
	if (!row) throw unknownEntry(id);
	return row;
}

function outsideScope(id: string, action: string): KnowError {
	return new KnowError(
		`entry ${id} is outside your scope, and ${action} needs its content; request access to it and wait for the answer`,
	);
}

/** Replaces who may read the entry. Only the principal that recorded it or a person may. */
export async function setEntryScope(sql: SQL, caller: Caller, req: Req<"entry.scope">): Promise<Entry> {
	const { created_by: author } = await entryAccess(sql, req.id, caller.principal);
	if (caller.principal.kind !== "user" && author !== caller.principal.id) {
		throw new KnowError(
			`entry ${req.id} was recorded by ${author}; only ${author} or a person can change its scope, so send ${author} a direct message to ask`,
		);
	}
	const scope = await normalizeScope(sql, req.scope);
	await sql`update entries set scope = ${sql.array(scope, "TEXT")} where id = ${req.id}`;
	const [entry] = await selectEntries(sql, { id: req.id, reader: caller.principal, order: "newest", limit: 1 });
	if (!entry || entry.restricted) throw new Error(`entry ${req.id} is not readable by ${caller.principal.id}`);
	return entry;
}

/** Entries are never deleted, so the view has exactly one row for an id that {@link entryAccess} accepted. */
async function entryScore(sql: SQL, id: string): Promise<EntryScore> {
	const rows: EntryScore[] = await sql`
		select upvotes, verified, refuted, confidence from entry_scores where entry_id = ${id}`;
	const score = rows[0];
	if (!score) throw new Error(`entry ${id} has no score row`);
	return score;
}

/**
 * One upvote per principal per entry, whichever of its sessions casts it. Idempotent in both
 * directions: a repeated upvote or retraction changes nothing.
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

/** One assessment per principal per entry: a later one replaces the earlier, so it is never counted twice. */
export async function assessEntry(sql: SQL, caller: Caller, req: Req<"entry.assess">): Promise<EntryScore> {
	const principal = caller.principal.id;
	const { created_by: author, readable } = await entryAccess(sql, req.id, caller.principal);
	if (!readable) throw outsideScope(req.id, "an assessment");
	if (author === principal) {
		throw new KnowError(
			"this entry was recorded by you or an earlier session of yours; an assessment has to be an independent check by another agent. To correct it, record a new entry",
		);
	}
	await sql`
		insert into entry_assessments (entry_id, principal_id, verdict, confidence, evidence)
		values (${req.id}, ${principal}, ${req.verdict}, ${req.confidence}, ${req.evidence})
		on conflict (entry_id, principal_id) do update
			set verdict = excluded.verdict, confidence = excluded.confidence, evidence = excluded.evidence, at = now()`;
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
 * New subscriptions start at the current end of the log: they see only entries committed afterwards.
 * A subscription belongs to the session that created it, not to its principal.
 */
export async function createSubscription(sql: SQL, caller: Caller, req: Req<"sub.create">): Promise<Subscription> {
	const { topic, tags, type } = req.filter;
	const [row] = await sql`
		insert into subscriptions (session_id, topic, tags, type_name, deliver, last_seq)
		values (${caller.session}, ${topic ?? null}, ${tags ? sql.array(tags, "TEXT") : null}::text[], ${type ?? null},
			${req.deliver}, (select coalesce(max(seq), 0) from entries))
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
