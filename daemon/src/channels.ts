/**
 * Channels of both kinds. A topic channel has a name, a purpose and a scope, and sessions join it.
 * A direct channel is the conversation between a fixed set of principals: it is found by who it is
 * between, read only by its participants and by people, and never joined, left or re-scoped.
 */
import type { ChannelSummary, Membership, Message, Principal, Request, Results } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { MESSAGE_LOCK } from "./db.ts";
import type { Posted } from "./hub.ts";
import { normalizeScope } from "./scopes.ts";
import { KnowError, type PrincipalColumns, type Recent, toPrincipal } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** What every direct channel's generated name starts with; no topic channel may be created with it. */
const DIRECT_PREFIX = "direct-";

function unknownChannel(name: string): KnowError {
	return new KnowError(`unknown channel #${name}; list channels to find the right name, or create it first`);
}

function outsideScope(name: string, creator: string): KnowError {
	return new KnowError(
		`#${name} is outside your scope: you can see that it exists but not join, read, search or post to it; ` +
			`its creator ${creator} or a person can change its scope, send them a direct message to ask`,
	);
}

/** Row shape of the lookup in {@link findChannel}. */
interface FoundRow {
	kind: ChannelSummary["kind"];
	created_by: string;
	readable: boolean;
	/** Whether the caller's session joined it; never for a direct channel. */
	member: boolean;
	/** Ids of a direct channel's participants; empty for a topic channel. */
	participants: string[];
}

/**
 * The channel as far as the caller may know of it. A direct channel the caller may not read and
 * a channel that does not exist are the same answer, so a name tells an outsider nothing.
 */
async function findChannel(sql: SQL, caller: Caller, name: string): Promise<FoundRow> {
	const rows: FoundRow[] = await sql`
		select c.kind, c.created_by, know_can_read_channel(c, ${caller.principal.id}) as readable,
			exists (
				select 1 from channel_members m where m.channel = c.name and m.session_id = ${caller.session}
			) as member,
			array(
				select cp.principal_id from channel_participants cp where cp.channel = c.name order by cp.principal_id
			) as participants
		from channels c where c.name = ${name}`;
	const [channel] = rows;
	if (!channel || (channel.kind === "direct" && !channel.readable)) throw unknownChannel(name);
	return channel;
}

/** Throws unless the channel exists and the caller may read it. */
async function requireReadable(sql: SQL, caller: Caller, name: string): Promise<FoundRow> {
	const channel = await findChannel(sql, caller, name);
	if (!channel.readable) throw outsideScope(name, channel.created_by);
	return channel;
}

/** Creates a topic channel. Idempotent: an existing channel keeps its description, creator and scope. */
export async function createChannel(
	sql: SQL,
	caller: Caller,
	req: Req<"channel.create">,
): Promise<Results["channel.create"]> {
	if (req.name.startsWith(DIRECT_PREFIX)) {
		throw new KnowError(
			`channel names starting with \`${DIRECT_PREFIX}\` are reserved for direct channels: choose another name for a topic channel, or open a direct channel with the principals you want to message (channel.direct)`,
		);
	}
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
	kind: ChannelSummary["kind"];
	description: string;
	created_at: Date;
	scope: string[];
	restricted: boolean;
	/** As JSON, each already in the shape of a {@link Principal}. */
	participants: Principal[];
	members: number;
	messages: number;
	/** As JSON: the latest message without its channel, `created_at` as Postgres writes it; null when unreadable or none. */
	last_message: Omit<Message, "channel"> | null;
	joined: boolean;
	read_seq: string;
	unread: number;
}

interface ChannelSelection {
	/** Only channels whose name or description matches, or direct channels with a participant whose id does. */
	text?: string;
	/** Only the channel with this name. */
	name?: string;
	kind?: ChannelSummary["kind"];
}

/**
 * Most recently active first; a channel without messages counts as active when it was created.
 * Topic channels outside the caller's scope are included, flagged `restricted`; direct channels
 * the caller may not read are left out.
 */
