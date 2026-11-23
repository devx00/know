import type { PrincipalInfo, RequestInput, Task, TaskDetail, TaskEvent } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { TASK_LIMIT, useGroups, usePrincipals, useTask, useTaskChanged, useTasks } from "../data.ts";
import { fullTime } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { href, NO_TASK_FILTER, navigate, type Route, TASK_STATUSES, type TaskFilter, type TaskStatusFilter } from "../route.ts";
import { isPublic, ScopeChips, ScopeEditor, ScopeField, scopeProblem, splitLines } from "../scope.tsx";
import { Problem, QueryNote, Time } from "../ui.tsx";

type TasksRoute = Extract<Route, { view: "tasks" }>;
type CreateRequest = Extract<RequestInput, { op: "task.create" }>;

const TITLE_MAX = 300;
const TEXT_MAX = 8000;
const REASON_MAX = 2000;
const STATUS_LABELS: Record<TaskStatusFilter, string> = {
	active: "Active",
	open: "Open",
	claimed: "Claimed",
	done: "Done",
	cancelled: "Cancelled",
	all: "All",
};

export function Tasks({ route }: { route: TasksRoute }) {
	const { filter, task, create } = route;
	const tasks = useTasks(filter);
	const list = tasks.data ?? [];
	const filtered = filter.assignee !== null || filter.text !== "";
	return (
		<div className={task === null && !create ? "split" : "split selected"}>
			<section className="master">
				<div className="toolbar">
					<nav className="tabs" aria-label="Which tasks">
						{TASK_STATUSES.map(status => (
							<a
								key={status}
								href={href({ ...route, filter: { ...filter, status } })}
								title={status === "active" ? "Open and claimed" : undefined}
								aria-current={status === filter.status || undefined}
							>
								{STATUS_LABELS[status]}
							</a>
						))}
					</nav>
					<a href={href({ view: "tasks", filter, task: null, create: true })}>New task</a>
				</div>
				{/* Keyed by the applied filter, so back/forward resets what is typed to what is shown. */}
				<FilterForm key={href({ view: "tasks", filter, task: null, create: false })} route={route} />
				<QueryNote
					query={tasks}
					empty={list.length === 0 && (filtered ? "No tasks match." : filter.status === "all" ? "No tasks yet." : `No ${filter.status} tasks.`)}
				/>
				<ul className={tasks.isPlaceholderData ? "rows stale" : "rows"}>
					{list.map(known => (
						<li key={known.id}>
							<TaskRow task={known} selected={known.id === task} to={href({ view: "tasks", filter, task: known.id, create: false })} />
						</li>
					))}
				</ul>
				{list.length >= TASK_LIMIT && <p className="note">Showing the first {TASK_LIMIT}. Narrow the filter to see the rest.</p>}
			</section>
			<section className="detail">
				{create ? (
					<article className="entry">
						<a className="back" href={href({ view: "tasks", filter, task: null, create: false })}>
							All tasks
						</a>
						<CreateForm filter={filter} />
					</article>
				) : task === null ? (
					<p className="note">Select a task to see its history and act on it, or create one.</p>
				) : (
					<TaskPane key={task} id={task} filter={filter} />
				)}
			</section>
		</div>
	);
}

/** The directory as choices, with `chosen` kept selectable before the directory has loaded or if it is not in it. */
function PrincipalSelect({
	value,
	onChange,
	known,
	none,
	label,
}: {
	/** Principal id; empty for none. */
	value: string;
	onChange(id: string): void;
	known: readonly PrincipalInfo[];
	/** What the empty choice says. */
	none: string;
	/** For a select without a visible label. */
	label?: string;
}) {
	const ids = known.map(principal => principal.id);
	if (value !== "" && !ids.includes(value)) ids.unshift(value);
	return (
		<select value={value} onChange={event => onChange(event.target.value)} aria-label={label}>
			<option value="">{none}</option>
			{ids.map(id => (
				<option key={id}>{id}</option>
			))}
		</select>
	);
}

function FilterForm({ route }: { route: TasksRoute }) {
	const { filter } = route;
	const principals = usePrincipals("");
	const [text, setText] = useState(filter.text);
	const [assignee, setAssignee] = useState(filter.assignee ?? "");
	return (
		<form
			className="search"
			onSubmit={event => {
				event.preventDefault();
				navigate({ ...route, filter: { ...filter, text: text.trim(), assignee: assignee === "" ? null : assignee } });
			}}
		>
			<input
				type="search"
				value={text}
				onChange={event => setText(event.target.value)}
				placeholder="Words in the title or description"
				aria-label="Search tasks"
				maxLength={500}
			/>
			<PrincipalSelect
				value={assignee}
				onChange={setAssignee}
				known={principals.data ?? []}
				none="Any assignee"
				label="Assigned to"
			/>
			<button type="submit">Search</button>
			{(filter.text !== "" || filter.assignee !== null) && (
				<a href={href({ ...route, filter: { ...NO_TASK_FILTER, status: filter.status } })}>Clear filter</a>
			)}
			<Problem error={principals.error} />
		</form>
	);
}

