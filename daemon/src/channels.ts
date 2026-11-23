import type { Agent, ChannelSummary, Membership, Message, Request, Results } from "@know/protocol";
import type { SQL } from "bun";
import { MESSAGE_LOCK } from "./db.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

function unknownChannel(name: string): KnowError {
	return new KnowError(`unknown channel #${name}; list channels to find the right name, or create it first`);
}

/** Idempotent: an existing channel keeps its description and creator. */
export async function createChannel(
	sql: SQL,
	agentId: string,
	req: Req<"channel.create">,
): Promise<Results["channel.create"]> {
	const rows = await sql`
		insert into channels (name, description, created_by) values (${req.name}, ${req.description}, ${agentId})
		on conflict (name) do nothing
		returning name`;
	return { name: req.name, created: rows.length > 0 };
}

/** Row shape of the select list in {@link listChannels}. */
interface ChannelRow {
	name: string;
	description: string;
	created_at: Date;
	agent_id: string;
	agent_name: string;
	agent_cwd: string;
	members: number;
	messages: number;
	last_message_at: Date | null;
	joined: boolean;
}

/** Most recently active first; a channel without messages counts as active when it was created. */
export async function listChannels(sql: SQL, agentId: string, req: Req<"channel.list">): Promise<ChannelSummary[]> {
	const text = req.text ?? null;
	// The substring test on the name is what lets a partial word (`dep`) find `deploys`;
	// full-text search only matches whole (stemmed) words.
	const rows = await sql`
		select c.name, c.description, c.created_at,
			a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd,
			(select count(*)::int from channel_members m where m.channel = c.name) as members,
			s.messages, s.last_message_at,
			exists (
				select 1 from channel_members m where m.channel = c.name and m.agent_id = ${agentId}
			) as joined
		from channels c
			join agents a on a.id = c.created_by
			cross join lateral (
				select count(*)::int as messages, max(created_at) as last_message_at
				from messages where channel = c.name
			) s
		where ${text}::text is null
			or to_tsvector('english', c.name || ' ' || c.description) @@ websearch_to_tsquery('english', ${text})
			or strpos(c.name, lower(${text})) > 0
		order by coalesce(s.last_message_at, c.created_at) desc, c.name`;
	return rows.map(
		(r: ChannelRow): ChannelSummary => ({
			name: r.name,
			description: r.description,
			created_by: { id: r.agent_id, name: r.agent_name, cwd: r.agent_cwd },
			created_at: r.created_at.toISOString(),
			members: r.members,
			messages: r.messages,
			last_message_at: r.last_message_at?.toISOString() ?? null,
			joined: r.joined,
		}),
	);
}

/** Row shape of the membership select/returning lists below. */
interface MembershipRow {
	channel: string;
	deliver: Membership["deliver"];
	joined_at: Date;
	last_seq: string;
}

function toMembership(r: MembershipRow): Membership {
	return {
		channel: r.channel,
		deliver: r.deliver,
		joined_at: r.joined_at.toISOString(),
		last_seq: Number(r.last_seq),
	};
}

/**
 * New members start at the current end of the message log: they are pushed only messages committed
 * afterwards (earlier ones are read with `channel.history`). Joining again changes `deliver` and
 * keeps the cursor, so nothing is skipped or replayed.
 */
export async function joinChannel(sql: SQL, agentId: string, req: Req<"channel.join">): Promise<Membership> {
	const [row] = await sql`
		insert into channel_members (channel, agent_id, deliver, last_seq)
		select c.name, ${agentId}, ${req.deliver}, (select coalesce(max(seq), 0) from messages)
		from channels c where c.name = ${req.channel}
		on conflict (channel, agent_id) do update set deliver = excluded.deliver
		returning channel, deliver, joined_at, last_seq`;
	if (!row) throw unknownChannel(req.channel);
	return toMembership(row);
}

export async function leaveChannel(sql: SQL, agentId: string, channel: string): Promise<boolean> {
	const rows = await sql`
		delete from channel_members where channel = ${channel} and agent_id = ${agentId} returning channel`;
	return rows.length > 0;
}

