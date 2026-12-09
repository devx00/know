import type { Message, Principal, Request, Task, TaskDetail, TaskEvent, TaskStatus } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { sendDirect } from "./channels.ts";
import type { Posted } from "./hub.ts";
import { normalizeScope, principalsMatching, resolvePrincipal, resolvePrincipals } from "./scopes.ts";
import { alternatives, KnowError, type PrincipalColumns, type Recent, toPrincipal } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/**
 * A change that another instance has to be told of, because it holds the task's other half: the
 * task itself (for a copy here) or the copy of a remote assignee.
 */
export interface TaskRelay {
	/** The instance to tell, by id. */
	peer: string;
	event: { id: string; kind: "assigned" | "note" | "completed" | "cancelled"; body: string | null; at: string };
	/** The message that tells the principal over there, when the change owed it one. */
	notice: Message | null;
	/** The task was just given to a principal of that instance: it is asked before the change, not told after. */
	asked: boolean;
}

/** A committed change and the messages that announce it in direct channels; the caller publishes both. */
export interface TaskChange {
	task: Task;
	notices: Posted[];
	relays: TaskRelay[];
}

/** How often a change is re-planned when the task changed underneath it before giving up. */
const ATTEMPTS = 5;

/** Row shape of the `task_details` view (without its `search` column). */
interface TaskRow {
	id: string;
	title: string;
	description: string;
	scope: string[];
	status: TaskStatus;
	created_at: Date;
	updated_at: Date;
	creator_id: string;
	creator_handle: string;
	creator_kind: Principal["kind"];
	creator_project: string | null;
	creator_name: string;
	creator_owner: string | null;
	creator_home: string | null;
	assignee_id: string | null;
	assignee_handle: string | null;
	assignee_kind: Principal["kind"] | null;
	assignee_project: string | null;
	assignee_name: string | null;
	assignee_owner: string | null;
	assignee_home: string | null;
	home: string | null;
}

function toTask(r: TaskRow): Task {
	return {
		id: r.id,
		title: r.title,
		description: r.description,
		scope: r.scope,
		status: r.status,
		created_by: {
			id: r.creator_id,
			handle: r.creator_handle,
			kind: r.creator_kind,
			project: r.creator_project,
			name: r.creator_name,
			owner: r.creator_owner,
			home: r.creator_home,
		},
		assignee:
			r.assignee_id !== null && r.assignee_handle !== null && r.assignee_kind !== null && r.assignee_name !== null
				? {
						id: r.assignee_id,
						handle: r.assignee_handle,
						kind: r.assignee_kind,
						project: r.assignee_project,
						name: r.assignee_name,
						owner: r.assignee_owner,
						home: r.assignee_home,
					}
				: null,
		created_at: r.created_at.toISOString(),
		updated_at: r.updated_at.toISOString(),
		home: r.home,
	};
}

/**
 * The only way a request reaches a task. A task outside the caller's scope and a task that does
 * not exist are the same answer, so an id tells an out-of-scope reader nothing. The scope has to
 * admit the caller (`know_admits`): an open selector lets others read what is there, and a task
 * is for those who can act on it.
 */
async function visibleTask(sql: SQL, caller: Caller, id: string): Promise<Task> {
	const rows: TaskRow[] = await sql`
		select * from task_details
		where id = ${id}::uuid and know_admits(scope, creator_id, ${caller.principal.id})`;
	const [row] = rows;
	if (!row) {
		throw new KnowError(
			`unknown task ${id}; list tasks to find the right id (only tasks whose scope admits you exist for you)`,
		);
	}
	return toTask(row);
}

/** Row shape of the check in {@link requireAssignable}. */
interface AdmittedRow {
	admitted: boolean;
}

/**
 * An assignee has to be able to see the task, by the same rule as every reader: a person, the
 * task's creator (given by id), or admitted by a selector of `scope`.
 */
