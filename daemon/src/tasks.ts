import { KNOWD_HANDLE, type Message, type Principal, type Request, type Task, type TaskDetail, type TaskEvent, type TaskLink, type TaskStatus, type TaskWait } from "@know/protocol";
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
	event: {
		id: string;
		kind: "assigned" | "note" | "completed" | "cancelled" | "edited";
		body: string | null;
		at: string;
		/** `edited`: the text the rewrite replaced, each field of its own, so that neither can be cut. */
		was?: { title: string; description: string };
	};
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
	/**
	 * Tasks that this change has just made ready: a blocker of theirs is done, an area they share
	 * is free again, or they are open again themselves. The caller tells the work queues that take
	 * open tasks ({@link wakeReady}).
	 */
	ready: Task[];
	/** The change itself, for the work queues it frees other tasks for ({@link TaskCause}). */
	cause: TaskCause;
	/**
	 * The event the change recorded, for an instance that holds the task's other half to record
	 * under the same id, so that being told twice changes nothing. Null for a creation.
	 */
	recorded: { id: string; at: string } | null;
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
		blocked_by: [],
		blocks: [],
		areas: [],
		// Filled in by `decorate`, which every path that answers a request goes through.
		ready: false,
		waiting_for: null,
	};
}

/** `Daemon/Peers` and `daemon/peers` are one label; two tasks collide when a label is the same. */
function normalizeAreas(areas: readonly string[]): string[] {
	const kept = new Set<string>();
	for (const area of areas) {
		const value = area.trim().toLowerCase().replace(/\s+/g, " ");
		if (value === "") throw new KnowError("an area cannot be blank: give a label such as `daemon/peers`, or no areas at all");
		kept.add(value);
	}
	return [...kept].sort();
}

/** A claimed task holding areas of the task being read, and which of its areas those are. */
interface HeldRow extends TaskLink {
	areas: string[];
}

/** Row shape of {@link decorate}: what a task waits for, what waits for it, and what holds its areas. */
interface DepsRow {
	id: string;
	areas: string[];
	blocked_by: TaskLink[];
	blocks: TaskLink[];
	held: HeldRow[];
}

function named(link: TaskLink): string {
	return link.title === null ? "" : ` "${link.title}"`;
}

/** Why a task cannot be worked on now; null when nothing holds it back. */
function waitOf(blockedBy: readonly TaskLink[], held: readonly HeldRow[]): TaskWait | null {
	const tasks = blockedBy.filter(link => link.status !== "done");
	const areas = held.flatMap(holder =>
		holder.areas.map(area => ({ area, held_by: { id: holder.id, title: holder.title, status: holder.status } })),
	);
	if (tasks.length === 0 && areas.length === 0) return null;
	const said = [
		...tasks.map(link =>
			link.status === "cancelled"
				? `it waits for task ${link.id}${named(link)}, which was cancelled and will never be done: that dependency has to be taken off (task.depend) before anyone can start`
				: `it waits for task ${link.id}${named(link)}, which is ${link.status}`,
		),
		...areas.map(({ area, held_by }) => `its area ${area} is held by task ${held_by.id}${named(held_by)}, which is claimed`),
	];
	return { tasks, areas, text: said.join("; ") };
}

/**
 * Fills in what is computed rather than stored: a task's areas, the tasks on either side of its
 * dependencies as `reader` may see them (a title only where its scope admits the reader), and
 * whether it can be worked on now. A copy of another instance's task has none of this: both belong
 * to the instance a task lives on. `reader` null keeps every title back.
 */
async function decorate(sql: SQL, reader: string | null, tasks: readonly Task[]): Promise<void> {
	const local = tasks.filter(task => task.home === null);
	if (local.length === 0) return;
	const rows: DepsRow[] = await sql`
		select t.id, t.areas,
			coalesce((
				select json_agg(json_build_object('id', b.id, 'status', b.status,
					'title', case when ${reader}::uuid is not null and know_admits(b.scope, b.created_by, ${reader}::uuid) then b.title end)
					order by b.created_at, b.id)
				from task_dependencies d join tasks b on b.id = d.blocker
				where d.task = t.id), '[]'::json) as blocked_by,
			coalesce((
				select json_agg(json_build_object('id', w.id, 'status', w.status,
					'title', case when ${reader}::uuid is not null and know_admits(w.scope, w.created_by, ${reader}::uuid) then w.title end)
					order by w.created_at, w.id)
				from task_dependencies d join tasks w on w.id = d.task
				where d.blocker = t.id), '[]'::json) as blocks,
			coalesce((
				select json_agg(json_build_object('id', h.id, 'status', h.status,
					'title', case when ${reader}::uuid is not null and know_admits(h.scope, h.created_by, ${reader}::uuid) then h.title end,
					'areas', array(select unnest(t.areas) intersect select unnest(h.areas))))
				from tasks h
				where h.status = 'claimed' and h.id <> t.id and h.areas && t.areas), '[]'::json) as held
		from tasks t
		where t.id = any(${sql.array(local.map(task => task.id), "TEXT")}::uuid[])`;
	const byId = new Map(rows.map(row => [row.id, row]));
	for (const task of local) {
		const row = byId.get(task.id);
		if (row === undefined) continue;
		task.areas = row.areas;
		task.blocked_by = row.blocked_by;
		task.blocks = row.blocks;
		const waiting = waitOf(row.blocked_by, row.held);
		task.ready = task.status === "open" && waiting === null;
		task.waiting_for = task.status === "open" ? waiting : null;
	}
}

/**
 * Refuses taking on a task that is not ready, and refuses an agent that tried to force it. A
 * refusal is information: the task is announced to the work queues in its scope when it is ready.
 */
function requireReady(caller: Caller, task: Task, doing: string, force: boolean): void {
	if (task.ready) return;
	const why = task.waiting_for?.text ?? `it is ${task.status}`;
	if (!force) {
		throw new KnowError(
			`task ${task.id} is not ready, so ${doing} it is refused: ${why}. This is not an error to retry: list the tasks that can be started now (task.list with status "ready") and take one of those instead. A person can take it anyway with \`force\``,
		);
	}
	if (!isPerson(caller)) {
		throw new KnowError(
			`task ${task.id} is not ready (${why}), and only a person can force that: ${doing} it is refused. Take a ready task instead (task.list with status "ready")`,
		);
	}
}

