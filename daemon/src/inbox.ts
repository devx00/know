/**
 * What arrives for a person and what they can do about it: the inbox, blocks, the notifications
 * a notifier on their machine is sent, and the hand-offs a session starter there picks up.
 * knowd decides what waits for whom and what can be done; showing it and starting sessions is
 * for what runs on the host.
 */

import type {
	Block,
	ContactRequest,
	Handoff,
	InboxItem,
	Message,
	Notification,
	NotifyAction,
	PeerRequest,
	PeerResults,
	Principal,
	Request,
} from "@know/protocol";
import { asksPerson, isKnowdPrincipal, KNOWD_HANDLE, noticeTitle, PEER_PROTOCOL } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { observingOf } from "./channels.ts";
import { actorOf, type Peering, tell } from "./crossing.ts";
import * as discovery from "./discovery.ts";
import type { Posted } from "./hub.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { resolvePrincipal } from "./scopes.ts";
import { KnowError } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

// ─── Items ──────────────────────────────────────────────────────────────────────────────────

/** The select list every read of inbox items shares; `last` is built as a {@link Message}. */
const ITEM = `
	select i.id, know_principal(f) as "for", know_principal(fr) as "from", i.channel, i.messages, i.state,
		i.created_at, i.updated_at, case when h.id is not null then know_principal(h) end as handed_to, i.handoff, i.prompt, i.asks,
		jsonb_build_object('id', m.id, 'seq', m.seq, 'channel', m.channel, 'body', m.body, 'created_by', know_principal(a),
			'session', m.session_id,
			'created_at', to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
			'request', m.request, 'task', m.task, 'entry', m.entry, 'system', m.system,
			'removed', case when m.removed_at is not null then jsonb_build_object('by', know_principal(rb), 'at', m.removed_at) end,
			'removed_elsewhere', case when m.elsewhere_at is not null then jsonb_build_object('by', know_principal(eb), 'at', m.elsewhere_at) end) as last
	from inbox_items i
		join principals f on f.id = i.principal_id
		join principals fr on fr.id = i.from_principal
		left join principals h on h.id = i.handed_to
		join messages m on m.channel = i.channel and m.seq = i.last_seq
		join principals a on a.id = m.created_by
		left join principals rb on rb.id = m.removed_by
		left join principals eb on eb.id = m.elsewhere_by`;

/** Row shape of {@link ITEM}. */
interface ItemRow {
	id: string;
	for: Principal;
	from: Principal;
	channel: string;
	messages: number;
	state: InboxItem["state"];
	created_at: Date;
	updated_at: Date;
	handed_to: Principal | null;
	handoff: string | null;
	prompt: string | null;
	/** Null until the rule was applied to it; see {@link decide}. */
	asks: boolean | null;
	last: Message;
}

function toItem(r: ItemRow): InboxItem {
	return {
		id: r.id,
		for: r.for,
		channel: r.channel,
		from: r.from,
		messages: r.messages,
		last: r.last,
		state: r.state,
		created_at: r.created_at.toISOString(),
		updated_at: r.updated_at.toISOString(),
		handed_to: r.handed_to,
		handoff: r.handoff,
		prompt: r.prompt,
		// Undecided counts as asking: an item is never quietly taken off a person's hands by a read
		// that could not decide it.
		asks: r.asks !== false,
	};
}

/** An item by id, whoever it is for: for what was just changed and is read back. */
export async function itemOf(sql: SQL, id: string): Promise<InboxItem> {
	const rows: ItemRow[] = await decide(sql, await sql`${sql.unsafe(ITEM)} where i.id = ${id}::uuid`);
	const [row] = rows;
	if (!row) throw new Error(`inbox item ${id} was not read back`);
	return toItem(row);
}

export async function listInbox(sql: SQL, caller: Caller, req: Req<"inbox.list">): Promise<InboxItem[]> {
	peers.requirePerson(caller, "read an inbox");
	const rows: ItemRow[] = await decide(
		sql,
		await sql`
			${sql.unsafe(ITEM)}
			where i.principal_id = ${caller.principal.id}::uuid and (${req.state === "all"}::boolean or i.state = 'new')
			order by i.updated_at desc, i.id
			limit ${req.limit}`,
	);
	return rows.map(toItem);
}

/** The caller's own item that still waits for them; throws for one that does not exist for them or was dealt with. */
export async function openItem(sql: SQL, caller: Caller, id: string): Promise<InboxItem> {
	peers.requirePerson(caller, "deal with what is in an inbox");
	const rows: ItemRow[] = await decide(sql, await sql`${sql.unsafe(ITEM)} where i.id = ${id}::uuid and i.principal_id = ${caller.principal.id}::uuid`);
	const [row] = rows;
	if (!row) throw new KnowError(`unknown inbox item ${id}; list what waits for you (inbox.list) for the right id`);
	if (row.state !== "new") {
		throw new KnowError(`inbox item ${id} was already ${row.state}; to write in that conversation anyway, post in #${row.channel} (channel.post)`);
	}
	return toItem(row);
}

// ─── What asks and what is only shown ───────────────────────────────────────────────────────

/** A principal as the rule knows it: who it is, whose it is, and whether it runs curation. */
export interface Party {
	id: string;
	kind: Principal["kind"];
	home: string | null;
	owner: string | null;
	/** The person the principal is. */
	person: string | null;
	/** The person the principal's owner is. */
	owner_person: string | null;
	/** Whether it is a curator (`note.curator`): what it writes to its person is curation reporting. */
	curator: boolean;
}

/** A {@link Party} built in SQL from the principal `p` and its owner `o`. */
function partyJson(p: string, o: string): string {
	return `jsonb_build_object('id', ${p}.id, 'kind', ${p}.kind, 'home', ${p}.home, 'owner', ${p}.owner, 'person', ${p}.person,
		'owner_person', ${o}.person, 'curator', ${p}.curator)`;
}

/** One message that reached one person of this instance, in the terms {@link asksOf} decides on. */
export interface Arrival {
	/** The person it reached. */
	person: Party;
	/** Who wrote it. */
	author: Party;
	/** Everyone in the conversation, the person among them. */
	inChannel: Party[];
	/** Whether this instance itself wrote it (`Message.system`): one of its own notices. */
	notice: boolean;
	/**
	 * Of a notice: whether the task it is about is assigned to the person **and this is the notice
	 * that put it to them**. What follows — a note on it, a change of its scope — is them being
	 * kept informed of what they already hold, and only shows.
	 */
	taskIsTheirs: boolean;
	/**
	 * Of a notice: whether the access request it announces is still open, is theirs to answer and
	 * is announced to them here for the first time.
	 */
	requestIsTheirs: boolean;
}

