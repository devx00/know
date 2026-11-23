import type {
	Agent,
	Assessment,
	Entry,
	EntryDetail,
	EntryScore,
	Filter,
	Request,
	Results,
	Subscription,
	TypeDef,
} from "@know/protocol";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { SQL } from "bun";
import { ENTRY_LOCK } from "./db.ts";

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

export async function upsertAgent(sql: SQL, agent: Agent): Promise<void> {
	await sql`
		insert into agents (id, name, cwd) values (${agent.id}, ${agent.name}, ${agent.cwd})
		on conflict (id) do update set name = excluded.name, cwd = excluded.cwd, last_seen = now()`;
}

/** Idempotent: re-defining a type with its current schema returns the existing version. */
export async function defineType(sql: SQL, agentId: string, req: Req<"type.define">): Promise<Results["type.define"]> {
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
			values (${req.name}, ${version}, ${req.description}, ${schema}::text::jsonb, ${agentId})`;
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

export async function putEntry(sql: SQL, agent: Agent, req: Req<"entry.put">): Promise<Entry> {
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
	const [row] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${ENTRY_LOCK})`;
		return tx`
			insert into entries (type_name, type_version, topic, tags, title, data, created_by)
			values (${type.name}, ${type.version}, ${req.topic}, ${sql.array(req.tags, "TEXT")}, ${req.title},
				${JSON.stringify(req.data)}::text::jsonb, ${agent.id})
			returning id, seq, created_at`;
	});
	return {
		id: row.id,
		seq: Number(row.seq),
		type: type.name,
		version: type.version,
		topic: req.topic,
		tags: req.tags,
		title: req.title,
		data: req.data,
		created_by: agent,
		created_at: row.created_at.toISOString(),
		// What the entry_scores view yields for an entry without feedback.
		upvotes: 0,
		verified: 0,
		refuted: 0,
		confidence: 0.5,
	};
}

/** Row shape of the select list in {@link selectEntries}. */
interface EntryRow {
	id: string;
	seq: string;
	type_name: string;
	type_version: number;
	topic: string;
	tags: string[];
	title: string;
	data: Record<string, unknown>;
	created_at: Date;
	agent_id: string;
	agent_name: string;
	agent_cwd: string;
	upvotes: number;
	verified: number;
	refuted: number;
	confidence: number;
}

export interface EntrySelect extends Filter {
	/** Only this entry. */
	id?: string;
	text?: string;
	where?: Record<string, unknown>;
	/** Only entries with seq greater than this. */
	afterSeq?: number;
	/** Exclude entries created by this agent id. */
	notBy?: string;
	/** Only entries whose derived confidence is at least this. */
	minConfidence?: number;
	/**
	 * log: seq ascending (subscription replay). relevance: text rank scaled by weight, then newest.
	 * newest: seq descending. top: weight descending, then newest.
	 */
	order: "log" | "relevance" | "newest" | "top";
	limit: number;
}

/** The one entry filter, shared by ad-hoc queries and subscription replay so both match identically. */
export async function selectEntries(sql: SQL, q: EntrySelect): Promise<Entry[]> {
	const id = q.id ?? null;
	const type = q.type ?? null;
	const topic = q.topic ?? null;
	const tags = q.tags ? sql.array(q.tags, "TEXT") : null;
	const where = q.where ? JSON.stringify(q.where) : null;
	const text = q.text ?? null;
	const afterSeq = q.afterSeq ?? null;
	const notBy = q.notBy ?? null;
	const minConfidence = q.minConfidence ?? null;
	const byLog = q.order === "log";
	const byRank = q.order === "relevance";
	const byWeight = q.order === "top";
	// When neither the order nor a filter depends on the score, the page is cut by seq inside the
	// subquery, so replay and newest-first score only the rows they return. Otherwise the inner
	// limit is null (none) and every match is scored before the outer sort.
	const pageBySeq = minConfidence === null && (byLog || q.order === "newest");
	const rows = await sql`
		select e.id, e.seq, e.type_name, e.type_version, e.topic, e.tags, e.title, e.data, e.created_at,
			a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd,
			s.upvotes, s.verified, s.refuted, s.confidence
		from (
			select e.id, e.seq, e.type_name, e.type_version, e.topic, e.tags, e.title, e.data, e.created_at,
				e.created_by,
				case when ${byRank}::boolean
					then ts_rank(e.search, websearch_to_tsquery('english', ${text})) end as rank
			from entries e
			where (${id}::uuid is null or e.id = ${id})
				and (${type}::text is null or e.type_name = ${type})
				and (${topic}::text is null or e.topic = ${topic} or starts_with(e.topic, ${topic} || '.'))
				and (${tags}::text[] is null or e.tags @> ${tags})
				and (${where}::text is null or e.data @> ${where}::text::jsonb)
				and (${text}::text is null or e.search @@ websearch_to_tsquery('english', ${text}))
				and (${afterSeq}::bigint is null or e.seq > ${afterSeq})
				and (${notBy}::text is null or e.created_by <> ${notBy})
			order by case when ${byLog}::boolean then e.seq end asc, e.seq desc
			limit case when ${pageBySeq}::boolean then ${q.limit}::bigint end
		) e
		join entry_scores s on s.entry_id = e.id
		join agents a on a.id = e.created_by
		where (${minConfidence}::float8 is null or s.confidence >= ${minConfidence})
		order by
			case when ${byLog}::boolean then e.seq end asc,
			case when ${byRank}::boolean then e.rank * s.weight when ${byWeight}::boolean then s.weight end
				desc nulls last,
			e.seq desc
		limit ${q.limit}`;
	return rows.map(
		(r: EntryRow): Entry => ({
			id: r.id,
			seq: Number(r.seq),
			type: r.type_name,
			version: r.type_version,
			topic: r.topic,
			tags: r.tags,
			title: r.title,
			data: r.data,
			created_by: { id: r.agent_id, name: r.agent_name, cwd: r.agent_cwd },
			created_at: r.created_at.toISOString(),
			upvotes: r.upvotes,
			verified: r.verified,
			refuted: r.refuted,
			confidence: r.confidence,
		}),
	);
}

