import type { Agent, Entry, Filter, Request, Results, Subscription, TypeDef } from "@know/protocol";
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
}

export interface EntrySelect extends Filter {
	text?: string;
	where?: Record<string, unknown>;
	/** Only entries with seq greater than this. */
	afterSeq?: number;
	/** Exclude entries created by this agent id. */
	notBy?: string;
	/** true: seq ascending (log replay). false: best text match first, then newest. */
	oldestFirst: boolean;
	limit: number;
}

/** The one entry filter, shared by ad-hoc queries and subscription replay so both match identically. */
export async function selectEntries(sql: SQL, q: EntrySelect): Promise<Entry[]> {
	const type = q.type ?? null;
	const topic = q.topic ?? null;
	const tags = q.tags ? sql.array(q.tags, "TEXT") : null;
	const where = q.where ? JSON.stringify(q.where) : null;
	const text = q.text ?? null;
	const afterSeq = q.afterSeq ?? null;
	const notBy = q.notBy ?? null;
	const rows = await sql`
		select e.id, e.seq, e.type_name, e.type_version, e.topic, e.tags, e.title, e.data, e.created_at,
			a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd
		from entries e join agents a on a.id = e.created_by
		where (${type}::text is null or e.type_name = ${type})
			and (${topic}::text is null or e.topic = ${topic} or starts_with(e.topic, ${topic} || '.'))
			and (${tags}::text[] is null or e.tags @> ${tags})
			and (${where}::text is null or e.data @> ${where}::text::jsonb)
			and (${text}::text is null or e.search @@ websearch_to_tsquery('english', ${text}))
			and (${afterSeq}::bigint is null or e.seq > ${afterSeq})
			and (${notBy}::text is null or e.created_by <> ${notBy})
		order by
			case when ${q.oldestFirst} then e.seq end asc,
			case when ${text}::text is not null
				then ts_rank(e.search, websearch_to_tsquery('english', ${text})) end desc nulls last,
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
		}),
	);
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