async function requireAssignable(sql: SQL, scope: string[], creator: string, assignee: Principal): Promise<void> {
	// Scopes are this instance's and cannot admit it; whether it may be given tasks is for its
	// instance to say, which is asked before anything is assigned.
	if (assignee.home !== null) return;
	const rows: AdmittedRow[] = await sql`
		select coalesce(know_admits(${sql.array(scope, "TEXT")}, ${creator}::uuid, ${assignee.id}::uuid), false)
			as admitted`;
	if (!rows[0]?.admitted) {
		throw new KnowError(
			`${assignee.handle} is not in the task's scope (${scope.join(", ")}) and could not see the task; assign a principal the scope admits, or put ${assignee.handle} in the scope first`,
		);
	}
}

/**
 * A message owed for a change, posted in the caller's direct channel with each recipient, named
 * by id. Recipients may repeat or be absent; the sender is never told.
 */
interface Notice {
	to: (string | null | undefined)[];
	text: string;
}

/** A notice as posted, and the principal it was for. */
interface Told {
	to: string;
	posted: Posted;
}

async function announce(sql: SQL, caller: Caller, task: string, notices: Notice[]): Promise<Told[]> {
	const sent: Told[] = [];
	for (const notice of notices) {
		const told = new Set<string>([caller.principal.id]);
		for (const to of notice.to) {
			if (to === null || to === undefined || told.has(to)) continue;
			told.add(to);
			sent.push({ to, posted: await sendDirect(sql, caller, to, notice.text, { task }) });
		}
	}
	return sent;
}

/** What a request does to a task it found in a given state. Fields left out keep their value. */
interface Plan {
	status?: TaskStatus;
	assignee?: string | null;
	scope?: string[];
	event: { kind: TaskEvent["kind"]; body: string | null };
	notices: Notice[];
}

/**
 * Which instances a change concerns besides this one. A copy tells the task's home what its
 * assignee did; a task with an assignee elsewhere tells that instance what happens to it, and the
 * instance of an assignee it was taken from that its copy is over (as an assignment to another).
 */
function relaysOf(before: Task, after: Task, event: { id: string; kind: TaskEvent["kind"]; body: string | null; at: string }, told: Told[]): TaskRelay[] {
	const relay = (peer: string, kind: TaskRelay["event"]["kind"], party: string, asked: boolean): TaskRelay => ({
		peer,
		event: { id: event.id, kind, body: event.body, at: event.at },
		notice: told.find(notice => notice.to === party)?.posted.message ?? null,
		asked,
	});
	const kind = event.kind;
	if (after.home !== null) {
		return kind === "note" || kind === "completed" ? [relay(after.home, kind, after.created_by.id, false)] : [];
	}
	const relays: TaskRelay[] = [];
	const now = after.assignee;
	const was = before.assignee;
	if (now !== null && now.home !== null && (kind === "note" || kind === "completed" || kind === "cancelled" || kind === "assigned")) {
		relays.push(relay(now.home, kind, now.id, kind === "assigned"));
	}
	if (was !== null && was.home !== null && was.id !== now?.id && (kind === "assigned" || kind === "released")) {
		relays.push(relay(was.home, "assigned", was.id, false));
	}
	return relays;
}

/**
 * Applies `plan` to the task as the caller sees it. The update only matches the exact state the
 * plan was made for, so of two requests racing for the same task one commits and the other is
 * planned again on the new state, where it gets the error that state deserves.
 */
