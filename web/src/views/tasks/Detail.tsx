/** One task beside the board: what it asks, who it is with, what happened to it, and everything that can be done to it. */
import type { PrincipalInfo, Task, TaskDetail, TaskEvent, TaskLink } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AddressField, useResolved } from "../../address.tsx";
import { useTask, useTaskChanged } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { Markdown } from "../../markdown.tsx";
import { go } from "../../route.ts";
import { ScopeChips, ScopeEditor } from "../../scope.tsx";
import { Problem, QueryNote, Time } from "../../ui.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { Person, Presence } from "./people.tsx";
import type { Act, Links } from "./place.ts";

const TEXT_MAX = 8000;
const REASON_MAX = 2000;
const ACT_LABELS: Record<Act, string> = { assign: "Assign", note: "Note", complete: "Complete", cancel: "Cancel" };

interface PanelProps {
	/** The form that is open. */
	act: Act | null;
	links: Links;
	directory: ReadonlyMap<string, PrincipalInfo>;
	now: number;
}

export function TaskPanel({ id, ...rest }: PanelProps & { id: string }) {
	const detail = useTask(id);
	return (
		<article className="tasks-detail">
			<QueryNote query={detail} />
			{detail.data && <TaskBody task={detail.data} {...rest} />}
		</article>
	);
}

/**
 * The forms a task in this state takes; none once it is finished. The copy of a task that lives
 * on a linked instance takes a note and the result, from its assignee or a person here (which the
 * page always is); assigning and cancelling are its home's.
 */
function actsFor(task: Task): Act[] {
	if (task.home !== null) return task.status === "claimed" ? ["note", "complete"] : [];
	if (task.status === "open") return ["assign", "note", "cancel"];
	if (task.status === "claimed") return ["assign", "note", "complete", "cancel"];
	return [];
}

