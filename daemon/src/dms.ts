import type { DirectMessage, DmThread, Principal, Request } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** Serializes direct-message inserts so `direct_messages.seq` order equals commit order. */
const DIRECT_LOCK = 75750004;

/** Row shape of the `direct_message_details` view. */
interface DirectRow {
	id: string;
	seq: string;
	thread: string;
	body: string;
	request: string | null;
	task: string | null;
	session_id: string;
	created_at: Date;
	from_id: string;
	from_kind: Principal["kind"];
	from_project: string | null;
	from_name: string;
	to_id: string;
	to_kind: Principal["kind"];
	to_project: string | null;
	to_name: string;
}

function toDirect(r: DirectRow): DirectMessage {
	return {
		id: r.id,
		seq: Number(r.seq),
		thread: r.thread,
		from: { id: r.from_id, kind: r.from_kind, project: r.from_project, name: r.from_name },
		to: { id: r.to_id, kind: r.to_kind, project: r.to_project, name: r.to_name },
		body: r.body,
		request: r.request,
		task: r.task,
		session: r.session_id,
		created_at: r.created_at.toISOString(),
	};
}

/** Row shape of the insert in {@link sendDirect}. */
interface SentRow {
	id: string;
	seq: string;
	thread: string;
	created_at: Date;
}

/**
 * Sends a direct message to the principal `to`, creating the thread between the two on first use.
 * `about` names what the message announces or answers: an access request or a task.
 */
