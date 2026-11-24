import type { Principal, Request, Task, TaskDetail, TaskEvent, TaskStatus } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { sendDirect } from "./channels.ts";
import type { Posted } from "./hub.ts";
import { normalizeScope, principalsMatching } from "./scopes.ts";
import { alternatives, KnowError, type Recent } from "./store.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;

/** A committed change and the messages that announce it in direct channels; the caller publishes both. */
export interface TaskChange {
	task: Task;
	notices: Posted[];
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
	creator_kind: Principal["kind"];
	creator_project: string | null;
	creator_name: string;
	creator_owner: string | null;
	assignee_id: string | null;
	assignee_kind: Principal["kind"] | null;
	assignee_project: string | null;
	assignee_name: string | null;
	assignee_owner: string | null;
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
			kind: r.creator_kind,
			project: r.creator_project,
			name: r.creator_name,
			owner: r.creator_owner,
		},
		assignee:
			r.assignee_id !== null && r.assignee_kind !== null && r.assignee_name !== null
				? {
						id: r.assignee_id,
						kind: r.assignee_kind,
						project: r.assignee_project,
						name: r.assignee_name,
						owner: r.assignee_owner,
					}
				: null,
		created_at: r.created_at.toISOString(),
		updated_at: r.updated_at.toISOString(),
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

/** Row shape of the principal lookup in {@link requireAssignable}. */
interface AdmittedRow {
	admitted: boolean;
}

/**
 * An assignee has to be able to see the task, by the same rule as every reader: a person, the
 * task's creator, or admitted by a selector of `scope`.
 */
async function requireAssignable(sql: SQL, scope: string[], creator: string, assignee: string): Promise<void> {
	const rows: AdmittedRow[] = await sql`
		select coalesce(know_admits(${sql.array(scope, "TEXT")}, ${creator}, id), false) as admitted
		from principals where id = ${assignee}`;
	const [row] = rows;
	if (!row) {
		throw new KnowError(
			`unknown principal ${assignee}; list principals to find the right id (a principal exists once it has connected)`,
		);
	}
	if (!row.admitted) {
		throw new KnowError(
			`${assignee} is not in the task's scope (${scope.join(", ")}) and could not see the task; assign a principal the scope admits, or put ${assignee} in the scope first`,
		);
	}
}

/**
 * A message owed for a change, posted in the caller's direct channel with each recipient.
 * Recipients may repeat or be absent; the sender is never told.
 */
interface Notice {
	to: (string | null | undefined)[];
	text: string;
}

