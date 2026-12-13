/**
 * Tasks across instances. A task lives on the instance of its creator. When its assignee is a
 * principal of a linked instance, that instance keeps a copy under the same id for it; what the
 * home does to the task follows to the copy, and the assignee's notes and result follow home.
 * Giving a task to a remote principal asks its instance first, which decides by its `tasks`
 * grants; everything after that has already happened where it was done and is only told.
 */

import type { PeerRequest, PeerResults, Principal, Request, Task } from "@know/protocol";
import type { Caller } from "./caller.ts";
import { actorOf, explain, linkedPeer, type Peering, takeNotice, tell } from "./crossing.ts";
import * as peers from "./peers.ts";
import { PeerError, type PeerRow } from "./peers.ts";
import { resolvePrincipal } from "./scopes.ts";
import { KnowError } from "./store.ts";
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