/**
 * Whether what arrived **asks** the person — it is addressed to them and leaves them something to
 * decide, so it waits for them, is counted as waiting and may interrupt them — or is only
 * **shown**: listed, read, counted as unread, and never waiting. The one place this is decided:
 * the web UI, the TUI, the `know` command, the notifier and the extension read `InboxItem.asks`
 * rather than each applying a test of its own.
 *
 * What asks: a message from someone else's principal in a conversation no agent of theirs takes
 * part in (it is theirs to answer); their own agent writing to them and nobody else; a notice of
 * this instance about a task assigned to them or about an access request of theirs that is still
 * open. A contact or link request, the digits of a pairing and a proposed write are not items at
 * all and ask by being what they are.
 *
 * What is shown: every other notice of this instance — a note or a completion on a task they did
 * not have assigned above all; what an agent of theirs is dealing with, which the person reads
 * along in; and what a curator reports, which is curation running, not somebody asking.
 *
 * **A message from another person's agent to an agent of theirs is shown.** Their agent is who it
 * is addressed to and who answers it; the person reads along, as they do in every conversation of
 * their agents. Nothing is lost by that: a principal of another instance cannot write to an agent
 * here at all until contact was granted, and that grant is a request, which does ask.
 */
export function asksOf(a: Arrival): boolean {
	const isSelf = (party: Party): boolean => party.id === a.person.id || (a.person.person !== null && party.person === a.person.person);
	const worksFor = (party: Party): boolean =>
		party.kind === "agent" && (party.owner === a.person.id || (a.person.person !== null && party.owner_person === a.person.person));
	// The instance telling its person what became of their tasks, their entries and their notes:
	// reading matter, except where it leaves them the decision.
	if (a.notice) return a.taskIsTheirs || a.requestIsTheirs;
	if (worksFor(a.author)) {
		if (a.author.curator) return false;
		// Their own agent, to them and to nobody else.
		return a.inChannel.every(party => party.id === a.author.id || isSelf(party));
	}
	return !a.inChannel.some(worksFor);
}

/**
 * Whether the item `i` still holds work of its person's that is open: a task assigned to them
 * that is neither done nor cancelled, or an access request of theirs still waiting for an
 * answer, announced by one of the messages the item gathered. An item is never closed or decided
 * against while this is true — a conversation that gathered two questions and had one answered
 * still holds the other.
 */
const OPEN_WORK = `
	exists (
		select 1 from messages w
		where w.channel = i.channel and w.seq between i.first_seq and i.last_seq and w.system
			and (
				exists (select 1 from tasks t where t.id = w.task and t.assignee = i.principal_id and t.status in ('open', 'claimed'))
				or exists (select 1 from access_requests r where r.id = w.request and r.status = 'pending' and r.requester <> i.principal_id)
			)
	)`;

/**
 * When the assignment a task now holds began, for the row aliased `t`: the latest `assigned`
 * event to whoever holds it. What a notice about a task asks is that assignment, not the task —
 * a task released, its item set aside and the same task assigned again puts a new question, and
 * only a notice from the current assignment onwards says that question has already been put.
 * `epoch` for an assignment older than the events, where every notice there is counts as before.
 */
const ASSIGNED_SINCE = `coalesce((
		select max(ev.at) from task_events ev
		where ev.task = t.id and ev.kind = 'assigned' and ev.assignee = t.assignee
	), 'epoch'::timestamptz)`;

/** The facts {@link decide} applies the rule to, for items a knowd that had no rule left behind. */
const UNDECIDED = `
	select i.id,
		${partyJson("pp", "po")} as person,
		${partyJson("ap", "ao")} as author,
		coalesce((select jsonb_agg(${partyJson("cp", "co")})
			from channel_participants c
				join principals cp on cp.id = c.principal_id
				left join principals co on co.id = cp.owner
			where c.channel = i.channel), '[]'::jsonb) as parties,
		m.system as notice,
		exists (
			select 1 from tasks t where t.id = m.task and t.assignee = i.principal_id
				and not exists (
					select 1 from messages e
					where e.channel = i.channel and e.task = m.task and e.system and e.seq < m.seq
						and e.created_at >= ${ASSIGNED_SINCE}
				)
		) as task_is_theirs,
		exists (
			select 1 from access_requests r where r.id = m.request and r.status = 'pending' and r.requester <> i.principal_id
				and not exists (select 1 from messages e where e.channel = i.channel and e.request = m.request and e.system and e.seq < m.seq)
		) as request_is_theirs,
		${OPEN_WORK} as holds_open_work
	from inbox_items i
		join principals pp on pp.id = i.principal_id
		left join principals po on po.id = pp.owner
		join messages m on m.channel = i.channel and m.seq = i.last_seq
		join principals ap on ap.id = m.created_by
		left join principals ao on ao.id = ap.owner`;

/** Row shape of {@link UNDECIDED}. */
interface UndecidedRow {
	id: string;
	person: Party;
	author: Party;
	parties: Party[];
	notice: boolean;
	task_is_theirs: boolean;
	request_is_theirs: boolean;
	holds_open_work: boolean;
}

/**
 * Decides the items among `rows` that an earlier knowd left undecided (migration 036), writes
 * down what the rule said and gives the rows that answer. Their latest message is what it is
 * applied to: that is the message the item is shown by, and the only one an item that gathered
 * several can be judged on now. This is how an item that waited before the rule, and that the
 * rule only shows, stops waiting: it is decided afresh, not deleted.
 *
 * An item that still holds open work of theirs is left undecided instead ({@link OPEN_WORK}),
 * which reads as asking ({@link toItem}): the latest message says nothing about the question an
 * earlier one put, and a rule that cannot see the whole item must not answer for it. It is
 * decided when the work it holds is finished and it is next read.
 */
async function decide(sql: SQL, rows: ItemRow[]): Promise<ItemRow[]> {
	const open = rows.filter(row => row.asks === null);
	if (open.length === 0) return rows;
	const facts: UndecidedRow[] = await sql`
		${sql.unsafe(UNDECIDED)}
		where i.id = any(${sql.array(
			open.map(row => row.id),
			"TEXT",
		)}::text[]::uuid[]) and i.asks is null`;
	for (const row of facts) {
		const asks = asksOf({
			person: row.person,
			author: row.author,
			inChannel: row.parties,
			notice: row.notice,
			taskIsTheirs: row.task_is_theirs,
			requestIsTheirs: row.request_is_theirs,
		});
		if (!asks && row.holds_open_work) continue;
		await sql`update inbox_items set asks = ${asks}::boolean where id = ${row.id}::uuid and asks is null`;
		for (const item of open) if (item.id === row.id) item.asks = asks;
	}
	return rows;
}

/**
 * Of a notice of this instance: what it leaves the person to decide. Nothing, for anything else.
 * A task of theirs and a request of theirs are put to them by the notice that announces them and
 * by that one alone; what follows about the same question — a note on the task, what became of
 * it — tells them how what they already hold stands, and is only shown.
 *
 * What has already been put is the **question**, not the task it is about ({@link
 * ASSIGNED_SINCE}): a task released and assigned again asks its assignee afresh, however often
 * that same task was noticed in that conversation before.
 */
