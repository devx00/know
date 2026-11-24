/** The board's data: one `task.list` per column (two when an agent is matched either way), merged. */
import type { RequestInput, Task, TaskStatus } from "@know/protocol";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import type { Who } from "../../filters.tsx";
import { whoRequest } from "../../filters.tsx";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import type { AgentRole } from "./place.ts";

type TaskListRequest = Extract<RequestInput, { op: "task.list" }>;

export const STATUSES = ["open", "claimed", "done", "cancelled"] as const satisfies readonly TaskStatus[];

/** The most `task.list` returns, so the most one column can know of. */
export const COLUMN_LIMIT = 200;

export interface BoardColumn {
	status: TaskStatus;
	/** Most recently updated first. */
	tasks: Task[];
	/** A request for this status came back full: there may be more tasks than these. */
	capped: boolean;
}

export interface BoardData {
	columns: BoardColumn[];
	total: number;
	isPending: boolean;
	error: Error | null;
	/** What is shown answers the previous filter; the current one is on its way. */
	stale: boolean;
}

function boardRequests(who: Who, role: AgentRole): TaskListRequest[] {
	const { owner, project } = whoRequest(who);
	const base: TaskListRequest = { op: "task.list", limit: COLUMN_LIMIT };
	const scope = who.scope.trim();
	const text = who.q.trim();
	const agent = who.agent.trim();
	if (owner !== undefined) base.owner = owner;
	if (project !== undefined) base.project = project;
	if (scope !== "") base.scope = scope;
	if (text !== "") base.text = text;
	const involved: Pick<TaskListRequest, "assignee" | "created_by">[] =
		agent === ""
			? [{}]
			: role === "assignee"
				? [{ assignee: agent }]
				: role === "creator"
					? [{ created_by: agent }]
					: [{ assignee: agent }, { created_by: agent }];
	return STATUSES.flatMap(status => involved.map(by => ({ ...base, ...by, status })));
}

export function useBoard(who: Who, role: AgentRole): BoardData {
	const { connection } = useKnowd();
	const online = useConnectionState().status === "online";
	const requests = boardRequests(who, role);
	const results = useQueries({
		queries: requests.map(request => ({
			// Under "tasks", and each a plain `Task[]`: that is what the cache patches and refetches when a task changes.
			queryKey: ["tasks", "board", request],
			queryFn: () => connection.request(request),
			enabled: online,
			placeholderData: keepPreviousData,
		})),
	});

	// A task goes in the column of its own status, not of the request that returned it: a change is
	// patched into every cached list at once, so the card moves before the lists are fetched again.
	const latest = new Map<string, Task>();
	const capped = new Set<TaskStatus>();
	results.forEach((result, index) => {
		const list = result.data ?? [];
		const status = requests[index]?.status;
		if (list.length >= COLUMN_LIMIT && status !== undefined && status !== "active" && status !== "all") capped.add(status);
		for (const task of list) {
			const known = latest.get(task.id);
			if (!known || Date.parse(task.updated_at) > Date.parse(known.updated_at)) latest.set(task.id, task);
		}
	});
	const ordered = [...latest.values()].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
	return {
		columns: STATUSES.map(status => ({
			status,
			tasks: ordered.filter(task => task.status === status),
			capped: capped.has(status),
		})),
		total: ordered.length,
		isPending: results.some(result => result.isPending),
		error: results.find(result => result.error)?.error ?? null,
		stale: results.some(result => result.isPlaceholderData),
	};
}
