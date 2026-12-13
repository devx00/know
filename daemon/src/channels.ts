/**
 * Channels of both kinds. A topic channel has a name, a purpose and a scope, and sessions join it.
 * A direct channel is the conversation between a fixed set of principals: it is found by who it is
 * between, read only by its participants and by people, and never joined, left or re-scoped.
 */
import type { ChannelSummary, Membership, Message, Principal, Request, Results } from "@know/protocol";
import { KNOWD_HANDLE } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { MESSAGE_LOCK } from "./db.ts";
import type { Posted } from "./hub.ts";
import { normalizeScope } from "./scopes.ts";
import { entryAccess, KnowError, type PrincipalColumns, type Recent, toPrincipal } from "./store.ts";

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
export interface FoundRow {
	kind: ChannelSummary["kind"];
	/** Id of the principal that created it. */
	created_by: string;
	/** Its handle, for telling the caller whom to ask. */
	creator: string;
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
		select c.kind, c.created_by, p.handle as creator,
			know_can_read_channel(c, ${caller.principal.id}::uuid) as readable,
			exists (
				select 1 from channel_members m where m.channel = c.name and m.session_id = ${caller.session}
			) as member,
			array(
				select cp.principal_id from channel_participants cp where cp.channel = c.name order by cp.principal_id
			) as participants
		from channels c join principals p on p.id = c.created_by
		where c.name = ${name}`;
	const [channel] = rows;
	if (!channel || (channel.kind === "direct" && !channel.readable)) throw unknownChannel(name);
	return channel;
}

/** Throws unless the channel exists and the caller may read it. */
async function requireReadable(sql: SQL, caller: Caller, name: string): Promise<FoundRow> {
	const channel = await findChannel(sql, caller, name);
	if (!channel.readable) throw outsideScope(name, channel.creator);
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
	/** Whether what is posted in it is delivered to the caller: the one thing a client reads. */
	delivered: boolean;
	/** What the caller decided about this direct channel; null where they decided nothing. */
	observing: boolean | null;
	read_seq: string;
	unread: number;
}

interface ChannelSelection {
	/** Only channels whose name or description matches, or direct channels with a participant whose handle does. */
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
	const hidesNotices = caller.principal.kind === "user";
	// The substring test on the name is what lets a partial word (`dep`) find `deploys`;
	// full-text search only matches whole (stemmed) words.
	// Memberships are per session; `members` counts the principals behind them so that an agent
	// with several sessions in a channel is one member.
	// `last_message_at` orders unreadable channels too: when a channel was last active is no more
	// than its message count already says.
	const rows: ChannelRow[] = await sql`
		select c.name, c.kind, c.description, c.created_at, c.scope,
			not v.readable as restricted,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner,
			coalesce((
				select jsonb_agg(know_principal(who) order by who.handle)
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
					'created_at', m.created_at, 'request', m.request, 'task', m.task, 'entry', m.entry,
					'system', m.system,
					'created_by', know_principal(author),
					'removed', case when m.removed_at is not null then jsonb_build_object('by', know_principal(rb), 'at', m.removed_at) end,
					'removed_elsewhere', case when m.elsewhere_at is not null then jsonb_build_object('by', know_principal(eb), 'at', m.elsewhere_at) end)
				from messages m
					join principals author on author.id = m.created_by
					left join principals rb on rb.id = m.removed_by
					left join principals eb on eb.id = m.elsewhere_by
				where m.channel = c.name
				order by m.seq desc limit 1
			) end as last_message,
			v.takes_part or exists (
				select 1 from channel_members m where m.channel = c.name and m.session_id = ${caller.session}
			) as joined,
			o.observing,
			d.delivered,
			r.read_seq,
			-- Unread follows delivery and nothing else, which is why both read the same column: what
			-- is said in a conversation a person only reads along in, or stopped, is not theirs to
			-- answer and none of it is unread for them. Counted from when they took observing up and
			-- no further back, so that starting again hands nobody what they stepped away from.
			case when d.delivered then (
				select count(*)::int from messages m
				where m.channel = c.name and m.created_by <> ${me}::uuid and m.seq > r.read_seq
					and (v.observed_since is null or m.created_at >= v.observed_since)
			) else 0 end as unread
		from channels c
			join principals p on p.id = c.created_by
			left join channel_observers o on o.channel = c.name and o.principal_id = ${me}::uuid
			cross join lateral (
				select know_can_read_channel(c, ${me}::uuid) as readable,
					exists (
						select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = ${me}::uuid
					) as takes_part,
					o.observing as observes,
					o.since as observed_since,
					exists (
						select 1 from principals k
						where k.id = c.created_by and k.handle = ${KNOWD_HANDLE} and k.home is null
					) as notices
			) v
			-- What is posted in this channel reaches the caller: they may read it, and for a direct
			-- one either they decided to observe it (channel_observers, migration 040) or, where
			-- they decided nothing, they take part in it. The daemon says this once; no client
			-- works it out from who takes part.
			cross join lateral (
				select v.readable and (c.kind <> 'direct' or coalesce(v.observes, v.takes_part)) as delivered
			) d
			cross join lateral (
				select count(*)::int as messages, max(created_at) as last_message_at
				from messages where channel = c.name
			) s
			cross join lateral (
				select coalesce(
					(select cr.read_seq from channel_reads cr
						where cr.channel = c.name and cr.principal_id = ${me}::uuid),
					0) as read_seq
			) r
		where (c.kind = 'topic' or v.readable)
			-- A person reads along in their agents' notice channels, where what knowd says is owed to
			-- the agent; those belong to the agent and stay out of a person's list and unread counts.
			-- Notices addressed to the person themselves, with no agent of theirs in the channel, are
			-- theirs and are listed like any other conversation.
			and not (${hidesNotices}::boolean and c.kind = 'direct' and v.notices and not d.delivered and exists (
				select 1 from channel_participants cp
					join principals who on who.id = cp.principal_id
					left join principals works_for on works_for.id = who.owner
				where cp.channel = c.name and who.kind = 'agent'
					and (who.owner = ${me}::uuid
						or works_for.person = (select mine.person from principals mine where mine.id = ${me}::uuid))
			))
			and (${name}::text is null or c.name = ${name})
			and (${kind}::text is null or c.kind = ${kind})
			and (
				${text}::text is null
				or to_tsvector('english', c.name || ' ' || c.description) @@ websearch_to_tsquery('english', ${text})
				or strpos(c.name, lower(${text})) > 0
				or exists (
					select 1 from channel_participants cp join principals who on who.id = cp.principal_id
					where cp.channel = c.name and strpos(who.handle, lower(${text})) > 0
				)
			)
		order by coalesce(s.last_message_at, c.created_at) desc, c.name`;
	return rows.map(
		(r): ChannelSummary => ({
			name: r.name,
			kind: r.kind,
			// A direct channel is described by who is in it, under the handles they have now.
			description:
				r.kind === "direct"
					? `Direct channel between ${listed.format(r.participants.map(participant => participant.handle))}.`
					: r.description,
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
			delivered: r.delivered,
			// Left out where they decided nothing, so that a stop is told apart from never having started.
			...(r.observing === null ? {} : { observing: r.observing ? ("on" as const) : ("off" as const) }),
			read_seq: Number(r.read_seq),
			unread: r.unread,
		}),
	);
}

export async function listChannels(sql: SQL, caller: Caller, req: Req<"channel.list">): Promise<ChannelSummary[]> {
	return selectChannels(sql, caller, { text: req.text, kind: req.kind });
}

/** A direct channel and the ids of its participants. */
export interface DirectRow {
	name: string;
	participants: string[];
}

/** Row shape of the principal lookup in {@link openDirect}. */
interface NamedRow {
	id: string;
}

const listed = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/**
 * The direct channel between the principals with these ids, if there is one. A person with a
 * key is one party whichever of their instances' principals is given (`know_parties`), so the
 * channel may hold other principals of the same people than those asked for.
 */
export async function findDirect(sql: SQL, participants: string[]): Promise<DirectRow | undefined> {
	const ids = sql.array([...new Set(participants)], "TEXT");
	const rows: DirectRow[] = await sql`
		select c.name,
			array(
				select cp.principal_id from channel_participants cp where cp.channel = c.name order by cp.principal_id
			) as participants
		from channels c
		where c.name = know_direct_name(know_parties(${ids}::text[]::uuid[])) and c.kind = 'direct'`;
	return rows[0];
}

/**
 * The direct channel between the principals with these ids, made in the name of `creator` if
 * there is none yet. Its name is derived from its parties alone, so every instance that agrees
 * on who takes part holds a channel of the same name. Principals given that an existing channel
 * lacks are added: another instance of a person who already takes part.
 *
 * knowd takes part only in the channels it opens itself. Were anyone else able to name it, they
 * could put a conversation of their own in a channel a person reads along in rather than owns,
 * and have it carry the warning that nothing there answers.
 */
export async function ensureDirect(sql: SQL, creator: string, participants: string[]): Promise<DirectRow> {
	const ids = sql.array([...new Set(participants)], "TEXT");
	const named: { handle: string }[] = await sql`
		select handle from principals
		where id = any(${ids}::text[]::uuid[]) and id <> ${creator}::uuid
			and handle = ${KNOWD_HANDLE} and home is null`;
	if (named.length > 0) {
		throw new KnowError(
			`${KNOWD_HANDLE} is knowd itself, which writes the instance's own notices and reads nothing: it cannot be a party to a conversation you open. Name the principals you want to reach instead`,
		);
	}
	await sql.begin(async tx => {
		// Readers get a description generated from the participants (see `selectChannels`).
		await tx`
			insert into channels (name, kind, description, created_by, scope)
			values (know_direct_name(know_parties(${ids}::text[]::uuid[])), 'direct', 'Direct channel.', ${creator}::uuid, '{}')
			on conflict (name) do nothing`;
		await tx`
			insert into channel_participants (channel, principal_id)
			select know_direct_name(know_parties(${ids}::text[]::uuid[])), p.id
			from unnest(${ids}::text[]::uuid[]) as p (id)
			on conflict do nothing`;
	});
	const channel = await findDirect(sql, participants);
	if (!channel) throw new Error(`direct channel between ${participants.join(", ")} was not read back`);
	return channel;
}