async function noticeDecisions(sql: SQL, message: Message): Promise<{ assignee: string | null; asker: string | null }> {
	const nothing = { assignee: null, asker: null };
	if (!message.system || (message.task === null && message.request === null)) return nothing;
	const rows: { assignee: string | null; asker: string | null; told_before: boolean }[] = await sql`
		select t.assignee, r.requester as asker,
			exists (
				select 1 from messages e
				where e.channel = ${message.channel} and e.system and e.seq < ${message.seq}
					and ((e.task = t.id and e.created_at >= ${sql.unsafe(ASSIGNED_SINCE)}) or e.request = r.id)
			) as told_before
		from (values (1)) as one (x)
			left join tasks t on t.id = ${message.task}::uuid
			left join access_requests r on r.id = ${message.request}::uuid and r.status = 'pending'`;
	const [row] = rows;
	if (!row) return nothing;
	return row.told_before ? nothing : { assignee: row.assignee, asker: row.asker };
}

/**
 * A direct message committed here, whoever wrote it and wherever: opens or extends the inbox
 * item of each person of this instance it is for, and closes the item of the person who wrote
 * it. A message is FOR a person when someone else's principal wrote it in a conversation in
 * which no agent of theirs takes part, when their own agent wrote to them alone, or when they
 * observe the conversation; otherwise they are reading along with their agent and nothing of it
 * is theirs. A person observes a conversation they are no party to by having written in it
 * (`channel_observers`, migration 040), which is how what their agents say reaches them again.
 *
 * A notice knowd wrote is no different: told to an agent, it is the agent's to act on and its
 * person reads along; told to the person — of a task they created, of an entry of theirs
 * somebody asks for — it is theirs, and gathers in an item like any other message.
 *
 * Whether that item **waits** for them is {@link asksOf}'s to say; an item that gathers a message
 * that asks after one that did not asks from then on. What is **pushed** is decided per message
 * and not per conversation: a later message that only shows something is told in one line, though
 * the item it joined keeps waiting, so that a note on a task does not open a dialog again every
 * time until the item is set aside.
 */
export async function arrived(ctx: Peering, posted: Posted): Promise<void> {
	const { sql } = ctx;
	const { message } = posted;
	// Who it reaches: those who take part, except a person who stopped the conversation, and the
	// people who observe it — one who wrote in a conversation of their agents and is sent what is
	// said there from then on (`channel_observers`, migration 040).
	const decided = posted.direct ? await observingOf(sql, message.channel) : { observers: [], stopped: [] };
	const ids = [...new Set([...posted.participants, ...decided.observers, message.created_by.id])];
	const parties: Party[] = await sql`
		select p.id, p.kind, p.home, p.owner, p.person, o.person as owner_person, p.curator
		from principals p left join principals o on o.id = p.owner
		where p.id = any(${sql.array(ids, "TEXT")}::text[]::uuid[])`;
	const author = parties.find(party => party.id === message.created_by.id);
	if (!author) return;
	const inChannel = parties.filter(party => posted.participants.includes(party.id));
	const observing = new Set(decided.observers);
	const stopped = new Set(decided.stopped);
	const decisions = await noticeDecisions(sql, message);
	const reaches = parties.filter(
		party =>
			party.kind === "user" &&
			party.home === null &&
			!stopped.has(party.id) &&
			(posted.participants.includes(party.id) || observing.has(party.id)),
	);
	for (const person of reaches) {
		const isSelf = (party: Party): boolean => party.id === person.id || (person.person !== null && party.person === person.person);
		const worksFor = (party: Party): boolean =>
			party.kind === "agent" && (party.owner === person.id || (person.person !== null && party.owner_person === person.person));
		if (isSelf(author) && posted.machinery !== true) {
			// They wrote, here or on another of their instances: what waited for them is answered and read.
			await sql`
				insert into channel_reads (channel, principal_id, read_seq) values (${message.channel}, ${person.id}::uuid, ${message.seq})
				on conflict (channel, principal_id) do update set read_seq = greatest(channel_reads.read_seq, excluded.read_seq)`;
			const answered: { id: string }[] = await sql`
				update inbox_items set state = 'answered', updated_at = now()
				where principal_id = ${person.id}::uuid and channel = ${message.channel} and state = 'new'
				returning id`;
			for (const item of answered) await notifyItem(ctx, item.id);
			continue;
		}
		// A conversation they observe is theirs to receive: they said so by writing in it.
		const forThem =
			observing.has(person.id) ||
			(worksFor(author) ? inChannel.every(party => party.id === author.id || isSelf(party)) : !inChannel.some(worksFor));
		if (!forThem) continue;
		const asks = asksOf({
			person,
			author,
			inChannel,
			notice: message.system,
			taskIsTheirs: decisions.assignee !== null && decisions.assignee === person.id,
			requestIsTheirs: decisions.asker !== null && decisions.asker !== person.id,
		});
		const items: { id: string }[] = await sql`
			insert into inbox_items (principal_id, channel, from_principal, first_seq, last_seq, asks)
			values (${person.id}::uuid, ${message.channel}, ${author.id}::uuid, ${message.seq}, ${message.seq}, ${asks}::boolean)
			on conflict (principal_id, channel) where state = 'new' do update
				set last_seq = greatest(inbox_items.last_seq, excluded.last_seq), messages = inbox_items.messages + 1, updated_at = now(),
					asks = inbox_items.asks or excluded.asks
			returning id`;
		// Three-valued on purpose: an item an older knowd left undecided (null) that gathers a
		// message which only shows something stays undecided, for {@link decide} to answer with the
		// whole rule, rather than being set to shown here by a default nobody decided on.
		for (const item of items) await notifyItem(ctx, item.id, asks);
	}
}

/** Sets an open item aside, as `dismissed` or `handed`. */
async function close(sql: SQL, id: string, state: "dismissed" | "handed", handed?: { to?: string; handoff?: string; prompt?: string }): Promise<void> {
	await sql`
		update inbox_items
		set state = ${state}, updated_at = now(), handed_to = ${handed?.to ?? null}::uuid, handoff = ${handed?.handoff ?? null}::uuid,
			prompt = ${handed?.prompt ?? null}
		where id = ${id}::uuid and state = 'new'`;
}

/**
 * Closes what an access request left waiting once it is answered. The notice that announced it is
 * the one thing in an inbox that waits for an answer given elsewhere — with `know_access`, in the
 * web UI, by another person of this instance — and one answer settles it for everyone it was put
 * to, so an item that asked for it would otherwise wait for ever. The requester's own item is not
 * one of them: what they are told is the answer, not the question.
 *
 * An item that still holds open work of theirs stays open ({@link OPEN_WORK}): every notice to a
 * person gathers in the one item per conversation, so the item that announced this request may
 * hold a second request nobody has answered or a task assigned to them as well, and what was
 * answered here is not what those ask.
 */
