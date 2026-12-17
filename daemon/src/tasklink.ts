/**
 * Tasks across instances. A task lives on the instance of its creator. When its assignee is a
 * principal of a linked instance, that instance keeps a copy under the same id for it; what the
 * home does to the task follows to the copy, and the assignee's notes and result follow home.
 * Giving a task to a remote principal asks its instance first, which decides by its `tasks`
 * grants; everything after that has already happened where it was done and is only told.
 *
 * The other way to an assignee elsewhere is the board: an instance lets the principals of a
 * linked one take its open tasks (`claim` of a grant). They ask the task's home, which decides
 * as it does for its own (`peer.board`), and the claimant's instance then holds the same copy an
 * assignment would have made.
 */

import { isUuid, type PeerRequest, type PeerResults, type Principal, type Request, type Task, type TaskDetail, type TaskEvent, type TaskLink } from "@know/protocol";
import type { Caller } from "./caller.ts";
import { actorOf, explain, linkedPeer, mention, type Peering, type Readings, readings, takeNotice, tell, unusable } from "./crossing.ts";
import { LinkFailure } from "./link.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { resolvePrincipal } from "./scopes.ts";
import { alternatives, KnowError } from "./store.ts";
import * as tasks from "./tasks.ts";
import type { TaskChange } from "./tasks.ts";

type Req<O extends Request["op"]> = Extract<Request, { op: O }>;
type PeerReq<O extends PeerRequest["op"]> = Extract<PeerRequest, { op: O }>;

/** A task as `peer.task` describes it. */
type Described = PeerReq<"peer.task">["task"];

/** `peer.task` for one event, made by the caller, with the local principals it mentions described. */
async function frame(
	ctx: Peering,
	caller: Caller,
	task: Described,
	local: boolean,
	event: PeerReq<"peer.task">["event"],
	notice: PeerReq<"peer.task">["notice"],
): Promise<PeerReq<"peer.task">> {
	const own = await peers.requireInstance(ctx.sql);
	// The creator of a copy is the other instance's to describe, not this one's.
	const mentioned = local ? [caller.principal.id, task.created_by] : [caller.principal.id];
	return {
		op: "peer.task",
		task,
		event,
		notice,
		as: caller.principal.id,
		principals: await peers.describePrincipals(ctx.sql, own.id, [...new Set(mentioned)], true),
	};
}

/**
 * Asks the instance of a remote principal to take a task for it, before anything says here that
 * it has it. Throws what that instance refuses, and when it cannot be reached.
 */
async function offer(ctx: Peering, caller: Caller, assignee: Principal, peer: PeerRow, task: Omit<Described, "status" | "assignee">, created: boolean): Promise<void> {
	const at = new Date().toISOString();
	const asked = await frame(
		ctx,
		caller,
		{ ...task, status: "claimed", assignee: assignee.id },
		true,
		{ id: crypto.randomUUID(), kind: "assigned", body: null, at },
		{ id: crypto.randomUUID(), body: tasks.assignedNotice(caller.principal, task, created, true), created_at: at },
	);
	try {
		await ctx.link.send(peer.id, "link", asked, peer);
	} catch (err) {
		throw explain(err, peer.name, `giving the task to ${assignee.handle}`);
	}
}

/**
 * Takes back an offer the peer accepted when the change it announced then failed here: without
 * this its principal would work on a task its home does not know it has.
 */
async function withdraw(ctx: Peering, caller: Caller, peer: PeerRow, task: Omit<Described, "status" | "assignee">): Promise<void> {
	const at = new Date().toISOString();
	const body = "The task was not assigned after all: assigning it failed on the instance it lives on. Stop working on it.";
	await tell(
		ctx,
		peer,
		await frame(ctx, caller, { ...task, status: "cancelled", assignee: null }, true, { id: crypto.randomUUID(), kind: "cancelled", body, at }, null),
	);
}

/** Tells the other instances what a committed change means for them. */
export async function relay(ctx: Peering, caller: Caller, change: TaskChange): Promise<TaskChange> {
	const { task } = change;
	for (const owed of change.relays) {
		// What a new remote assignee's instance had to agree to, it was asked before the change.
		if (owed.asked) continue;
		const peer = await peers.peerById(ctx.sql, owed.peer);
		if (peer?.status !== "accepted") continue;
		const described: Described = {
			id: task.id,
			title: task.title,
			description: task.description,
			status: task.status,
			created_by: task.created_by.id,
			assignee: task.assignee?.id ?? null,
			created_at: task.created_at,
		};
		const notice = owed.notice === null ? null : { id: owed.notice.id, body: owed.notice.body, created_at: owed.notice.created_at };
		await tell(ctx, peer, await frame(ctx, caller, described, task.home === null, owed.event, notice));
	}
	return change;
}