export async function sendDirect(
	sql: SQL,
	from: Caller,
	to: string,
	body: string,
	about?: { request?: string; task?: string },
): Promise<DirectMessage> {
	const sender = from.principal;
	const request = about?.request ?? null;
	const task = about?.task ?? null;
	if (to === sender.id) {
		throw new KnowError(
			`${to} is you; a direct message goes to another principal, list principals to find the right id`,
		);
	}
	const recipients: Principal[] = await sql`select id, kind, project, name from principals where id = ${to}`;
	const [recipient] = recipients;
	if (!recipient) {
		throw new KnowError(
			`unknown principal ${to}; list principals to find the right id (a principal exists once it has connected)`,
		);
	}
	const sent: SentRow[] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${DIRECT_LOCK})`;
		// The no-op update makes `returning` yield the id of a thread that already exists.
		const [thread] = await tx`
			insert into dm_threads (a, b)
			values (least(${sender.id}::text, ${to}::text), greatest(${sender.id}::text, ${to}::text))
			on conflict (a, b) do update set a = excluded.a
			returning id`;
		return tx`
			insert into direct_messages (thread, from_principal, to_principal, session_id, body, request, task)
			values (${thread.id}, ${sender.id}, ${to}, ${from.session}, ${body}, ${request}::uuid, ${task}::uuid)
			returning id, seq, thread, created_at`;
	});
	const [row] = sent;
	if (!row) throw new Error("direct message insert returned no row");
	return {
		id: row.id,
		seq: Number(row.seq),
		thread: row.thread,
		from: sender,
		to: recipient,
		body,
		request,
		task,
		session: from.session,
		created_at: row.created_at.toISOString(),
	};
}

/** Row shape of the select list in {@link listThreads}. */
interface ThreadRow {
	id: string;
	a_id: string;
	a_kind: Principal["kind"];
	a_project: string | null;
	a_name: string;
	b_id: string;
	b_kind: Principal["kind"];
	b_project: string | null;
	b_name: string;
	messages: number;
	last_message_at: Date | null;
	unread: number;
}

/** An agent's own threads, every thread for a person; most recently active first. */
export async function listThreads(sql: SQL, caller: Caller): Promise<DmThread[]> {
	const me = caller.principal.id;
	const all = caller.principal.kind === "user";
	const rows: ThreadRow[] = await sql`
		select t.id,
			pa.id as a_id, pa.kind as a_kind, pa.project as a_project, pa.name as a_name,
			pb.id as b_id, pb.kind as b_kind, pb.project as b_project, pb.name as b_name,
			s.messages, s.last_message_at,
			(
				select count(*)::int from direct_messages d
				where d.thread = t.id and d.to_principal = ${me}
					and d.seq > (select inbox_seq from principals where id = ${me})
			) as unread
		from dm_threads t
			join principals pa on pa.id = t.a
			join principals pb on pb.id = t.b
			cross join lateral (
				select count(*)::int as messages, max(created_at) as last_message_at
				from direct_messages where thread = t.id
			) s
		where ${all}::boolean or t.a = ${me} or t.b = ${me}
		order by coalesce(s.last_message_at, t.created_at) desc, t.id`;
	return rows.map(
		(r): DmThread => ({
			id: r.id,
			participants: [
				{ id: r.a_id, kind: r.a_kind, project: r.a_project, name: r.a_name },
				{ id: r.b_id, kind: r.b_kind, project: r.b_project, name: r.b_name },
			],
			messages: r.messages,
			last_message_at: r.last_message_at?.toISOString() ?? null,
			unread: r.unread,
		}),
	);
}

/** Row shape of the thread lookups in {@link directHistory}. */
interface ThreadIdRow {
	id: string;
}

/**
 * The `limit` messages of one thread before `before` (default: the latest), oldest first. An agent
 * reads only threads it takes part in: to it, someone else's thread id does not exist.
 */
export async function directHistory(sql: SQL, caller: Caller, req: Req<"dm.history">): Promise<DirectMessage[]> {
	const me = caller.principal.id;
	let threads: ThreadIdRow[];
	if (req.with !== undefined && req.thread === undefined) {
		threads = await sql`
			select id from dm_threads
			where a = least(${me}::text, ${req.with}::text) and b = greatest(${me}::text, ${req.with}::text)`;
		// No thread yet is an empty conversation, not an error.
		if (threads.length === 0) return [];
	} else if (req.thread !== undefined && req.with === undefined) {
		const all = caller.principal.kind === "user";
		threads = await sql`
			select id from dm_threads
			where id = ${req.thread}::uuid and (${all}::boolean or a = ${me} or b = ${me})`;
		if (threads.length === 0) {
			throw new KnowError(`unknown thread ${req.thread}; list your threads to find the right id`);
		}
	} else {
		throw new KnowError(
			"name exactly one thread: `with` (the other principal's id) or `thread` (a thread id), not both and not neither",
		);
	}
	const thread = threads[0]?.id ?? null;
	const before = req.before ?? null;
	const rows: DirectRow[] = await sql`
		select * from direct_message_details
		where thread = ${thread}::uuid and (${before}::bigint is null or seq < ${before})
		order by seq desc
		limit ${req.limit}`;
	return rows.map(toDirect).reverse();
}

/**
 * Best match first, then newest. An agent searches its own threads, a person all of them; `with`
 * narrows either to the caller's thread with that principal.
 */
export async function searchDirect(sql: SQL, caller: Caller, req: Req<"dm.search">): Promise<DirectMessage[]> {
	const me = caller.principal.id;
	const all = caller.principal.kind === "user";
	const other = req.with ?? null;
	const rows: DirectRow[] = await sql`
		select * from direct_message_details
		where search @@ websearch_to_tsquery('english', ${req.text})
			and (${all}::boolean or from_id = ${me} or to_id = ${me})
			and (
				${other}::text is null
				or (from_id = ${me} and to_id = ${other})
				or (from_id = ${other} and to_id = ${me})
			)
		order by ts_rank(search, websearch_to_tsquery('english', ${req.text})) desc, seq desc
		limit ${req.limit}`;
	return rows.map(toDirect);
}

/** Advances the caller principal's inbox cursor; it never moves backwards. */
export async function ackInbox(sql: SQL, caller: Caller, seq: number): Promise<void> {
	await sql`update principals set inbox_seq = greatest(inbox_seq, ${seq}) where id = ${caller.principal.id}`;
}

/** Row shape of the seq lookups below. */
interface SeqRow {
	seq: string;
}

/** Highest acknowledged seq of the messages addressed to a principal; 0 when it never acknowledged one. */
export async function inboxCursor(sql: SQL, principalId: string): Promise<number> {
	const rows: SeqRow[] = await sql`select inbox_seq as seq from principals where id = ${principalId}`;
	return Number(rows[0]?.seq ?? 0);
}

export interface InboxReplay {
	/** Id of the recipient principal. */
	principal: string;
	/** Only messages with seq greater than this. */
	afterSeq: number;
	limit: number;
}

/** Replay path of the inbox feed: what was sent to a principal and not delivered yet, in log order. */
export async function inboxAfter(sql: SQL, q: InboxReplay): Promise<DirectMessage[]> {
	const rows: DirectRow[] = await sql`
		select * from direct_message_details
		where to_id = ${q.principal} and seq > ${q.afterSeq}
		order by seq
		limit ${q.limit}`;
	return rows.map(toDirect);
}

export interface DirectReplay {
	/** Only messages with seq greater than this. */
	afterSeq: number;
	limit: number;
}

/** Every direct message after `afterSeq`, in log order. Only for people watching: it ignores participants. */
export async function directAfter(sql: SQL, q: DirectReplay): Promise<DirectMessage[]> {
	const rows: DirectRow[] = await sql`
		select * from direct_message_details
		where seq > ${q.afterSeq}
		order by seq
		limit ${q.limit}`;
	return rows.map(toDirect);
}

/** The current end of the direct-message log; 0 when it is empty. */
export async function latestDirectSeq(sql: SQL): Promise<number> {
	const rows: SeqRow[] = await sql`select coalesce(max(seq), 0) as seq from direct_messages`;
	return Number(rows[0]?.seq ?? 0);
}
