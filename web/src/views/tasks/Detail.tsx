/** One task in the drawer: what it asks, who it is with, what it waits for, what happened to it, and everything that can be done to it. */
import type { PrincipalInfo, Task, TaskDetail, TaskEvent, TaskLink } from "@know/protocol";
import {
	Alert,
	Anchor,
	Badge,
	Box,
	Button,
	Collapse,
	Divider,
	Group,
	Menu,
	Paper,
	Stack,
	Tabs,
	Text,
	TextInput,
	Textarea,
	Timeline,
	Title,
	Tooltip,
} from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { IconChevronDown, IconHandStop, IconLock } from "@tabler/icons-react";
import { useState } from "react";
import { useResolved } from "../../address.tsx";
import { Prose } from "../../boundary.tsx";
import { useGroups, useTask, useTaskChanged } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { scopeProblem, splitLines } from "../../scope.tsx";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { AssigneeField, Fault, Field, QueryState, ScopeBadges, ScopeInput } from "./parts.tsx";
import { Ago, Person, Presence } from "./people.tsx";
import type { Act, Links } from "./place.ts";

const TEXT_MAX = 8000;
const REASON_MAX = 2000;
const TITLE_MAX = 300;
const ACT_LABELS: Record<Act, string> = { assign: "Assign", note: "Note", edit: "Rewrite", complete: "Complete", cancel: "Cancel" };
const STATUS_COLOUR: Record<Task["status"], string> = { open: "teal", claimed: "indigo", done: "gray", cancelled: "red" };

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
		<>
			<QueryState query={detail} />
			{detail.data && <TaskBody task={detail.data} {...rest} />}
		</>
	);
}

/**
 * The forms a task in this state takes; none once it is finished. The copy of a task that lives
 * on a linked instance takes a note and the result, from its assignee or a person here (which the
 * page always is); assigning, rewriting and cancelling are its home's.
 */