export async function requestAnswered(ctx: Peering, request: string): Promise<void> {
	const closed: { id: string }[] = await ctx.sql`
		update inbox_items i set state = 'answered', updated_at = now()
		where i.state = 'new'
			and i.principal_id <> (select r.requester from access_requests r where r.id = ${request}::uuid)
			and exists (select 1 from messages m where m.channel = i.channel and m.request = ${request}::uuid and m.system)
			and not ${ctx.sql.unsafe(OPEN_WORK)}
		returning i.id`;
	for (const item of closed) await notifyItem(ctx, item.id);
}

/**
 * Why knowd is not a sender one can block. Its notices are the instance telling its person what
 * became of their own tasks and entries; a block would quietly stop that and leave nothing to
 * tell them it had.
 */
const KNOWD_NOT_BLOCKABLE = `${KNOWD_HANDLE} is knowd itself, which writes this instance's own notices about your tasks, your entries and who asks to read them: blocking it would silence your own instance and nothing would tell you so, which is why it is refused. Set the item aside without a block instead`;

export async function dismiss(ctx: Peering, caller: Caller, req: Req<"inbox.dismiss">): Promise<InboxItem> {
	const { sql } = ctx;
	const item = await openItem(sql, caller, req.id);
	if (req.block !== undefined) {
		const { what, for_seconds, reason } = req.block;
		const from = item.from;
		if (what === "instance" && from.home === null) {
			throw new KnowError(`${from.handle} is a principal of this instance, which cannot block itself: block the principal (\`what: "principal"\`)`);
		}
		await createBlock(sql, caller, {
			op: "block.create",
			...(what === "principal" ? { principal: from.id } : what === "person" ? { person: from.id } : { instance: from.home ?? undefined }),
			for_seconds,
			reason,
		});
	}
	await close(sql, item.id, "dismissed");
	await shareRead(ctx, caller, item.channel, item.last.seq, "dismissed");
	await notifyItem(ctx, item.id);
	return itemOf(sql, item.id);
}

/**
 * What an agent is told when a conversation is handed to it: who wrote, what, the person's own
 * instruction, and how to answer. The first lines are fixed, so that a client can read them:
 * `[hand-off] ...`, then `item:`, `from:`, `channel:`, `instruction:`, then a blank line.
 *
 * A notice of knowd's is not a conversation: nothing there reads an answer, so the agent is told
 * to act on what the notice names and to report back to the person instead.
 */
export async function briefOf(sql: SQL, caller: Caller, item: InboxItem, prompt: string | undefined): Promise<string> {
	const rows: { handle: string; body: string; created_at: Date }[] = await sql`
		select * from (
			select p.handle, m.body, m.created_at, m.seq
			from messages m join principals p on p.id = m.created_by
			where m.channel = ${item.channel} and m.seq <= ${item.last.seq}
			order by m.seq desc limit 10
		) recent order by seq`;
	const me = caller.principal.handle;
	const from = item.from.handle;
	const notice = isKnowdPrincipal(item.from);
	return [
		`[hand-off] ${me} hands you ${notice ? "a notice of this instance" : `a conversation with ${from}`} to deal with.`,
		`item: ${item.id}`,
		`from: ${from} (${item.from.id})`,
		`channel: ${item.channel}`,
		`instruction: ${prompt === undefined || prompt.trim() === "" ? "(none)" : prompt.replace(/\s*\n\s*/g, " ").trim()}`,
		"",
		...rows.map(row => `${row.handle} at ${row.created_at.toISOString()}: ${row.body}`),
		"",
		notice
			? `${from} is knowd itself and reads no answer: do what the notice asks for — the task, the request, the entry it names — and post what came of it in this channel, which is where ${me} reads it.`
			: `To answer ${from}, open your own conversation with them (channel.direct with ["${item.from.id}"]) and post there: you are not a participant of the original channel. To report back to ${me}, post in this channel.`,
	].join("\n");
}

/** Records that an item was given to an existing agent, which the caller has told by message. */
export async function handedTo(ctx: Peering, caller: Caller, item: InboxItem, to: Principal, prompt: string | undefined): Promise<InboxItem> {
	await close(ctx.sql, item.id, "handed", { to: to.id, prompt });
	await shareRead(ctx, caller, item.channel, item.last.seq, "handed");
	await notifyItem(ctx, item.id);
	return itemOf(ctx.sql, item.id);
}

// ─── Hand-offs to a new session ─────────────────────────────────────────────────────────────

const HANDOFF = `
	select h.id, h.item, know_principal(f) as "for", know_principal(fr) as "from", h.channel, h.brief, h.prompt, h.project, h.cwd,
		h.status, h.host, case when s.id is not null then know_principal(s) end as session, h.error, h.created_at
	from handoffs h
		join principals f on f.id = h.principal_id
		join principals fr on fr.id = h.from_principal
		left join principals s on s.id = h.session_principal`;

/** Row shape of {@link HANDOFF}. */
interface HandoffRow extends Omit<Handoff, "created_at"> {
	created_at: Date;
}

async function handoffById(sql: SQL, id: string): Promise<Handoff> {
	const rows: HandoffRow[] = await sql`${sql.unsafe(HANDOFF)} where h.id = ${id}::uuid`;
	const [row] = rows;
	if (!row) throw new Error(`hand-off ${id} was not read back`);
	return { ...row, created_at: row.created_at.toISOString() };
}

/** Hands an item to a session that does not exist yet: recorded for the host to start one, and pushed to whoever watches. */
export async function handToNewSession(ctx: Peering, caller: Caller, req: Req<"inbox.hand">): Promise<InboxItem> {
	const { sql, hub } = ctx;
	const item = await openItem(sql, caller, req.id);
	const brief = await briefOf(sql, caller, item, req.prompt);
	const created: { id: string }[] = await sql`
		insert into handoffs (item, principal_id, from_principal, channel, brief, prompt, project, cwd)
		values (${item.id}::uuid, ${caller.principal.id}::uuid, ${item.from.id}::uuid, ${item.channel}, ${brief},
			${req.prompt ?? null}, ${req.session?.project ?? null}, ${req.session?.cwd ?? null})
		returning id`;
	const id = created[0]?.id;
	if (id === undefined) throw new Error("hand-off insert returned no row");
	await close(sql, item.id, "handed", { handoff: id, prompt: req.prompt });
	await shareRead(ctx, caller, item.channel, item.last.seq, "handed");
	const handoff = await handoffById(sql, id);
	for (const session of hub.watchers("handoff")) {
		if (session.caller.principal.id === caller.principal.id) session.send({ push: "handoff", handoff });
	}
	await notifyItem(ctx, item.id);
	return itemOf(sql, item.id);
}