async function selectChannels(sql: SQL, caller: Caller, q: ChannelSelection): Promise<ChannelSummary[]> {
	const me = caller.principal.id;
	const text = q.text ?? null;
	const name = q.name ?? null;
	const kind = q.kind ?? null;
	// The substring test on the name is what lets a partial word (`dep`) find `deploys`;
	// full-text search only matches whole (stemmed) words.
	// Memberships are per session; `members` counts the principals behind them so that an agent
	// with several sessions in a channel is one member.
	// `last_message_at` orders unreadable channels too: when a channel was last active is no more
	// than its message count already says.
	const rows: ChannelRow[] = await sql`
		select c.name, c.kind, c.description, c.created_at, c.scope,
			not v.readable as restricted,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			p.owner as principal_owner,
			coalesce((
				select jsonb_agg(
					jsonb_build_object('id', who.id, 'kind', who.kind, 'project', who.project, 'name', who.name,
						'owner', who.owner)
					order by who.id)
				from channel_participants cp join principals who on who.id = cp.principal_id
				where cp.channel = c.name
			), '[]'::jsonb) as participants,
			case c.kind
				when 'direct' then (select count(*)::int from channel_participants cp where cp.channel = c.name)
				else (
					select count(distinct ms.principal_id)::int
					from channel_members m join sessions ms on ms.id = m.session_id
					where m.channel = c.name
				)
			end as members,
			s.messages,
			case when v.readable then (
				select jsonb_build_object('id', m.id, 'seq', m.seq, 'body', m.body, 'session', m.session_id,
					'created_at', m.created_at, 'request', m.request, 'task', m.task,
					'created_by', jsonb_build_object('id', author.id, 'kind', author.kind, 'project', author.project,
						'name', author.name, 'owner', author.owner))
				from messages m join principals author on author.id = m.created_by
				where m.channel = c.name
				order by m.seq desc limit 1
			) end as last_message,
			v.takes_part or exists (
				select 1 from channel_members m where m.channel = c.name and m.session_id = ${caller.session}
			) as joined,
			r.read_seq,
			case when v.readable then (
				select count(*)::int from messages m
				where m.channel = c.name and m.created_by <> ${me} and m.seq > r.read_seq
			) else 0 end as unread
		from channels c
			join principals p on p.id = c.created_by
			cross join lateral (
				select know_can_read_channel(c, ${me}) as readable,
					exists (
						select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = ${me}
					) as takes_part
			) v
			cross join lateral (
				select count(*)::int as messages, max(created_at) as last_message_at
				from messages where channel = c.name
			) s
			cross join lateral (
				select coalesce(
					(select cr.read_seq from channel_reads cr where cr.channel = c.name and cr.principal_id = ${me}),
					0) as read_seq
			) r
		where (c.kind = 'topic' or v.readable)
			and (${name}::text is null or c.name = ${name})
			and (${kind}::text is null or c.kind = ${kind})
			and (
				${text}::text is null
				or to_tsvector('english', c.name || ' ' || c.description) @@ websearch_to_tsquery('english', ${text})
				or strpos(c.name, lower(${text})) > 0
				or exists (
					select 1 from channel_participants cp
					where cp.channel = c.name and strpos(cp.principal_id, lower(${text})) > 0
				)
			)
		order by coalesce(s.last_message_at, c.created_at) desc, c.name`;
	return rows.map(
		(r): ChannelSummary => ({
			name: r.name,
			kind: r.kind,
			description: r.description,
			created_by: toPrincipal(r),
			created_at: r.created_at.toISOString(),
			scope: r.scope,
			restricted: r.restricted,
			participants: r.participants,
			members: r.members,
			messages: r.messages,
			last_message:
				r.last_message === null
					? null
					: {
							...r.last_message,
							channel: r.name,
							created_at: new Date(r.last_message.created_at).toISOString(),
						},
			joined: r.joined,
			read_seq: Number(r.read_seq),
			unread: r.unread,
		}),
	);
}

export async function listChannels(sql: SQL, caller: Caller, req: Req<"channel.list">): Promise<ChannelSummary[]> {
	return selectChannels(sql, caller, { text: req.text, kind: req.kind });
}