/**
 * Gives the direct channels these principals take part in the names their parties now make:
 * called when a principal proved to be a person with a key, or stopped being one. Two channels
 * that become the same conversation are joined into one.
 */
export async function rekeyDirect(tx: SQL, principals: string[]): Promise<void> {
	if (principals.length === 0) return;
	const moved: { was: string; now: string }[] = await tx`
		select c.name as was,
			know_direct_name(know_parties(array(
				select cp.principal_id from channel_participants cp where cp.channel = c.name))) as now
		from channels c
		where c.kind = 'direct' and exists (
			select 1 from channel_participants cp
			where cp.channel = c.name and cp.principal_id = any(${tx.array(principals, "TEXT")}::text[]::uuid[]))`;
	for (const { was, now } of moved) {
		if (was === now) continue;
		const taken: unknown[] = await tx`select 1 from channels where name = ${now}`;
		if (taken.length === 0) {
			await tx`update channels set name = ${now} where name = ${was}`;
			continue;
		}
		await tx`
			insert into channel_participants (channel, principal_id)
			select ${now}, principal_id from channel_participants where channel = ${was}
			on conflict do nothing`;
		// Every column of the row, not the ones this merge happens to need: a copy that leaves one
		// out is how a decision is lost, and the column left out here was the decision itself. Where
		// the two rows disagree the stop wins, and the later `since` with it — a merge may only
		// reduce what reaches a person, never hand them delivery they never asked for; Observe
		// takes it up again, while an unasked-for delivery cannot be undone.
		await tx`
			insert into channel_observers (channel, principal_id, observing, since)
			select ${now}, principal_id, observing, since from channel_observers where channel = ${was}
			on conflict (channel, principal_id) do update
				set observing = channel_observers.observing and excluded.observing,
					since = greatest(channel_observers.since, excluded.since)`;
		await tx`
			insert into channel_reads (channel, principal_id, read_seq)
			select ${now}, principal_id, read_seq from channel_reads where channel = ${was}
			on conflict (channel, principal_id) do update set read_seq = greatest(channel_reads.read_seq, excluded.read_seq)`;
		await tx`update messages set channel = ${now} where channel = ${was}`;
		// One open item per person and conversation. What the older one gathered is folded into the
		// one that survives before it gives way, rather than dropped with it: its messages go on
		// waiting, and an item that asked something goes on asking. A merge may leave a person more
		// to answer, never quietly withdraw a question they still hold.
		await tx`
			update inbox_items o
			set first_seq = least(o.first_seq, g.first_seq), last_seq = greatest(o.last_seq, g.last_seq),
				messages = o.messages + g.messages,
				asks = case
					when coalesce(o.asks, false) or coalesce(g.asks, false) then true
					when o.asks is null or g.asks is null then null
					else false end,
				updated_at = now()
			from inbox_items g
			where o.channel = ${now} and o.state = 'new' and g.channel = ${was} and g.state = 'new'
				and g.principal_id = o.principal_id`;
		await tx`
			update inbox_items set state = 'dismissed', updated_at = now()
			where channel = ${was} and state = 'new' and exists (
				select 1 from inbox_items o
				where o.channel = ${now} and o.state = 'new' and o.principal_id = inbox_items.principal_id)`;
		await tx`update inbox_items set channel = ${now} where channel = ${was}`;
		await tx`update handoffs set channel = ${now} where channel = ${was}`;
		await tx`delete from channel_observers where channel = ${was}`;
		await tx`delete from channel_reads where channel = ${was}`;
		await tx`delete from channel_participants where channel = ${was}`;
		await tx`delete from channels where name = ${was}`;
	}
}