function TaskBody({ task, act, links, directory, now }: PanelProps & { task: TaskDetail }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const names = usePeerNames();
	const { id, status } = task;
	const acts = actsFor(task);
	const open = act !== null && acts.includes(act) ? act : null;
	const closeForm = () => go(links.task(id), { replace: true });
	const quick = useMutation({
		mutationFn: (kind: "claim" | "release") =>
			kind === "claim" ? connection.request({ op: "task.claim", id }) : connection.request({ op: "task.release", id }),
		onSuccess: changed,
	});
	const home = task.home === null ? null : instanceLabel(task.home, names);
	return (
		<>
			<h2>{task.title}</h2>
			{home !== null && (
				<p className="tasks-elsewhere" role="status">
					<span className="pill remote">from {home}</span> This task lives on the linked instance {home} and was assigned to
					a principal of this one: what is here is a copy. Notes and the result, from its assignee or a person here, are
					carried there; assigning, releasing, cancelling and its scope are decided there.
				</p>
			)}
			<Markdown text={task.description} className="tasks-prose" />
			<dl className="tasks-facts">
				<dt>Status</dt>
				<dd>
					<span className={`pill tasks-status ${status}`}>{status}</span>
				</dd>
				<dt>Assignee</dt>
				<dd>
					{task.assignee ? (
						<>
							<Person principal={task.assignee} />
							{status === "claimed" && <Presence info={directory.get(task.assignee.id)} task={id} now={now} />}
						</>
					) : (
						<span className="tasks-nobody">nobody yet</span>
					)}
				</dd>
				<dt>Created by</dt>
				<dd>
					<Person principal={task.created_by} />
				</dd>
				<dt>Created</dt>
				<dd>{fullTime(task.created_at)}</dd>
				<dt>Updated</dt>
				<dd>{fullTime(task.updated_at)}</dd>
				{status === "open" && (
					<>
						<dt>Ready</dt>
						<dd>
							{task.ready ? (
								<span className="pill ready">yes: it can be started now</span>
							) : (
								<>
									<span className="pill blocked">no</span> <span className="hint">{task.waiting_for?.text}</span>
								</>
							)}
						</dd>
					</>
				)}
				{task.areas.length > 0 && (
					<>
						<dt>Touches</dt>
						<dd>
							{task.areas.map(area => (
								<span key={area} className="pill area" title="No other task with this label is worked on at the same time">
									{area}
								</span>
							))}
						</dd>
					</>
				)}
				{task.blocked_by.length > 0 && (
					<>
						<dt>Waits for</dt>
						<dd>
							<TaskLinks tasks={task.blocked_by} href={links.task} />
						</dd>
					</>
				)}
				{task.blocks.length > 0 && (
					<>
						<dt>Waited for by</dt>
						<dd>
							<TaskLinks tasks={task.blocks} href={links.task} />
						</dd>
					</>
				)}
				<dt>Scope</dt>
				<dd>
					<ScopeChips scope={task.scope} />
				</dd>
				<dt>Id</dt>
				<dd className="tasks-id">{id}</dd>
			</dl>
			{home === null ? (
				<>
					<p className="hint">
						Only the principals in the scope, its creator and people can see this task; to everyone else it does not exist.
						An assignee of a linked instance sees a copy on its own instance, whatever the scope.
					</p>
					<ScopeEditor scope={task.scope} save={async scope => changed(await connection.request({ op: "task.scope", id, scope }))} />
					{status !== "done" && status !== "cancelled" && <OrderEditor task={task} />}
				</>
			) : (
				<p className="hint">Here only its assignee and people see it.</p>
			)}

			<section className="tasks-actions" aria-label="Actions">
				{acts.length === 0 ? (
					<p className="hint">
						{status === "open" || status === "claimed"
							? `Nothing can be done to it from here: that is ${home ?? "its home"}'s to do.`
							: `This task is ${status === "done" ? "done" : "cancelled"}${home === null ? ": only its scope can still change" : ""}.`}
					</p>
				) : home !== null ? (
					<div className="tasks-buttons">
						<nav className="segmented" aria-label="Forms">
							{acts.map(other => (
								<a key={other} href={links.task(id, other === open ? null : other)} aria-current={other === open ? "true" : undefined}>
									{ACT_LABELS[other]}
								</a>
							))}
						</nav>
					</div>
				) : (
					<div className="tasks-buttons">
						{status === "open" ? (
							<button
								type="button"
								className="primary"
								disabled={quick.isPending}
								title="You become its assignee"
								onClick={() => quick.mutate("claim")}
							>
								Claim
							</button>
						) : (
							<button
								type="button"
								disabled={quick.isPending}
								title="Takes it from the assignee, who is told, and leaves it open for anyone in scope to claim"
								onClick={() => quick.mutate("release")}
							>
								Release
							</button>
						)}
						<nav className="segmented" aria-label="Forms">
							{acts.map(other => (
								<a key={other} href={links.task(id, other === open ? null : other)} aria-current={other === open ? "true" : undefined}>
									{other === "assign" && task.assignee ? "Reassign" : ACT_LABELS[other]}
								</a>
							))}
						</nav>
					</div>
				)}
				<Problem error={quick.error} />
				{act !== null && open === null && acts.length > 0 && (
					<p className="hint">Only a claimed task can be completed: claim or assign it first.</p>
				)}
				{open === "assign" && <AssignForm key="assign" task={task} directory={directory} onDone={closeForm} />}
				{open === "note" && (
					<TextAction
						key="note"
						label="Note"
						placeholder="Progress, a question or an answer. The creator and the assignee are told."
						submit="Add note"
						max={TEXT_MAX}
						send={body => connection.request({ op: "task.note", id, body })}
						onDone={closeForm}
					/>
				)}
				{open === "complete" && (
					<TextAction
						key="complete"
						label="Result"
						placeholder="What was done and where to find it. The creator is told."
						submit="Complete task"
						max={TEXT_MAX}
						send={result => connection.request({ op: "task.complete", id, result })}
						onDone={closeForm}
					/>
				)}
				{open === "cancel" && (
					<TextAction
						key="cancel"
						label="Reason"
						placeholder="Why the task is abandoned. The assignee is told."
						submit="Cancel task"
						max={REASON_MAX}
						send={reason => connection.request({ op: "task.cancel", id, reason })}
						onDone={closeForm}
					/>
				)}
			</section>

			<h3>History</h3>
			<ol className="tasks-history">
				{task.events.map(event => (
					// Events have no id; a principal does not record the same kind twice in one instant.
					<li key={`${event.at} ${event.kind} ${event.by.id}`}>
						<div className="tasks-byline">
							<Person principal={event.by} />
							<span>{deed(event)}</span>
							<Time at={event.at} />
						</div>
						{event.body !== null && <Markdown text={event.body} className="tasks-prose" />}
					</li>
				))}
			</ol>
		</>
	);
}