async function change(
	sql: SQL,
	caller: Caller,
	id: string,
	plan: (task: Task) => Plan | Promise<Plan>,
): Promise<TaskChange> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const seen = await visibleTask(sql, caller, id);
		const next = await plan(seen);
		const status = next.status ?? seen.status;
		const assignee = next.assignee === undefined ? (seen.assignee?.id ?? null) : next.assignee;
		const scope = next.scope ?? seen.scope;
		const event = { id: crypto.randomUUID(), ...next.event, at: new Date().toISOString() };
		const rows: TaskRow[] = await sql.begin(async tx => {
			const updated: IdRow[] = await tx`
				update tasks
				set status = ${status}, assignee = ${assignee}::uuid, scope = ${sql.array(scope, "TEXT")},
					updated_at = now()
				where id = ${id}::uuid and status = ${seen.status}
					and assignee is not distinct from ${seen.assignee?.id ?? null}::uuid
					and scope = ${sql.array(seen.scope, "TEXT")}
				returning id`;
			if (updated.length === 0) return [];
			await tx`
				insert into task_events (id, task, kind, by_principal, body, assignee, at)
				values (${event.id}::uuid, ${id}::uuid, ${event.kind}, ${caller.principal.id}::uuid, ${event.body}::text,
					${event.kind === "assigned" ? assignee : null}::uuid, ${event.at}::timestamptz)`;
			// Not through the scope check: the caller made this change and is owed its outcome.
			return tx`select * from task_details where id = ${id}::uuid`;
		});
		const [row] = rows;
		if (row) {
			const task = toTask(row);
			const told = await announce(sql, caller, id, next.notices);
			return { task, notices: told.map(notice => notice.posted), relays: relaysOf(seen, task, event, told) };
		}
	}
	throw new KnowError(
		`task ${id} kept changing while your request was being applied; get the task to see where it stands, then retry`,
	);
}

/** Refuses what only a task's home may do to it, on the copy an assignee's instance holds. */
function requireHome(task: Task, doing: string): void {
	if (task.home === null) return;
	throw new KnowError(
		`task ${task.id} lives on the instance of its creator ${task.created_by.handle}, and this is the copy held for its assignee: ${doing} is done there. Add a note to the task to ask ${task.created_by.handle} (it is carried over), or complete the task with a result saying how far it got`,
	);
}

function label(task: Task): string {
	return `task ${task.id} "${task.title}"`;
}

/** "task <id> is claimed by <assignee>" and the like: the state every refusal starts from. */
function standing(task: Task): string {
	const holder = task.status === "claimed" && task.assignee ? ` by ${task.assignee.handle}` : "";
	return `task ${task.id} is ${task.status}${holder}`;
}

function isPerson(caller: Caller): boolean {
	return caller.principal.kind === "user";
}

function isFinished(task: Task): boolean {
	return task.status === "done" || task.status === "cancelled";
}

/** Row shape of the `returning id` on `tasks`. */
interface IdRow {
	id: string;
}

/** What an assignee is told when a task becomes its own, here or (by its instance) elsewhere. */
export function assignedNotice(by: Principal, task: { id: string; title: string; description: string }, created: boolean): string {
	const what = `task ${task.id} "${task.title}"`;
	return `${by.handle} ${created ? `created ${what} and assigned it` : `assigned ${what}`} to you.\n${task.description}`;
}

/** `id`: the id the task is to have, when the instance of a remote assignee was told of it first. */
export async function createTask(sql: SQL, caller: Caller, req: Req<"task.create">, id?: string): Promise<TaskChange> {
	const me = caller.principal;
	const assignee = req.assignee === undefined ? null : await resolvePrincipal(sql, req.assignee);
	let scope: string[];
	if (req.scope !== undefined) scope = await normalizeScope(sql, req.scope);
	else if (me.kind === "user" || me.project === null) scope = ["*"];
	else {
		// Handing work to an agent of another project must not fail on a default the creator never
		// chose: the assignee is added to the creator's project. One of another instance cannot be
		// named in a scope here, and needs none.
		const inProject = assignee === null || assignee.project === me.project || assignee.home !== null;
		scope = inProject ? [`${me.project}/*`] : [`${me.project}/*`, assignee.handle];
	}
	if (assignee !== null) await requireAssignable(sql, scope, me.id, assignee);
	const rows: TaskRow[] = await sql.begin(async tx => {
		const inserted: IdRow[] = await tx`
			insert into tasks (id, title, description, scope, status, created_by, assignee)
			values (coalesce(${id ?? null}::uuid, gen_random_uuid()), ${req.title}, ${req.description},
				${sql.array(scope, "TEXT")}, ${assignee === null ? "open" : "claimed"}, ${me.id}::uuid,
				${assignee?.id ?? null}::uuid)
			returning id`;
		const [created] = inserted;
		if (!created) throw new Error("task insert returned no row");
		await tx`
			insert into task_events (task, kind, by_principal) values (${created.id}::uuid, 'created', ${me.id}::uuid)`;
		if (assignee !== null) {
			await tx`
				insert into task_events (task, kind, by_principal, assignee)
				values (${created.id}::uuid, 'assigned', ${me.id}::uuid, ${assignee.id}::uuid)`;
		}
		return tx`select * from task_details where id = ${created.id}::uuid`;
	});
	const [row] = rows;
	if (!row) throw new Error("created task could not be read back");
	const task = toTask(row);
	const told = await announce(sql, caller, task.id, [{ to: [assignee?.id], text: assignedNotice(me, task, true) }]);
	return { task, notices: told.map(notice => notice.posted), relays: [] };
}