export async function createTask(ctx: Peering, caller: Caller, req: Req<"task.create">): Promise<TaskChange> {
	const { sql } = ctx;
	const assignee = req.assignee === undefined ? null : await resolvePrincipal(sql, req.assignee);
	if (assignee === null || assignee.home === null) return tasks.createTask(sql, caller, req);
	const peer = await linkedPeer(sql, assignee.home);
	const offered = {
		id: crypto.randomUUID(),
		title: req.title,
		description: req.description,
		created_by: caller.principal.id,
		created_at: new Date().toISOString(),
	};
	await offer(ctx, caller, assignee, peer, offered, true);
	try {
		return await tasks.createTask(sql, caller, req, offered.id);
	} catch (err) {
		await withdraw(ctx, caller, peer, offered);
		throw err;
	}
}

export async function assignTask(ctx: Peering, caller: Caller, req: Req<"task.assign">): Promise<TaskChange> {
	const { sql } = ctx;
	const assignee = await resolvePrincipal(sql, req.assignee);
	if (assignee.home === null) return relay(ctx, caller, await tasks.assignTask(sql, caller, req));
	const task = await tasks.assignableTask(sql, caller, req.id, assignee, req.force === true);
	const peer = await linkedPeer(sql, assignee.home);
	const offered = { id: task.id, title: task.title, description: task.description, created_by: task.created_by.id, created_at: task.created_at };
	await offer(ctx, caller, assignee, peer, offered, false);
	try {
		return await relay(ctx, caller, await tasks.assignTask(sql, caller, req));
	} catch (err) {
		await withdraw(ctx, caller, peer, offered);
		throw err;
	}
}

/**
 * Rewriting a task whose assignee is on a linked instance: that instance holds the copy the
 * assignee works from, so it has to be able to take the change. One that does not know the
 * `edited` event would refuse it and go on showing what the task no longer says, so the rewrite
 * is refused here instead, before anything is changed.
 */
export async function editTask(ctx: Peering, caller: Caller, req: Req<"task.edit">): Promise<TaskChange> {
	const { sql } = ctx;
	const task = await tasks.visibleTask(sql, caller, req.id);
	const elsewhere = task.home === null ? task.assignee?.home : null;
	if (elsewhere !== null && elsewhere !== undefined) {
		const peer = await linkedPeer(sql, elsewhere);
		if (peers.missingOf(peer).includes("task.edit")) {
			throw new KnowError(
				`task ${req.id} is assigned to ${task.assignee?.handle}, and ${peer.name} runs an older build of Know that cannot take a rewrite: it would go on showing what the task says now. Nothing was changed. Update Know on ${peer.name}, or add a note (task.note) saying what changed instead — that is carried over`,
			);
		}
	}
	return relay(ctx, caller, await tasks.editTask(sql, caller, req));
}