/**
 * The direct channel between `me` and the principals with the ids `others`, made if there is none
 * yet. Its participants are exactly those principals: the person an agent among them works for
 * reads the conversation and may answer in it as themselves, which makes them observe it
 * ({@link observeChannel}), but they are no party to it and nothing in it is addressed to them.
 * Which channel it is depends only on who it is between, so an agent that answers by naming
 * everyone it saw in the channel lands in the same one.
 */
async function openDirect(sql: SQL, me: Principal, others: string[]): Promise<DirectRow> {
	const between = [...new Set([me.id, ...others])];
	if (between.length < 2) {
		throw new KnowError(
			`a direct channel is between you and at least one other principal, and \`with\` names only you (${me.handle}); list principals to find whom you want to reach`,
		);
	}
	const known: NamedRow[] = await sql`
		select id from principals where id = any(${sql.array(between, "TEXT")}::text[]::uuid[])`;
	if (known.length !== between.length) {
		throw new Error(`of the principals ${between.join(", ")} only ${known.length} exist`);
	}
	return ensureDirect(sql, me.id, between);
}

/** A direct channel the caller takes part in, as it is listed. */
export async function directSummary(sql: SQL, caller: Caller, name: string): Promise<ChannelSummary> {
	const [channel] = await selectChannels(sql, caller, { name });
	if (!channel) throw new Error(`direct channel ${name} is not visible to ${caller.principal.handle}, who is in it`);
	return channel;
}