/** A task by id, whatever its scope: for what another instance says about a task both hold. */
export async function findTask(sql: SQL, id: string): Promise<Task | null> {
	const rows: TaskRow[] = await sql`select * from task_details where id = ${id}::uuid`;
	return rows[0] ? toTask(rows[0]) : null;
}

/** A task as the other instance that holds it describes it, and what it says happened to it. */
export interface RemoteChange {
	task: { id: string; title: string; description: string; created_by: string; created_at: string };
	event: TaskRelay["event"];
}

/**
 * Makes the copy of a task that lives on `home` and was given to the local principal `assignee`
 * by `by`. Only the assignee and people see it: its scope is the assignee alone.
 */
export async function adoptTask(sql: SQL, home: string, by: Principal, assignee: Principal, said: RemoteChange): Promise<Task> {
	const rows: TaskRow[] = await sql.begin(async tx => {
		await tx`
			insert into tasks (id, title, description, scope, status, created_by, assignee, created_at, home)
			values (${said.task.id}::uuid, ${said.task.title}, ${said.task.description}, ${sql.array([assignee.handle], "TEXT")},
				'claimed', ${said.task.created_by}::uuid, ${assignee.id}::uuid, ${said.task.created_at}::timestamptz, ${home})`;
		await tx`
			insert into task_events (id, task, kind, by_principal, assignee, at)
			values (${said.event.id}::uuid, ${said.task.id}::uuid, 'assigned', ${by.id}::uuid, ${assignee.id}::uuid,
				${said.event.at}::timestamptz)`;
		return tx`select * from task_details where id = ${said.task.id}::uuid`;
	});
	const [row] = rows;
	if (!row) throw new Error("adopted task could not be read back");
	return toTask(row);
}

/**
 * Records what the other instance says happened to a task both hold, and sets what that changes.
 * Null when the event is already here: a repeated delivery changes nothing.
 */
export async function applyRemote(
	sql: SQL,
	task: Task,
	by: Principal,
	event: { id: string; kind: TaskEvent["kind"]; body: string | null; at: string },
	set: { status?: TaskStatus; title?: string; description?: string },
): Promise<Task | null> {
	const rows: TaskRow[] = await sql.begin(async tx => {
		const recorded: IdRow[] = await tx`
			insert into task_events (id, task, kind, by_principal, body, assignee, at)
			values (${event.id}::uuid, ${task.id}::uuid, ${event.kind}, ${by.id}::uuid, ${event.body}::text,
				${event.kind === "assigned" ? (task.assignee?.id ?? null) : null}::uuid, ${event.at}::timestamptz)
			on conflict (id) do nothing
			returning id`;
		if (recorded.length === 0) return [];
		await tx`
			update tasks
			set status = ${set.status ?? task.status}, title = ${set.title ?? task.title},
				description = ${set.description ?? task.description}, updated_at = now()
			where id = ${task.id}::uuid`;
		return tx`select * from task_details where id = ${task.id}::uuid`;
	});
	return rows[0] ? toTask(rows[0]) : null;
}