function actsFor(task: Task): Act[] {
	if (task.home !== null) return task.status === "claimed" ? ["note", "complete"] : [];
	if (task.status === "open") return ["assign", "note", "edit", "cancel"];
	if (task.status === "claimed") return ["assign", "note", "edit", "complete", "cancel"];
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
	// One primary action: what this task most wants next. The rest are a menu away.
	const primary: Act | "claim" | null = home !== null ? (acts.includes("complete") ? "complete" : null) : status === "open" ? "claim" : acts.includes("complete") ? "complete" : null;
	const others = acts.filter(other => other !== primary);

	return (
		<Stack gap="lg">
			<Stack gap="sm">
				<Group gap="xs" wrap="wrap">
					<Badge color={STATUS_COLOUR[status]} tt="none">{status}</Badge>
					{status === "open" && (
						<Badge color={task.ready ? "teal" : "orange"} variant="outline" tt="none">
							{task.ready ? "ready" : "blocked"}
						</Badge>
					)}
					{home !== null && <Badge color="indigo" tt="none">from {home}</Badge>}
					<ScopeBadges scope={task.scope} />
				</Group>
				<Title order={3} lh={1.25}>
					{task.title}
				</Title>
				{home !== null && (
					<Alert variant="light" color="indigo" role="status" py="xs">
						<Text size="sm">
							This task lives on the linked instance {home} and was assigned to a principal of this one: what is here is a
							copy. Notes and the result, from its assignee or a person here, are carried there; assigning, releasing,
							cancelling and its scope are decided there.
						</Text>
					</Alert>
				)}
				{status === "open" && !task.ready && task.waiting_for !== null && (
					<Alert
						variant="light"
						color="orange"
						icon={task.waiting_for.areas.length > 0 ? <IconLock size={18} /> : <IconHandStop size={18} />}
						title="Not ready"
						py="xs"
					>
						<Text size="sm">{task.waiting_for.text}</Text>
					</Alert>
				)}
				<Group gap="xl" wrap="wrap">
					<Field label="Assignee">
						{task.assignee ? (
							<Stack gap={4}>
								<Person principal={task.assignee} />
								{status === "claimed" && <Presence info={directory.get(task.assignee.id)} task={id} now={now} />}
							</Stack>
						) : (
							<Text size="sm" c="dimmed">
								nobody yet
							</Text>
						)}
					</Field>
					<Field label="Created by">
						<Person principal={task.created_by} />
					</Field>
					<Field label="Updated">
						<Ago at={task.updated_at} now={now} />
					</Field>
				</Group>
				<Actions
					task={task}
					home={home}
					primary={primary}
					others={others}
					acts={acts}
					act={act}
					open={open}
					links={links}
					quick={quick}
				/>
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
				{open === "edit" && <EditForm key="edit" task={task} onDone={closeForm} />}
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
			</Stack>

			<Tabs defaultValue="task">
				<Tabs.List>
					<Tabs.Tab value="task">Task</Tabs.Tab>
					<Tabs.Tab value="order">
						Order{" "}
						<Badge size="xs" color="gray" ml={4}>
							{task.blocked_by.length + task.blocks.length}
						</Badge>
					</Tabs.Tab>
					<Tabs.Tab value="history">
						History{" "}
						<Badge size="xs" color="gray" ml={4}>
							{task.events.length}
						</Badge>
					</Tabs.Tab>
				</Tabs.List>

				<Tabs.Panel value="task" pt="lg">
					<Stack gap="md">
						<Field label="Description">
							<Box style={{ overflowWrap: "anywhere" }}>
								<Prose text={task.description} />
							</Box>
						</Field>
						{task.areas.length > 0 && (
							<Field label="Touches">
								<Group gap={6} wrap="wrap">
									{task.areas.map(area => (
										<Tooltip key={area} label="No other task with this label is worked on at the same time" withArrow openDelay={400}>
											<Badge size="sm" color="gray" tt="none">
												{area}
											</Badge>
										</Tooltip>
									))}
								</Group>
							</Field>
						)}
						<Divider />
						<Field label="Scope">
							<Stack gap="xs">
								<ScopeBadges scope={task.scope} />
								<Text size="xs" c="dimmed">
									{home === null
										? "Only the principals in the scope, its creator and people can see this task; to everyone else it does not exist. An assignee of a linked instance sees a copy on its own instance, whatever the scope."
										: "Here only its assignee and people see it."}
								</Text>
								{home === null && (
									<ScopeChange
										scope={task.scope}
										save={async scope => changed(await connection.request({ op: "task.scope", id, scope }))}
									/>
								)}
							</Stack>
						</Field>
						<Divider />
						<Group gap="xl" wrap="wrap">
							<Field label="Created">{fullTime(task.created_at)}</Field>
							<Field label="Updated">{fullTime(task.updated_at)}</Field>
						</Group>
						<Field label="Id">
							<Text size="xs" ff="monospace" style={{ overflowWrap: "anywhere" }}>
								{id}
							</Text>
						</Field>
					</Stack>
				</Tabs.Panel>

				<Tabs.Panel value="order" pt="lg">
					<Order task={task} links={links} editable={home === null && status !== "done" && status !== "cancelled"} />
				</Tabs.Panel>

				<Tabs.Panel value="history" pt="lg">
					<Timeline active={task.events.length} bulletSize={14} lineWidth={2}>
						{task.events.map(event => (
							// Events have no id; a principal does not record the same kind twice in one instant.
							<Timeline.Item key={`${event.at} ${event.kind} ${event.by.id}`}>
								<Group gap={6} wrap="wrap" align="center">
									<Person principal={event.by} size="xs" />
									<Text size="xs" c="dimmed">
										{deed(event)}
									</Text>
									<Ago at={event.at} now={now} />
								</Group>
								{event.body !== null && (
									<Box mt={4} style={{ overflowWrap: "anywhere" }}>
										<Prose text={event.body} />
									</Box>
								)}
							</Timeline.Item>
						))}
					</Timeline>
				</Tabs.Panel>
			</Tabs>
		</Stack>
	);
}