async function announce(sql: SQL, caller: Caller, task: string, notices: Notice[]): Promise<Posted[]> {
	const sent: Posted[] = [];
	for (const notice of notices) {
		const told = new Set<string>([caller.principal.id]);
		for (const to of notice.to) {
			if (to === null || to === undefined || told.has(to)) continue;
			told.add(to);
			sent.push(await sendDirect(sql, caller, to, notice.text, { task }));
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
		const rows: TaskRow[] = await sql.begin(async tx => {
			const updated: IdRow[] = await tx`
				update tasks
				set status = ${status}, assignee = ${assignee}::text, scope = ${sql.array(scope, "TEXT")},
					updated_at = now()
				where id = ${id}::uuid and status = ${seen.status}
					and assignee is not distinct from ${seen.assignee?.id ?? null}::text
					and scope = ${sql.array(seen.scope, "TEXT")}
				returning id`;
			if (updated.length === 0) return [];
			await tx`
				insert into task_events (task, kind, by_principal, body)
				values (${id}::uuid, ${next.event.kind}, ${caller.principal.id}, ${next.event.body}::text)`;
			// Not through the scope check: the caller made this change and is owed its outcome.
			return tx`select * from task_details where id = ${id}::uuid`;
		});
		const [row] = rows;
		if (row) return { task: toTask(row), notices: await announce(sql, caller, id, next.notices) };
	}
	throw new KnowError(
		`task ${id} kept changing while your request was being applied; get the task to see where it stands, then retry`,
	);
}

function label(task: Task): string {
	return `task ${task.id} "${task.title}"`;
}

/** "task <id> is claimed by <assignee>" and the like: the state every refusal starts from. */
function standing(task: Task): string {
	const holder = task.status === "claimed" && task.assignee ? ` by ${task.assignee.id}` : "";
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

export async function createTask(sql: SQL, caller: Caller, req: Req<"task.create">): Promise<TaskChange> {
	const me = caller.principal;
	const assignee = req.assignee ?? null;
	let scope: string[];
	if (req.scope !== undefined) scope = await normalizeScope(sql, req.scope);
	else if (me.kind === "user" || me.project === null) scope = ["*"];
	else {
		// Handing work to an agent of another project must not fail on a default the creator never
		// chose: the assignee is added to the creator's project.
		const inProject = assignee === null || assignee.startsWith(`${me.project}/`);
		scope = inProject ? [`${me.project}/*`] : [`${me.project}/*`, assignee];
	}
	if (assignee !== null) await requireAssignable(sql, scope, me.id, assignee);
	const rows: TaskRow[] = await sql.begin(async tx => {
		const inserted: IdRow[] = await tx`
			insert into tasks (title, description, scope, status, created_by, assignee)
			values (${req.title}, ${req.description}, ${sql.array(scope, "TEXT")},
				${assignee === null ? "open" : "claimed"}, ${me.id}, ${assignee}::text)
			returning id`;
		const [created] = inserted;
		if (!created) throw new Error("task insert returned no row");
		await tx`insert into task_events (task, kind, by_principal) values (${created.id}::uuid, 'created', ${me.id})`;
		if (assignee !== null) {
			await tx`
				insert into task_events (task, kind, by_principal, body)
				values (${created.id}::uuid, 'assigned', ${me.id}, ${assignee})`;
		}
		return tx`select * from task_details where id = ${created.id}::uuid`;
	});
	const [row] = rows;
	if (!row) throw new Error("created task could not be read back");
	const task = toTask(row);
	const notices = await announce(sql, caller, task.id, [
		{ to: [assignee], text: `${me.id} created ${label(task)} and assigned it to you.\n${task.description}` },
	]);
	return { task, notices };
}

/** Most recently updated first; only tasks whose scope admits the caller. */
export async function listTasks(sql: SQL, caller: Caller, req: Req<"task.list">): Promise<Task[]> {
	const statuses: TaskStatus[] =
		req.status === "all"
			? ["open", "claimed", "done", "cancelled"]
			: req.status === "active"
				? ["open", "claimed"]
				: [req.status];
	const assignees = alternatives(req.assignee);
	const creators = alternatives(req.created_by);
	const scopes = alternatives(req.scope);
	const assignee = assignees ? sql.array(assignees, "TEXT") : null;
	const creator = creators ? sql.array(creators, "TEXT") : null;
	const scope = scopes ? sql.array(scopes, "TEXT") : null;
	const text = req.text ?? null;
	const party = await principalsMatching(sql, { owner: req.owner, project: req.project });
	const parties = party ? sql.array(party, "TEXT") : null;
	const rows: TaskRow[] = await sql`
		select * from task_details
		where know_admits(scope, creator_id, ${caller.principal.id})
			and status = any (${sql.array(statuses, "TEXT")})
			and (${assignee}::text[] is null or assignee_id = any(${assignee}::text[]))
			and (${creator}::text[] is null or creator_id = any(${creator}::text[]))
			and (${parties}::text[] is null or creator_id = any(${parties}::text[])
				or assignee_id = any(${parties}::text[]))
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
		where know_admits(scope, creator_id, ${reader.id})
			and (${before}::text is null or updated_at < ${before}::text::timestamptz)
			and (${instant}::text is null or (updated_at >= ${instant}::text::timestamptz
				and updated_at < ${instant}::text::timestamptz + interval '1 millisecond'))
			and (${by}::text[] is null or creator_id = any(${by}::text[]) or assignee_id = any(${by}::text[]))
			and (${scopes}::text[] is null or scope && ${scopes}::text[])
			and (${text}::text is null or search @@ websearch_to_tsquery('english', ${text}))
		order by updated_at desc, id
		limit ${q.limit}`;
	return rows.map(toTask);
}

/** Row shape of the event select in {@link getTask}. */
interface EventRow {
	kind: TaskEvent["kind"];
	body: string | null;
	at: Date;
	by_id: string;
	by_kind: Principal["kind"];
	by_project: string | null;
	by_name: string;
	by_owner: string | null;
}

export async function getTask(sql: SQL, caller: Caller, id: string): Promise<TaskDetail> {
	const task = await visibleTask(sql, caller, id);
	const rows: EventRow[] = await sql`
		select e.kind, e.body, e.at, p.id as by_id, p.kind as by_kind, p.project as by_project, p.name as by_name,
			p.owner as by_owner
		from task_events e
			join principals p on p.id = e.by_principal
		where e.task = ${id}::uuid
		order by e.seq`;
	return {
		...task,
		events: rows.map(
			(r): TaskEvent => ({
				kind: r.kind,
				by: { id: r.by_id, kind: r.by_kind, project: r.by_project, name: r.by_name, owner: r.by_owner },
				body: r.body,
				at: r.at.toISOString(),
			}),
		),
	};
}

export async function claimTask(sql: SQL, caller: Caller, id: string): Promise<TaskChange> {
	const me = caller.principal.id;
	return change(sql, caller, id, task => {
		if (task.status !== "open") {
			if (task.status === "claimed" && task.assignee?.id === me) {
				throw new KnowError(
					`task ${id} is already yours; add notes as you go and complete it with a result when it is done`,
				);
			}
			throw new KnowError(
				task.status === "claimed"
					? `${standing(task)}; only an open task can be claimed. List open tasks to find another, or add a note to this one if you have something for ${task.assignee?.id ?? "its assignee"}`
					: `${standing(task)}; only an open task can be claimed. List open tasks to find one`,
			);
		}
		return { status: "claimed", assignee: me, event: { kind: "claimed", body: null }, notices: [] };
	});
}

export async function releaseTask(sql: SQL, caller: Caller, id: string): Promise<TaskChange> {
	const me = caller.principal.id;
	return change(sql, caller, id, task => {
		if (task.status !== "claimed") {
			throw new KnowError(
				task.status === "open"
					? `${standing(task)}: nobody holds it, so there is nothing to release. Claim it to take it`
					: `${standing(task)}; only a claimed task can be released. Create a new task if the work has to be picked up again`,
			);
		}
		const holder = task.assignee?.id;
		if (!isPerson(caller) && holder !== me && task.created_by.id !== me) {
			throw new KnowError(
				`${standing(task)}; only ${holder}, its creator ${task.created_by.id} or a person can release it. Add a note to the task to ask them`,
			);
		}
		return {
			status: "open",
			assignee: null,
			event: { kind: "released", body: null },
			notices: [
				{
					to: [holder],
					text: `${me} released ${label(task)}: it is no longer assigned to you and is open for anyone in its scope to claim.`,
				},
			],
		};
	});
}

export async function assignTask(sql: SQL, caller: Caller, req: Req<"task.assign">): Promise<TaskChange> {
	const me = caller.principal.id;
	return change(sql, caller, req.id, async task => {
		if (isFinished(task)) {
			throw new KnowError(
				`${standing(task)}; only an open or claimed task can be assigned. Create a new task for ${req.assignee} if more work is needed`,
			);
		}
		const creator = task.created_by.id;
		if (!isPerson(caller) && creator !== me) {
			throw new KnowError(
				task.status === "open"
					? `${standing(task)}; only its creator ${creator} or a person can assign it. Claim it to take it yourself, or add a note asking ${creator} to assign it`
					: `${standing(task)}; only its creator ${creator} or a person can assign it. Add a note asking ${creator} to reassign it`,
			);
		}
		const previous = task.assignee?.id;
		if (previous === req.assignee) {
			throw new KnowError(`${standing(task)} already; nothing to change`);
		}
		await requireAssignable(sql, task.scope, creator, req.assignee);
		return {
			status: "claimed",
			assignee: req.assignee,
			event: { kind: "assigned", body: req.assignee },
			notices: [
				{ to: [req.assignee], text: `${me} assigned ${label(task)} to you.\n${task.description}` },
				{
					to: [previous],
					text: `${me} reassigned ${label(task)} to ${req.assignee}: it is no longer assigned to you.`,
				},
			],
		};
	});
}

export async function noteTask(sql: SQL, caller: Caller, req: Req<"task.note">): Promise<TaskChange> {
	const me = caller.principal.id;
	return change(sql, caller, req.id, task => {
		if (isFinished(task)) {
			throw new KnowError(
				`${standing(task)}; a finished task takes no more notes. Send a direct message to its creator ${task.created_by.id}, or create a new task if more work is needed`,
			);
		}
		return {
			event: { kind: "note", body: req.body },
			notices: [
				{
					to: [task.created_by.id, task.assignee?.id],
					text: `${me} added a note to ${label(task)}:\n${req.body}`,
				},
			],
		};
	});
}

export async function completeTask(sql: SQL, caller: Caller, req: Req<"task.complete">): Promise<TaskChange> {
	const me = caller.principal.id;
	return change(sql, caller, req.id, task => {
		if (task.status !== "claimed") {
			throw new KnowError(
				task.status === "open"
					? `${standing(task)}; only a claimed task can be completed. Claim it first, then complete it`
					: `${standing(task)}; it is already finished and its outcome cannot be changed. Create a new task if more work is needed`,
			);
		}
		const holder = task.assignee?.id;
		if (!isPerson(caller) && holder !== me) {
			throw new KnowError(
				`${standing(task)}; only ${holder} or a person can complete it. Add a note to the task with what you have instead`,
			);
		}
		return {
			status: "done",
			event: { kind: "completed", body: req.result },
			notices: [{ to: [task.created_by.id], text: `${me} completed ${label(task)}.\nResult: ${req.result}` }],
		};
	});
}

export async function cancelTask(sql: SQL, caller: Caller, req: Req<"task.cancel">): Promise<TaskChange> {
	const me = caller.principal.id;
	return change(sql, caller, req.id, task => {
		if (isFinished(task)) {
			throw new KnowError(`${standing(task)}; it is already finished and cannot be cancelled`);
		}
		const creator = task.created_by.id;
		if (!isPerson(caller) && creator !== me) {
			throw new KnowError(
				task.assignee?.id === me
					? `${standing(task)}; only its creator ${creator} or a person can cancel it. Release it if you cannot finish it, and add a note saying why it should be cancelled`
					: `${standing(task)}; only its creator ${creator} or a person can cancel it. Add a note saying why it should be cancelled`,
			);
		}
		return {
			status: "cancelled",
			event: { kind: "cancelled", body: req.reason },
			notices: [
				{
					to: [task.assignee?.id],
					text: `${me} cancelled ${label(task)}: stop working on it.\nReason: ${req.reason}`,
				},
			],
		};
	});
}

export async function setTaskScope(sql: SQL, caller: Caller, req: Req<"task.scope">): Promise<TaskChange> {
	const me = caller.principal.id;
	const scope = await normalizeScope(sql, req.scope);
	return change(sql, caller, req.id, async task => {
		const creator = task.created_by.id;
		if (!isPerson(caller) && creator !== me) {
			throw new KnowError(
				`task ${req.id} was created by ${creator}; only ${creator} or a person can replace its scope. Add a note asking ${creator} to change it`,
			);
		}
		const holder = task.assignee?.id;
		if (holder !== undefined && !isFinished(task)) {
			try {
				await requireAssignable(sql, scope, creator, holder);
			} catch (err) {
				if (!(err instanceof KnowError)) throw err;
				throw new KnowError(
					`${standing(task)}, and the new scope (${scope.join(", ")}) does not admit ${holder}; include ${holder} or its project in the scope, or release or reassign the task first`,
				);
			}
		}
		return { scope, event: { kind: "scope", body: null }, notices: [] };
	});
}