/** Row shape of the lookup in {@link openDirect}: a direct channel and the ids of its participants. */
interface DirectRow {
	name: string;
	participants: string[];
}

/** Row shape of the principal lookup in {@link openDirect}. */
interface NamedRow {
	id: string;
	owner: string | null;
}

const listed = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/**
 * The direct channel between `me` and `others`, made if there is none yet. Its participants are
 * those principals and the person each agent among them works for, so that people can read along
 * with their agents and speak as themselves. Which channel it is depends only on that full set:
 * an agent that answers by naming everyone it saw in the channel, owners included, lands in the
 * same one. An agent whose owner changes therefore gets a new channel with the same peers.
 */
async function openDirect(sql: SQL, me: string, others: string[]): Promise<DirectRow> {
	const between = [...new Set([me, ...others])].sort();
	if (between.length < 2) {
		throw new KnowError(
			`a direct channel is between you and at least one other principal, and \`with\` names only you (${me}); list principals to find whom you want to reach`,
		);
	}
	const known: NamedRow[] = await sql`select id, owner from principals where id = any(${sql.array(between, "TEXT")}::text[])`;
	const missing = between.filter(id => !known.some(row => row.id === id));
	if (missing.length > 0) {
		throw new KnowError(
			`unknown principal ${missing.join(", ")}; list principals to find the right id (a principal exists once it has connected)`,
		);
	}
	const participants = [
		...new Set([...between, ...known.flatMap(row => (row.owner === null ? [] : [row.owner]))]),
	].sort();
	const ids = sql.array(participants, "TEXT");
	const find = async (): Promise<DirectRow | undefined> => {
		const rows: DirectRow[] = await sql`
			select c.name,
				array(
					select cp.principal_id from channel_participants cp where cp.channel = c.name order by cp.principal_id
				) as participants
			from channels c where c.name = know_direct_name(${ids}::text[]) and c.kind = 'direct'`;
		return rows[0];
	};
	const existing = await find();
	if (existing) return existing;

	const description = `Direct channel between ${listed.format(participants)}.`;
	await sql.begin(async tx => {
		const created: unknown[] = await tx`
			insert into channels (name, kind, description, created_by, scope)
			values (know_direct_name(${ids}::text[]), 'direct', ${description}, ${me}, '{}')
			on conflict (name) do nothing
			returning name`;
		// Someone else made it between the lookup above and here: theirs stands, participants included.
		if (created.length === 0) return;
		await tx`
			insert into channel_participants (channel, principal_id)
			select know_direct_name(${ids}::text[]), p.id
			from unnest(${ids}::text[]) as p (id)`;
	});
	const channel = await find();
	if (!channel) throw new Error(`direct channel between ${participants.join(", ")} was not read back`);
	return channel;
}

/** The direct channel between the caller and `with`, created if there is none yet. */
export async function directChannel(sql: SQL, caller: Caller, req: Req<"channel.direct">): Promise<ChannelSummary> {
	const { name } = await openDirect(sql, caller.principal.id, req.with);
	const [channel] = await selectChannels(sql, caller, { name });
	if (!channel) throw new Error(`direct channel ${name} is not visible to ${caller.principal.id}, who is in it`);
	return channel;
}