/** The one action this task most wants, with the rest behind a menu; nothing once it is finished. */
function Actions({
	task,
	home,
	primary,
	others,
	acts,
	act,
	open,
	links,
	quick,
}: {
	task: TaskDetail;
	home: string | null;
	primary: Act | "claim" | null;
	others: Act[];
	acts: Act[];
	act: Act | null;
	open: Act | null;
	links: Links;
	quick: { mutate(kind: "claim" | "release"): void; isPending: boolean; error: Error | null };
}) {
	const { id, status } = task;
	if (acts.length === 0) {
		return (
			<Text size="sm" c="dimmed">
				{status === "open" || status === "claimed"
					? `Nothing can be done to it from here: that is ${home ?? "its home"}'s to do.`
					: `This task is ${status === "done" ? "done" : "cancelled"}${home === null ? ": only its scope can still change" : ""}.`}
			</Text>
		);
	}
	const label = (other: Act) => (other === "assign" && task.assignee ? "Reassign" : ACT_LABELS[other]);
	return (
		<Stack gap="xs">
			<Group gap="xs" wrap="wrap">
				{primary === "claim" ? (
					<Tooltip label="You become its assignee" withArrow>
						<Button disabled={quick.isPending} onClick={() => quick.mutate("claim")}>
							Claim
						</Button>
					</Tooltip>
				) : primary !== null ? (
					<Button component="a" href={links.task(id, primary === open ? null : primary)}>
						{label(primary)}
					</Button>
				) : null}
				{home === null && status === "claimed" && (
					<Tooltip label="Takes it from the assignee, who is told, and leaves it open for anyone in scope to claim" withArrow multiline w={260}>
						<Button variant="default" disabled={quick.isPending} onClick={() => quick.mutate("release")}>
							Release
						</Button>
					</Tooltip>
				)}
				{others.length > 0 && (
					<Menu position="bottom-start" withinPortal>
						<Menu.Target>
							<Button variant="subtle" rightSection={<IconChevronDown size={14} />}>
								More
							</Button>
						</Menu.Target>
						<Menu.Dropdown>
							{others.map(other => (
								<Menu.Item key={other} component="a" href={links.task(id, other === open ? null : other)}>
									{label(other)}
								</Menu.Item>
							))}
						</Menu.Dropdown>
					</Menu>
				)}
			</Group>
			<Fault error={quick.error} />
			{act !== null && open === null && (
				<Text size="sm" c="dimmed">
					Only a claimed task can be completed: claim or assign it first.
				</Text>
			)}
		</Stack>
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
		case "edited":
			return "rewrote what it asks for";
		case "scope":
			return "changed the scope";
		case "depends":
			return "changed what it waits for";
		case "area":
			return "changed what it touches";
	}
}