/** Refuses what only a task's creator or a person may do to it. */
function requireCreator(caller: Caller, task: Task, doing: string): void {
	const creator = task.created_by;
	if (isPerson(caller) || creator.id === caller.principal.id) return;
	throw new KnowError(
		`task ${task.id} was created by ${creator.handle}; only ${creator.handle} or a person can ${doing}. Add a note to the task asking ${creator.handle} to`,
	);
}

/**
 * Who may change what a task collides with. The rule is the direction of the change, not who is
 * asking: a change that only gives areas up narrows the task to what the work turned out to
 * touch, which whoever is doing it learns first, so the assignee holding it may make that one; a
 * change that takes an area on reaches out and holds up every other task touching it, so it stays
 * with the creator. A person may do either.
 */
function requireAreas(caller: Caller, task: Task, areas: readonly string[]): void {
	const creator = task.created_by;
	const me = caller.principal;
	if (isPerson(caller) || creator.id === me.id) return;
	const added = areas.filter(area => !task.areas.includes(area));
	const holding = task.status === "claimed" && task.assignee?.id === me.id;
	if (holding && added.length === 0) return;
	throw new KnowError(
		holding
			? `task ${task.id} is yours to narrow, not to widen: while you hold it you can drop areas of it, but ${added.join(", ")} would hold up every other task that touches that, so only its creator ${creator.handle} or a person can give it one. Add a note to the task asking ${creator.handle} to`
			: `task ${task.id} was created by ${creator.handle}; only ${creator.handle} or a person can change its areas, and its assignee can only drop areas of a task it holds. Add a note to the task asking ${creator.handle} to`,
	);
}

/**
 * The only way a request reaches a task. A task outside the caller's scope and a task that does
 * not exist are the same answer, so an id tells an out-of-scope reader nothing. The scope has to
 * admit the caller (`know_admits`): an open selector lets others read what is there, and a task
 * is for those who can act on it.
 */
export async function visibleTask(sql: SQL, caller: Caller, id: string): Promise<Task> {
	const rows: TaskRow[] = await sql`
		select * from task_details
		where id = ${id}::uuid and know_admits(scope, creator_id, ${caller.principal.id})`;
	const [row] = rows;
	if (!row) {
		throw new KnowError(
			`unknown task ${id}; list tasks to find the right id (only tasks whose scope admits you exist for you)`,
		);
	}
	const task = toTask(row);
	await decorate(sql, caller.principal.id, [task]);
	return task;
}

/**
 * How a change finds the task it is made to, when that is not by the caller's scope
 * ({@link visibleTask}): a principal of a linked instance reaches a task by what that instance is
 * granted, which is the board's rule ({@link boardTask}). `reader` is whose eyes the tasks named
 * on either side of its dependencies are shown to; null keeps every title back.
 */