export async function listHandoffs(sql: SQL, caller: Caller, pendingOnly: boolean): Promise<Handoff[]> {
	peers.requirePerson(caller, "see the sessions to start for them");
	const rows: HandoffRow[] = await sql`
		${sql.unsafe(HANDOFF)}
		where h.principal_id = ${caller.principal.id}::uuid and (not ${pendingOnly}::boolean or h.status = 'pending')
		order by h.created_at desc limit 200`;
	return rows.map(row => ({ ...row, created_at: row.created_at.toISOString() }));
}

export async function claimHandoff(sql: SQL, caller: Caller, req: Req<"handoff.claim">): Promise<Handoff> {
	peers.requirePerson(caller, "take a hand-off");
	const taken: unknown[] = await sql`
		update handoffs set status = 'claimed', host = ${req.host}, updated_at = now()
		where id = ${req.id}::uuid and principal_id = ${caller.principal.id}::uuid and status = 'pending'
		returning id`;
	if (taken.length === 0) {
		const rows: { status: string; host: string | null }[] = await sql`
			select status, host from handoffs where id = ${req.id}::uuid and principal_id = ${caller.principal.id}::uuid`;
		const [known] = rows;
		throw new KnowError(
			known
				? `hand-off ${req.id} is ${known.status}${known.host ? ` (taken by ${known.host})` : ""}: another host has it, so start nothing for it`
				: `unknown hand-off ${req.id}; list those waiting for you (handoff.list)`,
		);
	}
	return handoffById(sql, req.id);
}

export async function reportHandoff(ctx: Peering, caller: Caller, req: Req<"handoff.report">): Promise<Handoff> {
	peers.requirePerson(caller, "report on a hand-off");
	const { sql } = ctx;
	if ((req.started === undefined) === (req.failed === undefined)) {
		throw new KnowError("say what became of the hand-off: `started` with the principal of the session that was started, or `failed` with why none was");
	}
	const session = req.started === undefined ? null : await resolvePrincipal(sql, req.started);
	const reported: { item: string }[] = await sql`
		update handoffs
		set status = ${session === null ? "failed" : "started"}, session_principal = ${session?.id ?? null}::uuid,
			error = ${req.failed ?? null}, updated_at = now()
		where id = ${req.id}::uuid and principal_id = ${caller.principal.id}::uuid and status = 'claimed'
		returning item`;
	const [done] = reported;
	if (!done) throw new KnowError(`hand-off ${req.id} is not one you have claimed; claim it first (handoff.claim), and report once`);
	if (session !== null) {
		await sql`update inbox_items set handed_to = ${session.id}::uuid, updated_at = now() where id = ${done.item}::uuid`;
	} else {
		// Nobody took it after all: it waits for the person again, unless the conversation has since opened a new item.
		await sql`
			update inbox_items i set state = 'new', handoff = null, updated_at = now()
			where i.id = ${done.item}::uuid and i.state = 'handed' and not exists (
				select 1 from inbox_items o where o.principal_id = i.principal_id and o.channel = i.channel and o.state = 'new')`;
	}
	await notifyItem(ctx, done.item);
	return handoffById(sql, req.id);
}

// ─── Read state across a person's instances ─────────────────────────────────────────────────

/**
 * Tells the caller's other instances how far they have read a conversation, and with `item`
 * that they set aside what waited for them there. Only for a person with a key, to the
 * instances of theirs that take part in the conversation.
 */
export async function shareRead(ctx: Peering, caller: Caller, channel: string, seq: number, item: "dismissed" | "handed" | null): Promise<void> {
	const { sql } = ctx;
	if (caller.principal.kind !== "user") return;
	const homes: { home: string }[] = await sql`
		select distinct o.home
		from principals me
			join principals o on o.person = me.person and o.home is not null
			join channels c on c.name = ${channel} and c.kind = 'direct'
		where me.id = ${caller.principal.id}::uuid and me.person is not null
			and (exists (select 1 from channel_participants cp where cp.channel = c.name and cp.principal_id = o.id)
				or exists (select 1 from channel_observers co where co.channel = c.name and co.principal_id = o.id))`;
	if (homes.length === 0) return;
	const read: { id: string }[] = await sql`
		select id from messages where channel = ${channel} and seq <= ${seq} order by seq desc limit 1`;
	const [upTo] = read;
	if (!upTo) return;
	const own = await peers.requireInstance(sql);
	const principals = await peers.describePrincipals(sql, own.id, [caller.principal.id], true);
	for (const { home } of homes) {
		const peer = await peers.peerById(sql, home);
		if (peer?.status !== "accepted") continue;
		await tell(ctx, peer, { op: "peer.read", channel, message: upTo.id, item, as: caller.principal.id, principals });
	}
}

/** Answers `peer.read`: the same person, on another of their instances, read this far. */
export async function answerRead(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.read">): Promise<PeerResults["peer.read"]> {
	const { sql } = ctx;
	const actor = await actorOf(sql, peer, req);
	const selves: { id: string }[] = await sql`
		select me.id from principals them join principals me on me.person = them.person and me.home is null
		where them.id = ${actor.id}::uuid and them.person is not null`;
	const [me] = selves;
	if (!me) {
		await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: `#${req.channel}`, allowed: false, reason: "not the same person as anyone here" });
		throw new PeerError("refused", `${actor.handle} is not proven to be a person of this instance, so what it has read says nothing here`);
	}
	// A conversation they take part in, or one of their agents' that they observe: both are theirs
	// to have read.
	const found: { seq: string }[] = await sql`
		select m.seq from messages m
		where m.id = ${req.message}::uuid and m.channel = ${req.channel}
			and (exists (select 1 from channel_participants cp where cp.channel = m.channel and cp.principal_id = ${me.id}::uuid)
				or exists (select 1 from channel_observers co where co.channel = m.channel and co.principal_id = ${me.id}::uuid))`;
	const [upTo] = found;
	if (!upTo) throw new PeerError("refused", `this instance holds no message ${req.message} in #${req.channel} that the person takes part in (yet)`);
	await sql`
		insert into channel_reads (channel, principal_id, read_seq) values (${req.channel}, ${me.id}::uuid, ${upTo.seq})
		on conflict (channel, principal_id) do update set read_seq = greatest(channel_reads.read_seq, excluded.read_seq)`;
	if (req.item !== null) {
		const closed: { id: string }[] = await sql`
			update inbox_items set state = ${req.item}, updated_at = now()
			where principal_id = ${me.id}::uuid and channel = ${req.channel} and state = 'new' and last_seq <= ${upTo.seq}
			returning id`;
		for (const item of closed) await notifyItem(ctx, item.id);
	}
	await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: `#${req.channel}${req.item === null ? "" : `: ${req.item}`}`, allowed: true });
	return {};
}

// ─── Blocks ─────────────────────────────────────────────────────────────────────────────────