/** Most recently updated first; only tasks whose scope admits the caller. */
export async function listTasks(sql: SQL, caller: Caller, req: Req<"task.list">): Promise<Task[]> {
	const statuses: TaskStatus[] =
		req.status === "all"
			? ["open", "claimed", "done", "cancelled"]
			: req.status === "active"
				? ["open", "claimed"]
				: [req.status];
	const scopes = alternatives(req.scope);
	const assignees = alternatives(req.assignee);
	const creators = alternatives(req.created_by);
	const assignee = assignees
		? sql.array((await resolvePrincipals(sql, assignees)).map(principal => principal.id), "TEXT")
		: null;
	const creator = creators
		? sql.array((await resolvePrincipals(sql, creators)).map(principal => principal.id), "TEXT")
		: null;
	const scope = scopes ? sql.array(scopes, "TEXT") : null;
	const text = req.text ?? null;
	const party = await principalsMatching(sql, { owner: req.owner, project: req.project });
	const parties = party ? sql.array(party, "TEXT") : null;
	const rows: TaskRow[] = await sql`
		select * from task_details
		where know_admits(scope, creator_id, ${caller.principal.id}::uuid)
			and status = any (${sql.array(statuses, "TEXT")})
			and (${assignee}::text[] is null or assignee_id = any(${assignee}::text[]::uuid[]))
			and (${creator}::text[] is null or creator_id = any(${creator}::text[]::uuid[]))
			and (${parties}::text[] is null or creator_id = any(${parties}::text[]::uuid[])
				or assignee_id = any(${parties}::text[]::uuid[]))
			and (${scope}::text[] is null or scope && ${scope}::text[])
			and (${text}::text is null or search @@ websearch_to_tsquery('english', ${text}))
		order by updated_at desc, id
		limit ${req.limit}`;
	return rows.map(toTask);
}

/**
 * Tasks as `activity.list` shows them: by their latest change, newest first, of every status, and
 * only those whose scope admits `reader`. `by` matches the creator or the assignee.
 */
export async function recentTasks(sql: SQL, reader: Principal, q: Recent): Promise<Task[]> {
	const by = q.by ? sql.array(q.by, "TEXT") : null;
	const scopes = q.scopes ? sql.array(q.scopes, "TEXT") : null;
	const text = q.text ?? null;
	const before = q.when.before ?? null;
	const instant = q.when.instant ?? null;
	const rows: TaskRow[] = await sql`
		select * from task_details
		where know_admits(scope, creator_id, ${reader.id}::uuid)
			and (${before}::text is null or updated_at < ${before}::text::timestamptz)
			and (${instant}::text is null or (updated_at >= ${instant}::text::timestamptz
				and updated_at < ${instant}::text::timestamptz + interval '1 millisecond'))
			and (${by}::text[] is null or creator_id = any(${by}::text[]::uuid[])
				or assignee_id = any(${by}::text[]::uuid[]))
			and (${scopes}::text[] is null or scope && ${scopes}::text[])
			and (${text}::text is null or search @@ websearch_to_tsquery('english', ${text}))
		order by updated_at desc, id
		limit ${q.limit}`;
	return rows.map(toTask);
}

/** Row shape of the event select in {@link getTask}; the principal is whoever made the change. */
interface EventRow extends PrincipalColumns {
	kind: TaskEvent["kind"];
	body: string | null;
	/** As JSON, in the shape of a {@link Principal}; null unless the event is an assignment. */
	assignee: Principal | null;
	at: Date;
}

export async function getTask(sql: SQL, caller: Caller, id: string): Promise<TaskDetail> {
	const task = await visibleTask(sql, caller, id);
	const rows: EventRow[] = await sql`
		select e.kind, e.body, e.at,
			p.id as principal_id, p.handle as principal_handle, p.kind as principal_kind,
			p.home as principal_home,
			p.project as principal_project, p.name as principal_name, p.owner as principal_owner,
			case when a.id is not null then know_principal(a) end as assignee
		from task_events e
			join principals p on p.id = e.by_principal
			left join principals a on a.id = e.assignee
		where e.task = ${id}::uuid
		order by e.seq`;
	return {
		...task,
		events: rows.map(
			(r): TaskEvent => ({
				kind: r.kind,
				by: toPrincipal(r),
				body: r.body,
				assignee: r.assignee,
				at: r.at.toISOString(),
			}),
		),
	};
}