/** Answers `peer.task`: what the other instance that holds a task says happened to it. */
export async function answerTask(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.task">): Promise<PeerResults["peer.task"]> {
	const { sql, hub } = ctx;
	const actor = await actorOf(sql, peer, req);
	const { event } = req;
	const local = await tasks.findTask(sql, req.task.id);
	const refuse = async (code: "unknown_task" | "unknown_principal" | "refused" | "bad_request", reason: string, message: string): Promise<never> => {
		await peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: `${event.kind} ${req.task.id}`, allowed: false, reason });
		throw new PeerError(code, message);
	};
	/** The grant that lets the sender give a task to `assignee`, or the refusal for want of one. */
	const granting = async (assignee: Principal): Promise<string | null> => {
		const verdict = await peers.judge(sql, peer, actor.id, { tasks: true, reach: [assignee.id] });
		if (verdict.allowed) return verdict.grant;
		const expired = verdict.code === "expired";
		const at = verdict.expired?.toISOString();
		await peers.logUse(sql, {
			peer: peer.id,
			principal: actor.id,
			op: req.op,
			detail: `${event.kind} ${req.task.id} to ${assignee.handle}`,
			allowed: false,
			reason: expired ? `the grant to assign tasks to ${assignee.handle} expired at ${at}` : `no grant to assign tasks to ${assignee.handle}`,
		});
		throw new PeerError(
			expired ? "expired" : "not_granted",
			`${expired ? `the grant that let you assign tasks to ${assignee.handle} on ${me.name} expired at ${at}` : `${me.name} has not granted your instance to assign tasks to ${assignee.handle}`}, so the task was not assigned. Its owner can grant it (peer.grant there with \`tasks\` and the agent); peer.granted shows what it lets you do now. Tell the person you work for`,
		);
	};
	let task: Task | null;
	let party: string | null;
	let grant: string | null = null;
	if (local === null) {
		if (event.kind !== "assigned" || req.task.assignee === null) {
			return refuse("unknown_task", "no such task", `${me.name} holds no task ${req.task.id}; a task comes into being there by being assigned to one of its principals`);
		}
		const [assignee] = (await peers.principalsById(sql, [req.task.assignee])).filter(principal => principal.home === null);
		if (!assignee) {
			return refuse("unknown_principal", "unknown assignee", `${req.task.assignee} is not a principal of ${me.name}; its directory (peer.directory) shows whom you can reach there`);
		}
		const [creator] = (await peers.principalsById(sql, [req.task.created_by])).filter(principal => principal.home === peer.id);
		if (!creator) {
			return refuse("bad_request", "creator not described", "the task's creator has to be a principal of your instance, described in `principals`");
		}
		grant = await granting(assignee);
		task = await tasks.adoptTask(sql, peer.id, actor, assignee, req);
		party = assignee.id;
	} else if (local.home === peer.id) {
		// The task's home says what became of it; the copy follows.
		party = local.assignee?.id ?? null;
		const { title, description } = req.task;
		if (event.kind === "assigned" && local.assignee !== null && req.task.assignee === local.assignee.id) {
			// Given back to the principal it was taken from: a new assignment, under the grants of now.
			grant = await granting(local.assignee);
			task = await tasks.applyRemote(sql, local, actor, event, { status: "claimed", title, description });
		} else if (event.kind === "assigned") {
			const body = `${actor.handle} gave the task to someone else or returned it to open on the instance it lives on; it is no longer assigned here.`;
			task = await tasks.applyRemote(sql, local, actor, { ...event, kind: "cancelled", body }, { status: "cancelled" });
		} else {
			const status = event.kind === "cancelled" ? "cancelled" : event.kind === "completed" ? "done" : undefined;
			// The home owns the text: an `edited` carries the new one, and any other event brings the
			// copy back in line with it, in case an edit did not get through while this peer was older.
			// A rewrite carries the text it replaced as fields of its own; the copy's history reads
			// the sentence its home reads, written here from them so that neither field can be cut.
			const recorded = event.was === undefined ? event : { ...event, body: tasks.textBefore(event.was) };
			task = await tasks.applyRemote(sql, local, actor, recorded, { status, title, description });
		}
	} else if (local.home === null && local.assignee?.home === peer.id) {
		// The assignee's instance says what was done to its copy, which there the assignee and
		// people can do; nothing else is that instance's to say.
		const theirs = actor.id === local.assignee.id || actor.kind === "user";
		if (!theirs || (event.kind !== "note" && event.kind !== "completed")) {
			return refuse("refused", "not the assignee's side to do", `task ${local.id} lives on ${me.name}: from your instance its assignee ${local.assignee.handle} and people can add notes to it and complete it; everything else is done on ${me.name}`);
		}
		if (local.status !== "claimed") {
			return refuse("refused", `the task is ${local.status}`, `task ${local.id} is ${local.status} on ${me.name}, where it lives, and takes no more notes or results`);
		}
		task = await tasks.applyRemote(sql, local, actor, event, { status: event.kind === "completed" ? "done" : undefined });
		party = local.created_by.id;
	} else {
		return refuse("unknown_task", "not a task shared with this peer", `task ${req.task.id} on ${me.name} is not assigned to a principal of your instance (any more), so there is nothing your instance can say about it`);
	}
	// Null: this event was delivered before, and so was its notice.
	if (task !== null) {
		hub.announce({ push: "activity", kind: "task", task });
		// A task of this instance that a principal over there finished can let local tasks go ahead.
		const ready = await tasks.becameReadyRemotely(sql, local?.status ?? task.status, task);
		const by: Caller = { session: peers.remoteSession(actor.id), principal: actor };
		const cause = tasks.causeOf(actor, event.kind, task.id);
		for (const woken of await tasks.wakeReady(sql, by, ready, hub.openQueues(), cause)) {
			hub.publish({ kind: "message", ...woken });
		}
		await announceAbroad(ctx, ready, cause, actor.id);
	}
	if (req.notice !== null && party !== null) await takeNotice(ctx, actor, party, req.notice, { task: req.task.id });
	await peers.logUse(sql, {
		peer: peer.id,
		principal: actor.id,
		op: req.op,
		detail: `${event.kind} ${req.task.id}${task === null ? " (delivered before)" : ""}`,
		allowed: true,
		grant,
	});
	return {};
}