const BLOCK = `
	select b.id, case when p.id is not null then know_principal(p) end as principal,
		case
			when s.id is not null then jsonb_build_object('id', s.id, 'name', s.name, 'known', true, 'seen', true)
			-- A key block on a person this instance does know: named as that person, not by their key.
			when b.person_key is not null and exists (select 1 from persons k where k.key = b.person_key)
				then (select jsonb_build_object('id', k.id, 'name', k.name, 'known', true, 'seen', true) from persons k where k.key = b.person_key)
			when b.person_key is not null then jsonb_build_object('id', b.person_key,
				-- A name a stranger chose for itself: kept to one line, since it is shown in terminals.
				-- No persons row here: the name is what the stranger called themselves in a certificate,
				-- not a name this instance gave them; seen says whether any report of that key arrived.
				'known', false,
				'seen', exists (select 1 from desk_reporters k where k.person_key = b.person_key),
				'name', coalesce((select regexp_replace(left(r.person_name, 200), '[[:cntrl:]]+', ' ', 'g') from desk_reporters r
					where r.person_key = b.person_key and r.person_name is not null order by r.last_seen desc, r.instance limit 1), left(b.person_key, 16)))
		end as person,
		case when pe.id is not null then jsonb_build_object('id', pe.id, 'name', pe.name) end as instance,
		b.reason, know_principal(c) as created_by, b.created_at, b.expires_at, b.lifted_at,
		(b.lifted_at is null and (b.expires_at is null or b.expires_at > now())) as active, b.with_agents
	from blocks b
		join principals c on c.id = b.created_by
		left join principals p on p.id = b.principal_id
		left join persons s on s.id = b.person
		left join peers pe on pe.id = b.instance`;

/** Row shape of {@link BLOCK}. */
interface BlockRow {
	id: string;
	principal: Principal | null;
	person: { id: string; name: string; known?: boolean; seen?: boolean } | null;
	instance: { id: string; name: string } | null;
	reason: string | null;
	created_by: Principal;
	created_at: Date;
	expires_at: Date | null;
	lifted_at: Date | null;
	active: boolean;
	with_agents: boolean;
}

function toBlock(r: BlockRow): Block {
	return {
		id: r.id,
		what: r.instance !== null ? "instance" : r.person !== null || r.with_agents ? "person" : "principal",
		principal: r.principal,
		person: r.person,
		instance: r.instance,
		reason: r.reason,
		created_by: r.created_by,
		created_at: r.created_at.toISOString(),
		expires: r.expires_at?.toISOString() ?? null,
		lifted_at: r.lifted_at?.toISOString() ?? null,
		active: r.active,
	};
}

/**
 * The whole person key `ref` names: itself when it is all 64 characters, otherwise the one key
 * this instance has seen that starts with it — from a person it knows or from a certificate shown
 * at the desk. Null when it is no key, and a refusal when its start fits several.
 */
async function personKeyLike(sql: SQL, ref: string): Promise<string | null> {
	if (/^[0-9a-f]{64}$/.test(ref)) return ref;
	const rows: { key: string }[] = await sql`
		select key from (
			select key from persons
			union select person_key as key from desk_reporters where person_key is not null
			union select person_key as key from desk_reports where person_key is not null
		) keys where key like ${`${ref}%`} order by key limit 3`;
	if (rows.length > 1) {
		const counted: { count: number }[] = await sql`
			select count(*)::int as count from (
				select key from persons
				union select person_key as key from desk_reporters where person_key is not null
				union select person_key as key from desk_reports where person_key is not null
			) keys where key like ${`${ref}%`}`;
		throw new KnowError(`${ref} is the start of ${counted[0]?.count ?? rows.length} person keys this instance has seen; give more of it, or the whole key (\`know desk reports\` shows them)`);
	}
	return rows[0]?.key ?? null;
}

export async function createBlock(sql: SQL, caller: Caller, req: Req<"block.create">): Promise<Block> {
	peers.requirePerson(caller, "block a sender");
	if ([req.principal, req.person, req.instance].filter(target => target !== undefined).length !== 1) {
		throw new KnowError("name exactly one thing to block: `principal`, `person` (with all their instances and agents) or `instance`");
	}
	let principal: string | null = null;
	let person: string | null = null;
	let personKey: string | null = null;
	let keyNamed: string | null = null;
	let instance: string | null = null;
	let withAgents = false;
	if (req.principal !== undefined) {
		const target = await resolvePrincipal(sql, req.principal);
		if (target.id === caller.principal.id) throw new KnowError("that is you; nothing was blocked");
		if (isKnowdPrincipal(target)) throw new KnowError(KNOWD_NOT_BLOCKABLE);
		principal = target.id;
	} else if (req.person !== undefined && /^[0-9a-f]{16,64}$/i.test(req.person) && (keyNamed = await personKeyLike(sql, req.person.toLowerCase())) !== null) {
		// A person key, whole or its start as `know desk admit --person` takes it: whom a certificate
		// proves, which is how a stranger's person is known at the desk. Nothing here has to be a
		// principal of theirs.
		personKey = keyNamed;
		const own: unknown[] = await sql`
			select 1 from persons s join principals p on p.person = s.id
			where s.key = ${personKey} and p.id = ${caller.principal.id}::uuid`;
		if (own.length > 0) throw new KnowError("that is your own person key; nothing was blocked");
	} else if (req.person !== undefined) {
		const target = await resolvePrincipal(sql, req.person);
		const rows: { person: string | null; self: string | null }[] = await sql`
			select coalesce(p.person, o.person) as person, case when p.kind = 'user' then p.id else p.owner end as self
			from principals p left join principals o on o.id = p.owner
			where p.id = ${target.id}::uuid`;
		person = rows[0]?.person ?? null;
		if (person === null) {
			// Without a person key nothing ties their instances together: the block is on the person as this instance knows them, with the agents that work for them.
			principal = rows[0]?.self ?? null;
			if (principal === null) {
				throw new KnowError(`${target.handle} is an agent that names no person it works for, so there is no person to block: block the agent itself (\`principal\`)`);
			}
			withAgents = true;
		}
		const mine: unknown[] = await sql`
			select 1 from principals where id = ${caller.principal.id}::uuid and (id = ${principal}::uuid or person = ${person}::uuid)`;
		if (mine.length > 0) throw new KnowError("that is you; nothing was blocked");
	} else if (req.instance !== undefined) {
		instance = (await peers.findPeer(sql, req.instance)).id;
	}
	const expires = req.for_seconds === undefined ? null : new Date(Date.now() + req.for_seconds * 1000);
	const created: { id: string }[] = await sql`
		insert into blocks (principal_id, person, person_key, instance, with_agents, reason, created_by, expires_at)
		values (${principal}::uuid, ${person}::uuid, ${personKey}, ${instance}, ${withAgents}, ${req.reason ?? null}, ${caller.principal.id}::uuid, ${expires})
		returning id`;
	const rows: BlockRow[] = await sql`${sql.unsafe(BLOCK)} where b.id = ${created[0]?.id ?? null}::uuid`;
	const [row] = rows;
	if (!row) throw new Error("block was not read back");
	return toBlock(row);
}

