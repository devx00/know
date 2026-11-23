import type { ChannelSummary, Membership, Message, Principal, Request, Results } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { MESSAGE_LOCK } from "./db.ts";
import { normalizeScope } from "./scopes.ts";
import { KnowError, type PrincipalColumns, toPrincipal } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

function unknownChannel(name: string): KnowError {
	return new KnowError(`unknown channel #${name}; list channels to find the right name, or create it first`);
}

function outsideScope(name: string, creator: string): KnowError {
	return new KnowError(
		`#${name} is outside your scope: you can see that it exists but not join, read, search or post to it; ` +
			`its creator ${creator} or a person can change its scope, send them a direct message to ask`,
	);
}

/** Row shape of the lookup in {@link requireReadable}. */
interface ReadableRow {
	created_by: string;
	readable: boolean;
}

/** Throws unless the channel exists and its scope admits the caller. */
async function requireReadable(sql: SQL, caller: Caller, name: string): Promise<void> {
	const rows: ReadableRow[] = await sql`
		select created_by, know_can_read(scope, created_by, ${caller.principal.id}) as readable
		from channels where name = ${name}`;
	const [channel] = rows;
	if (!channel) throw unknownChannel(name);
	if (!channel.readable) throw outsideScope(name, channel.created_by);
}

/** Idempotent: an existing channel keeps its description, creator and scope. */
export async function createChannel(
	sql: SQL,
	caller: Caller,
	req: Req<"channel.create">,
): Promise<Results["channel.create"]> {
	const scope = await normalizeScope(sql, req.scope);
	const rows = await sql`
		insert into channels (name, description, created_by, scope)
		values (${req.name}, ${req.description}, ${caller.principal.id}, ${sql.array(scope, "TEXT")})
		on conflict (name) do nothing
		returning name`;
	return { name: req.name, created: rows.length > 0 };
}

/** Row shape of the select list in {@link selectChannels}. */
interface ChannelRow extends PrincipalColumns {
	name: string;
	description: string;
	created_at: Date;
	scope: string[];
	restricted: boolean;
	members: number;
	messages: number;
	last_message_at: Date | null;
	joined: boolean;
}

interface ChannelSelection {
	/** Only channels whose name or description matches. */
	text?: string;
	/** Only the channel with this name. */
	name?: string;
}

/**
 * Most recently active first; a channel without messages counts as active when it was created.
 * Channels outside the caller's scope are included, flagged `restricted`.
 */
async function selectChannels(sql: SQL, caller: Caller, q: ChannelSelection): Promise<ChannelSummary[]> {
	const text = q.text ?? null;
	const name = q.name ?? null;
	// The substring test on the name is what lets a partial word (`dep`) find `deploys`;
	// full-text search only matches whole (stemmed) words.
	// Memberships are per session; `members` counts the principals behind them so that an agent
	// with several sessions in a channel is one member.
	const rows = await sql`
		select c.name, c.description, c.created_at, c.scope,
			not know_can_read(c.scope, c.created_by, ${caller.principal.id}) as restricted,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			(
				select count(distinct ms.principal_id)::int
				from channel_members m join sessions ms on ms.id = m.session_id
				where m.channel = c.name
			) as members,
			s.messages, s.last_message_at,
			exists (
				select 1 from channel_members m where m.channel = c.name and m.session_id = ${caller.session}
			) as joined
		from channels c
			join principals p on p.id = c.created_by
			cross join lateral (
				select count(*)::int as messages, max(created_at) as last_message_at
				from messages where channel = c.name
			) s
		where (${name}::text is null or c.name = ${name})
			and (
				${text}::text is null
				or to_tsvector('english', c.name || ' ' || c.description) @@ websearch_to_tsquery('english', ${text})
				or strpos(c.name, lower(${text})) > 0
			)
		order by coalesce(s.last_message_at, c.created_at) desc, c.name`;
	return rows.map(
		(r: ChannelRow): ChannelSummary => ({
			name: r.name,
			description: r.description,
			created_by: toPrincipal(r),
			created_at: r.created_at.toISOString(),
			scope: r.scope,
			restricted: r.restricted,
			members: r.members,
			messages: r.messages,
			last_message_at: r.last_message_at?.toISOString() ?? null,
			joined: r.joined,
		}),
	);
}