export interface Sight {
	see: () => Promise<Task>;
	reader: string | null;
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
 * A message owed for a change, posted in knowd's direct channel with each recipient, named by id.
 * Recipients may repeat or be absent; whoever made the change is never told.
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

/**
 * The agent every event notice is posted as, split out of the handle the extension knows it by
 * ({@link KNOWD_HANDLE}), and the session it holds so that it is not its own reader.
 */
const [KNOWD_PROJECT = "know", KNOWD_NAME = "knowd"] = KNOWD_HANDLE.split("/");
const KNOWD_SESSION = "know-events";

/**
 * knowd itself, as the author of what knowd writes. A notice is generated from an event: posted
 * as the agent that caused it, it lands in that agent's own direct channel, where a reader cannot
 * tell it from a message that agent wrote. It names who acted in its text instead.
 */
export async function knowd(sql: SQL): Promise<Caller> {
	// Nobody's agent: a notice is not a person's message, and an owner would put that person in
	// every channel knowd writes in and make its notices theirs to answer. Migration 032 makes the
	// row; this insert is what a notice falls back on.
	const rows: PrincipalColumns[] = await sql`
		insert into principals (kind, project, name, owner)
		values ('agent', ${KNOWD_PROJECT}, ${KNOWD_NAME}, null)
		on conflict (handle) do update set last_seen = now()
		returning id as principal_id, handle as principal_handle, kind as principal_kind,
			home as principal_home,
			project as principal_project, name as principal_name, owner as principal_owner`;
	const [self] = rows;
	if (!self) throw new Error(`${KNOWD_HANDLE} was not read back`);
	await sql`
		insert into sessions (id, principal_id) values (${KNOWD_SESSION}, ${self.principal_id})
		on conflict (id) do update set principal_id = excluded.principal_id, last_seen = now()`;
	return { session: KNOWD_SESSION, principal: toPrincipal(self) };
}

/**
 * How much of a body a pushed notice carries. The task holds all of it either way: a bound is
 * what a session is given without asking for it.
 */
interface Bound {
	/** Lines taken from the start of the body. */
	lines: number;
	/** Characters taken, counted so that none is cut in half. */
	chars: number;
}

/** A result: what came of the work is in its first lines, and whoever wants the rest has the task. */
export const BRIEF: Bound = { lines: 3, chars: 300 };

/**
 * A hand-over or a note: what is left to fix, or why the work was handed back, is the point of
 * the message and is written after what was done, so a short bound takes away exactly the part
 * the reader is owed.
 */
export const KEPT: Bound = { lines: 40, chars: 4000 };

/** The fence marker a line opens or closes a code block with, or null when it is an ordinary line. */
function fenceOf(line: string): string | null {
	return /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
}

/**
 * `text` cut to at most `chars` characters, never through one: slicing by UTF-16 units splits a
 * surrogate pair or a combining sequence, and what is left of the character is stored and read
 * back as a replacement character.
 */
export function clip(text: string, chars: number): string {
	if (text.length <= chars) return text;
	let end = 0;
	for (const { index, segment } of new Intl.Segmenter().segment(text)) {
		if (index + segment.length > chars) break;
		end = index + segment.length;
	}
	return text.slice(0, end).trimEnd();
}

/** The start of `body` within `bound`, ending on a line boundary and outside any code fence. */
function shorten(body: string, bound: Bound): string {
	const lines = body.split("\n");
	const taken: string[] = [];
	let length = 0;
	let open: string | null = null;
	let opened = 0;
	for (const line of lines) {
		if (taken.length === bound.lines) break;
		const next = length + line.length + (taken.length === 0 ? 0 : 1);
		if (next > bound.chars) break;
		const mark = fenceOf(line);
		if (mark !== null) {
			if (open === null) {
				open = mark;
				opened = taken.length;
			} else if (mark[0] === open[0] && mark.length >= open.length) {
				open = null;
			}
		}
		taken.push(line);
		length = next;
	}
	if (taken.length === lines.length) return body;
	// A cut inside a code fence puts the line that says where the rest is inside the fence, where
	// it reads as code: leave the block out, or close it when leaving it out would leave nothing.
	if (open !== null) {
		if (opened > 0) taken.length = opened;
		else taken.push(open);
	}
	if (taken.length > 0) return taken.join("\n").trimEnd();
	// One line longer than the whole bound: there is no line boundary to cut on.
	return `${clip(lines[0] ?? "", bound.chars)}…`;
}

/**
 * What a pushed notice carries of a long body: a note, a result or a hand-over's instructions in
 * full belong to the task, not to every session the event reaches. The pointer is read by agents
 * and by people in the CLI and the web UI, so it names the task before any way of opening it.
 */
export function excerpt(body: string, task: string, bound: Bound = BRIEF): string {
	const short = shorten(body, bound);
	if (short === body) return body;
	return `${short}\nThe rest is on task ${task}: know_task_get, or know tasks show.`;
}

async function announce(sql: SQL, caller: Caller, task: string, notices: Notice[]): Promise<Told[]> {
	const sent: Told[] = [];
	const anyone = notices.some(notice => notice.to.some(to => to !== null && to !== undefined && to !== caller.principal.id));
	if (!anyone) return sent;
	const from = await knowd(sql);
	for (const notice of notices) {
		const told = new Set<string>([caller.principal.id]);
		for (const to of notice.to) {
			if (to === null || to === undefined || told.has(to)) continue;
			told.add(to);
			sent.push({ to, posted: await sendDirect(sql, from, to, notice.text, { task }) });
		}
	}
	return sent;
}

/** Thrown inside a change's transaction when the task is not ready after all; refused outside it. */
class Blocked extends Error {}

/** Row shape of the readiness check {@link Plan.takes} makes. */
interface ReadyRow {
	ready: boolean | null;
}

/** What a request does to a task it found in a given state. Fields left out keep their value. */
interface Plan {
	status?: TaskStatus;
	assignee?: string | null;
	scope?: string[];
	/** What the task asks for, when the change rewrites it ({@link editTask}). */
	title?: string;
	description?: string;
	/** The complete new list of areas, already normalized. */
	areas?: string[];
	/** Dependencies to record and to drop in the same transaction as the change. */
	depend?: { add: string[]; remove: string[] };
	/**
	 * The areas to hold while the change commits. Two changes that want the same area queue up on
	 * it, so of two workers claiming tasks that share one exactly one can win.
	 */
	hold?: string[];
	/**
	 * What the change is, when it may only be made to a task that is ready: checked again inside
	 * the transaction, with the areas held, and refused with what the task waits for.
	 */
	takes?: string;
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
		// A rewrite sends the text it replaced as two fields rather than as the sentence the history
		// here reads, so that no bound on one body can cut a title or a description short over a link.
		event:
			kind === "edited"
				? { id: event.id, kind, body: null, at: event.at, was: { title: before.title, description: before.description } }
				: { id: event.id, kind, body: event.body, at: event.at },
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
	if (now !== null && now.home !== null && (kind === "note" || kind === "completed" || kind === "cancelled" || kind === "assigned" || kind === "edited")) {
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
	sight: Sight = { see: () => visibleTask(sql, caller, id), reader: caller.principal.id },
): Promise<TaskChange> {
	for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
		const seen = await sight.see();
		const next = await plan(seen);
		const status = next.status ?? seen.status;
		const assignee = next.assignee === undefined ? (seen.assignee?.id ?? null) : next.assignee;
		const scope = next.scope ?? seen.scope;
		const title = next.title ?? seen.title;
		const description = next.description ?? seen.description;
		const event = { id: crypto.randomUUID(), ...next.event, at: new Date().toISOString() };
		const areas = next.areas === undefined ? null : sql.array(next.areas, "TEXT");
		let rows: TaskRow[];
		try {
			rows = await sql.begin(async tx => {
				// Sorted, so that two changes wanting the same areas cannot take them in opposite orders.
				for (const area of [...(next.hold ?? [])].sort()) {
					await tx`select pg_advisory_xact_lock(hashtext(${`know.task.area:${area}`})::bigint)`;
				}
				if (next.takes !== undefined) {
					const held: ReadyRow[] = await tx`select know_task_ready(${id}::uuid) as ready`;
					if (held[0]?.ready !== true) throw new Blocked();
				}
				const updated: IdRow[] = await tx`
					update tasks
					set status = ${status}, assignee = ${assignee}::uuid, scope = ${sql.array(scope, "TEXT")},
						title = ${title}, description = ${description},
						areas = coalesce(${areas}::text[], areas), updated_at = now()
					where id = ${id}::uuid and status = ${seen.status}
						and assignee is not distinct from ${seen.assignee?.id ?? null}::uuid
						and scope = ${sql.array(seen.scope, "TEXT")}
						and title = ${seen.title} and description = ${seen.description}
						and areas = ${sql.array(seen.areas, "TEXT")}
					returning id`;
				if (updated.length === 0) return [];
				if (next.depend !== undefined) {
					const { add, remove } = next.depend;
					if (remove.length > 0) {
						await tx`
							delete from task_dependencies
							where task = ${id}::uuid and blocker = any(${sql.array(remove, "TEXT")}::uuid[])`;
					}
					if (add.length > 0) {
						await tx`
							insert into task_dependencies (task, blocker, added_by)
							select ${id}::uuid, blocker, ${caller.principal.id}::uuid
							from unnest(${sql.array(add, "TEXT")}::uuid[]) as blocker
							on conflict do nothing`;
					}
				}
				await tx`
					insert into task_events (id, task, kind, by_principal, body, assignee, at)
					values (${event.id}::uuid, ${id}::uuid, ${event.kind}, ${caller.principal.id}::uuid, ${event.body}::text,
						${event.kind === "assigned" || event.kind === "handed" ? assignee : null}::uuid, ${event.at}::timestamptz)`;
				// Not through the scope check: the caller made this change and is owed its outcome.
				return tx`select * from task_details where id = ${id}::uuid`;
			});
		} catch (err) {
			if (!(err instanceof Blocked)) throw err;
			// Someone else took what this change needed while it was being applied.
			const now = await sight.see();
			requireReady(caller, now, next.takes ?? "changing", false);
			throw new KnowError(
				`${standing(now)}; it was changed by someone else while your request was being applied. Get the task to see where it stands, then try again`,
			);
		}
		const [row] = rows;
		if (row) {
			const task = toTask(row);
			await decorate(sql, sight.reader, [task]);
			const told = await announce(sql, caller, id, next.notices);
			return {
				task,
				notices: told.map(notice => notice.posted),
				relays: relaysOf(seen, task, event, told),
				ready: await becameReady(sql, seen, task),
				cause: causeOf(caller.principal, event.kind, id),
				recorded: { id: event.id, at: event.at },
			};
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

/**
 * A title as a notice carries it. A notice is one line, where its body is a pointer to the task
 * and the rest of the message follows it, while a title may legally run over several lines, so
 * every break in it is folded away here.
 */
function oneLine(title: string): string {
	return title.replace(/\s+/g, " ").trim();
}

function label(task: Task): string {
	return `task ${task.id} "${oneLine(task.title)}"`;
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

/** A change, as the notice for a task it made ready names it. */
export interface TaskCause {
	/** The task the change was made to; a task is never said to have freed itself. */
	task: string;
	/** "infra/api completed task 7244ff27". */
	text: string;
}

/**
 * What a change says it was, for the notice that tells a work queue why a task is ready now: the
 * reader did not make the change and is not told who to answer, only what happened.
 */
export function causeOf(by: Principal, kind: TaskEvent["kind"], task: string): TaskCause {
	return { task, text: `${by.handle} ${did(kind, `task ${task}`)}` };
}

/** The verb of an event, over what it was done to. */
function did(kind: TaskEvent["kind"], what: string): string {
	switch (kind) {
		case "created":
			return `created ${what}`;
		case "claimed":
			return `claimed ${what}`;
		case "released":
			return `released ${what}`;
		case "assigned":
			return `assigned ${what}`;
		case "handed":
			return `handed ${what} on`;
		case "note":
			return `noted on ${what}`;
		case "completed":
			return `completed ${what}`;
		case "cancelled":
			return `cancelled ${what}`;
		case "edited":
			return `rewrote ${what}`;
		case "scope":
			return `changed who sees ${what}`;
		case "depends":
			return `changed what ${what} waits for`;
		case "area":
			return `changed the areas of ${what}`;
	}
}

/**
 * What an assignee is told when a task becomes its own, here or (by its instance) elsewhere.
 * `elsewhere` is for the copy an assignee's instance holds: there notes, a result and giving the
 * task back go to the task's home, and reassigning it is refused.
 */
export function assignedNotice(
	by: Principal,
	task: { id: string; title: string; description: string },
	created: boolean,
	elsewhere = false,
): string {
	const what = `${created ? "created and assigned" : "assigned"} you task ${task.id} "${task.title}"`;
	const how = elsewhere
		? "know_task_get to read it, know_task_update to note/complete/release; it lives on the instance it was assigned from, which is where it can be reassigned."
		: "know_task_get to read it, know_task_update to note/complete/release.";
	return `${by.handle} ${what}. ${how}\n${task.description}`;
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
	const areas = normalizeAreas(req.areas ?? []);
	const blockers = await readableBlockers(sql, caller, [...new Set(req.blocked_by ?? [])], null);
	if (assignee !== null) {
		// Given to someone at once it is claimed at once, so the work starts at once: it has to be able to.
		const waiting = waitOf(blockers, await holdersOf(sql, caller, areas, null));
		if (waiting !== null) {
			throw new KnowError(
				`the task cannot go to ${assignee.handle} straight away, because it could not be started: ${waiting.text}. Create it without an assignee: it is then announced to the work queues in its scope as soon as it is ready`,
			);
		}
	}
	const rows: TaskRow[] = await sql.begin(async tx => {
		const inserted: IdRow[] = await tx`
			insert into tasks (id, title, description, scope, status, created_by, assignee, areas)
			values (coalesce(${id ?? null}::uuid, gen_random_uuid()), ${req.title}, ${req.description},
				${sql.array(scope, "TEXT")}, ${assignee === null ? "open" : "claimed"}, ${me.id}::uuid,
				${assignee?.id ?? null}::uuid, ${sql.array(areas, "TEXT")})
			returning id`;
		const [created] = inserted;
		if (!created) throw new Error("task insert returned no row");
		await tx`
			insert into task_events (task, kind, by_principal) values (${created.id}::uuid, 'created', ${me.id}::uuid)`;
		if (blockers.length > 0) {
			await tx`
				insert into task_dependencies (task, blocker, added_by)
				select ${created.id}::uuid, blocker, ${me.id}::uuid
				from unnest(${sql.array(blockers.map(link => link.id), "TEXT")}::uuid[]) as blocker`;
			await tx`
				insert into task_events (task, kind, by_principal, body)
				values (${created.id}::uuid, 'depends', ${me.id}::uuid, ${dependsBody(blockers, [])})`;
		}
		if (areas.length > 0) {
			await tx`
				insert into task_events (task, kind, by_principal, body)
				values (${created.id}::uuid, 'area', ${me.id}::uuid, ${areas.join(", ")})`;
		}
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
	await decorate(sql, me.id, [task]);
	const told = await announce(sql, caller, task.id, [{ to: [assignee?.id], text: assignedNotice(me, task, true) }]);
	// Open and able to start: work for whoever takes open tasks off the board.
	return {
		task,
		notices: told.map(notice => notice.posted),
		relays: [],
		ready: task.ready ? [task] : [],
		cause: causeOf(me, "created", task.id),
		recorded: null,
	};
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
	const [row] = rows;
	if (!row) return null;
	const applied = toTask(row);
	await decorate(sql, null, [applied]);
	return applied;
}

/**
 * Most recently updated first; only tasks whose scope admits the caller. `ready` and `blocked`
 * split the open ones by whether they can be worked on now; ready tasks come in the order a
 * worker should take them: those that unblock the most other tasks first, oldest first among those.
 */
export async function listTasks(sql: SQL, caller: Caller, req: Req<"task.list">): Promise<Task[]> {
	const wanted = req.status;
	const statuses: TaskStatus[] =
		wanted === "all"
			? ["open", "claimed", "done", "cancelled"]
			: wanted === "active"
				? ["open", "claimed"]
				: wanted === "ready" || wanted === "blocked"
					? ["open"]
					: [wanted];
	/** True keeps the open tasks that can be started, false those that cannot; null keeps both. */
	const ready = wanted === "ready" ? true : wanted === "blocked" ? false : null;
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
			and (${ready}::boolean is null or know_task_ready(id) = ${ready}::boolean)
			and (${assignee}::text[] is null or assignee_id = any(${assignee}::text[]::uuid[]))
			and (${creator}::text[] is null or creator_id = any(${creator}::text[]::uuid[]))
			and (${parties}::text[] is null or creator_id = any(${parties}::text[]::uuid[])
				or assignee_id = any(${parties}::text[]::uuid[]))
			and (${scope}::text[] is null or scope && ${scope}::text[])
			and (${text}::text is null or search @@ websearch_to_tsquery('english', ${text}))
		order by
			(case when ${ready}::boolean is true
				then (select count(*) from task_dependencies d where d.blocker = task_details.id) end) desc nulls last,
			(case when ${ready}::boolean is true then created_at end) asc nulls last,
			updated_at desc, id
		limit ${req.limit}`;
	const tasks = rows.map(toTask);
	await decorate(sql, caller.principal.id, tasks);
	return tasks;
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
	const tasks = rows.map(toTask);
	await decorate(sql, reader.id, tasks);
	return tasks;
}

// ─── The board, for a principal of a linked instance ────────────────────────────────────────

/**
 * One task as a principal of a linked instance may reach it: a task of this instance that is open
 * and on the board for it (`know_board_admits`: by its instance's grants, or for a `mine` instance
 * as a local principal of the same name), or one it holds or held. Null for everything else,
 * which does not exist for it.
 */
export async function boardTask(sql: SQL, actor: string, reader: string | null, id: string): Promise<Task | null> {
	const rows: TaskRow[] = await sql`
		select * from task_details
		where id = ${id}::uuid and home is null
			and (assignee_id = ${actor}::uuid or (status = 'open' and know_board_admits(scope, creator_id, ${actor}::uuid)))`;
	const [row] = rows;
	if (!row) return null;
	const task = toTask(row);
	await decorate(sql, reader, [task]);
	return task;
}

/** What a principal of a linked instance asks of the board. */
export interface BoardQuery {
	status: "ready" | "open" | "blocked";
	scope?: string[];
	text?: string;
	limit: number;
}

/**
 * The open tasks on the board for a principal of a linked instance, in the order of
 * {@link listTasks}: `ready` ones by how much they unblock, the others by their latest change.
 */
export async function boardTasks(sql: SQL, actor: string, reader: string | null, q: BoardQuery): Promise<Task[]> {
	const ready = q.status === "ready" ? true : q.status === "blocked" ? false : null;
	const scope = q.scope ? sql.array(q.scope, "TEXT") : null;
	const text = q.text ?? null;
	const rows: TaskRow[] = await sql`
		select * from task_details
		where home is null and status = 'open' and know_board_admits(scope, creator_id, ${actor}::uuid)
			and (${ready}::boolean is null or know_task_ready(id) = ${ready}::boolean)
			and (${scope}::text[] is null or scope && ${scope}::text[])
			and (${text}::text is null or search @@ websearch_to_tsquery('english', ${text}))
		order by
			(case when ${ready}::boolean is true
				then (select count(*) from task_dependencies d where d.blocker = task_details.id) end) desc nulls last,
			(case when ${ready}::boolean is true then created_at end) asc nulls last,
			updated_at desc, id
		limit ${q.limit}`;
	const tasks = rows.map(toTask);
	await decorate(sql, reader, tasks);
	return tasks;
}

/** Row shape of the lookup in {@link boardWatchers}. */
interface WatcherRow {
	peer: string;
	principals: string[];
}

/**
 * The principals of linked instances a task is on the board for, by instance: whom its becoming
 * ready is news to over there. Only agents this instance has seen, which is everyone who ever
 * asked its board; `except` is whoever made the change, who is not told of it.
 */
export async function boardWatchers(sql: SQL, task: Task, except: string): Promise<WatcherRow[]> {
	return sql`
		select p.home as peer, (array_agg(p.id order by p.last_seen desc nulls last))[1:200] as principals
		from principals p join peers pe on pe.id = p.home
		where pe.status = 'accepted' and p.kind = 'agent' and p.id <> ${except}::uuid
			and know_board_admits(${sql.array(task.scope, "TEXT")}, ${task.created_by.id}::uuid, p.id)
		group by p.home`;
}

/**
 * The copy of a task that lives on `home` and that the local principal `by` has just claimed
 * there: made, or taken up again when this instance held one before (for `by`, or for another
 * of its principals whose turn is over). Null when the id is not such a copy's here, which a
 * home that answered honestly cannot cause.
 */
export async function claimedCopy(sql: SQL, home: string, by: Principal, said: RemoteChange["task"], event: { id: string; at: string }): Promise<Task | null> {
	const rows: TaskRow[] = await sql.begin(async tx => {
		const taken: IdRow[] = await tx`
			insert into tasks (id, title, description, scope, status, created_by, assignee, created_at, home)
			values (${said.id}::uuid, ${said.title}, ${said.description}, ${sql.array([by.handle], "TEXT")}, 'claimed',
				${said.created_by}::uuid, ${by.id}::uuid, ${said.created_at}::timestamptz, ${home})
			on conflict (id) do update
				set status = 'claimed', assignee = excluded.assignee, scope = excluded.scope, title = excluded.title,
					description = excluded.description, updated_at = now()
				where tasks.home = excluded.home
			returning id`;
		if (taken.length === 0) return [];
		await tx`
			insert into task_events (id, task, kind, by_principal, at)
			values (${event.id}::uuid, ${said.id}::uuid, 'claimed', ${by.id}::uuid, ${event.at}::timestamptz)
			on conflict (id) do nothing`;
		return tx`select * from task_details where id = ${said.id}::uuid`;
	});
	return rows[0] ? toTask(rows[0]) : null;
}

/** Records on behalf of which local principals a board of a linked instance was asked: who may be told what becomes ready there. */
export async function askedBoard(sql: SQL, peer: string, principal: string): Promise<void> {
	await sql`
		insert into board_askers (peer, principal_id) values (${peer}, ${principal}::uuid)
		on conflict (peer, principal_id) do update set asked_at = now()`;
}

/** Of `among`, the local principals that asked the board of `peer` before. */
export async function boardAskers(sql: SQL, peer: string, among: readonly string[]): Promise<string[]> {
	if (among.length === 0) return [];
	const rows: { principal_id: string }[] = await sql`
		select principal_id from board_askers
		where peer = ${peer} and principal_id = any(${sql.array([...among], "TEXT")}::text[]::uuid[])`;
	return rows.map(row => row.principal_id);
}

/**
 * What a work queue here is told when a task on the board of the linked instance `peer` becomes
 * ready. It is not a task of this instance, so the notice says where to claim it.
 */
export function readyAbroadNotice(peer: string, task: { id: string; title: string; description: string; areas: readonly string[] }, cause: string | null): string {
	const areas = task.areas.length === 0 ? "" : ` (areas: ${task.areas.join(", ")})`;
	const why = cause === null ? "" : ` since ${cause}`;
	return `task ${task.id} "${oneLine(task.title)}" on ${peer} is ready${why}${areas}. Claim it there before starting (know_task_update op "claim" with instance "${peer}"); a refused claim means another worker took it.\n${task.description}`;
}

/** What a principal of this instance is told of a ready task on another's board, as knowd's own notice. */
export async function tellReadyAbroad(sql: SQL, to: readonly string[], text: string): Promise<Posted[]> {
	if (to.length === 0) return [];
	const from = await knowd(sql);
	const posted: Posted[] = [];
	// No task is named with the message: the task is not this instance's until it is claimed.
	for (const id of to) posted.push(await sendDirect(sql, from, id, text));
	return posted;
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
	return withHistory(sql, await visibleTask(sql, caller, id));
}

/** A task with its history, for whoever was found allowed to read it. */
export async function withHistory(sql: SQL, task: Task): Promise<TaskDetail> {
	const id = task.id;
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

/** `sight`: how a principal of a linked instance reaches the task; it claims by the same rule, in the same transaction. */
export async function claimTask(sql: SQL, caller: Caller, req: Pick<Req<"task.claim">, "id" | "force">, sight?: Sight): Promise<TaskChange> {
	const me = caller.principal;
	const force = req.force === true;
	return change(sql, caller, req.id, task => {
		if (task.status !== "open") {
			if (task.status === "claimed" && task.assignee?.id === me.id) {
				throw new KnowError(
					`task ${task.id} is already yours; add notes as you go and complete it with a result when it is done`,
				);
			}
			throw new KnowError(
				task.status === "claimed"
					? `${standing(task)}; only an open task can be claimed. List the tasks that can be started now (status "ready") to find another, or add a note to this one if you have something for ${task.assignee?.handle ?? "its assignee"}`
					: `${standing(task)}; only an open task can be claimed. List the tasks that can be started now (status "ready") to find one`,
			);
		}
		requireReady(caller, task, "claiming", force);
		return {
			status: "claimed",
			assignee: me.id,
			// Its areas are held for the claim, so two workers cannot take tasks that share one.
			hold: task.areas,
			takes: force ? undefined : "claiming",
			event: { kind: "claimed", body: task.ready ? null : `forced by ${me.handle}: ${task.waiting_for?.text ?? "it was not ready"}` },
			notices: [],
		};
	}, sight);
}

/** `sight`: as for {@link claimTask}. */
export async function releaseTask(sql: SQL, caller: Caller, id: string, sight?: Sight): Promise<TaskChange> {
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
				{ to: [holder?.id], text: `${me.handle} released ${label(task)}: it is open again.` },
			],
		};
	}, sight);
}

/** Throws unless the caller may give `task`, as it stands, to `assignee`. */
async function requireAssign(sql: SQL, caller: Caller, task: Task, assignee: Principal, force: boolean): Promise<void> {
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
	// Given away, an open task is taken on at once: the rule that governs a claim governs this too.
	if (task.status === "open") requireReady(caller, task, "assigning", force);
}

/** The task as it stands, if the caller may assign it to `assignee` now: what the assignee's instance is asked with before the change is made. */
export async function assignableTask(sql: SQL, caller: Caller, id: string, assignee: Principal, force: boolean): Promise<Task> {
	const task = await visibleTask(sql, caller, id);
	await requireAssign(sql, caller, task, assignee, force);
	return task;
}

export async function assignTask(sql: SQL, caller: Caller, req: Req<"task.assign">): Promise<TaskChange> {
	const me = caller.principal;
	const force = req.force === true;
	const assignee = await resolvePrincipal(sql, req.assignee);
	return change(sql, caller, req.id, async task => {
		await requireAssign(sql, caller, task, assignee, force);
		const previous = task.assignee?.id;
		// A claimed task already holds its areas; an open one takes them now.
		const taking = task.status === "open";
		return {
			status: "claimed",
			assignee: assignee.id,
			hold: taking ? task.areas : undefined,
			takes: taking && !force ? "assigning" : undefined,
			event: {
				kind: "assigned",
				body: taking && !task.ready ? `forced by ${me.handle}: ${task.waiting_for?.text ?? "it was not ready"}` : null,
			},
			notices: [
				{ to: [assignee.id], text: assignedNotice(me, task, false) },
				{ to: [previous], text: `${me.handle} reassigned ${label(task)} to ${assignee.handle}.` },
			],
		};
	});
}

/**
 * Hands a claimed task on: the assignee changes, the task stays claimed. Work that is finished
 * but not yet in the main line is handed to whoever integrates it instead of being completed, so
 * that nothing waiting for it becomes ready and its areas stay held until the work is really
 * there. `taking` says whether a principal has a connected session that announced a work queue:
 * only such an agent can be handed a task, so that none is pushed onto a person or onto an agent
 * that never asked for work.
 */
export async function handTask(sql: SQL, caller: Caller, req: Req<"task.hand">, taking: (principal: string) => boolean): Promise<TaskChange> {
	const me = caller.principal;
	const to = await resolvePrincipal(sql, req.to);
	return change(sql, caller, req.id, async task => {
		requireHome(task, "handing it on");
		if (task.status !== "claimed") {
			throw new KnowError(
				task.status === "open"
					? `${standing(task)}: nobody holds it, so there is nothing to hand on. Claim it first, or ask its creator ${task.created_by.handle} to assign it`
					: `${standing(task)}; only a claimed task can be handed on. Create a new task if more work is needed`,
			);
		}
		const holder = task.assignee;
		if (!isPerson(caller) && holder?.id !== me.id) {
			throw new KnowError(
				`${standing(task)}; only ${holder?.handle} or a person can hand it on. Add a note to the task with what you have instead`,
			);
		}
		if (to.id === holder?.id) throw new KnowError(`${standing(task)} already; nothing to hand on`);
		if (to.kind === "user") {
			throw new KnowError(
				`${to.handle} is a person, and a task is work for an agent: nobody can have one pushed on them. Complete the task with your result or add a note, and write to ${to.handle} directly`,
			);
		}
		if (to.home !== null) {
			throw new KnowError(
				`${to.handle} is an agent of another instance; a task is handed on within this one. Its creator ${task.created_by.handle} can assign it there (task.assign)`,
			);
		}
		await requireAssignable(sql, task.scope, task.created_by.id, to);
		if (!taking(to.id)) {
			throw new KnowError(
				`${to.handle} is not taking work: it has no connected session that announced a work queue, so a task cannot be handed to it. Keep the task, say in a note (task.note) that it waits for ${to.handle}, and hand it on when ${to.handle} is there again`,
			);
		}
		return {
			assignee: to.id,
			event: { kind: "handed", body: req.body },
			notices: [
				{
					to: [to.id],
					text: `${me.handle} handed you ${label(task)}; it stays claimed and its areas stay held.\n${excerpt(req.body, task.id, KEPT)}`,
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
					text: `${me.handle} noted on ${label(task)}:\n${excerpt(req.body, task.id, KEPT)}`,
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
				{ to: [task.created_by.id], text: `${me.handle} completed ${label(task)}.\nResult: ${excerpt(req.result, task.id)}` },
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
				{ to: [task.assignee?.id], text: `${me.handle} cancelled ${label(task)}: stop. Reason: ${req.reason}` },
			],
		};
	});
}

/**
 * What the history keeps of a rewrite: the text as it stood, to read the new one against. Both
 * fields go in whole and neither is ever cut — over a link they travel as fields of their own
 * (`peer.task`, `was`), and the copy's instance writes the same sentence from them, so a bound on
 * one body cannot eat a title or the tail of a description.
 */
export function textBefore(was: { title: string; description: string }): string {
	return `Title was: ${was.title}\n\nDescription was:\n${was.description}`;
}

export async function editTask(sql: SQL, caller: Caller, req: Req<"task.edit">): Promise<TaskChange> {
	const me = caller.principal;
	if (req.title === undefined && req.description === undefined) {
		throw new KnowError(`say what task ${req.id} should say now: a new \`title\`, a new \`description\`, or both`);
	}
	return change(sql, caller, req.id, task => {
		requireHome(task, "rewriting it");
		requireCreator(caller, task, "rewrite what it asks for");
		if (isFinished(task)) {
			throw new KnowError(
				`${standing(task)}; what it asked for is what was ${task.status === "done" ? "done" : "abandoned"}, so its text stands. Create a new task if more work is needed`,
			);
		}
		const title = req.title ?? task.title;
		const description = req.description ?? task.description;
		if (title === task.title && description === task.description) {
			throw new KnowError(`task ${task.id} says that already; nothing to rewrite`);
		}
		return {
			title,
			description,
			event: { kind: "edited", body: textBefore(task) },
			notices: [
				{
					to: [task.assignee?.id],
					// Not the new text: the assignee reads the task, where the history says what it said before.
					text: `${me.handle} rewrote task ${task.id} "${oneLine(title)}": what it asks for has changed since you took it on. Read it again (know_task_get, or know tasks show) before going on.`,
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

/** Row shape of the cycle check in {@link readableBlockers}. */
interface CycleRow {
	cycle: boolean;
}

/**
 * The tasks a caller may make another wait for: each has to exist for it (a task its scope shuts
 * it out of does not exist for it) and to live on this instance. `waiting`, when given, is the
 * task that would wait: it may not wait for itself, nor for anything that already waits for it.
 */
async function readableBlockers(sql: SQL, caller: Caller, ids: readonly string[], waiting: Task | null): Promise<TaskLink[]> {
	const links: TaskLink[] = [];
	for (const id of ids) {
		if (waiting !== null && id === waiting.id) {
			throw new KnowError(`a task cannot wait for itself (${id}); name the task it really waits for`);
		}
		let blocker: Task;
		try {
			blocker = await visibleTask(sql, caller, id);
		} catch (err) {
			if (!(err instanceof KnowError)) throw err;
			throw new KnowError(
				`task ${id} cannot be waited for: there is no such task, or its scope does not admit you. Name a task you can read (task.list)`,
			);
		}
		if (blocker.home !== null) {
			throw new KnowError(
				`task ${id} is the copy of a task that lives on another instance; what a task waits for is settled between the tasks of one instance. Wait for a task of this one instead`,
			);
		}
		if (waiting !== null) {
			const cycles: CycleRow[] = await sql`
				with recursive waits(id) as (
					select ${id}::uuid
					union
					select d.blocker from task_dependencies d join waits w on d.task = w.id
				)
				select exists(select 1 from waits where id = ${waiting.id}::uuid) as cycle`;
			if (cycles[0]?.cycle === true) {
				throw new KnowError(
					`task ${id} already waits for task ${waiting.id}, itself or through others: making ${waiting.id} wait for it as well would leave both blocked for good. Take the other dependency off first (task.depend with remove)`,
				);
			}
		}
		links.push({ id: blocker.id, title: blocker.title, status: blocker.status });
	}
	return links;
}

/** The claimed tasks holding any of `areas`, apart from `except`, as the caller may see them. */
async function holdersOf(sql: SQL, caller: Caller, areas: readonly string[], except: string | null): Promise<HeldRow[]> {
	if (areas.length === 0) return [];
	const wanted = sql.array([...areas], "TEXT");
	const rows: HeldRow[] = await sql`
		select h.id, h.status,
			case when know_admits(h.scope, h.created_by, ${caller.principal.id}::uuid) then h.title end as title,
			array(select unnest(h.areas) intersect select unnest(${wanted}::text[])) as areas
		from tasks h
		where h.status = 'claimed' and h.areas && ${wanted}::text[]
			and (${except}::uuid is null or h.id <> ${except}::uuid)`;
	return rows;
}

/** What the history says about a change to what a task waits for. */
function dependsBody(added: readonly TaskLink[], removed: readonly TaskLink[]): string {
	return [
		...added.map(link => `waits for ${link.id}${named(link)}`),
		...removed.map(link => `no longer waits for ${link.id}${named(link)}`),
	].join("; ");
}

export async function dependTask(sql: SQL, caller: Caller, req: Req<"task.depend">): Promise<TaskChange> {
	const add = [...new Set(req.add ?? [])];
	const remove = [...new Set(req.remove ?? [])];
	if (add.length === 0 && remove.length === 0) {
		throw new KnowError(
			"say what to change: `add` with the tasks this one has to wait for, `remove` with those it no longer waits for",
		);
	}
	const both = add.find(id => remove.includes(id));
	if (both !== undefined) throw new KnowError(`task ${both} is in both add and remove; name it in one of the two`);
	return change(sql, caller, req.id, async task => {
		requireHome(task, "changing what it waits for");
		requireCreator(caller, task, "change what it waits for");
		if (isFinished(task)) {
			throw new KnowError(
				`${standing(task)}; a finished task waits for nothing. Create a new task if more work is needed`,
			);
		}
		const already = new Set(task.blocked_by.map(link => link.id));
		const missing = remove.find(id => !already.has(id));
		if (missing !== undefined) {
			throw new KnowError(`task ${task.id} does not wait for task ${missing}; task.get shows what it waits for`);
		}
		const added = await readableBlockers(sql, caller, add.filter(id => !already.has(id)), task);
		const removed = task.blocked_by.filter(link => remove.includes(link.id));
		if (added.length === 0 && removed.length === 0) {
			throw new KnowError(`task ${task.id} already waits for exactly those tasks; nothing to change`);
		}
		const body = dependsBody(added, removed);
		return {
			depend: { add: added.map(link => link.id), remove: removed.map(link => link.id) },
			event: { kind: "depends", body },
			notices: [{ to: [task.assignee?.id], text: `task ${task.id} now ${body}.` }],
		};
	});
}

export async function setTaskAreas(sql: SQL, caller: Caller, req: Req<"task.area">): Promise<TaskChange> {
	const areas = normalizeAreas(req.areas);
	return change(sql, caller, req.id, async task => {
		requireHome(task, "changing its areas");
		requireAreas(caller, task, areas);
		if (isFinished(task)) {
			throw new KnowError(`${standing(task)}; a finished task holds no areas. Create a new task if more work is needed`);
		}
		if (task.status === "claimed") {
			// While it is claimed it holds its areas, so it cannot take one another claimed task has.
			const [holder] = await holdersOf(sql, caller, areas.filter(area => !task.areas.includes(area)), task.id);
			if (holder !== undefined) {
				throw new KnowError(
					`${standing(task)}, and the area ${holder.areas.join(", ")} is held by task ${holder.id}${named(holder)}, which is claimed as well: two tasks that share an area are not worked on at the same time. Release one of them, or give this one another area`,
				);
			}
		}
		// The history has to say what the areas were, so that a narrowing can be read against them.
		const now = areas.length === 0 ? "no areas" : areas.join(", ");
		const before = task.areas.length === 0 ? "no areas" : task.areas.join(", ");
		return {
			areas,
			event: { kind: "area", body: `${now} (was ${before})` },
			notices: [],
		};
	});
}

/**
 * The tasks this change has just made ready: what waited for a task that is now done, what shares
 * an area the change gave up, and the task itself when it is open again or what held it back was
 * taken off. Everything here was blocked a moment ago, so each is news to a worker waiting for work.
 */
async function becameReady(sql: SQL, before: Task, after: Task): Promise<Task[]> {
	const ids = new Set<string>();
	// Only `done` satisfies a dependency: a blocker that was cancelled keeps its dependents waiting.
	if (after.status === "done") for (const link of after.blocks) ids.add(link.id);
	const freed = before.status === "claimed" ? before.areas.filter(area => after.status !== "claimed" || !after.areas.includes(area)) : [];
	if (
		after.status === "open" &&
		(before.status !== "open" || before.blocked_by.length > after.blocked_by.length || before.areas.length > after.areas.length)
	) {
		ids.add(after.id);
	}
	if (freed.length > 0) {
		const sharing: IdRow[] = await sql`
			select id from tasks where status = 'open' and areas && ${sql.array(freed, "TEXT")}::text[]`;
		for (const row of sharing) ids.add(row.id);
	}
	if (ids.size === 0) return [];
	const rows: TaskRow[] = await sql`
		select * from task_details
		where id = any(${sql.array([...ids], "TEXT")}::uuid[]) and know_task_ready(id)`;
	const tasks = rows.map(toTask);
	await decorate(sql, null, tasks);
	return tasks;
}

/**
 * What a change another instance made to a task that lives here has made ready. Dependencies and
 * areas never change over there, so the status the task had here is all that differs.
 */
export async function becameReadyRemotely(sql: SQL, before: TaskStatus, after: Task): Promise<Task[]> {
	return becameReady(sql, { ...after, status: before }, after);
}

/**
 * What a work queue that takes open tasks is told when one of them becomes ready. The notice is
 * knowd's own, so it names the change that freed the task: the reader never did it.
 */
function readyNotice(task: Task, cause: TaskCause): string {
	const areas = task.areas.length === 0 ? "" : ` (areas: ${task.areas.join(", ")})`;
	// Said of the task itself, "ready since it was released" adds nothing that its own line does not.
	const why = cause.task === task.id ? "" : ` since ${cause.text}`;
	return `${label(task)} is ready${why}${areas}. Claim it before starting.\n${task.description}`;
}

/**
 * Tells the work queues that take open tasks which tasks have just become ready. `workers` are the
 * principals of the sessions that run such a queue; each is told of a task whose scope admits it,
 * and whoever made the change is never told. Several workers may be told of one task: the claim
 * settles who gets it, and the rest take the next. `cause` is the change that made them ready
 * ({@link TaskChange.cause}).
 */
export async function wakeReady(
	sql: SQL,
	caller: Caller,
	ready: readonly Task[],
	workers: readonly string[],
	cause: TaskCause,
): Promise<Posted[]> {
	const others = workers.filter(id => id !== caller.principal.id);
	if (ready.length === 0 || others.length === 0) return [];
	const from = await knowd(sql);
	const posted: Posted[] = [];
	for (const task of ready) {
		const admitted: IdRow[] = await sql`
			select w.id from unnest(${sql.array([...others], "TEXT")}::uuid[]) as w(id)
			where know_admits(${sql.array(task.scope, "TEXT")}, ${task.created_by.id}::uuid, w.id)`;
		for (const row of admitted) {
			posted.push(await sendDirect(sql, from, row.id, readyNotice(task, cause), { task: task.id }));
		}
	}
	return posted;
}