/** The direct channel between the caller and `others`, all of this instance, created if there is none yet. */
export async function directChannel(sql: SQL, caller: Caller, others: Principal[]): Promise<ChannelSummary> {
	const { name } = await openDirect(
		sql,
		caller.principal,
		others.map(principal => principal.id),
	);
	return directSummary(sql, caller, name);
}

/** What the people of this instance decided about a direct channel (`channel_observers`). */
export interface Observing {
	/** Those who observe it: what is posted reaches them whether they take part in it or not. */
	observers: string[];
	/** Those who stopped it: it reaches them no longer, though they take part in it. */
	stopped: string[];
}

/**
 * What the people of this instance decided about the direct channel `name`. Whoever decided
 * nothing is in neither list: the conversation reaches them where they take part in it.
 */
export async function observingOf(sql: SQL, name: string): Promise<Observing> {
	const rows: { principal_id: string; observing: boolean }[] = await sql`
		select co.principal_id, co.observing from channel_observers co where co.channel = ${name} order by co.principal_id`;
	return {
		observers: rows.flatMap(row => (row.observing ? [row.principal_id] : [])),
		stopped: rows.flatMap(row => (row.observing ? [] : [row.principal_id])),
	};
}

/**
 * Records that `who` observes the direct channel `name` from now on. One who observes it already
 * keeps the `since` they started with, so that what has reached them goes on being theirs; one
 * who had stopped starts afresh, and is handed nothing of what they stepped away from. A party to
 * the conversation who never stopped it is left without a row at all: what is posted there
 * reaches them because they take part, from before this was ever asked. Who takes part is
 * untouched either way, so the channel keeps the name its participants give it: observing is a
 * state beside them, not a seat in the conversation.
 */
export async function startObserving(sql: SQL, name: string, who: string): Promise<void> {
	await sql`
		insert into channel_observers (channel, principal_id, observing)
		select ${name}, ${who}::uuid, true
		where not exists (
				select 1 from channel_participants cp where cp.channel = ${name} and cp.principal_id = ${who}::uuid
			)
			or exists (
				select 1 from channel_observers co where co.channel = ${name} and co.principal_id = ${who}::uuid and not co.observing
			)
		on conflict (channel, principal_id) do update
			set observing = true, since = case when channel_observers.observing then channel_observers.since else now() end`;
}

/**
 * Records that `who` stopped the direct channel `name`: nothing posted there reaches them from
 * now on, whether they take part in it or not. Taking part is left exactly as it was — the name a
 * conversation is addressed by is made of its participants, here and on every instance that holds
 * it, so stopping must not rewrite it.
 */
export async function stopObserving(sql: SQL, name: string, who: string): Promise<void> {
	await sql`
		insert into channel_observers (channel, principal_id, observing) values (${name}, ${who}::uuid, false)
		on conflict (channel, principal_id) do update set observing = false`;
}

/**
 * Records that a person of the instance `home`, who is no party to the direct channel `name`,
 * observes it, and says whether they may: only where an agent of theirs takes part, which is the
 * conversation of their agents that they read along in there. What a peer's person writes in one
 * is taken here as what a person of this instance writes in theirs, including that writing in one
 * they had stopped takes it up again.
 */
export async function observeAsOwner(sql: SQL, name: string, who: string, home: string): Promise<boolean> {
	const rows: { principal_id: string }[] = await sql`
		insert into channel_observers (channel, principal_id, observing)
		select c.name, them.id, true
		from channels c, principals them
		where c.name = ${name} and c.kind = 'direct'
			and them.id = ${who}::uuid and them.kind = 'user' and them.home = ${home}
			and exists (
				select 1 from channel_participants cp join principals a on a.id = cp.principal_id
				where cp.channel = c.name and a.kind = 'agent' and a.owner = them.id)
		on conflict (channel, principal_id) do update
			set observing = true, since = case when channel_observers.observing then channel_observers.since else now() end
		returning principal_id`;
	return rows.length > 0;
}

/** What {@link observeChannel} decides on: how the caller stands to the channel now. */
interface StandingRow {
	takes_part: boolean;
	/** What they decided about it, null where they decided nothing. */
	observes: boolean | null;
	/** How many others take part in it. */
	others: number;
	/** Whether an agent of theirs takes part in it: the mark of a conversation they read along in. */
	own_agent: boolean;
}

/**
 * A person takes up observing a conversation, or gives it up again. Giving it up is the same act
 * whether they read along in it or take part in it — it says what is to reach them, and never
 * touches who takes part — but it is refused for their own conversations: one between them and
 * nobody but their own agent, or one with no agent of theirs in it at all, is addressed to them,
 * and stopping it would leave what is said there reaching nobody. An agent is refused outright —
 * it is either a participant of a direct channel or cannot read it at all.
 */