// ─── The board: asking a linked instance ────────────────────────────────────────────────────

type Ask = PeerReq<"peer.board">["ask"];

/** What a linked instance answered about its board, and how the principals it mentions read here. */
interface BoardAnswer extends Readings {
	result: unknown;
	/** What it recorded for a claim or a release; null when it recorded nothing. */
	event: { id: string; at: string } | null;
}

/**
 * Asks a linked instance's board for the caller. Throws, before anything is sent, when that
 * instance is of a build that has no board to ask, and what it refuses or fails with otherwise.
 * `unsure` is run when the request may have been acted on over there without this instance
 * learning how it went: no answer was read, or one that cannot be read.
 */
async function askBoard(ctx: Peering, caller: Caller, peer: PeerRow, ask: Ask, doing: string, unsure?: () => Promise<void>): Promise<BoardAnswer> {
	const { sql } = ctx;
	peers.requireCapable(peer, "peer.board");
	const own = await peers.requireInstance(sql);
	let answer: Partial<PeerResults["peer.board"]> | null;
	try {
		answer = (await ctx.link.send(
			peer.id,
			"link",
			{ op: "peer.board", ask, as: caller.principal.id, principals: await peers.describePrincipals(sql, own.id, [caller.principal.id], true) },
			peer,
		)) as Partial<PeerResults["peer.board"]> | null;
	} catch (err) {
		if (err instanceof LinkFailure && err.maybeDelivered) await unsure?.();
		throw explain(err, peer.name, doing);
	}
	let read: Readings;
	try {
		read = await readings(sql, own.id, peer, answer?.principals ?? []);
	} catch (err) {
		await unsure?.();
		throw err;
	}
	// It answered, so this principal asks that board: it is told what becomes ready there.
	await tasks.askedBoard(sql, peer.id, caller.principal.id);
	const said: unknown = answer?.event;
	const event =
		typeof said === "object" && said !== null && "id" in said && typeof said.id === "string" && isUuid(said.id) && "at" in said && typeof said.at === "string" && !Number.isNaN(Date.parse(said.at))
			? { id: said.id, at: said.at }
			: null;
	return { ...read, result: answer?.result, event };
}

const STATUSES: readonly string[] = ["open", "claimed", "done", "cancelled"] satisfies Task["status"][];

function isPrincipal(value: unknown): value is Principal {
	return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && isUuid(value.id);
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function links(value: unknown): TaskLink[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item: unknown): TaskLink[] => {
		if (typeof item !== "object" || item === null || !("id" in item) || typeof item.id !== "string" || !isUuid(item.id)) return [];
		const status = "status" in item && typeof item.status === "string" && STATUSES.includes(item.status) ? (item.status as Task["status"]) : null;
		if (status === null) return [];
		return [{ id: item.id, status, title: "title" in item && typeof item.title === "string" ? item.title : null }];
	});
}

/**
 * A task of a peer's answer as this instance shows it: at home there, its principals as they are
 * known here. What cannot be a task is that instance's mistake, said as such.
 */
function taskOf(value: unknown, peer: PeerRow, read: Readings): Task {
	const bad = unusable(peer.name, "its answer is not the task that was asked for");
	if (typeof value !== "object" || value === null) throw bad;
	const said = value as Partial<Record<keyof Task, unknown>>;
	const { id, title, description, status, created_at, created_by, assignee, waiting_for } = said;
	if (typeof id !== "string" || !isUuid(id) || typeof title !== "string" || title === "" || typeof description !== "string" || description === "") throw bad;
	if (typeof status !== "string" || !STATUSES.includes(status) || typeof created_at !== "string" || Number.isNaN(Date.parse(created_at))) throw bad;
	if (!isPrincipal(created_by) || (assignee != null && !isPrincipal(assignee))) throw bad;
	const waiting =
		typeof waiting_for === "object" && waiting_for !== null && "text" in waiting_for && typeof waiting_for.text === "string"
			? { tasks: links("tasks" in waiting_for ? waiting_for.tasks : []), areas: [], text: waiting_for.text }
			: null;
	return {
		id,
		title,
		description,
		scope: strings(said.scope),
		status: status as Task["status"],
		created_by: read.local(created_by),
		assignee: assignee == null ? null : read.local(assignee),
		created_at,
		updated_at: typeof said.updated_at === "string" ? said.updated_at : created_at,
		blocked_by: links(said.blocked_by),
		blocks: links(said.blocks),
		areas: strings(said.areas),
		ready: said.ready === true,
		waiting_for: waiting,
		home: peer.id,
	};
}