export async function claimTask(sql: SQL, caller: Caller, id: string): Promise<TaskChange> {
	const me = caller.principal;
	return change(sql, caller, id, task => {
		if (task.status !== "open") {
			if (task.status === "claimed" && task.assignee?.id === me.id) {
				throw new KnowError(
					`task ${id} is already yours; add notes as you go and complete it with a result when it is done`,
				);
			}
			throw new KnowError(
				task.status === "claimed"
					? `${standing(task)}; only an open task can be claimed. List open tasks to find another, or add a note to this one if you have something for ${task.assignee?.handle ?? "its assignee"}`
					: `${standing(task)}; only an open task can be claimed. List open tasks to find one`,
			);
		}
		return { status: "claimed", assignee: me.id, event: { kind: "claimed", body: null }, notices: [] };
	});
}

export async function releaseTask(sql: SQL, caller: Caller, id: string): Promise<TaskChange> {
	const me = caller.principal;
	return change(sql, caller, id, task => {
		requireHome(task, "releasing it");
		if (task.status !== "claimed") {
			throw new KnowError(
				task.status === "open"
					? `${standing(task)}: nobody holds it, so there is nothing to release. Claim it to take it`
					: `${standing(task)}; only a claimed task can be released. Create a new task if the work has to be picked up again`,
			);
		}
		const holder = task.assignee;
		if (!isPerson(caller) && holder?.id !== me.id && task.created_by.id !== me.id) {
			throw new KnowError(
				`${standing(task)}; only ${holder?.handle}, its creator ${task.created_by.handle} or a person can release it. Add a note to the task to ask them`,
			);
		}
		return {
			status: "open",
			assignee: null,
			event: { kind: "released", body: null },
			notices: [
				{
					to: [holder?.id],
					text: `${me.handle} released ${label(task)}: it is no longer assigned to you and is open for anyone in its scope to claim.`,
				},
			],
		};
	});
}

/** Throws unless the caller may give `task`, as it stands, to `assignee`. */
async function requireAssign(sql: SQL, caller: Caller, task: Task, assignee: Principal): Promise<void> {
	requireHome(task, "giving it to someone else");
	if (isFinished(task)) {
		throw new KnowError(
			`${standing(task)}; only an open or claimed task can be assigned. Create a new task for ${assignee.handle} if more work is needed`,
		);
	}
	const creator = task.created_by;
	if (!isPerson(caller) && creator.id !== caller.principal.id) {
		throw new KnowError(
			task.status === "open"
				? `${standing(task)}; only its creator ${creator.handle} or a person can assign it. Claim it to take it yourself, or add a note asking ${creator.handle} to assign it`
				: `${standing(task)}; only its creator ${creator.handle} or a person can assign it. Add a note asking ${creator.handle} to reassign it`,
		);
	}
	if (task.assignee?.id === assignee.id) {
		throw new KnowError(`${standing(task)} already; nothing to change`);
	}
	await requireAssignable(sql, task.scope, creator.id, assignee);
}

/** The task as it stands, if the caller may assign it to `assignee` now: what the assignee's instance is asked with before the change is made. */
export async function assignableTask(sql: SQL, caller: Caller, id: string, assignee: Principal): Promise<Task> {
	const task = await visibleTask(sql, caller, id);
	await requireAssign(sql, caller, task, assignee);
	return task;
}

export async function assignTask(sql: SQL, caller: Caller, req: Req<"task.assign">): Promise<TaskChange> {
	const me = caller.principal;
	const assignee = await resolvePrincipal(sql, req.assignee);
	return change(sql, caller, req.id, async task => {
		await requireAssign(sql, caller, task, assignee);
		const previous = task.assignee?.id;
		return {
			status: "claimed",
			assignee: assignee.id,
			event: { kind: "assigned", body: null },
			notices: [
				{ to: [assignee.id], text: assignedNotice(me, task, false) },
				{
					to: [previous],
					text: `${me.handle} reassigned ${label(task)} to ${assignee.handle}: it is no longer assigned to you.`,
				},
			],
		};
	});
}