export async function observeChannel(sql: SQL, caller: Caller, req: Req<"channel.observe">): Promise<ChannelSummary> {
	const channel = await requireReadable(sql, caller, req.channel);
	const me = caller.principal.id;
	if (caller.principal.kind !== "user") {
		throw new KnowError(
			"only a person observes a conversation: an agent either takes part in a direct channel, and is sent what is posted there, or cannot read it at all",
		);
	}
	if (channel.kind !== "direct") {
		throw new KnowError(`#${req.channel} is a topic channel: join or leave it (channel.join, channel.leave) instead of observing it`);
	}
	const [standing]: StandingRow[] = await sql`
		select exists (
				select 1 from channel_participants cp where cp.channel = ${req.channel} and cp.principal_id = ${me}::uuid
			) as takes_part,
			(select co.observing from channel_observers co where co.channel = ${req.channel} and co.principal_id = ${me}::uuid) as observes,
			(select count(*)::int from channel_participants cp where cp.channel = ${req.channel} and cp.principal_id <> ${me}::uuid) as others,
			exists (
				select 1 from channel_participants cp join principals a on a.id = cp.principal_id
				where cp.channel = ${req.channel} and a.kind = 'agent' and a.owner = ${me}::uuid
			) as own_agent`;
	if (!standing) throw new Error(`#${req.channel} vanished while ${caller.principal.handle} changed observing it`);
	if (req.observing && standing.takes_part && standing.observes !== false) {
		throw new KnowError(
			`you take part in #${req.channel}, so what is posted there is already delivered to you and there is nothing to take up; observing is for the conversations of your agents, which you read along in`,
		);
	}
	// A conversation of their agents is one where an agent of theirs takes part and two parties or
	// more are left to talk to each other with the person reading along. Their own agent writing to
	// them alone is not one, and neither is a conversation with somebody else's principals.
	if (!req.observing && standing.takes_part && !(standing.own_agent && standing.others >= 2)) {
		throw new KnowError(
			`#${req.channel} is a conversation of your own: you are a party to it and what is posted there is addressed to you, so there is nothing to stop. Stopping is for the conversations of your agents, which you read along in`,
		);
	}
	if (req.observing) await startObserving(sql, req.channel, me);
	else await stopObserving(sql, req.channel, me);
	const [summary] = await selectChannels(sql, caller, { name: req.channel });
	if (!summary) throw new Error(`#${req.channel} is not visible to ${caller.principal.handle} after observing it changed`);
	return summary;
}

/** A participant of a direct channel, as far as delivery between instances needs it. */
interface Party {
	id: string;
	/** Null for a principal of this instance. */
	home: string | null;
	kind: Principal["kind"];
}

/** Row shape of the lookup in {@link directState}. */
interface DirectStateRow {
	/** The home of the principal that opened the conversation; null when it was opened here. */
	creator_home: string | null;
	participants: Party[];
}

/** Who takes part in the direct channel `name` and from which side it was opened; undefined when there is none. */
export async function directState(sql: SQL, name: string): Promise<DirectStateRow | undefined> {
	const rows: DirectStateRow[] = await sql`
		select creator.home as creator_home,
			coalesce((
				select jsonb_agg(jsonb_build_object('id', p.id, 'home', p.home, 'kind', p.kind) order by p.id)
				from channel_participants cp join principals p on p.id = cp.principal_id
				where cp.channel = c.name
			), '[]'::jsonb) as participants
		from channels c join principals creator on creator.id = c.created_by
		where c.name = ${name} and c.kind = 'direct'`;
	return rows[0];
}

/** The other instances that principals of the direct channel `name` belong to. */
export async function remoteHomes(sql: SQL, name: string): Promise<string[]> {
	const rows: { home: string }[] = await sql`
		select distinct p.home from channel_participants cp join principals p on p.id = cp.principal_id
		where cp.channel = ${name} and p.home is not null
		order by p.home`;
	return rows.map(row => row.home);
}

/**
 * Removes a message: its text is deleted and the row stays as a tombstone, so that readers see
 * that something was removed and by whom. The owner only, whoever wrote it — this is how the
 * person whose instance this is answers a message that should not stay, and an agent must not be
 * able to erase what it or another agent said. Removing one twice changes nothing and returns the
 * tombstone as it is.
 */
export async function removeMessage(sql: SQL, caller: Caller, id: string): Promise<Message> {
	const found: { channel: string }[] = await sql`select channel from messages where id = ${id}::uuid`;
	const [where] = found;
	if (!where) throw new KnowError(`unknown message ${id}; the message listings (channel.history, channel.search) show the ids`);
	await requireReadable(sql, caller, where.channel);
	if (caller.principal.kind !== "user") {
		throw new KnowError(
			"only the person this instance belongs to may remove a message: what an agent wrote is removed by the person it works for, so that nothing an agent said can be erased by an agent",
		);
	}
	await sql.begin(async tx => {
		// The links go with the text: a removed share must not keep showing the entry card, nor
		// count among the places an entry was shared.
		await tx`
			update messages set body = '', entry = null, task = null, request = null,
				removed_at = now(), removed_by = ${caller.principal.id}::uuid
			where id = ${id}::uuid and removed_at is null`;
		// A delivery that has not gone out yet is dropped: the other instance never receives the
		// words at all. Blanking it instead would send a body the peer refuses as malformed, and
		// the row would sit in the queue refused.
		await tx`
			delete from peer_outbox
			where refused_at is null and req->>'op' = 'peer.message' and req->'message'->>'id' = ${id}`;
	});
	return await messageById(sql, id);
}

