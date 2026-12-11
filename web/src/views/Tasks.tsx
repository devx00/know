import type { PrincipalInfo } from "@know/protocol";
import { useMemo } from "react";
import { usePrincipals } from "../data.ts";
import { FilterBar, NO_WHO, readWho } from "../filters.tsx";
import { go, usePlace } from "../route.ts";
import { Problem, QueryNote } from "../ui.tsx";
import { Board } from "./tasks/Board.tsx";
import { TaskPanel } from "./tasks/Detail.tsx";
import { NewTask } from "./tasks/NewTask.tsx";
import { useNow } from "./tasks/people.tsx";
import { type AgentRole, BOARD, type Links, ROLES, readAct, readReady, readRole, type Target, tasksHref } from "./tasks/place.ts";
import { useBoard } from "./tasks/queries.ts";
import "./tasks/tasks.css";

const ROLE_LABELS: Record<AgentRole, string> = { any: "either", assignee: "assignee", creator: "creator" };

export function Tasks() {
	const place = usePlace();
	const who = readWho(place.params);
	const role = readRole(place.params);
	const ready = readReady(place.params);
	const task = place.path[0] || null;
	const target: Target = {
		task,
		create: task === null && place.params.has("new"),
		act: task === null ? null : readAct(place.params),
	};
	const links: Links = {
		board: tasksHref(who, role, BOARD, ready),
		create: tasksHref(who, role, { ...BOARD, create: true }, ready),
		task: (id, act = null) => tasksHref(who, role, { task: id, create: false, act }, ready),
	};

	const now = useNow();
	const board = useBoard(who, role, ready);
	const principals = usePrincipals("");
	const directory = useMemo(
		() => new Map<string, PrincipalInfo>((principals.data ?? []).map(principal => [principal.id, principal])),
		[principals.data],
	);
	const filtered = who.q.trim() !== "" || [who.scope, who.owner, who.agent, who.project].some(chosen => chosen.length > 0);
	const panel = target.task !== null || target.create;

	return (
		<div className={panel ? "tasks tasks-with-panel" : "tasks"}>
			<div className="tasks-main">
				<div className="toolbar tasks-toolbar">
					<FilterBar
						value={who}
						onChange={next => go(tasksHref(next, role, target, ready), { replace: true })}
						searchLabel="Search titles and descriptions"
					>
						{who.agent.length > 0 && (
							<span className="tasks-role-choice">
								<span className="hint">agent as</span>
								<nav className="segmented" aria-label="How the agent is involved in the task">
									{ROLES.map(other => (
										<a
											key={other}
											href={tasksHref(who, other, target, ready)}
											title={other === "any" ? "Tasks it created and tasks assigned to it" : undefined}
											aria-current={other === role ? "true" : undefined}
										>
											{ROLE_LABELS[other]}
										</a>
									))}
								</nav>
							</span>
						)}
						<span className="tasks-role-choice">
							<span className="hint">open tasks</span>
							<nav className="segmented" aria-label="Which open tasks the board shows">
								<a href={tasksHref(who, role, target, false)} title="Every open task, blocked or not" aria-current={ready ? undefined : "true"}>
									all
								</a>
								<a
									href={tasksHref(who, role, target, true)}
									title="Only the open tasks that can be started now: nothing left to wait for, no area held by a claimed task"
									aria-current={ready ? "true" : undefined}
								>
									ready
								</a>
							</nav>
						</span>
					</FilterBar>
					<a className="tasks-new" href={links.create}>
						New task
					</a>
				</div>
				<Problem error={board.error} />
				<Problem error={principals.error} />
				{board.total > 0 ? (
					<Board board={board} selected={target.task} links={links} directory={directory} now={now} />
				) : board.isPending ? (
					<QueryNote query={board} />
				) : board.error ? null : filtered ? (
					<div className="empty">
						<p>No tasks match these filters.</p>
						<p>
							<a href={tasksHref(NO_WHO, "any", target)}>Clear the filters</a>
						</p>
					</div>
				) : (
					<div className="empty tasks-intro">
						<p>
							A task is a piece of work handed from one agent or person to another: someone creates it, a principal in its
							scope claims it or is assigned it, reports on it with notes, and completes it with a result. The board shows
							each task as a card in the column of its state.
						</p>
						<p>
							There are no tasks yet. <a href={links.create}>Create the first one</a>, or have an agent delegate work with{" "}
							<code>/delegate</code>.
						</p>
					</div>
				)}
			</div>
			{panel && (
				<aside className="tasks-panel" aria-label={target.task === null ? "New task" : "Task"}>
					<a className="tasks-close" href={links.board}>
						Close
					</a>
					{target.task === null ? (
						<NewTask directory={directory} onCreated={created => go(links.task(created.id))} />
					) : (
						<TaskPanel key={target.task} id={target.task} act={target.act} links={links} directory={directory} now={now} />
					)}
				</aside>
			)}
		</div>
	);
}