/** Row shape of the assessment select list in {@link getEntry}. */
interface AssessmentRow {
	agent_id: string;
	agent_name: string;
	agent_cwd: string;
	verdict: Assessment["verdict"];
	confidence: number;
	evidence: string;
	at: Date;
}

export async function getEntry(sql: SQL, id: string): Promise<EntryDetail> {
	const [entry] = await selectEntries(sql, { id, order: "newest", limit: 1 });
	if (!entry) throw new KnowError(`unknown entry ${id}; query the knowledge base for the id`);
	const rows = await sql`
		select a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd,
			s.verdict, s.confidence, s.evidence, s.at
		from entry_assessments s join agents a on a.id = s.agent_id
		where s.entry_id = ${id}
		order by s.at desc`;
	return {
		...entry,
		assessments: rows.map(
			(r: AssessmentRow): Assessment => ({
				by: { id: r.agent_id, name: r.agent_name, cwd: r.agent_cwd },
				verdict: r.verdict,
				confidence: r.confidence,
				evidence: r.evidence,
				at: r.at.toISOString(),
			}),
		),
	};
}

/** Row shape of the lookup in {@link entryAuthor}. */
interface AuthorRow {
	created_by: string;
}

/** The id of the agent that created the entry; throws for an unknown entry. */
async function entryAuthor(sql: SQL, id: string): Promise<string> {
	const rows: AuthorRow[] = await sql`select created_by from entries where id = ${id}`;
	const row = rows[0];
	if (!row) throw new KnowError(`unknown entry ${id}; query the knowledge base for the id`);
	return row.created_by;
}

/** Entries are never deleted, so the view has exactly one row for an id that {@link entryAuthor} accepted. */
async function entryScore(sql: SQL, id: string): Promise<EntryScore> {
	const rows: EntryScore[] = await sql`
		select upvotes, verified, refuted, confidence from entry_scores where entry_id = ${id}`;
	const score = rows[0];
	if (!score) throw new Error(`entry ${id} has no score row`);
	return score;
}

/** Idempotent in both directions: a repeated upvote or retraction changes nothing. */
export async function upvoteEntry(sql: SQL, agentId: string, req: Req<"entry.upvote">): Promise<EntryScore> {
	const author = await entryAuthor(sql, req.id);
	if (req.retract) {
		await sql`delete from entry_upvotes where entry_id = ${req.id} and agent_id = ${agentId}`;
	} else {
		if (author === agentId) {
			throw new KnowError(
				"you recorded this entry; an upvote has to come from another agent that found it useful",
			);
		}
		await sql`
			insert into entry_upvotes (entry_id, agent_id) values (${req.id}, ${agentId})
			on conflict (entry_id, agent_id) do nothing`;
	}
	return entryScore(sql, req.id);
}

/** One assessment per agent per entry: a later one replaces the earlier, so it is never counted twice. */
export async function assessEntry(sql: SQL, agentId: string, req: Req<"entry.assess">): Promise<EntryScore> {
	const author = await entryAuthor(sql, req.id);
	if (author === agentId) {
		throw new KnowError(
			"you recorded this entry; an assessment has to be an independent check by another agent. To correct it, record a new entry",
		);
	}
	await sql`
		insert into entry_assessments (entry_id, agent_id, verdict, confidence, evidence)
		values (${req.id}, ${agentId}, ${req.verdict}, ${req.confidence}, ${req.evidence})
		on conflict (entry_id, agent_id) do update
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

/** New subscriptions start at the current end of the log: they see only entries committed afterwards. */
export async function createSubscription(sql: SQL, agentId: string, req: Req<"sub.create">): Promise<Subscription> {
	const { topic, tags, type } = req.filter;
	const [row] = await sql`
		insert into subscriptions (agent_id, topic, tags, type_name, deliver, last_seq)
		values (${agentId}, ${topic ?? null}, ${tags ? sql.array(tags, "TEXT") : null}::text[], ${type ?? null},
			${req.deliver}, (select coalesce(max(seq), 0) from entries))
		returning id, topic, tags, type_name, deliver, last_seq, created_at`;
	return toSubscription(row);
}

export async function listSubscriptions(sql: SQL, agentId: string): Promise<Subscription[]> {
	const rows = await sql`
		select id, topic, tags, type_name, deliver, last_seq, created_at
		from subscriptions where agent_id = ${agentId} order by created_at`;
	return rows.map(toSubscription);
}

export async function deleteSubscription(sql: SQL, agentId: string, id: string): Promise<boolean> {
	const rows = await sql`delete from subscriptions where id = ${id} and agent_id = ${agentId} returning id`;
	return rows.length > 0;
}

export async function ackSubscription(sql: SQL, agentId: string, id: string, seq: number): Promise<void> {
	await sql`
		update subscriptions set last_seq = greatest(last_seq, ${seq})
		where id = ${id} and agent_id = ${agentId}`;
}