function Assignee({ task }: { task: Task }) {
	return task.assignee ? <span className="who">{task.assignee.id}</span> : <span>unassigned</span>;
}

function TaskRow({ task, selected, to }: { task: Task; selected: boolean; to: string }) {
	return (
		<a className={selected ? "row current" : "row"} href={to} aria-current={selected || undefined}>
			<span className="row-head">
				<span className="row-title">{task.title}</span>
				<Time at={task.updated_at} />
			</span>
			<span className="row-meta">
				<span className={`status ${task.status}`}>{task.status}</span>
				<Assignee task={task} />
				<span>
					by <span className="who">{task.created_by.id}</span>
				</span>
				{!isPublic(task.scope) && <ScopeChips scope={task.scope} />}
			</span>
		</a>
	);
}

function TaskPane({ id, filter }: { id: string; filter: TaskFilter }) {
	const detail = useTask(id);
	return (
		<article className="entry">
			<a className="back" href={href({ view: "tasks", filter, task: null, create: false })}>
				All tasks
			</a>
			<QueryNote query={detail} />
			{detail.data && <TaskBody task={detail.data} />}
		</article>
	);
}

function TaskBody({ task }: { task: TaskDetail }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const { id, status } = task;
	return (
		<>
			<h2>{task.title}</h2>
			<p className="prose summary">{task.description}</p>
			<dl className="facts">
				<dt>Status</dt>
				<dd>
					<span className={`status ${status}`}>{status}</span>
				</dd>
				<dt>Assignee</dt>
				<dd>
					<Assignee task={task} />
				</dd>
				<dt>Created by</dt>
				<dd>{task.created_by.id}</dd>
				<dt>Created</dt>
				<dd>{fullTime(task.created_at)}</dd>
				<dt>Updated</dt>
				<dd>{fullTime(task.updated_at)}</dd>
				<dt>Scope</dt>
				<dd>
					<ScopeChips scope={task.scope} />
				</dd>
				<dt>Id</dt>
				<dd className="mono">{id}</dd>
			</dl>
			<p className="hint">
				Only the principals in the scope, its creator and people can see this task; to everyone else it does not exist.
			</p>
			<ScopeEditor scope={task.scope} save={async scope => changed(await connection.request({ op: "task.scope", id, scope }))} />
			<h3>History</h3>
			<ol className="history">
				{task.events.map(event => (
					// Events have no id; a principal does not record the same kind twice in one instant.
					<li key={`${event.at} ${event.kind} ${event.by.id}`}>
						<EventItem event={event} />
					</li>
				))}
			</ol>
			{status === "open" || status === "claimed" ? (
				<section className="task-actions">
					<AssignForm task={task} />
					{status === "claimed" && <Release id={id} />}
					<TextAction
						heading="Add a note"
						label="Note"
						placeholder="Progress, a question or an answer. The creator and the assignee are told."
						submit="Add note"
						max={TEXT_MAX}
						send={body => connection.request({ op: "task.note", id, body })}
					/>
					{status === "claimed" && (
						<TextAction
							heading="Complete"
							label="Result"
							placeholder="What was done and where to find it. The creator is told."
							submit="Complete task"
							max={TEXT_MAX}
							send={result => connection.request({ op: "task.complete", id, result })}
						/>
					)}
					<TextAction
						heading="Cancel"
						label="Reason"
						placeholder="Why the task is abandoned. The assignee is told."
						submit="Cancel task"
						max={REASON_MAX}
						send={reason => connection.request({ op: "task.cancel", id, reason })}
					/>
				</section>
			) : (
				<p className="hint">This task is {status === "done" ? "done" : "cancelled"}: only its scope can still change.</p>
			)}
		</>
	);
}

/** What `event.by` did. The new assignee's id, which `assigned` carries as its body, is part of it. */
function deed(event: TaskEvent): string {
	switch (event.kind) {
		case "created":
			return "created the task";
		case "claimed":
			return "claimed it";
		case "released":
			return "released it";
		case "assigned":
			return event.body === null ? "assigned it" : `assigned it to ${event.body}`;
		case "note":
			return "added a note";
		case "completed":
			return "completed it";
		case "cancelled":
			return "cancelled it";
		case "scope":
			return "changed the scope";
	}
}

function EventItem({ event }: { event: TaskEvent }) {
	return (
		<>
			<div className="byline">
				<span className="who">{event.by.id}</span>
				<span>{deed(event)}</span>
				<Time at={event.at} />
			</div>
			{event.body !== null && event.kind !== "assigned" && <p className="prose">{event.body}</p>}
		</>
	);
}

