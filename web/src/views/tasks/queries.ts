/** The board's data: one `task.list` per status (two when an agent is matched either way), merged into the board's columns. */
import type { RequestInput, Task, TaskStatus } from "@know/protocol";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import type { Who } from "../../filters.tsx";
import { whoRequest } from "../../filters.tsx";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import type { AgentRole } from "./place.ts";

type TaskListRequest = Extract<RequestInput, { op: "task.list" }>;

/** The statuses a `task.list` is asked for, one request each. */
const STATUSES = ["open", "claimed", "done", "cancelled"] as const satisfies readonly TaskStatus[];

/** The board's columns, left to right. The two open ones are told apart by `Task.ready`. */
const COLUMNS = ["ready", "blocked", "claimed", "done", "cancelled"] as const;
export type ColumnKey = (typeof COLUMNS)[number];

/** What status a task in a column has: dropping a card on it asks for that status. */
export const COLUMN_STATUS: Record<ColumnKey, TaskStatus> = {
	ready: "open",
	blocked: "open",
	claimed: "claimed",
	done: "done",
	cancelled: "cancelled",
};

/** Which column a task belongs in: an open task by whether anything holds it back. */
function columnOf(task: Task): ColumnKey {
	if (task.status !== "open") return task.status;
	return task.ready ? "ready" : "blocked";
}

/** The most `task.list` returns, so the most one column can know of. */
export const COLUMN_LIMIT = 200;

export interface BoardColumn {
	key: ColumnKey;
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

function boardRequests(who: Who, role: AgentRole, readyOnly: boolean): TaskListRequest[] {
	const { owner, project } = whoRequest(who);
	const base: TaskListRequest = { op: "task.list", limit: COLUMN_LIMIT };
	const text = who.q.trim();
	const agent = who.agent;
	if (owner !== undefined) base.owner = owner;
	if (project !== undefined) base.project = project;
	if (who.scope.length > 0) base.scope = who.scope;
	if (text !== "") base.text = text;
	const involved: Pick<TaskListRequest, "assignee" | "created_by">[] =
		agent.length === 0
			? [{}]
			: role === "assignee"
				? [{ assignee: agent }]
				: role === "creator"
					? [{ created_by: agent }]
					: [{ assignee: agent }, { created_by: agent }];
	// Only the open column changes: `ready` asks for the open tasks that can be started now.
	return STATUSES.flatMap(status =>
		involved.map(by => ({ ...base, ...by, status: readyOnly && status === "open" ? ("ready" as const) : status })),
	);
}

export function useBoard(who: Who, role: AgentRole, readyOnly = false): BoardData {
	const { connection } = useKnowd();
	const online = useConnectionState().status === "online";
	const requests = boardRequests(who, role, readyOnly);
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
		// `ready` and `blocked` are ways of asking for open tasks: they fill the open columns.
		const asked = requests[index]?.status;
		const status = asked === "ready" || asked === "blocked" ? "open" : asked;
		if (list.length >= COLUMN_LIMIT && status !== undefined && status !== "active" && status !== "all") capped.add(status);
		for (const task of list) {
			const known = latest.get(task.id);
			if (!known || Date.parse(task.updated_at) > Date.parse(known.updated_at)) latest.set(task.id, task);
		}
	});
	const ordered = [...latest.values()].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
	return {
		// Both open columns come out of the one `open` request, so they are capped together.
		columns: COLUMNS.map(key => ({
			key,
			tasks: ordered.filter(task => columnOf(task) === key),
			capped: capped.has(COLUMN_STATUS[key]),
		})),
		total: ordered.length,
		isPending: results.some(result => result.isPending),
		error: results.find(result => result.error)?.error ?? null,
		stale: results.some(result => result.isPlaceholderData),
	};
}
