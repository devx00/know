/** The kanban board: a column per status, a card per task, and moving a card by dropping it on another column. */
import type { PrincipalInfo, Task, TaskStatus, TaskWait } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { type DragEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { preview } from "../../boundary.tsx";
import { useTaskChanged } from "../../data.ts";
import { useKnowd } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { ScopeChips } from "../../scope.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { Ago, Person, Presence } from "./people.tsx";
import type { Links } from "./place.ts";
import { type BoardColumn, type BoardData, COLUMN_LIMIT } from "./queries.ts";

const LABELS: Record<TaskStatus, string> = { open: "Open", claimed: "Claimed", done: "Done", cancelled: "Cancelled" };
/** Finished tasks pile up, so their columns can be folded away and start with the latest few. */
const FINISHED: readonly TaskStatus[] = ["done", "cancelled"];
const FINISHED_SHOWN = 15;
const FINISHED_MORE = 30;
const EXCERPT_CHARS = 280;
const COLLAPSED_KEY = "know.tasks.collapsed";

/**
 * What dropping a task on a column does. A move that is one request is made at once; one that needs
 * words opens its form on the task; anything else is refused, with the reason when there is one to give.
 */
type Drop =
	| { kind: "claim" | "release"; hint: string }
	| { kind: "form"; act: "complete" | "cancel"; hint: string }
	| { kind: "refuse"; hint: string | null };

function dropOn(task: Task, target: TaskStatus): Drop {
	if (task.status === target) return { kind: "refuse", hint: null };
	// The copy of a task that lives on a linked instance: only its home releases or cancels it.
	if (task.home !== null && (target === "open" || target === "cancelled")) {
		return { kind: "refuse", hint: `Only the instance it lives on ${target === "open" ? "releases" : "cancels"} it` };
	}
	switch (target) {
		case "open":
			return { kind: "release", hint: "Drop to release it: open for anyone in scope to claim" };
		case "claimed":
			return { kind: "claim", hint: "Drop to claim it for yourself" };
		case "done":
			return task.status === "claimed"
				? { kind: "form", act: "complete", hint: "Drop to complete it: you are asked for the result" }
				: { kind: "refuse", hint: "Only a claimed task can be completed" };
		case "cancelled":
			return { kind: "form", act: "cancel", hint: "Drop to cancel it: you are asked for the reason" };
	}
}

function readCollapsed(): readonly TaskStatus[] {
	const stored = localStorage.getItem(COLLAPSED_KEY);
	if (stored === null) return ["cancelled"];
	return FINISHED.filter(status => stored.split(",").includes(status));
}

export function Board({
	board,
	selected,
	links,
	directory,
	now,
}: {
	board: BoardData;
	/** The task open beside the board. */
	selected: string | null;
	links: Links;
	directory: ReadonlyMap<string, PrincipalInfo>;
	now: number;
}) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const [collapsed, setCollapsed] = useState(readCollapsed);
	// The task being dragged. The ref is what a drop acts on; the state, set a frame later, is what
	// the columns show: changing the page inside `dragstart` makes some browsers abandon the drag.
	const carried = useRef<Task | null>(null);
	const frame = useRef(0);
	const [dragged, setDragged] = useState<Task | null>(null);
	const move = useMutation({
		mutationFn: ({ task, kind }: { task: Task; kind: "claim" | "release" }) =>
			kind === "claim" ? connection.request({ op: "task.claim", id: task.id }) : connection.request({ op: "task.release", id: task.id }),
		onSuccess: changed,
	});
	const failed = move.error && move.variables ? { id: move.variables.task.id, error: move.error } : null;

	const toggle = (status: TaskStatus) => {
		const next = collapsed.includes(status) ? collapsed.filter(other => other !== status) : [...collapsed, status];
		setCollapsed(next);
		localStorage.setItem(COLLAPSED_KEY, next.join(","));
	};
	const lift = (task: Task) => {
		carried.current = task;
		frame.current = requestAnimationFrame(() => setDragged(task));
	};
	const put = () => {
		cancelAnimationFrame(frame.current);
		carried.current = null;
		setDragged(null);
	};
	const drop = (target: TaskStatus) => {
		const task = carried.current;
		put();
		if (!task) return;
		const action = dropOn(task, target);
		if (action.kind === "form") go(links.task(task.id, action.act));
		else if (action.kind !== "refuse") move.mutate({ task, kind: action.kind });
	};

	return (
		<div className={board.stale ? "tasks-board stale" : "tasks-board"}>
			{board.columns.map(column => (
				<Column
					key={column.status}
					column={column}
					collapsed={collapsed.includes(column.status)}
					onToggle={() => toggle(column.status)}
					drop={dragged ? dropOn(dragged, column.status) : null}
					carried={carried}
					selected={selected}
					onDrop={() => drop(column.status)}
				>
					{task => (
						<Card
							task={task}
							links={links}
							selected={task.id === selected}
							href={links.task(task.id)}
							info={task.assignee ? directory.get(task.assignee.id) : undefined}
							now={now}
							moving={move.isPending && move.variables?.task.id === task.id}
							error={failed?.id === task.id ? failed.error : null}
							onLift={lift}
							onPut={put}
						/>
					)}
				</Column>
			))}
		</div>
	);
}