function AssignForm({ task }: { task: Task }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const principals = usePrincipals("");
	const [assignee, setAssignee] = useState("");
	const current = task.assignee?.id ?? null;
	const assign = useMutation({
		mutationFn: () => connection.request({ op: "task.assign", id: task.id, assignee }),
		onSuccess: assigned => {
			changed(assigned);
			setAssignee("");
		},
	});
	return (
		<form
			className="task-form"
			onSubmit={event => {
				event.preventDefault();
				if (assignee !== "") assign.mutate();
			}}
		>
			<h3>{current === null ? "Assign" : "Reassign"}</h3>
			<div className="actions">
				<PrincipalSelect
					value={assignee}
					onChange={setAssignee}
					known={(principals.data ?? []).filter(principal => principal.id !== current)}
					none="Choose a principal"
					label={current === null ? "Assign to" : "Reassign to"}
				/>
				<button type="submit" disabled={assignee === "" || assign.isPending}>
					{current === null ? "Assign" : "Reassign"}
				</button>
			</div>
			<p className="hint">The assignee must be in the task's scope, and is told by direct message.</p>
			<Problem error={principals.error} />
			<Problem error={assign.error} />
		</form>
	);
}

function Release({ id }: { id: string }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const release = useMutation({
		mutationFn: () => connection.request({ op: "task.release", id }),
		onSuccess: changed,
	});
	return (
		<div className="task-form">
			<h3>Release</h3>
			<div className="actions">
				<button type="button" disabled={release.isPending} onClick={() => release.mutate()}>
					Release task
				</button>
				<span className="hint">Takes it from the assignee, who is told, and leaves it open for anyone in scope to claim.</span>
			</div>
			<Problem error={release.error} />
		</div>
	);
}

/** A change to a task that consists of one text: a note, the result or the reason. */
function TextAction({
	heading,
	label,
	placeholder,
	submit,
	max,
	send,
}: {
	heading: string;
	label: string;
	placeholder: string;
	submit: string;
	max: number;
	send(text: string): Promise<Task>;
}) {
	const changed = useTaskChanged();
	const [text, setText] = useState("");
	const ready = text.trim() !== "";
	const act = useMutation({
		mutationFn: () => send(text.trim()),
		onSuccess: task => {
			changed(task);
			setText("");
		},
	});
	return (
		<form
			className="task-form"
			onSubmit={event => {
				event.preventDefault();
				if (ready) act.mutate();
			}}
		>
			<h3>{heading}</h3>
			<label>
				{label}
				<textarea rows={3} maxLength={max} value={text} onChange={event => setText(event.target.value)} placeholder={placeholder} />
			</label>
			<div className="actions">
				<button type="submit" disabled={!ready || act.isPending}>
					{submit}
				</button>
			</div>
			<Problem error={act.error} />
		</form>
	);
}

/** `filter`: the list the new task is shown beside once it exists. */
function CreateForm({ filter }: { filter: TaskFilter }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const groups = useGroups();
	const principals = usePrincipals("");
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	// What the daemon would default to for a person, shown so that it is a choice rather than a surprise.
	const [scopeText, setScopeText] = useState("*");
	const [assignee, setAssignee] = useState("");
	const scope = splitLines(scopeText);
	const problem =
		(title.trim() === "" ? "Give the task a title." : null) ??
		(description.trim() === "" ? "Describe what has to be done and how to tell it is done." : null) ??
		scopeProblem(scope, groups.data);
	const create = useMutation({
		mutationFn: () => {
			const req: CreateRequest = { op: "task.create", title: title.trim(), description: description.trim(), scope };
			if (assignee !== "") req.assignee = assignee;
			return connection.request(req);
		},
		onSuccess: task => {
			changed(task);
			navigate({ view: "tasks", filter, task: task.id, create: false });
		},
	});
	return (
		<>
			<h2>New task</h2>
			<form
				className="task-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null) create.mutate();
				}}
			>
				<label>
					Title
					<input value={title} onChange={event => setTitle(event.target.value)} maxLength={TITLE_MAX} placeholder="What has to be done, in a line" />
				</label>
				<label>
					Description
					<textarea
						rows={6}
						maxLength={TEXT_MAX}
						value={description}
						onChange={event => setDescription(event.target.value)}
						placeholder="What has to be done and how to tell it is done."
					/>
				</label>
				<p className="hint">
					The scope decides who can see the task and act on it; for everyone else it does not exist. A task you create is
					for everyone unless you narrow it here.
				</p>
				<ScopeField text={scopeText} onChange={setScopeText} groups={groups.data} />
				<label>
					Assignee
					<PrincipalSelect
						value={assignee}
						onChange={setAssignee}
						known={principals.data ?? []}
						none="Nobody: open for anyone in scope to claim"
					/>
				</label>
				<p className="hint">An assignee must be in the scope, and is told by direct message.</p>
				<div className="actions">
					<button type="submit" disabled={problem !== null || create.isPending}>
						Create task
					</button>
					{problem !== null && title !== "" && <span className="problem">{problem}</span>}
				</div>
				<Problem error={groups.error} />
				<Problem error={principals.error} />
				<Problem error={create.error} />
			</form>
		</>
	);
}