/** What `event.by` did; for `assigned`, to whom. */
function deed(event: TaskEvent): string {
	switch (event.kind) {
		case "created":
			return "created the task";
		case "claimed":
			return "claimed it";
		case "released":
			return "released it";
		case "assigned":
			return event.assignee === null ? "assigned it" : `assigned it to ${event.assignee.handle}`;
		case "handed":
			return event.assignee === null ? "handed it on" : `handed it to ${event.assignee.handle}`;
		case "note":
			return "added a note";
		case "completed":
			return "completed it";
		case "cancelled":
			return "cancelled it";
		case "scope":
			return "changed the scope";
		case "depends":
			return "changed what it waits for";
		case "area":
			return "changed what it touches";
	}
}

function AssignForm({ task, directory, onDone }: { task: Task; directory: ReadonlyMap<string, PrincipalInfo>; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	/** As typed: an address, a handle or an id. */
	const [assignee, setAssignee] = useState("");
	const resolving = useResolved(assignee);
	const current = task.assignee?.id ?? null;
	const to = resolving.found?.principal.id;
	const assign = useMutation({
		mutationFn: (id: string) => connection.request({ op: "task.assign", id: task.id, assignee: id }),
		onSuccess: assigned => {
			changed(assigned);
			onDone();
		},
	});
	return (
		<form
			className="tasks-form"
			onSubmit={event => {
				event.preventDefault();
				if (to !== undefined && to !== current) assign.mutate(to);
			}}
		>
			<AddressField
				label={current === null ? "Assign to" : "Reassign to"}
				value={assignee}
				onChange={setAssignee}
				resolving={resolving}
				offered={[...directory.values()].filter(principal => principal.id !== current)}
				autoFocus
			/>
			<div className="tasks-buttons">
				<button type="submit" disabled={to === undefined || to === current || assign.isPending}>
					{current === null ? "Assign" : "Reassign"}
				</button>
				{to !== undefined && to === current && <span className="hint">It is assigned to them already.</span>}
			</div>
			<p className="hint">
				An assignee of this instance must be in the task's scope. One of a linked instance needs that instance's leave to be
				given tasks, and then works on a copy there. Either is told by direct message.
			</p>
			<Problem error={assign.error} />
		</form>
	);
}

/** A change to a task that consists of one text: a note, the result or the reason. */
function TextAction({
	label,
	placeholder,
	submit,
	max,
	send,
	onDone,
}: {
	label: string;
	placeholder: string;
	submit: string;
	max: number;
	send(text: string): Promise<Task>;
	onDone(): void;
}) {
	const changed = useTaskChanged();
	const [text, setText] = useState("");
	const ready = text.trim() !== "";
	const act = useMutation({
		mutationFn: () => send(text.trim()),
		onSuccess: task => {
			changed(task);
			onDone();
		},
	});
	return (
		<form
			className="tasks-form"
			onSubmit={event => {
				event.preventDefault();
				if (ready) act.mutate();
			}}
		>
			<label>
				{label}
				<textarea
					rows={4}
					maxLength={max}
					value={text}
					onChange={event => setText(event.target.value)}
					placeholder={placeholder}
					// Opened by a button or by dropping the card on a column: the next thing to do is type.
					autoFocus
				/>
			</label>
			<div className="tasks-buttons">
				<button type="submit" disabled={!ready || act.isPending}>
					{submit}
				</button>
			</div>
			<Problem error={act.error} />
		</form>
	);
}

/** Tasks named from this one, each a link to it; a title only where the scope admits the reader. */
function TaskLinks({ tasks, href }: { tasks: readonly TaskLink[]; href(id: string): string }) {
	return (
		<ul className="tasks-links">
			{tasks.map(link => (
				<li key={link.id}>
					<a href={href(link.id)}>{link.title ?? link.id.slice(0, 8)}</a>{" "}
					<span className="hint">
						({link.status}
						{link.status === "cancelled" ? ", which never becomes done: take it off to unblock this task" : ""})
					</span>
				</li>
			))}
		</ul>
	);
}

/** What the task waits for and what it touches: the creator of a task, and any person, may change both. */
function OrderEditor({ task }: { task: TaskDetail }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const [waitFor, setWaitFor] = useState("");
	const [areas, setAreas] = useState(task.areas.join(" "));
	const depend = useMutation({
		mutationFn: (change: { add?: string[]; remove?: string[] }) => connection.request({ op: "task.depend", id: task.id, ...change }),
		onSuccess: next => {
			changed(next);
			setWaitFor("");
		},
	});
	const area = useMutation({
		mutationFn: (next: string[]) => connection.request({ op: "task.area", id: task.id, areas: next }),
		onSuccess: changed,
	});
	const typed = areas
		.split(/[\s,]+/)
		.map(label => label.trim().toLowerCase())
		.filter(label => label !== "");
	const sameAreas = typed.length === task.areas.length && typed.every((label, at) => label === task.areas[at]);
	return (
		<div className="tasks-order">
			<h3>Order and collisions</h3>
			<p className="hint">
				A task is ready when every task it waits for is done and no claimed task holds one of its areas. An area is a free
				label for what the work touches, e.g. <code>daemon/peers</code>; labels are flat, so <code>daemon</code> and{" "}
				<code>daemon/peers</code> are unrelated, and there are no wildcards.
			</p>
			{task.blocked_by.length > 0 && (
				<ul className="tasks-links">
					{task.blocked_by.map(link => (
						<li key={link.id}>
							{link.title ?? link.id.slice(0, 8)} <span className="hint">({link.status})</span>{" "}
							<button type="button" className="quiet" disabled={depend.isPending} onClick={() => depend.mutate({ remove: [link.id] })}>
								Stop waiting
							</button>
						</li>
					))}
				</ul>
			)}
			<form
				className="tasks-form"
				onSubmit={event => {
					event.preventDefault();
					if (waitFor.trim() !== "") depend.mutate({ add: [waitFor.trim()] });
				}}
			>
				<label>
					Wait for the task with this id
					<input value={waitFor} onChange={event => setWaitFor(event.target.value)} placeholder="a task id" />
				</label>
				<div className="tasks-buttons">
					<button type="submit" disabled={waitFor.trim() === "" || depend.isPending}>
						Add
					</button>
				</div>
				<Problem error={depend.error} />
			</form>
			<form
				className="tasks-form"
				onSubmit={event => {
					event.preventDefault();
					area.mutate(typed);
				}}
			>
				<label>
					Areas
					<input value={areas} onChange={event => setAreas(event.target.value)} placeholder="e.g. daemon/peers web/instances" />
				</label>
				<div className="tasks-buttons">
					<button type="submit" disabled={sameAreas || area.isPending}>
						Replace areas
					</button>
				</div>
				<Problem error={area.error} />
			</form>
		</div>
	);
}