/** Rewriting what a task asks for: both fields start as they stand, and at least one has to change. */
function EditForm({ task, onDone }: { task: Task; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useTaskChanged();
	const [title, setTitle] = useState(task.title);
	const [description, setDescription] = useState(task.description);
	// Against the text as the task holds it, character for character: a field nobody opened is
	// left out of the request, so editing one never rewrites the other into a tidier version.
	const sameTitle = title === task.title;
	const sameDescription = description === task.description;
	const ready = title.trim() !== "" && description.trim() !== "" && !(sameTitle && sameDescription);
	const edit = useMutation({
		mutationFn: () =>
			connection.request({
				op: "task.edit",
				id: task.id,
				title: sameTitle ? undefined : title,
				description: sameDescription ? undefined : description,
			}),
		onSuccess: task => {
			changed(task);
			onDone();
		},
	});
	return (
		<Paper
			withBorder
			p="md"
			component="form"
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (ready) edit.mutate();
			}}
		>
			<Stack gap="sm">
				<TextInput
					label="Title"
					maxLength={TITLE_MAX}
					value={title}
					onChange={event => setTitle(event.currentTarget.value)}
					autoFocus
				/>
				<Textarea
					label="Description"
					rows={8}
					maxLength={TEXT_MAX}
					value={description}
					onChange={event => setDescription(event.currentTarget.value)}
				/>
				<Group gap="sm" align="center">
					<Button type="submit" disabled={!ready || edit.isPending}>
						Rewrite
					</Button>
					{sameTitle && sameDescription && (
						<Text size="xs" c="dimmed">
							Nothing is changed yet.
						</Text>
					)}
				</Group>
				<Text size="xs" c="dimmed">
					The task keeps its id, its assignee and everything recorded on it; its history keeps the title and description as
					they stand now, and its assignee is told that it says something else. Only its creator and people may.
				</Text>
				<Fault error={edit.error} />
			</Stack>
		</Paper>
	);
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
		<Paper
			withBorder
			p="md"
			component="form"
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (to !== undefined && to !== current) assign.mutate(to);
			}}
		>
			<Stack gap="sm">
				<AssigneeField
					label={current === null ? "Assign to" : "Reassign to"}
					value={assignee}
					onChange={setAssignee}
					resolving={resolving}
					offered={[...directory.values()]}
					autoFocus
				/>
				<Group gap="sm" align="center">
					<Button type="submit" disabled={to === undefined || to === current || assign.isPending}>
						{current === null ? "Assign" : "Reassign"}
					</Button>
					{to !== undefined && to === current && (
						<Text size="xs" c="dimmed">
							It is assigned to them already.
						</Text>
					)}
				</Group>
				<Text size="xs" c="dimmed">
					An assignee of this instance must be in the task's scope. One of a linked instance needs that instance's leave to
					be given tasks, and then works on a copy there. Either is told by direct message.
				</Text>
				<Fault error={assign.error} />
			</Stack>
		</Paper>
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
		<Paper
			withBorder
			p="md"
			component="form"
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (ready) act.mutate();
			}}
		>
			<Stack gap="sm">
				<Textarea
					label={label}
					rows={4}
					maxLength={max}
					value={text}
					onChange={event => setText(event.currentTarget.value)}
					placeholder={placeholder}
					// Opened by a button or by dropping the card on a column: the next thing to do is type.
					autoFocus
				/>
				<Group>
					<Button type="submit" disabled={!ready || act.isPending}>
						{submit}
					</Button>
				</Group>
				<Fault error={act.error} />
			</Stack>
		</Paper>
	);
}

/** Tasks named from this one, each a link to it; a title only where the scope admits the reader. */
function TaskLinks({
	tasks,
	href,
	empty,
	onRemove,
	removing = false,
}: {
	tasks: readonly TaskLink[];
	href(id: string): string;
	empty: string;
	/** Given where the reader may take a blocker off: what "Stop waiting" does. */
	onRemove?(id: string): void;
	removing?: boolean;
}) {
	if (tasks.length === 0) {
		return (
			<Text size="sm" c="dimmed">
				{empty}
			</Text>
		);
	}
	return (
		<Stack gap={6}>
			{tasks.map(link => (
				<Group key={link.id} gap="xs" wrap="nowrap" align="baseline">
					<Anchor href={href(link.id)} size="sm" lineClamp={1}>
						{link.title ?? link.id.slice(0, 8)}
					</Anchor>
					<Text size="xs" c="dimmed">
						({link.status}
						{link.status === "cancelled" ? ", which never becomes done: take it off to unblock this task" : ""})
					</Text>
					{onRemove && (
						<Button size="compact-xs" variant="subtle" ml="auto" disabled={removing} onClick={() => onRemove(link.id)}>
							Stop waiting
						</Button>
					)}
				</Group>
			))}
		</Stack>
	);
}