/**
 * Notes that the instance `by` is of removed its copy of this message. Nothing of this instance's
 * copy is touched: a removal never crosses, so what is recorded is only that the other side no
 * longer holds the text, for the people here to act on as they see fit.
 */
export async function noteRemovedElsewhere(sql: SQL, channel: string, id: string, by: Principal, at: Date): Promise<Message | null> {
	// The other instance says when it removed its copy, and a clock ahead of this one — or a peer
	// that simply says 2099 — must not date the notice into the future for every reader here.
	const when = at.getTime() > Date.now() ? new Date() : at;
	const rows: { id: string }[] = await sql`
		update messages set elsewhere_at = ${when}, elsewhere_by = ${by.id}::uuid
		where id = ${id}::uuid and channel = ${channel} and elsewhere_at is null
		returning id`;
	if (rows.length === 0) return null;
	return await messageById(sql, id);
}

/** One message by id, whatever channel it is in. For what was just written here. */
export async function messageById(sql: SQL, id: string): Promise<Message> {
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
		where m.id = ${id}::uuid`;
	const [row] = rows;
	if (!row) throw new KnowError(`unknown message ${id}`);
	return toMessage(row);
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
			`only the creator of #${req.channel} (${found.creator}) or a person can change its scope; ` +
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
 * conversation has seen it. `id` is given when the message already has one, because another
 * instance was told of it first.
 */
async function insertMessage(
	sql: SQL,
	caller: Caller,
	channel: string,
	body: string,
	options: { about?: About; entry?: string; read: boolean; id?: string },
): Promise<Message> {
	const me = caller.principal.id;
	const request = options.about?.request ?? null;
	const task = options.about?.task ?? null;
	const entry = options.entry ?? null;
	// The instance's own words: knowd's agent here, whose handle is reserved, so nothing a client
	// connects as can produce one.
	const system = caller.principal.handle === KNOWD_HANDLE && caller.principal.home === null;
	const rows: InsertedRow[] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${MESSAGE_LOCK})`;
		return tx`
			with posted as (
				insert into messages (id, channel, body, created_by, session_id, request, task, entry, system)
				values (coalesce(${options.id ?? null}::uuid, gen_random_uuid()), ${channel}, ${body}, ${me}::uuid,
					${caller.session}, ${request}::uuid, ${task}::uuid, ${entry}::uuid, ${system}::boolean)
				returning id, seq, created_at
			), marked as (
				insert into channel_reads (channel, principal_id, read_seq)
				select ${channel}, ${me}::uuid, posted.seq from posted where ${options.read}::boolean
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
		entry,
		// Recorded with the message: only knowd's own agent, whose handle no session may take and
		// which is never renamed, writes the instance's own notices, and what one was when it was
		// written it stays.
		system,
		removed: null,
		removed_elsewhere: null,
	};
}

/**
 * A message another instance delivered: appended under the id it has there, so a repeated
 * delivery adds nothing (null then). The author's read position is its home's business. `task`:
 * the task of this instance it announces.
 */
export async function receiveMessage(
	sql: SQL,
	m: { id: string; channel: string; body: string; author: Principal; session: string; task?: string },
): Promise<Message | null> {
	const task = m.task ?? null;
	const rows: InsertedRow[] = await sql.begin(async tx => {
		await tx`select pg_advisory_xact_lock(${MESSAGE_LOCK})`;
		return tx`
			insert into messages (id, channel, body, created_by, session_id, task)
			values (${m.id}::uuid, ${m.channel}, ${m.body}, ${m.author.id}::uuid, ${m.session}, ${task}::uuid)
			on conflict (id) do nothing
			returning id, seq, created_at`;
	});
	const [row] = rows;
	if (!row) return null;
	return {
		id: row.id,
		seq: Number(row.seq),
		channel: m.channel,
		body: m.body,
		created_by: m.author,
		session: m.session,
		created_at: row.created_at.toISOString(),
		request: null,
		task,
		entry: null,
		// What another instance delivered is that instance's, never this one's own voice; its own
		// notices reach us as messages of its knowd, which is a principal of another home here.
		system: false,
		removed: null,
		removed_elsewhere: null,
	};
}

/**
 * Whether the caller may post `req`, and the channel it goes to. A topic channel takes messages
 * from sessions that joined it: one that has not would never be pushed the replies, and a member
 * the scope no longer admits cannot post either. A direct channel takes them from its
 * participants. A person may post in any channel as it is: people watch everything, and can step
 * into any conversation.
 *
 * A shared entry must be one the poster can read: an agent that only holds a stub has nothing to
 * say about it. What each reader then sees of it is decided by the entry's scope, as ever.
 */