export async function listBlocks(sql: SQL, caller: Caller, req: Req<"block.list">): Promise<Block[]> {
	peers.requirePerson(caller, "see who is blocked");
	const rows: BlockRow[] = await sql`
		${sql.unsafe(BLOCK)}
		where ${req.all}::boolean or (b.lifted_at is null and (b.expires_at is null or b.expires_at > now()))
		order by b.created_at desc limit 500`;
	return rows.map(toBlock);
}

export async function liftBlock(sql: SQL, caller: Caller, id: string): Promise<Block> {
	peers.requirePerson(caller, "lift a block");
	await sql`update blocks set lifted_at = now() where id = ${id}::uuid and lifted_at is null`;
	const rows: BlockRow[] = await sql`${sql.unsafe(BLOCK)} where b.id = ${id}::uuid`;
	const [row] = rows;
	if (!row) throw new KnowError(`unknown block ${id}; list the blocks (block.list with \`all: true\`) for the right id`);
	return toBlock(row);
}

/**
 * The block on the person who holds `key`, if there is one: on the person row their key makes, or
 * on the key itself, which is how a person who is no principal here is blocked at all. A
 * certificate is what proves a key is theirs, so this is only asked once one was checked.
 */
export async function blockOnPersonKey(sql: SQL, key: string): Promise<{ what: Block["what"]; until: Date | null } | null> {
	const rows: { what: Block["what"]; until: Date | null }[] = await sql`
		select 'person' as what, b.expires_at as until
		from blocks b left join persons s on s.id = b.person
		where b.lifted_at is null and (b.expires_at is null or b.expires_at > now())
			and (s.key = ${key} or b.person_key = ${key})
		order by b.expires_at desc nulls first
		limit 1`;
	return rows[0] ?? null;
}

/**
 * The block that refuses what `acting` asks, if there is one: on it, on the person it is or
 * works for (`owner`: who it says it works for, when it is not known here), or (`from` given) on
 * the instance it comes from. Null when nothing blocks it.
 */
export async function blockOn(sql: SQL, from: string | null, acting: string | null, owner: string | null): Promise<{ what: Block["what"]; until: Date | null } | null> {
	const rows: { what: Block["what"]; until: Date | null }[] = await sql`
		with them as (
			select p.id, p.person from principals p
			where p.id = ${acting}::uuid or p.id = ${owner}::uuid or p.id = (select a.owner from principals a where a.id = ${acting}::uuid)
		)
		select case when b.instance is not null then 'instance' when b.person is not null or b.with_agents then 'person' else 'principal' end as what,
			b.expires_at as until
		from blocks b
		where b.lifted_at is null and (b.expires_at is null or b.expires_at > now())
			and (b.instance = ${from}::text
				or b.principal_id = ${acting}::uuid
				or (b.with_agents and (b.principal_id = ${owner}::uuid or b.principal_id in (select id from them)))
				or b.person in (select person from them where person is not null)
				-- A block made by person key, on a person this instance also knows as a principal.
				or exists (select 1 from persons s where s.key = b.person_key and s.id in (select person from them where person is not null)))
		order by b.expires_at desc nulls first
		limit 1`;
	return rows[0] ?? null;
}

// ─── Notifications ──────────────────────────────────────────────────────────────────────────

const SECONDS = { name: "for_seconds", kind: "seconds", label: "Block for (empty: until lifted)", required: false } as const;

/**
 * One item as a notification. `asks` is the decision for the message this notification is about;
 * it is the item's own ({@link asksPerson}) wherever a notification stands for the item as a
 * whole. The two part when a message that only shows something arrives in a conversation that
 * waits: the item keeps waiting, and that message is told in one line and asks nothing again.
 */
function itemNotification(item: InboxItem, asks: boolean = asksPerson(item)): Notification {
	const id = item.id;
	// A notice is the instance speaking: there is nobody to reply to, nobody to hand the answering
	// of it to and nobody to block, so only setting it aside and reading it are offered.
	const notice = isKnowdPrincipal(item.from);
	const reply: NotifyAction = {
		id: "respond",
		label: "Reply",
		op: "inbox.respond",
		params: { id },
		inputs: [{ name: "body", kind: "text", label: `Your reply to ${item.from.handle}`, required: true }],
	};
	const block: NotifyAction = {
		id: "block",
		label: "Dismiss and block the sender",
		op: "inbox.dismiss",
		params: { id, block: { what: "principal" } },
		inputs: [{ ...SECONDS, name: "block.for_seconds" }],
	};
	const hand: NotifyAction = {
		id: "hand",
		label: "Hand to an agent",
		op: "inbox.hand",
		params: { id },
		inputs: [
			{ name: "to", kind: "principal", label: "Agent (empty: a new session)", required: false },
			{ name: "prompt", kind: "text", label: "Instruction", required: false },
		],
	};
	// What is only shown to the person offers nothing to answer: a notifier says it in one line, or
	// leaves it to the inbox. What asks offers the choices below.
	const actions: NotifyAction[] =
		item.state !== "new" || !asks
			? []
			: [
					...(notice ? [] : [reply]),
					{ id: "dismiss", label: "Dismiss", op: "inbox.dismiss", params: { id }, inputs: [] },
					...(notice ? [] : [block, hand]),
					{ id: "open", label: "Read the conversation", op: "channel.history", params: { channel: item.channel }, inputs: [] },
				];
	return {
		id,
		kind: "message",
		for: item.for,
		from: item.from,
		// Every notice to a person gathers in one item, so naming the sender would read the same each
		// time: what the latest notice says happened is what tells one item from another.
		title: notice ? noticeTitle(item.last.body) : `${item.from.handle} wrote to you${item.messages > 1 ? ` (${item.messages} messages)` : ""}`,
		body: item.last.body,
		at: item.updated_at,
		item,
		request: null,
		actions,
		asks,
	};
}

function requestNotification(request: ContactRequest, person: Principal): Notification {
	const { id } = request;
	const who = request.from?.handle ?? `the instance ${request.peer.name}`;
	const actions: NotifyAction[] =
		request.status !== "pending"
			? []
			: [
					{ id: "accept", label: "Accept", op: "contact.resolve", params: { id, accept: true }, inputs: [] },
					{ id: "decline", label: "Decline", op: "contact.resolve", params: { id, accept: false }, inputs: [] },
					{ id: "block", label: "Block the instance", op: "block.create", params: { instance: request.peer.id }, inputs: [SECONDS] },
				];
	// The digits are this person's to hand over, by whatever way they and the other person already have.
	const code =
		request.confirmation === null
			? ""
			: request.confirmed
				? "\nThey have entered the code."
				: `\nGive them this code if you want them linked: ${request.confirmation}. Say it by another way than this request came, and never to an agent. Nothing is in effect until they enter it.${request.wrong_tries > 0 ? ` ${request.wrong_tries} wrong ${request.wrong_tries === 1 ? "try" : "tries"} so far; at five the request is closed.` : ""}`;
	return {
		id,
		kind: "request",
		for: person,
		from: request.from,
		title: request.to === null ? `${who} asks to link ${request.peer.name} with this instance` : `${who} asks to contact ${request.to.handle}`,
		body: `${request.note ?? ""}${code}`,
		at: request.resolved_at ?? request.created_at,
		item: null,
		request,
		actions,
	};
}