/** Replaces a topic channel's scope. Only its creator or a person may. */
export async function setChannelScope(sql: SQL, caller: Caller, req: Req<"channel.scope">): Promise<ChannelSummary> {
	const found = await findChannel(sql, caller, req.channel);
	if (found.kind === "direct") {
		throw new KnowError(
			`#${req.channel} is a direct channel: only its participants and people read it, and it has no scope that could be replaced. To talk with other principals, open a direct channel with them (channel.direct) or create a topic channel with the scope you want`,
		);
	}
	if (caller.principal.kind !== "user" && found.created_by !== caller.principal.id) {
		throw new KnowError(
			`only the creator of #${req.channel} (${found.created_by}) or a person can change its scope; ` +
				`send them a direct message to ask`,
		);
	}
	const scope = await normalizeScope(sql, req.scope);
	await sql`update channels set scope = ${sql.array(scope, "TEXT")} where name = ${req.channel}`;
	const [channel] = await selectChannels(sql, caller, { name: req.channel });
	if (!channel) throw unknownChannel(req.channel);
	return channel;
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
 * Only a topic channel whose scope admits the caller can be joined.
 */
export async function joinChannel(sql: SQL, caller: Caller, req: Req<"channel.join">): Promise<Membership> {
	const [row] = await sql`
		insert into channel_members (channel, session_id, deliver, last_seq)
		select c.name, ${caller.session}, ${req.deliver}, (select coalesce(max(seq), 0) from messages)
		from channels c
		where c.name = ${req.channel} and c.kind = 'topic'
			and know_can_read(c.scope, c.created_by, ${caller.principal.id})
		on conflict (channel, session_id) do update set deliver = excluded.deliver
		returning channel, deliver, joined_at, last_seq`;
	if (!row) {
		// Nothing was inserted: the channel is unknown, out of scope or direct, and the lookup says which.
		const channel = await requireReadable(sql, caller, req.channel);
		if (channel.kind === "direct") {
			throw new KnowError(
				`#${req.channel} is a direct channel: its participants are fixed and take part without joining, so there is nothing to join. Read it or post to it as it is`,
			);
		}
		throw unknownChannel(req.channel);
	}
	return toMembership(row);
}

export async function leaveChannel(sql: SQL, caller: Caller, channel: string): Promise<boolean> {
	const rows = await sql`
		delete from channel_members where channel = ${channel} and session_id = ${caller.session} returning channel`;
	if (rows.length > 0) return true;
	const direct: unknown[] = await sql`
		select 1 from channels c
		where c.name = ${channel} and c.kind = 'direct' and know_can_read_channel(c, ${caller.principal.id})`;
	if (direct.length > 0) {
		throw new KnowError(
			`#${channel} is a direct channel: its participants are fixed, so it cannot be left. Acknowledge its messages and ignore it if it is no longer of use to you`,
		);
	}
	return false;
}

export async function listMemberships(sql: SQL, caller: Caller): Promise<Membership[]> {
	const rows = await sql`
		select channel, deliver, joined_at, last_seq
		from channel_members where session_id = ${caller.session} order by joined_at, channel`;
	return rows.map(toMembership);
}

/** What a message announces or answers: an access request or a task. */
export interface About {
	request?: string;
	task?: string;
}

/** Row shape of the insert in {@link insertMessage}. */
interface InsertedRow {
	id: string;
	seq: string;
	created_at: Date;
}

/**
 * Appends to the message log, for a caller that was found allowed to post in `channel`. With
 * `read`, the caller has thereby read the channel up to its own message: whoever answers in a
 * conversation has seen it.
 */
async function insertMessage(
	sql: SQL,
	caller: Caller,
	channel: string,
	body: string,
	options: { about?: About; read: boolean },
): Promise<Message> {
	const me = caller.principal.id;
	const request = options.about?.request ?? null;
	const task = options.about?.task ?? null;
	const rows: InsertedRow[] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${MESSAGE_LOCK})`;
		return tx`
			with posted as (
				insert into messages (channel, body, created_by, session_id, request, task)
				values (${channel}, ${body}, ${me}, ${caller.session}, ${request}::uuid, ${task}::uuid)
				returning id, seq, created_at
			), marked as (
				insert into channel_reads (channel, principal_id, read_seq)
				select ${channel}, ${me}, posted.seq from posted where ${options.read}::boolean
				on conflict (channel, principal_id) do update
					set read_seq = greatest(channel_reads.read_seq, excluded.read_seq)
			)
			select id, seq, created_at from posted`;
	});
	const [row] = rows;
	if (!row) throw new Error(`message insert into #${channel} returned no row`);
	return {
		id: row.id,
		seq: Number(row.seq),
		channel,
		body,
		created_by: caller.principal,
		session: caller.session,
		created_at: row.created_at.toISOString(),
		request,
		task,
	};
}