export async function checkPost(sql: SQL, caller: Caller, req: Req<"channel.post">): Promise<FoundRow> {
	const channel = await requireReadable(sql, caller, req.channel);
	if (channel.kind !== "direct" && !channel.member && caller.principal.kind !== "user") {
		throw new KnowError(`you have not joined #${req.channel}; join it first so replies reach you, then post again`);
	}
	if (req.entry === undefined) {
		if (req.body === "") {
			throw new KnowError(
				"a message needs a `body`, or an `entry` to share (then the body may be empty); this one has neither",
			);
		}
	} else if (!(await entryAccess(sql, req.entry, caller.principal)).readable) {
		throw new KnowError(
			`entry ${req.entry} is outside your scope, so you cannot share it; request access to it and wait for the answer, or describe what you need in the message instead`,
		);
	}
	return channel;
}

/**
 * Posts what {@link checkPost} allowed, under `id` when the message already has one. A person who
 * writes in a conversation of their agents observes it from then on: what is posted there is
 * delivered to them until they stop ({@link observeChannel}), and writing in one they had stopped
 * takes it up again. Who takes part is not touched, so the channel is the same channel under the
 * same name before and after.
 */
export async function commitPost(
	sql: SQL,
	caller: Caller,
	req: Req<"channel.post">,
	channel: FoundRow,
	id?: string,
): Promise<Posted> {
	if (channel.kind === "direct" && caller.principal.kind === "user") await startObserving(sql, req.channel, caller.principal.id);
	return {
		message: await insertMessage(sql, caller, req.channel, req.body, { entry: req.entry, read: true, id }),
		direct: channel.kind === "direct",
		participants: channel.participants,
	};
}

/**
 * Posts `body` as the caller in the direct channel between it and the principal `to`, which is
 * made on first use: how the daemon tells one principal something on behalf of another. `about`
 * names what the message announces or answers. The caller did not write it in the channel, so it
 * says nothing about how far the caller has read there. `id`: the id the message is to have,
 * when another instance is told of it under that id.
 */
export async function sendDirect(sql: SQL, from: Caller, to: string, body: string, about?: About, id?: string): Promise<Posted> {
	const channel = await openDirect(sql, from.principal, [to]);
	return {
		message: await insertMessage(sql, from, channel.name, body, { about, read: false, id }),
		direct: true,
		participants: channel.participants,
	};
}

/**
 * Whether the direct channel `name` is one knowd opened: a notice channel, in which there is
 * nobody to read an answer. Used to warn whoever posts into one. Who takes part does not say it
 * — knowd is a party to no other conversation, and a channel someone else opened is theirs.
 */
export async function noticeChannel(sql: SQL, name: string | null): Promise<boolean> {
	if (name === null) return false;
	const rows: { name: string }[] = await sql`
		select c.name from channels c join principals p on p.id = c.created_by
		where c.name = ${name} and c.kind = 'direct' and p.handle = ${KNOWD_HANDLE} and p.home is null`;
	return rows.length > 0;
}

/**
 * What whoever writes into a notice channel is told, whether they post there (`channel.post`) or
 * answer the inbox item the notice made (`inbox.respond`): the words are kept, and read by
 * whoever reads along, but knowd is not listening for them.
 */
export const NOTICE_POST_WARNING = `${KNOWD_HANDLE} is knowd itself: this channel carries its notices and nothing there reads an answer. What you wrote is kept and whoever reads along sees it; act on the task or the request the notice names instead.`;

/** Row shape of the message select lists below. */
interface MessageRow extends PrincipalColumns {
	id: string;
	removed_at: Date | null;
	removed_by: Principal | null;
	elsewhere_at: Date | null;
	elsewhere_by: Principal | null;
	seq: string;
	channel: string;
	body: string;
	created_at: Date;
	session_id: string;
	request: string | null;
	entry: string | null;
	task: string | null;
	system: boolean;
}