const EVENT_KINDS: readonly string[] = ["created", "claimed", "released", "assigned", "handed", "note", "completed", "cancelled", "edited", "scope", "depends", "area"] satisfies TaskEvent["kind"][];

/** `task.list`: this instance's tasks, or with `instance` the board of that linked instance. */
export async function listTasks(ctx: Peering, caller: Caller, req: Req<"task.list">): Promise<Task[]> {
	if (req.instance === undefined) return tasks.listTasks(ctx.sql, caller, req);
	const peer = await linkedPeer(ctx.sql, req.instance);
	const yours = "what you took from there is in your own list (task.list without `instance`)";
	const narrowed = (["assignee", "created_by", "owner", "project"] as const).filter(key => req[key] !== undefined);
	if (narrowed.length > 0) {
		throw new KnowError(
			`the board of ${peer.name} is its open tasks, which nobody holds yet, so ${narrowed.map(key => `\`${key}\``).join(", ")} cannot narrow it: with \`instance\`, filter by \`text\` or \`scope\`; ${yours}`,
		);
	}
	if (req.status !== "active" && req.status !== "open" && req.status !== "ready" && req.status !== "blocked") {
		throw new KnowError(`the board of ${peer.name} is its open tasks: with \`instance\`, \`status\` is ready, open or blocked, not ${req.status}; ${yours}`);
	}
	const status = req.status === "active" ? "open" : req.status;
	const answer = await askBoard(ctx, caller, peer, { kind: "list", status, scope: alternatives(req.scope), text: req.text, limit: req.limit }, "listing the tasks on its board");
	if (!Array.isArray(answer.result)) throw unusable(peer.name, "its answer is not the list that was asked for");
	return answer.result.map((task: unknown) => taskOf(task, peer, answer));
}

/** `task.get`: a task here, or with `instance` one on the board of that linked instance, read from it. */
export async function getTask(ctx: Peering, caller: Caller, req: Req<"task.get">): Promise<TaskDetail> {
	if (req.instance === undefined) return tasks.getTask(ctx.sql, caller, req.id);
	const peer = await linkedPeer(ctx.sql, req.instance);
	const answer = await askBoard(ctx, caller, peer, { kind: "get", id: req.id }, `reading task ${req.id}`);
	const task = taskOf(answer.result, peer, answer);
	const history: unknown = (answer.result as { events?: unknown }).events;
	const events = (Array.isArray(history) ? history : []).flatMap((event: unknown): TaskEvent[] => {
		if (typeof event !== "object" || event === null || !("kind" in event) || typeof event.kind !== "string" || !EVENT_KINDS.includes(event.kind)) return [];
		if (!("by" in event) || !isPrincipal(event.by) || !("at" in event) || typeof event.at !== "string") return [];
		const assignee = "assignee" in event && isPrincipal(event.assignee) ? answer.local(event.assignee) : null;
		const body = "body" in event && typeof event.body === "string" ? event.body : null;
		return [{ kind: event.kind as TaskEvent["kind"], by: answer.local(event.by), body, assignee, at: event.at }];
	});
	return { ...task, events };
}

/** Gives back what was just claimed on a peer for a copy that could not be made here; a failure of that is only logged. */
async function giveBack(ctx: Peering, caller: Caller, peer: PeerRow, id: string): Promise<void> {
	try {
		await askBoard(ctx, caller, peer, { kind: "release", id }, `giving task ${id} back`);
	} catch (err) {
		console.warn(`task ${id} was claimed on ${peer.name} and could not be given back:`, err instanceof Error ? err.message : err);
	}
}

/**
 * `task.claim`: a task here, or with `instance` one off the board of that linked instance. That
 * instance decides the claim; once it has, the copy the claimant works from is made here, as an
 * assignment from there would have made it.
 */