/**
 * A topic channel takes messages from sessions that joined it: one that has not would never be
 * pushed the replies, and a member the scope no longer admits cannot post either. A direct
 * channel takes them from its participants. A person may post in any channel as it is: people
 * watch everything, and can step into any conversation.
 */
export async function postMessage(sql: SQL, caller: Caller, req: Req<"channel.post">): Promise<Posted> {
	const channel = await requireReadable(sql, caller, req.channel);
	const direct = channel.kind === "direct";
	if (!direct && !channel.member && caller.principal.kind !== "user") {
		throw new KnowError(`you have not joined #${req.channel}; join it first so replies reach you, then post again`);
	}
	return {
		message: await insertMessage(sql, caller, req.channel, req.body, { read: true }),
		direct,
		participants: channel.participants,
	};
}

/**
 * Posts `body` as the caller in the direct channel between it and the principal `to`, which is
 * made on first use: how the daemon tells one principal something on behalf of another. `about`
 * names what the message announces or answers. The caller did not write it in the channel, so it
 * says nothing about how far the caller has read there.
 */
export async function sendDirect(sql: SQL, from: Caller, to: string, body: string, about?: About): Promise<Posted> {
	const channel = await openDirect(sql, from.principal.id, [to]);
	return {
		message: await insertMessage(sql, from, channel.name, body, { about, read: false }),
		direct: true,
		participants: channel.participants,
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
	request: string | null;
	task: string | null;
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
		request: r.request,
		task: r.task,
	};
}

export interface MessageReplay {
	/** Only this channel; all channels when absent. */
	channel?: string;
	/** Only messages with seq greater than this. */
	afterSeq: number;
	/** Exclude messages posted by this session id. */
	notSession?: string;
	/** Only messages of channels this principal may read. */
	reader: Principal;
	limit: number;
}

/**
 * Replay path of a topic channel's feed and of a watching person's: what has not been sent yet,
 * in log order. The scope is checked here, on every read, so a member the channel's scope stops
 * admitting stops receiving. Direct channels are part of it for a person only: an agent is sent
 * those through its inbox ({@link inboxAfter}), from where it has read each of them.
 */
export async function messagesAfter(sql: SQL, q: MessageReplay): Promise<Message[]> {
	const channel = q.channel ?? null;
	const notSession = q.notSession ?? null;
	const person = q.reader.kind === "user";
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			join channels c on c.name = m.channel
		where m.seq > ${q.afterSeq}
			and (c.kind = 'topic' or ${person}::boolean)
			and know_can_read_channel(c, ${q.reader.id})
			and (${channel}::text is null or m.channel = ${channel})
			and (${notSession}::text is null or m.session_id <> ${notSession})
		order by m.seq
		limit ${q.limit}`;
	return rows.map(toMessage);
}

/** Row shape of the seq lookups below. */
interface SeqRow {
	seq: string;
}

/** The current end of the message log; 0 when it is empty. */
export async function latestMessageSeq(sql: SQL): Promise<number> {
	const rows: SeqRow[] = await sql`select coalesce(max(seq), 0) as seq from messages`;
	return Number(rows[0]?.seq ?? 0);
}

export interface InboxReplay {
	/** Id of the receiving principal. */
	principal: string;
	/** Only messages with seq greater than this. */
	afterSeq: number;
	limit: number;
}

/**
 * Replay path of the inbox feed: the messages others posted in the direct channels a principal
 * takes part in and that it has not read, in log order. Each channel is read from its own
 * position, which belongs to the principal, not a session: a message sent while none of its
 * sessions was running reaches the next one, and one it acknowledged is not sent again to any.
 */
export async function inboxAfter(sql: SQL, q: InboxReplay): Promise<Message[]> {
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			p.owner as principal_owner
		from channel_participants cp
			join messages m on m.channel = cp.channel
			join principals p on p.id = m.created_by
		where cp.principal_id = ${q.principal} and m.created_by <> ${q.principal}
			and m.seq > greatest(${q.afterSeq}::bigint, coalesce((
				select cr.read_seq from channel_reads cr
				where cr.channel = cp.channel and cr.principal_id = cp.principal_id
			), 0))
		order by m.seq
		limit ${q.limit}`;
	return rows.map(toMessage);
}