function toMessage(r: MessageRow): Message {
	const created_by = toPrincipal(r);
	return {
		id: r.id,
		seq: Number(r.seq),
		channel: r.channel,
		body: r.body,
		created_by,
		session: r.session_id,
		created_at: r.created_at.toISOString(),
		request: r.request,
		task: r.task,
		entry: r.entry,
		system: r.system,
		removed: r.removed_at === null || r.removed_by === null ? null : { by: r.removed_by, at: r.removed_at.toISOString() },
		removed_elsewhere: r.elsewhere_at === null || r.elsewhere_by === null ? null : { by: r.elsewhere_by, at: r.elsewhere_at.toISOString() },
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
 * Replay path of a topic channel's feed and of the owner's: what has not been sent yet, in log
 * order. The scope is checked here, on every read, so a member the channel's scope stops
 * admitting stops receiving. A direct channel is part of the owner's by the rule their channel
 * list counts unread by ({@link listChannels}): what they decided about the conversation where
 * they decided anything, and otherwise whether they take part in it — and from when they took
 * observing up, never further back. This is the half of what a session is sent that it did not
 * ask for, so a conversation of their agents they only read along in delivers nothing here;
 * reading one is another matter and stays open to them (`channel.history`, `activity.list`).
 * An agent is sent the direct channels it takes part in through its inbox ({@link inboxAfter}),
 * from where it has read each of them.
 */
export async function messagesAfter(sql: SQL, q: MessageReplay): Promise<Message[]> {
	const channel = q.channel ?? null;
	const notSession = q.notSession ?? null;
	const owner = q.reader.kind === "user";
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
			join channels c on c.name = m.channel
		where m.seq > ${q.afterSeq}
			and (
				c.kind = 'topic'
				or (${owner}::boolean and (
					coalesce(
						(select co.observing from channel_observers co where co.channel = c.name and co.principal_id = ${q.reader.id}::uuid),
						exists (select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = ${q.reader.id}::uuid)
					)
					and not exists (
						select 1 from channel_observers co
						where co.channel = c.name and co.principal_id = ${q.reader.id}::uuid and m.created_at < co.since
					)
				))
			)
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
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from channel_participants cp
			join messages m on m.channel = cp.channel
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
		where cp.principal_id = ${q.principal}::uuid and m.created_by <> ${q.principal}::uuid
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
	const scopes = q.scopes ? sql.array(q.scopes, "TEXT") : null;
	const text = q.text ?? null;
	const before = q.when.before ?? null;
	const instant = q.when.instant ?? null;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
			join channels c on c.name = m.channel
		where know_can_read_channel(c, ${reader.id})
			and (${before}::text is null or m.created_at < ${before}::text::timestamptz)
			and (${instant}::text is null or (m.created_at >= ${instant}::text::timestamptz
				and m.created_at < ${instant}::text::timestamptz + interval '1 millisecond'))
			and (${by}::text[] is null or m.created_by = any(${by}::text[]::uuid[]))
			and (${scopes}::text[] is null or (c.kind = 'topic' and c.scope && ${scopes}::text[]))
			and (${text}::text is null or m.search @@ websearch_to_tsquery('english', ${text}) or exists (
				select 1 from entry_revisions r join entries en on en.id = r.entry_id
				where r.entry_id = m.entry and r.current
					and to_tsvector('english', r.title) @@ websearch_to_tsquery('english', ${text})
					and know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${reader.id})
			))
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
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
		where m.channel = ${req.channel} and (${before}::bigint is null or m.seq < ${before})
		order by m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage).reverse();
}

/**
 * Best match first, then newest. One channel, or every channel the caller may read. A message
 * that shares an entry is also found by the entry's current title, for a caller in the entry's
 * scope only: to anyone else the title is content they may not learn, not even by what it matches.
 */
export async function searchMessages(sql: SQL, caller: Caller, req: Req<"channel.search">): Promise<Message[]> {
	if (req.channel !== undefined) await requireReadable(sql, caller, req.channel);
	const channel = req.channel ?? null;
	const me = caller.principal.id;
	// Two indexed lookups instead of one `or`: the body side uses the search index, the title side
	// visits only the messages that share an entry.
	const rows: MessageRow[] = await sql`
		with wanted as (
			select websearch_to_tsquery('english', ${req.text}) as query
		), hits as (
			select s.id, ts_rank(s.search, w.query) as rank
			from messages s cross join wanted w
			where s.search @@ w.query and s.removed_at is null
			union all
			select s.id, ts_rank(to_tsvector('english', r.title), w.query) as rank
			from messages s
				cross join wanted w
				join entries en on en.id = s.entry
				join entry_revisions r on r.entry_id = en.id and r.current
			where s.entry is not null and s.removed_at is null
				and to_tsvector('english', r.title) @@ w.query
				and know_can_read_entry(en.scope, en.created_by, en.id, en.type_name, ${me})
		), best as (
			select id, max(rank) as rank from hits group by id
		)
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from best b
			join messages m on m.id = b.id
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
			join channels c on c.name = m.channel
		where know_can_read_channel(c, ${me})
			and (${channel}::text is null or m.channel = ${channel})
		order by b.rank desc, m.seq desc
		limit ${req.limit}`;
	return rows.map(toMessage);
}

/** Row shape of the count in {@link sharedMessages}. */
interface TotalRow {
	total: number;
}

/**
 * Where an entry was shared. The count covers every channel, the messages only the channels the
 * caller may read. Open to whoever can name the entry, in its scope or not, as `entry.get` is:
 * a stub already says the entry exists, and how often it was shared says nothing of its content.
 */
export async function sharedMessages(
	sql: SQL,
	caller: Caller,
	req: Req<"entry.shared">,
): Promise<Results["entry.shared"]> {
	await entryAccess(sql, req.id, caller.principal);
	const totals: TotalRow[] = await sql`select count(*)::int as total from messages where entry = ${req.id}`;
	const rows: MessageRow[] = await sql`
		select m.id, m.seq, m.channel, m.body, m.created_at, m.session_id, m.request, m.task, m.entry, m.system,
			m.removed_at, know_principal(rb) as removed_by,
			m.elsewhere_at, know_principal(eb) as elsewhere_by,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner
		from messages m
			join principals p on p.id = m.created_by
			left join principals rb on rb.id = m.removed_by
			left join principals eb on eb.id = m.elsewhere_by
			join channels c on c.name = m.channel
		where m.entry = ${req.id} and know_can_read_channel(c, ${caller.principal.id})
		order by m.seq desc
		limit ${req.limit}`;
	return { total: totals[0]?.total ?? 0, messages: rows.map(toMessage) };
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
		select c.name, ${me}::uuid, latest.seq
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