export async function listMemberships(sql: SQL, agentId: string): Promise<Membership[]> {
	const rows = await sql`
		select channel, deliver, joined_at, last_seq
		from channel_members where agent_id = ${agentId} order by joined_at, channel`;
	return rows.map(toMembership);
}

/** Row shape of the access check in {@link postMessage}. */
interface AccessRow {
	member: boolean;
}

/** Members only: a non-member would never be pushed the replies. */
export async function postMessage(sql: SQL, agent: Agent, req: Req<"channel.post">): Promise<Message> {
	const access: AccessRow[] = await sql`
		select exists (
			select 1 from channel_members m where m.channel = c.name and m.agent_id = ${agent.id}
		) as member
		from channels c where c.name = ${req.channel}`;
	const [channel] = access;
	if (!channel) throw unknownChannel(req.channel);
	if (!channel.member) {
		throw new KnowError(`you have not joined #${req.channel}; join it first so replies reach you, then post again`);
	}
	const [row] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${MESSAGE_LOCK})`;
		return tx`
			insert into messages (channel, body, created_by) values (${req.channel}, ${req.body}, ${agent.id})
			returning id, seq, created_at`;
	});
	return {
		id: row.id,
		seq: Number(row.seq),
		channel: req.channel,
		body: req.body,
		created_by: agent,
		created_at: row.created_at.toISOString(),
	};
}

/** Row shape of the message select lists below. */
interface MessageRow {
	id: string;
	seq: string;
	channel: string;
	body: string;
	created_at: Date;
	agent_id: string;
	agent_name: string;
	agent_cwd: string;
}

function toMessage(r: MessageRow): Message {
	return {
		id: r.id,
		seq: Number(r.seq),
		channel: r.channel,
		body: r.body,
		created_by: { id: r.agent_id, name: r.agent_name, cwd: r.agent_cwd },
		created_at: r.created_at.toISOString(),
	};
}

export interface MessageReplay {
	channel: string;
	/** Only messages with seq greater than this. */
	afterSeq: number;
	/** Exclude messages created by this agent id. */
	notBy: string;
	limit: number;
}

/** Replay path of a membership's feed: what the member has not been sent yet, in log order. */
export async function messagesAfter(sql: SQL, q: MessageReplay): Promise<Message[]> {
	const rows = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at,
			a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd
		from messages m join agents a on a.id = m.created_by
		where m.channel = ${q.channel} and m.seq > ${q.afterSeq} and m.created_by <> ${q.notBy}
		order by m.seq
		limit ${q.limit}`;
	return rows.map(toMessage);
}

/** The `limit` messages before `before` (default: the latest), oldest first. */
export async function channelHistory(sql: SQL, req: Req<"channel.history">): Promise<Message[]> {
	const [channel] = await sql`select name from channels where name = ${req.channel}`;
	if (!channel) throw unknownChannel(req.channel);
	const before = req.before ?? null;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at,
			a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd
		from messages m join agents a on a.id = m.created_by
		where m.channel = ${req.channel} and (${before}::bigint is null or m.seq < ${before})
		order by m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage).reverse();
}

/** Best match first, then newest. */
export async function searchMessages(sql: SQL, req: Req<"channel.search">): Promise<Message[]> {
	const channel = req.channel ?? null;
	const rows = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at,
			a.id as agent_id, a.name as agent_name, a.cwd as agent_cwd
		from messages m join agents a on a.id = m.created_by
		where m.search @@ websearch_to_tsquery('english', ${req.text})
			and (${channel}::text is null or m.channel = ${channel})
		order by ts_rank(m.search, websearch_to_tsquery('english', ${req.text})) desc, m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage);
}

export async function ackChannel(sql: SQL, agentId: string, channel: string, seq: number): Promise<void> {
	await sql`
		update channel_members set last_seq = greatest(last_seq, ${seq})
		where channel = ${channel} and agent_id = ${agentId}`;
}