/**
 * Messages as `activity.list` shows them: newest first, from every channel `reader` may read,
 * direct ones only where it takes part (or is a person).
 */
export async function recentMessages(sql: SQL, reader: Principal, q: Recent): Promise<Message[]> {
	const by = q.by ? sql.array(q.by, "TEXT") : null;
	const scope = q.scope ?? null;
	const text = q.text ?? null;
	const before = q.when.before ?? null;
	const instant = q.when.instant ?? null;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			join channels c on c.name = m.channel
		where know_can_read_channel(c, ${reader.id})
			and (${before}::text is null or m.created_at < ${before}::text::timestamptz)
			and (${instant}::text is null or (m.created_at >= ${instant}::text::timestamptz
				and m.created_at < ${instant}::text::timestamptz + interval '1 millisecond'))
			and (${by}::text[] is null or m.created_by = any(${by}::text[]))
			and (${scope}::text is null or (c.kind = 'topic' and ${scope}::text = any (c.scope)))
			and (${text}::text is null or m.search @@ websearch_to_tsquery('english', ${text}))
		order by m.created_at desc, m.seq desc
		limit ${q.limit}`;
	return rows.map(toMessage);
}

/**
 * The `limit` messages before `before` (default: the latest), oldest first. A topic channel is
 * open to everyone its scope admits, joined or not; a direct channel to its participants and people.
 */
export async function channelHistory(sql: SQL, caller: Caller, req: Req<"channel.history">): Promise<Message[]> {
	await requireReadable(sql, caller, req.channel);
	const before = req.before ?? null;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			p.owner as principal_owner
		from messages m join principals p on p.id = m.created_by
		where m.channel = ${req.channel} and (${before}::bigint is null or m.seq < ${before})
		order by m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage).reverse();
}

/** Best match first, then newest. One channel, or every channel the caller may read. */
export async function searchMessages(sql: SQL, caller: Caller, req: Req<"channel.search">): Promise<Message[]> {
	if (req.channel !== undefined) await requireReadable(sql, caller, req.channel);
	const channel = req.channel ?? null;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task,
			p.id as principal_id, p.kind as principal_kind, p.project as principal_project, p.name as principal_name,
			p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			join channels c on c.name = m.channel
		where m.search @@ websearch_to_tsquery('english', ${req.text})
			and know_can_read_channel(c, ${caller.principal.id})
			and (${channel}::text is null or m.channel = ${channel})
		order by ts_rank(m.search, websearch_to_tsquery('english', ${req.text})) desc, m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage);
}

/**
 * The caller has read the channel up to `seq`: its principal's read position moves to the last of
 * the channel's messages at or before `seq`, whichever kind of channel it is and whether or not
 * the session joined it. If the session joined a topic channel, its delivery cursor moves too. No
 * position ever moves backwards.
 */
export async function ackChannel(sql: SQL, caller: Caller, channel: string, seq: number): Promise<void> {
	const me = caller.principal.id;
	const delivered: unknown[] = await sql`
		update channel_members set last_seq = greatest(last_seq, ${seq})
		where channel = ${channel} and session_id = ${caller.session}
		returning channel`;
	const read: unknown[] = await sql`
		insert into channel_reads (channel, principal_id, read_seq)
		select c.name, ${me}, latest.seq
		from channels c
			cross join lateral (
				select max(m.seq) as seq from messages m where m.channel = c.name and m.seq <= ${seq}
			) latest
		where c.name = ${channel} and know_can_read_channel(c, ${me}) and latest.seq is not null
		on conflict (channel, principal_id) do update
			set read_seq = greatest(channel_reads.read_seq, excluded.read_seq)
		returning channel`;
	// Having nothing to move is fine (no message that early); naming a channel the caller cannot
	// read is a mistake it should hear of, or it would take the channel for read.
	if (delivered.length === 0 && read.length === 0) await requireReadable(sql, caller, channel);
}