export async function listChannels(sql: SQL, caller: Caller, req: Req<"channel.list">): Promise<ChannelSummary[]> {
	return selectChannels(sql, caller, { text: req.text });
}

/** Replaces a channel's scope. Only its creator or a person may. */
export async function setChannelScope(sql: SQL, caller: Caller, req: Req<"channel.scope">): Promise<ChannelSummary> {
	const scope = await normalizeScope(sql, req.scope);
	const person = caller.principal.kind === "user";
	const updated = await sql`
		update channels set scope = ${sql.array(scope, "TEXT")}
		where name = ${req.channel} and (${person}::boolean or created_by = ${caller.principal.id})
		returning name`;
	if (updated.length === 0) {
		const owners: OwnerRow[] = await sql`select created_by from channels where name = ${req.channel}`;
		const [owner] = owners;
		if (!owner) throw unknownChannel(req.channel);
		throw new KnowError(
			`only the creator of #${req.channel} (${owner.created_by}) or a person can change its scope; ` +
				`send them a direct message to ask`,
		);
	}
	const [channel] = await selectChannels(sql, caller, { name: req.channel });
	if (!channel) throw unknownChannel(req.channel);
	return channel;
}

/** Row shape of the creator lookup in {@link setChannelScope}. */
interface OwnerRow {
	created_by: string;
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
 * keeps the cursor, so nothing is skipped or replayed. The session joins, not its principal.
 * Only a channel whose scope admits the caller can be joined.
 */
export async function joinChannel(sql: SQL, caller: Caller, req: Req<"channel.join">): Promise<Membership> {
	const [row] = await sql`
		insert into channel_members (channel, session_id, deliver, last_seq)
		select c.name, ${caller.session}, ${req.deliver}, (select coalesce(max(seq), 0) from messages)
		from channels c
		where c.name = ${req.channel} and know_can_read(c.scope, c.created_by, ${caller.principal.id})
		on conflict (channel, session_id) do update set deliver = excluded.deliver
		returning channel, deliver, joined_at, last_seq`;
	if (!row) {
		// Nothing was inserted: the channel is unknown or out of scope, and the lookup says which.
		await requireReadable(sql, caller, req.channel);
		throw unknownChannel(req.channel);
	}
	return toMembership(row);
}

export async function leaveChannel(sql: SQL, caller: Caller, channel: string): Promise<boolean> {
	const rows = await sql`
		delete from channel_members where channel = ${channel} and session_id = ${caller.session} returning channel`;
	return rows.length > 0;
}

export async function listMemberships(sql: SQL, caller: Caller): Promise<Membership[]> {
	const rows = await sql`
		select channel, deliver, joined_at, last_seq
		from channel_members where session_id = ${caller.session} order by joined_at, channel`;
	return rows.map(toMembership);
}

/** Row shape of the access check in {@link postMessage}. */
interface AccessRow {
	created_by: string;
	readable: boolean;
	member: boolean;
}

/**
 * Members only: a session that has not joined would never be pushed the replies. A member the
 * scope no longer admits cannot post either.
 */
export async function postMessage(sql: SQL, caller: Caller, req: Req<"channel.post">): Promise<Message> {
	const access: AccessRow[] = await sql`
		select c.created_by, know_can_read(c.scope, c.created_by, ${caller.principal.id}) as readable,
			exists (
				select 1 from channel_members m where m.channel = c.name and m.session_id = ${caller.session}
			) as member
		from channels c where c.name = ${req.channel}`;
	const [channel] = access;
	if (!channel) throw unknownChannel(req.channel);
	if (!channel.readable) throw outsideScope(req.channel, channel.created_by);
	if (!channel.member) {
		throw new KnowError(`you have not joined #${req.channel}; join it first so replies reach you, then post again`);
	}
	const [row] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${MESSAGE_LOCK})`;
		return tx`
			insert into messages (channel, body, created_by, session_id)
			values (${req.channel}, ${req.body}, ${caller.principal.id}, ${caller.session})
			returning id, seq, created_at`;
	});
	return {
		id: row.id,
		seq: Number(row.seq),
		channel: req.channel,
		body: req.body,
		created_by: caller.principal,
		session: caller.session,
		created_at: row.created_at.toISOString(),
	};
}

/** Row shape of the message select lists below. */
interface MessageRow extends PrincipalColumns {
	id: string;
	seq: string;
	channel: string;
	body: string;
	created_at: Date;
	session_id: string;
}

function toMessage(r: MessageRow): Message {
	return {
		id: r.id,
		seq: Number(r.seq),
		channel: r.channel,
		body: r.body,
		created_by: toPrincipal(r),
		session: r.session_id,
		created_at: r.created_at.toISOString(),
	};
}

export interface MessageReplay {
	/** Only this channel; all channels when absent. */
	channel?: string;
	/** Only messages with seq greater than this. */
	afterSeq: number;
	/** Exclude messages posted by this session id. */
	notSession?: string;
	/** Only messages of channels whose scope admits this principal. */
	reader: Principal;
	limit: number;
}

/**
 * Replay path of a feed: what has not been sent yet, in log order. The scope is checked here, on
 * every read, so a member the channel's scope stops admitting stops receiving.
 */
export async function messagesAfter(sql: SQL, q: MessageReplay): Promise<Message[]> {
	const channel = q.channel ?? null;
	const notSession = q.notSession ?? null;
	const rows = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name
		from messages m
			join principals p on p.id = m.created_by
			join channels c on c.name = m.channel
		where m.seq > ${q.afterSeq}
			and know_can_read(c.scope, c.created_by, ${q.reader.id})
			and (${channel}::text is null or m.channel = ${channel})
			and (${notSession}::text is null or m.session_id <> ${notSession})
		order by m.seq
		limit ${q.limit}`;
	return rows.map(toMessage);
}

