/** Where the Tasks view is, as its part of the URL: `#/tasks[/<task id>]?<filters>&as=&ready=&new=&do=`. */
import { type Who, whoParams } from "../../filters.tsx";
import { placeHref } from "../../route.ts";

/**
 * How the agent filter is applied. `task.list` narrows by assignee and by creator separately, so
 * `any` asks both ways and merges the answers.
 */
export const ROLES = ["any", "assignee", "creator"] as const;
export type AgentRole = (typeof ROLES)[number];

/** The forms of the task panel; at most one is open. */
export const ACTS = ["assign", "note", "edit", "complete", "cancel"] as const;
export type Act = (typeof ACTS)[number];

export interface Target {
	/** The task shown beside the board. */
	task: string | null;
	/** The form for a new task is open; only without a task. */
	create: boolean;
	/** The form open on the task. */
	act: Act | null;
}

export const BOARD: Target = { task: null, create: false, act: null };

export function readRole(params: URLSearchParams): AgentRole {
	return ROLES.find(role => role === params.get("as")) ?? "any";
}

export function readAct(params: URLSearchParams): Act | null {
	return ACTS.find(act => act === params.get("do")) ?? null;
}

/** Whether the board shows only the open tasks that can be started now. */
export function readReady(params: URLSearchParams): boolean {
	return params.get("ready") === "1";
}

export function tasksHref(who: Who, role: AgentRole, target: Target, ready = false): string {
	return placeHref("tasks", target.task === null ? [] : [target.task], {
		...whoParams(who),
		as: who.agent.length > 0 && role !== "any" ? role : null,
		ready: ready ? "1" : null,
		new: target.task === null && target.create,
		do: target.task === null ? null : target.act,
	});
}

/** Links within the view that keep the filters as they are. */
export interface Links {
	board: string;
	create: string;
	task(id: string, act?: Act | null): string;
}