export async function claimTask(ctx: Peering, caller: Caller, req: Req<"task.claim">): Promise<TaskChange> {
	const { sql } = ctx;
	if (req.instance === undefined) return tasks.claimTask(sql, caller, req);
	const me = caller.principal;
	const peer = await linkedPeer(sql, req.instance);
	if (req.force === true) {
		throw new KnowError(
			`\`force\` is not carried to ${peer.name}: a task is forced on the instance it lives on, by a person there. Claim a task of its board that is ready (task.list with \`instance\` and status "ready")`,
		);
	}
	const held = await tasks.findTask(sql, req.id);
	if (held !== null && held.home !== peer.id) {
		throw new KnowError(
			held.home === null
				? `task ${req.id} is a task of this instance, not of ${peer.name}: claim it without \`instance\``
				: `task ${req.id} is held here as a task of another instance than ${peer.name}; list the board of ${peer.name} (task.list with \`instance\`) for the right id`,
		);
	}
	if (held !== null && held.status === "claimed" && held.assignee?.id === me.id) {
		throw new KnowError(`task ${held.id} is already yours; add notes as you go and complete it with a result when it is done`);
	}
	// From here on that instance may hold the task for the caller. Whatever keeps a copy from being
	// made here gives it back: without a copy the claimant has nothing to work from or to release,
	// and the task would stay held over there with its areas.
	const undo = (): Promise<void> => giveBack(ctx, caller, peer, req.id);
	const answer = await askBoard(ctx, caller, peer, { kind: "claim", id: req.id }, `claiming task ${req.id}`, undo);
	const event = answer.event ?? { id: crypto.randomUUID(), at: new Date().toISOString() };
	let copy: Task | null;
	try {
		const taken = taskOf(answer.result, peer, answer);
		if (taken.id !== req.id || taken.status !== "claimed" || taken.assignee?.id !== me.id) {
			throw unusable(peer.name, "it answered a claim with a task that is not claimed by the one who asked");
		}
		// The copy names its creator, so that instance has to have described it as one of its own.
		if (answer.known.get(taken.created_by.id)?.home !== peer.id) {
			throw unusable(peer.name, `it claimed task ${req.id} for you without saying who of its principals created it, so no copy of it can be kept here; the claim was given back`);
		}
		const said = { id: taken.id, title: taken.title, description: taken.description, created_by: taken.created_by.id, created_at: taken.created_at };
		copy = await tasks.claimedCopy(sql, peer.id, me, said, event);
	} catch (err) {
		await undo();
		throw err;
	}
	if (copy === null) {
		await undo();
		throw unusable(peer.name, `it claimed task ${req.id} for you under an id that is another task's here, so no copy of it can be kept; the claim was given back`);
	}
	return { task: copy, notices: [], relays: [], ready: [], cause: tasks.causeOf(me, "claimed", copy.id), recorded: event };
}

/**
 * `task.release`: a task of this instance, or the copy of one that lives on a linked instance.
 * The copy's assignee gives it back by asking its home, where the task is open again; the copy
 * here is then closed, as it is when the home takes a task away.
 */
export async function releaseTask(ctx: Peering, caller: Caller, id: string): Promise<TaskChange> {
	const { sql } = ctx;
	const task = await tasks.visibleTask(sql, caller, id);
	if (task.home === null) return relay(ctx, caller, await tasks.releaseTask(sql, caller, id));
	const me = caller.principal;
	const peer = await linkedPeer(sql, task.home);
	const holder = task.assignee?.handle ?? "its assignee";
	if (task.status !== "claimed") {
		throw new KnowError(`task ${id} is ${task.status}; only a claimed task can be released. It lives on ${peer.name}: its board (task.list with \`instance\`) shows whether it is open there`);
	}
	if (task.assignee?.id !== me.id) {
		throw new KnowError(
			`task ${id} lives on ${peer.name} and this is the copy held for ${holder}: from here only ${holder} can give it back. Its creator ${task.created_by.handle} or a person on ${peer.name} can release it there`,
		);
	}
	if (peers.lacking(peer, "peer.board") !== null) {
		throw new KnowError(
			`task ${id} lives on ${peer.name}, which runs an older build of Know that cannot take a task back from here. Add a note to the task asking ${task.created_by.handle} to release it (it is carried over), or complete it with a result saying how far it got`,
		);
	}
	const answer = await askBoard(ctx, caller, peer, { kind: "release", id }, `giving task ${id} back`);
	const event = answer.event ?? { id: crypto.randomUUID(), at: new Date().toISOString() };
	// No event: that instance no longer held the task for the caller, so there was nothing to give back.
	const body = answer.event === null ? `no longer held on ${peer.name}, where it lives: this copy is closed.` : `given back to ${peer.name}, where it lives: it is open again there.`;
	const close = (as: { id: string; at: string }): Promise<Task | null> => tasks.applyRemote(sql, task, me, { id: as.id, kind: "released", body, at: as.at }, { status: "cancelled" });
	let closed = await close(event);
	if (closed === null) {
		// The id it named is already an event here, so nothing was recorded. A copy that is still
		// claimed is closed under an id of this instance's own: it must not stay held here alone.
		const now = await tasks.findTask(sql, id);
		closed = now?.status === "claimed" ? await close({ id: crypto.randomUUID(), at: new Date().toISOString() }) : now;
	}
	return { task: closed ?? task, notices: [], relays: [], ready: [], cause: tasks.causeOf(me, "released", id), recorded: event };
}

