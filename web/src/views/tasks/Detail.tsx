/** One task beside the board: what it asks, who it is with, what happened to it, and everything that can be done to it. */
import type { PrincipalInfo, Task, TaskDetail, TaskEvent } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AddressField, useResolved } from "../../address.tsx";
import { useTask, useTaskChanged } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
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
			<p className="tasks-prose">{task.description}</p>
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
						{event.body !== null && <p className="tasks-prose">{event.body}</p>}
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