/**
 * Tells the people of this instance that a linked instance and this one no longer fit: which of
 * the two is behind, and that updating it puts everything back. Raised once per peer and per
 * pair of versions (`peers.noteOutdated` decides that), so a peer that keeps trying does not
 * keep telling.
 */
export async function notifyOutdated(ctx: Peering, peer: string): Promise<void> {
	const row = await peers.peerById(ctx.sql, peer);
	if (!row || row.outdated_side === null) return;
	const theirs = peers.speaksOf(row);
	const old = row.outdated_side === "them" ? row.name : "this instance";
	const title =
		row.outdated_side === "them"
			? `${row.name} runs a version of Know this instance no longer answers`
			: `${row.name} no longer answers this instance: Know here is too old for it`;
	for (const session of ctx.hub.watchers("notify")) {
		session.send({
			push: "notify",
			notification: {
				id: `outdated:${row.id}`,
				kind: "outdated",
				for: session.caller.principal,
				from: null,
				title,
				body: `${row.name} speaks version ${theirs.protocol} of the instance protocol and answers ${theirs.min} and up; this instance speaks ${PEER_PROTOCOL} and answers ${peers.MIN_PEER} and up. Requests between the two are refused until Know on ${old} is updated — the link, the grants and everything recorded stay as they are. docs/backups.md has the steps; tell the other instance's owner if it is theirs.`,
				at: new Date().toISOString(),
				item: null,
				request: null,
				actions: [{ id: "peers", label: "Show the instance", op: "peer.list", params: {}, inputs: [] }],
			},
		});
	}
}

/**
 * Tells the people of this instance that another instance wants a code from them: its owner
 * gives the digits to one of them, who enters them here. False when nobody is watching.
 */
export async function notifyCode(ctx: Peering, peer: string): Promise<boolean> {
	const watchers = ctx.hub.watchers("notify");
	const row = await peers.peerById(ctx.sql, peer);
	if (!row) return false;
	for (const session of watchers) {
		session.send({
			push: "notify",
			notification: {
				id: row.id,
				kind: "code",
				for: session.caller.principal,
				from: null,
				title: `${row.name} wants a code before it links with this instance`,
				body: "Its owner has six digits for you. Ask them for the digits by a way the two of you already have, and enter them here; they are never sent between the instances, and no agent should be asked for them.",
				at: new Date().toISOString(),
				item: null,
				request: null,
				actions: [
					{
						id: "confirm",
						label: "Enter the code",
						op: "peer.confirm",
						params: { peer: row.id },
						inputs: [{ name: "code", kind: "text", label: "The six digits their owner gave you", required: true }],
					},
				],
			},
		});
	}
	return watchers.length > 0;
}

/** A proposed write as a notification; see {@link notifyProposal}. */
interface ProposalNote {
	id: string;
	from: Principal;
	entry: string;
	title: string;
	change: string | null;
	pending: boolean;
	at: string;
}

function proposalNotification(note: ProposalNote, person: Principal): Notification {
	const { id } = note;
	const actions: NotifyAction[] = !note.pending
		? []
		: [
				{ id: "accept", label: "Accept", op: "proposal.resolve", params: { id, accept: true }, inputs: [] },
				{ id: "decline", label: "Reject", op: "proposal.resolve", params: { id, accept: false }, inputs: [{ name: "reason", kind: "text", label: "Reason", required: true }] },
				{ id: "open", label: "Read the proposal", op: "proposal.list", params: { entry: note.entry, status: "all" }, inputs: [] },
			];
	return {
		id,
		kind: "proposal",
		for: person,
		from: note.from,
		title: `${note.from.handle} proposes ${note.change === null ? "a new entry" : "a change"}: ${note.title}`,
		body: note.change ?? "",
		at: note.at,
		item: null,
		request: null,
		actions,
	};
}

/**
 * Tells the item's person, on the sessions that watch for it, how the item stands now. `asks` is
 * the decision for the message this is about ({@link asksOf}), where one message prompted it:
 * what only shows something is told in one line even where the item it joins waits for an answer.
 */
export async function notifyItem(ctx: Peering, id: string, asks?: boolean): Promise<void> {
	const watchers = ctx.hub.watchers("notify");
	if (watchers.length === 0) return;
	const item = await itemOf(ctx.sql, id);
	for (const session of watchers) {
		if (session.caller.principal.id === item.for.id) session.send({ push: "notify", notification: itemNotification(item, asks) });
	}
}

/** Tells every watching person how a request of another instance stands: any of them may answer it. */
export async function notifyRequest(ctx: Peering, id: string): Promise<void> {
	const watchers = ctx.hub.watchers("notify");
	if (watchers.length === 0) return;
	const [request] = await peers.contactRequests(ctx.sql, { id, pendingOnly: false });
	if (!request) return;
	for (const session of watchers) session.send({ push: "notify", notification: requestNotification(request, session.caller.principal) });
}

/** Tells every watching person how a proposed write stands. */
export function notifyProposal(ctx: Peering, note: ProposalNote): void {
	for (const session of ctx.hub.watchers("notify")) {
		session.send({ push: "notify", notification: proposalNotification(note, session.caller.principal) });
	}
}

/** What waits for the caller now: what `notify.watch` answers before it pushes. */
export async function waiting(sql: SQL, caller: Caller): Promise<Notification[]> {
	peers.requirePerson(caller, "be notified");
	const me = caller.principal;
	const items: ItemRow[] = await decide(
		sql,
		await sql`${sql.unsafe(ITEM)} where i.principal_id = ${me.id}::uuid and i.state = 'new' order by i.updated_at desc limit 100`,
	);
	const requests = await peers.contactRequests(sql, { pendingOnly: true });
	const proposals: { id: string; from: Principal; entry_id: string; title: string; change: string | null; created_at: Date }[] = await sql`
		select o.id, know_principal(p) as "from", o.entry_id, o.put ->> 'title' as title, o.put ->> 'change' as change, o.created_at
		from proposals o join principals p on p.id = o.proposer
		where o.incoming and o.status = 'pending'
		order by o.created_at desc limit 100`;
	return [
		...items.map(row => itemNotification(toItem(row))),
		...requests.map(request => requestNotification(request, me)),
		...proposals.map(row =>
			proposalNotification({ id: row.id, from: row.from, entry: row.entry_id, title: row.title, change: row.change, pending: true, at: row.created_at.toISOString() }, me),
		),
	];
}