// ─── The board: answering a linked instance ─────────────────────────────────────────────────

/**
 * Tells the linked instances whose principals may take a task that it has just become ready: the
 * counterpart of {@link tasks.wakeReady} for work queues elsewhere. Each instance passes it on to
 * its own queues, or to nobody. `except` made the change and is not told.
 */
export async function announceAbroad(ctx: Peering, ready: readonly Task[], cause: tasks.TaskCause, except: string): Promise<void> {
	const { sql } = ctx;
	for (const task of ready) {
		if (task.home !== null) continue;
		for (const { peer: id, principals } of await tasks.boardWatchers(sql, task, except)) {
			const peer = await peers.peerById(sql, id);
			// An instance without a board to ask has no use for what is on this one.
			if (peer?.status !== "accepted" || peers.rangeOf(peer) !== null || peers.lacking(peer, "peer.board.ready") !== null) continue;
			mention(ctx, peer, {
				op: "peer.board.ready",
				task: { id: task.id, title: task.title, description: task.description, areas: task.areas },
				// Said of the task itself, "ready since it was released" adds nothing.
				cause: cause.task === task.id ? null : cause.text.slice(0, 500),
				to: principals,
			});
		}
	}
}

/** The events whose body may name other tasks by title: see `get` in {@link answerBoard}. */
const NAMES_OTHER_TASKS: readonly TaskEvent["kind"][] = ["depends", "claimed", "assigned"];

/** Delivers what a change made here by a principal of a linked instance owes: as `settleTask` does for a client's. */
async function settle(ctx: Peering, caller: Caller, change: TaskChange): Promise<void> {
	const { sql, hub } = ctx;
	for (const notice of change.notices) hub.publish({ kind: "message", ...notice });
	for (const woken of await tasks.wakeReady(sql, caller, change.ready, hub.openQueues(), change.cause)) {
		hub.publish({ kind: "message", ...woken });
	}
	await announceAbroad(ctx, change.ready, change.cause, caller.principal.id);
	hub.announce({ push: "activity", kind: "task", task: change.task });
}