function Column({
	column,
	collapsed,
	onToggle,
	drop,
	carried,
	selected,
	onDrop,
	children,
}: {
	column: BoardColumn;
	collapsed: boolean;
	onToggle(): void;
	/** What dropping the dragged task here would do; null while nothing is dragged. */
	drop: Drop | null;
	carried: { readonly current: Task | null };
	selected: string | null;
	onDrop(): void;
	children(task: Task): ReactNode;
}) {
	const { status, tasks, capped } = column;
	const label = LABELS[status];
	const finished = FINISHED.includes(status);
	const [limit, setLimit] = useState(FINISHED_SHOWN);
	const [over, setOver] = useState(false);
	const accepts = drop !== null && drop.kind !== "refuse";
	if (over && drop === null) setOver(false);

	// The task open beside the board is shown in its column however far down it is.
	const shown = finished ? tasks.slice(0, Math.max(limit, tasks.findIndex(task => task.id === selected) + 1)) : tasks;
	const hidden = tasks.length - shown.length;
	const total = capped ? `${tasks.length}+` : String(tasks.length);
	const classes = ["tasks-column", status];
	if (collapsed) classes.push("collapsed");
	if (accepts) classes.push("accepts");
	if (accepts && over) classes.push("over");

	const dragHandlers = {
		onDragOver: (event: DragEvent<HTMLElement>) => {
			// Decided from the ref, so a drop works even before the columns have been redrawn for the drag.
			const task = carried.current;
			if (!task || dropOn(task, status).kind === "refuse") return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "move";
			if (!over) setOver(true);
		},
		onDragLeave: (event: DragEvent<HTMLElement>) => {
			const to = event.relatedTarget;
			if (!(to instanceof Node) || !event.currentTarget.contains(to)) setOver(false);
		},
		onDrop: (event: DragEvent<HTMLElement>) => {
			event.preventDefault();
			setOver(false);
			onDrop();
		},
	};

	if (collapsed) {
		return (
			<section className={classes.join(" ")} aria-label={`${label}: ${total}`} {...dragHandlers}>
				<button type="button" className="tasks-strip" aria-expanded={false} title={`Show ${label}`} onClick={onToggle}>
					<span className="tasks-count">{total}</span>
					<span className="tasks-strip-label">{label}</span>
				</button>
			</section>
		);
	}
	return (
		<section className={classes.join(" ")} aria-label={`${label}: ${total}`} {...dragHandlers}>
			<header className="tasks-column-head">
				<h3>{label}</h3>
				<span className="tasks-count" title={capped ? `Only the ${COLUMN_LIMIT} most recently updated are loaded` : undefined}>
					{total}
				</span>
				{finished && (
					<button type="button" className="quiet tasks-fold" aria-expanded={true} onClick={onToggle}>
						Hide
					</button>
				)}
			</header>
			<div className="tasks-column-body">
				{tasks.length === 0 && <p className="hint tasks-none">{EMPTY[status]}</p>}
				<ul className="tasks-cards">
					{shown.map(task => (
						<li key={task.id}>{children(task)}</li>
					))}
				</ul>
				{hidden > 0 && (
					<button type="button" className="tasks-more" onClick={() => setLimit(limit + FINISHED_MORE)}>
						Show {Math.min(hidden, FINISHED_MORE)} more ({hidden} hidden)
					</button>
				)}
				{capped && hidden === 0 && (
					<p className="hint tasks-none">
						These are the {COLUMN_LIMIT} most recently updated. Narrow the filter to find older ones.
					</p>
				)}
			</div>
			{drop?.hint != null && <p className={accepts ? "tasks-drop" : "tasks-drop refused"}>{drop.hint}</p>}
		</section>
	);
}