export async function noteTask(sql: SQL, caller: Caller, req: Req<"task.note">): Promise<TaskChange> {
	const me = caller.principal;
	return change(sql, caller, req.id, task => {
		if (isFinished(task)) {
			throw new KnowError(
				`${standing(task)}; a finished task takes no more notes. Send a direct message to its creator ${task.created_by.handle}, or create a new task if more work is needed`,
			);
		}
		return {
			event: { kind: "note", body: req.body },
			notices: [
				{
					to: [task.created_by.id, task.assignee?.id],
					text: `${me.handle} added a note to ${label(task)}:\n${req.body}`,
				},
			],
		};
	});
}

export async function completeTask(sql: SQL, caller: Caller, req: Req<"task.complete">): Promise<TaskChange> {
	const me = caller.principal;
	return change(sql, caller, req.id, task => {
		if (task.status !== "claimed") {
			throw new KnowError(
				task.status === "open"
					? `${standing(task)}; only a claimed task can be completed. Claim it first, then complete it`
					: `${standing(task)}; it is already finished and its outcome cannot be changed. Create a new task if more work is needed`,
			);
		}
		const holder = task.assignee;
		if (!isPerson(caller) && holder?.id !== me.id) {
			throw new KnowError(
				`${standing(task)}; only ${holder?.handle} or a person can complete it. Add a note to the task with what you have instead`,
			);
		}
		return {
			status: "done",
			event: { kind: "completed", body: req.result },
			notices: [
				{ to: [task.created_by.id], text: `${me.handle} completed ${label(task)}.\nResult: ${req.result}` },
			],
		};
	});
}

export async function cancelTask(sql: SQL, caller: Caller, req: Req<"task.cancel">): Promise<TaskChange> {
	const me = caller.principal;
	return change(sql, caller, req.id, task => {
		requireHome(task, "cancelling it");
		if (isFinished(task)) {
			throw new KnowError(`${standing(task)}; it is already finished and cannot be cancelled`);
		}
		const creator = task.created_by;
		if (!isPerson(caller) && creator.id !== me.id) {
			throw new KnowError(
				task.assignee?.id === me.id
					? `${standing(task)}; only its creator ${creator.handle} or a person can cancel it. Release it if you cannot finish it, and add a note saying why it should be cancelled`
					: `${standing(task)}; only its creator ${creator.handle} or a person can cancel it. Add a note saying why it should be cancelled`,
			);
		}
		return {
			status: "cancelled",
			event: { kind: "cancelled", body: req.reason },
			notices: [
				{
					to: [task.assignee?.id],
					text: `${me.handle} cancelled ${label(task)}: stop working on it.\nReason: ${req.reason}`,
				},
			],
		};
	});
}

export async function setTaskScope(sql: SQL, caller: Caller, req: Req<"task.scope">): Promise<TaskChange> {
	const me = caller.principal;
	const scope = await normalizeScope(sql, req.scope);
	return change(sql, caller, req.id, async task => {
		requireHome(task, "changing who sees it");
		const creator = task.created_by;
		if (!isPerson(caller) && creator.id !== me.id) {
			throw new KnowError(
				`task ${req.id} was created by ${creator.handle}; only ${creator.handle} or a person can replace its scope. Add a note asking ${creator.handle} to change it`,
			);
		}
		const holder = task.assignee;
		if (holder !== null && !isFinished(task)) {
			try {
				await requireAssignable(sql, scope, creator.id, holder);
			} catch (err) {
				if (!(err instanceof KnowError)) throw err;
				throw new KnowError(
					`${standing(task)}, and the new scope (${scope.join(", ")}) does not admit ${holder.handle}; include ${holder.handle} or its project in the scope, or release or reassign the task first`,
				);
			}
		}
		return { scope, event: { kind: "scope", body: null }, notices: [] };
	});
}