/** What the task waits for and what waits on it; the creator of a task, and any person, may change both. */
function Order({ task, links, editable }: { task: TaskDetail; links: Links; editable: boolean }) {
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
		<Stack gap="lg">
			<Stack gap="xs">
				<Text size="sm" fw={600}>
					Waits for
				</Text>
				<TaskLinks
					tasks={task.blocked_by}
					href={links.task}
					empty="Nothing is in the way."
					onRemove={editable ? id => depend.mutate({ remove: [id] }) : undefined}
					removing={depend.isPending}
				/>
			</Stack>
			{task.waiting_for !== null && task.waiting_for.areas.length > 0 && (
				<Stack gap="xs">
					<Text size="sm" fw={600}>
						Areas held elsewhere
					</Text>
					{task.waiting_for.areas.map(({ area: held, held_by }) => (
						<Group key={held} gap="xs" wrap="nowrap" align="baseline">
							<Badge size="sm" color="gray" tt="none">
								{held}
							</Badge>
							<Text size="sm" c="dimmed">
								held by
							</Text>
							<Anchor href={links.task(held_by.id)} size="sm" lineClamp={1}>
								{held_by.title ?? held_by.id.slice(0, 8)}
							</Anchor>
						</Group>
					))}
				</Stack>
			)}
			<Stack gap="xs">
				<Text size="sm" fw={600}>
					Waited for by
				</Text>
				<TaskLinks tasks={task.blocks} href={links.task} empty="Nothing waits for this." />
			</Stack>
			{editable && (
				<>
					<Divider />
					<Text size="xs" c="dimmed">
						A task is ready when every task it waits for is done and no claimed task holds one of its areas. An area is a
						free label for what the work touches, e.g.{" "}
						<Text span ff="monospace" inherit>
							daemon/peers
						</Text>
						; labels are flat, so{" "}
						<Text span ff="monospace" inherit>
							daemon
						</Text>{" "}
						and{" "}
						<Text span ff="monospace" inherit>
							daemon/peers
						</Text>{" "}
						are unrelated, and there are no wildcards.
					</Text>
					<Box
						component="form"
						onSubmit={(event: React.FormEvent) => {
							event.preventDefault();
							if (waitFor.trim() !== "") depend.mutate({ add: [waitFor.trim()] });
						}}
					>
						<Group gap="xs" align="flex-end">
							<TextInput
								flex={1}
								label="Wait for the task with this id"
								value={waitFor}
								onChange={event => setWaitFor(event.currentTarget.value)}
								placeholder="a task id"
							/>
							<Button type="submit" variant="default" disabled={waitFor.trim() === "" || depend.isPending}>
								Add
							</Button>
						</Group>
					</Box>
					<Fault error={depend.error} />
					<Box
						component="form"
						onSubmit={(event: React.FormEvent) => {
							event.preventDefault();
							area.mutate(typed);
						}}
					>
						<Group gap="xs" align="flex-end">
							<TextInput
								flex={1}
								label="Areas"
								value={areas}
								onChange={event => setAreas(event.currentTarget.value)}
								placeholder="e.g. daemon/peers web/instances"
							/>
							<Button type="submit" variant="default" disabled={sameAreas || area.isPending}>
								Replace areas
							</Button>
						</Group>
					</Box>
					<Fault error={area.error} />
				</>
			)}
		</Stack>
	);
}

/** Replaces a scope. `save` sends it and resolves once the daemon has accepted it. */
function ScopeChange({ scope, save }: { scope: readonly string[]; save(scope: string[]): Promise<unknown> }) {
	const [open, setOpen] = useState(false);
	return (
		<Stack gap="xs">
			<Button size="compact-sm" variant="subtle" w="fit-content" aria-expanded={open} onClick={() => setOpen(!open)}>
				Change scope
			</Button>
			<Collapse expanded={open}>
				{/* Keyed by the stored scope, so the form starts from it again once a change is saved. */}
				<ScopeForm key={scope.join("\n")} scope={scope} save={save} />
			</Collapse>
		</Stack>
	);
}

function ScopeForm({ scope, save }: { scope: readonly string[]; save(scope: string[]): Promise<unknown> }) {
	const groups = useGroups();
	const [text, setText] = useState(scope.join("\n"));
	const selectors = splitLines(text);
	const problem = scopeProblem(selectors, groups.data);
	const edited = selectors.join("\n") !== scope.join("\n");
	const change = useMutation({ mutationFn: () => save(selectors) });
	return (
		<Paper
			withBorder
			p="md"
			component="form"
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				if (problem === null && edited) change.mutate();
			}}
		>
			<Stack gap="sm">
				<ScopeInput text={text} onChange={setText} groups={groups.data} />
				<Group gap="sm" align="center">
					<Button type="submit" disabled={problem !== null || !edited || change.isPending}>
						Save scope
					</Button>
					{problem !== null && (
						<Text size="xs" c="red">
							{problem}
						</Text>
					)}
				</Group>
				<Fault error={groups.error} />
				<Fault error={change.error} />
			</Stack>
		</Paper>
	);
}