const EMPTY: Record<TaskStatus, string> = {
	open: "Nothing is waiting to be taken.",
	claimed: "Nobody is working on a task.",
	done: "Nothing has been completed.",
	cancelled: "Nothing has been cancelled.",
};

function Card({
	task,
	links,
	selected,
	href,
	info,
	now,
	moving,
	error,
	onLift,
	onPut,
}: {
	task: Task;
	links: Links;
	selected: boolean;
	href: string;
	/** The assignee's directory row, once known. */
	info: PrincipalInfo | undefined;
	now: number;
	/** A dropped move of this card is on its way to the daemon. */
	moving: boolean;
	/** Why the last dropped move of this card was refused. */
	error: Error | null;
	onLift(task: Task): void;
	onPut(): void;
}) {
	const link = useRef<HTMLAnchorElement>(null);
	const names = usePeerNames();
	// A task opened by link is brought into sight in its column.
	useEffect(() => {
		if (selected) link.current?.scrollIntoView({ block: "nearest" });
	}, [selected]);
	const classes = ["card", "tasks-card"];
	if (selected) classes.push("current");
	if (moving) classes.push("moving");
	return (
		<a
			ref={link}
			className={classes.join(" ")}
			href={href}
			aria-current={selected || undefined}
			draggable={task.status === "open" || task.status === "claimed"}
			onDragStart={event => {
				event.dataTransfer.effectAllowed = "move";
				event.dataTransfer.setData("text/plain", task.title);
				onLift(task);
			}}
			onDragEnd={onPut}
		>
			<span className="tasks-card-title">{task.title}</span>
			{task.home !== null && (
				<span className="tasks-card-line">
					<span className="pill remote" title="The copy of a task that lives on that linked instance, assigned to a principal of this one">
						from {instanceLabel(task.home, names)}
					</span>
				</span>
			)}
			{task.status === "open" && (
				<span className="tasks-card-line">
					<span
						className={task.ready ? "pill ready" : "pill blocked"}
						title={task.ready ? "Nothing holds it back: it can be started now" : "It cannot be started yet"}
					>
						{task.ready ? "ready" : "blocked"}
					</span>
					{task.areas.map(area => (
						<span key={area} className="pill area" title="No other task with this label is worked on at the same time">
							{area}
						</span>
					))}
				</span>
			)}
			{task.status !== "open" && task.areas.length > 0 && (
				<span className="tasks-card-line">
					{task.areas.map(area => (
						<span key={area} className="pill area" title="No other task with this label is worked on at the same time">
							{area}
						</span>
					))}
				</span>
			)}
			{task.waiting_for !== null && <Waiting wait={task.waiting_for} links={links} />}
			<span className="tasks-card-text">{preview(task.description, EXCERPT_CHARS)}</span>
			<span className="tasks-card-people">
				<span className="tasks-card-line">
					<span className="tasks-label">for</span>
					{task.assignee ? <Person principal={task.assignee} /> : <span className="tasks-nobody">nobody yet</span>}
				</span>
				<span className="tasks-card-line">
					<span className="tasks-label">by</span>
					<Person principal={task.created_by} />
				</span>
			</span>
			{task.status === "claimed" && task.assignee && <Presence info={info} task={task.id} now={now} />}
			<span className="tasks-card-foot">
				<ScopeChips scope={task.scope} />
				<Ago at={task.updated_at} now={now} />
			</span>
			{error && (
				<span className="problem" role="alert">
					{error.message}
				</span>
			)}
		</a>
	);
}

/** Why a task cannot be started yet, with a link to each task it waits for. */
function Waiting({ wait, links }: { wait: TaskWait; links: Links }) {
	return (
		<span className="tasks-card-waiting">
			{wait.tasks.map(link => (
				<span key={link.id} className="tasks-card-line">
					waits for{" "}
					{/* The card is itself a link: the one inside it must not open the card as well. */}
					<a href={links.task(link.id)} onClick={event => event.stopPropagation()}>
						{link.title ?? link.id.slice(0, 8)}
					</a>{" "}
					<span className="hint">
						({link.status}
						{link.status === "cancelled" ? ", so it has to be taken off before this can start" : ""})
					</span>
				</span>
			))}
			{wait.areas.map(({ area, held_by }) => (
				<span key={area} className="tasks-card-line">
					<span className="pill area">{area}</span> is held by{" "}
					<a href={links.task(held_by.id)} onClick={event => event.stopPropagation()}>
						{held_by.title ?? held_by.id.slice(0, 8)}
					</a>
				</span>
			))}
		</span>
	);
}