/** Answers `peer.board`: this instance's open tasks, for a principal of a linked instance that may take them. */
export async function answerBoard(ctx: Peering, me: peers.Instance, peer: PeerRow, req: PeerReq<"peer.board">): Promise<PeerResults["peer.board"]> {
	const { sql } = ctx;
	const actor = await actorOf(sql, peer, req);
	const { ask } = req;
	const caller: Caller = { session: peers.remoteSession(actor.id), principal: actor };
	// A `mine` peer reads as a local principal of its name does; any other is shown the tasks on its
	// board and no title of what they wait for.
	const reader = peer.tier === "mine" ? actor.id : null;
	const what = ask.kind === "list" ? `list ${ask.status}` : `${ask.kind} ${ask.id}`;
	const log = (allowed: boolean, more: { detail?: string; reason?: string; grant?: string | null } = {}): Promise<void> =>
		peers.logUse(sql, { peer: peer.id, principal: actor.id, op: req.op, detail: more.detail ?? what, allowed, reason: more.reason, grant: more.grant });
	/** The grant that covers `need`, or the refusal for want of it; `doing` completes "... to <doing>". */
	const granted = async (need: peers.Need, doing: string): Promise<string | null> => {
		const verdict = await peers.judge(sql, peer, actor.id, need);
		if (verdict.allowed) return verdict.grant;
		const expired = verdict.code === "expired";
		const at = verdict.expired?.toISOString();
		await log(false, { reason: expired ? `the grant to ${doing} expired at ${at}` : `no grant to ${doing}` });
		throw new PeerError(
			expired ? "expired" : "not_granted",
			`${expired ? `the grant that let you ${doing} on ${me.name} expired at ${at}` : `${me.name} has not granted your instance to ${doing}`}. Its owner can grant it (peer.grant there with \`claim\` and the task scopes); peer.granted shows what it lets you do now. Tell the person you work for`,
		);
	};
	/** One answer for a task outside what it may take and for no task at all, so that an id tells it nothing. */
	const hidden = async (id: string): Promise<never> => {
		await log(false, { reason: "no such task on the board" });
		throw new PeerError(
			"not_granted",
			`${me.name} holds no task ${id} that it lets you take: there is none, someone else holds it, or it is outside the scopes granted to you (peer.granted shows them). List its board for what can be started now`,
		);
	};
	const sight = (id: string): tasks.Sight => ({
		reader,
		see: async () => {
			const task = await tasks.boardTask(sql, actor.id, reader, id);
			if (task !== null) return task;
			// It was there a moment ago.
			throw new KnowError(
				`task ${id} is no longer on the board of ${me.name}: someone else took it, or it was withdrawn, while your request was being applied. List the board again for what can be started now`,
			);
		},
	});
	const parties = (task: Task): Principal[] => (task.assignee === null ? [task.created_by] : [task.created_by, task.assignee]);
	const answer = async (result: PeerResults["peer.board"]["result"], mentioned: readonly Principal[], event: { id: string; at: string } | null): Promise<PeerResults["peer.board"]> => ({
		result,
		event,
		principals: await peers.describePrincipals(sql, me.id, [...new Set(mentioned.map(principal => principal.id))], true),
	});

	if (ask.kind === "list") {
		const grant = await granted({ board: true }, "take tasks from its board");
		const found = await tasks.boardTasks(sql, actor.id, reader, ask);
		await log(true, { detail: `${what}: ${found.length} returned`, grant });
		return answer(found, found.flatMap(parties), null);
	}
	const found = await tasks.boardTask(sql, actor.id, reader, ask.id);
	// Giving back what is not there to give back changes nothing and says nothing: the same answer
	// for a task it no longer holds, one it never could see, and no task at all.
	if (found === null && ask.kind === "release") {
		await log(true, { detail: `${what} (not held)` });
		return answer(null, [], null);
	}
	const task = found ?? (await hidden(ask.id));
	const holds = task.status === "claimed" && task.assignee?.id === actor.id;
	try {
		switch (ask.kind) {
			case "get": {
				// What it holds or held it reads whatever its grants are now.
				const grant = task.assignee?.id === actor.id ? null : await granted({ claim: task.scope }, `take tasks in ${task.scope.join(", ")}`);
				const whole = await tasks.withHistory(sql, task);
				// What a dependency changed, and why a claim or an assignment was forced, name other tasks by
				// their titles, as whoever made the change could read them. A `peer` is shown none of those.
				const detail = reader !== null ? whole : { ...whole, events: whole.events.map(event => (NAMES_OTHER_TASKS.includes(event.kind) ? { ...event, body: null } : event)) };
				await log(true, { grant });
				return answer(detail, [...parties(task), ...detail.events.flatMap(event => (event.assignee === null ? [event.by] : [event.by, event.assignee]))], null);
			}
			case "claim": {
				// Asked again by its holder, whose instance may have missed the answer: nothing to change.
				if (holds) {
					await log(true, { detail: `${what} (held already)` });
					return answer(task, parties(task), null);
				}
				const grant = await granted({ claim: task.scope }, `take tasks in ${task.scope.join(", ")}`);
				const change = await tasks.claimTask(sql, caller, { id: ask.id }, sight(ask.id));
				await settle(ctx, caller, change);
				await log(true, { grant });
				return answer(change.task, parties(change.task), change.recorded);
			}
			case "release": {
				// Giving back needs no grant, and giving back what is not held (any more) changes nothing.
				if (!holds) {
					await log(true, { detail: `${what} (not held)` });
					return answer(task, parties(task), null);
				}
				// The instance that asked closes its own copy: nothing is relayed back to it.
				const change = await tasks.releaseTask(sql, caller, ask.id, sight(ask.id));
				await settle(ctx, caller, change);
				await log(true);
				return answer(change.task, parties(change.task), change.recorded);
			}
		}
	} catch (err) {
		if (!(err instanceof KnowError)) throw err;
		// Allowed, and turned down by the rules every claimant here is under.
		await log(false, { reason: err.message.slice(0, 300) });
		throw new PeerError("refused", err.message);
	}
}

/**
 * Answers `peer.board.ready`: a task on the sender's board became ready. Told, as this instance's
 * own notice, to those of the principals it names that run a work queue taking open tasks and
 * have asked that board before, and to nobody else.
 */
export async function answerReady(ctx: Peering, peer: PeerRow, req: PeerReq<"peer.board.ready">): Promise<PeerResults["peer.board.ready"]> {
	const { sql, hub } = ctx;
	const taking = new Set(hub.openQueues());
	const askers = await tasks.boardAskers(sql, peer.id, req.to.filter(id => taking.has(id)));
	const posted = await tasks.tellReadyAbroad(sql, askers, tasks.readyAbroadNotice(peer.name, req.task, req.cause));
	for (const notice of posted) hub.publish({ kind: "message", ...notice });
	await peers.logUse(sql, { peer: peer.id, principal: null, op: req.op, detail: `${req.task.id}: told ${posted.length}`, allowed: true });
	return { told: posted.length };
}