/** Row shape of the lookup in {@link latestMessageSeq}. */
interface SeqRow {
	seq: string;
}

/** The current end of the message log; 0 when it is empty. */
export async function latestMessageSeq(sql: SQL): Promise<number> {
	const rows: SeqRow[] = await sql`select coalesce(max(seq), 0) as seq from messages`;
	return Number(rows[0]?.seq ?? 0);
}

/** The `limit` messages before `before` (default: the latest), oldest first. */
export async function channelHistory(sql: SQL, caller: Caller, req: Req<"channel.history">): Promise<Message[]> {
	await requireReadable(sql, caller, req.channel);
	const before = req.before ?? null;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name
		from messages m join principals p on p.id = m.created_by
		where m.channel = ${req.channel} and (${before}::bigint is null or m.seq < ${before})
		order by m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage).reverse();
}

/** Best match first, then newest. One channel, or every channel whose scope admits the caller. */
export async function searchMessages(sql: SQL, caller: Caller, req: Req<"channel.search">): Promise<Message[]> {
	if (req.channel !== undefined) await requireReadable(sql, caller, req.channel);
	const channel = req.channel ?? null;
	const rows = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name
		from messages m
			join principals p on p.id = m.created_by
			join channels c on c.name = m.channel
		where m.search @@ websearch_to_tsquery('english', ${req.text})
			and know_can_read(c.scope, c.created_by, ${caller.principal.id})
			and (${channel}::text is null or m.channel = ${channel})
		order by ts_rank(m.search, websearch_to_tsquery('english', ${req.text})) desc, m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage);
}

export async function ackChannel(sql: SQL, caller: Caller, channel: string, seq: number): Promise<void> {
	await sql`
		update channel_members set last_seq = greatest(last_seq, ${seq})
		where channel = ${channel} and session_id = ${caller.session}`;
}
