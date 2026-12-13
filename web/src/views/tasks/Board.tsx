/** The kanban board: a column per state, a card per task, and moving a card by dropping it on another column. */
import type { PrincipalInfo, Task, TaskWait } from "@know/protocol";
import { ActionIcon, Anchor, Badge, Box, Card, Group, Paper, Stack, Text, ThemeIcon, Tooltip, UnstyledButton } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import {
	IconCheck,
	IconChevronLeft,
	IconChevronRight,
	IconCircleDashed,
	IconHandStop,
	IconLock,
	IconPlayerPlay,
	IconX,
} from "@tabler/icons-react";
import { type DragEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { preview } from "../../boundary.tsx";
import { useTaskChanged } from "../../data.ts";
import { useKnowd } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { instanceLabel, usePeerNames } from "../instances/queries.ts";
import { Fault, ScopeBadges } from "./parts.tsx";
import { Ago, Person, Presence } from "./people.tsx";
import type { Links } from "./place.ts";
import { type BoardColumn, type BoardData, COLUMN_LIMIT, COLUMN_STATUS, type ColumnKey } from "./queries.ts";

interface ColumnLook {
	label: string;
	hint: string;
	colour: string;
	icon: typeof IconCheck;
	/** What the column says while nothing is in it. */
	empty: string;
}

const LOOK: Record<ColumnKey, ColumnLook> = {
	ready: { label: "Ready", hint: "Open, nothing in the way", colour: "teal", icon: IconPlayerPlay, empty: "Nothing is waiting to be taken." },
	blocked: { label: "Blocked", hint: "Open, waiting on something", colour: "orange", icon: IconHandStop, empty: "Nothing is held up." },
	claimed: { label: "Claimed", hint: "Someone is on it", colour: "indigo", icon: IconCircleDashed, empty: "Nobody is working on a task." },
	done: { label: "Done", hint: "Finished", colour: "gray", icon: IconCheck, empty: "Nothing has been completed." },
	cancelled: { label: "Cancelled", hint: "Taken off", colour: "red", icon: IconX, empty: "Nothing has been cancelled." },
};

/** Finished tasks pile up, so their columns can be folded away and start with the latest few. */
const FINISHED: readonly ColumnKey[] = ["done", "cancelled"];
const FINISHED_SHOWN = 15;
const FINISHED_MORE = 30;
const EXCERPT_CHARS = 280;
const COLLAPSED_KEY = "know.tasks.collapsed";
const COLUMN_WIDTH = 248;
const STRIP_WIDTH = 46;

/**
 * What dropping a task on a column does. A move that is one request is made at once; one that needs
 * words opens its form on the task; anything else is refused, with the reason when there is one to give.
 */
type Drop =
	| { kind: "claim" | "release"; hint: string }
	| { kind: "form"; act: "complete" | "cancel"; hint: string }
	| { kind: "refuse"; hint: string | null };

function dropOn(task: Task, column: ColumnKey): Drop {
	const target = COLUMN_STATUS[column];
	// Ready and Blocked are both the open status: which of the two a released task lands in is the daemon's to say.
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

function readCollapsed(): readonly ColumnKey[] {
	const stored = localStorage.getItem(COLLAPSED_KEY);
	if (stored === null) return ["cancelled"];
	return FINISHED.filter(key => stored.split(",").includes(key));
}

export function Board({
	board,
	selected,
	links,
	directory,
	now,
	readyOnly,
}: {
	board: BoardData;
	/** The task open in the drawer. */
	selected: string | null;
	links: Links;
	directory: ReadonlyMap<string, PrincipalInfo>;
	now: number;
	/** The filter that asks only for open tasks that can be started now: the blocked column is left out of the answer. */
	readyOnly: boolean;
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

	const toggle = (key: ColumnKey) => {
		const next = collapsed.includes(key) ? collapsed.filter(other => other !== key) : [...collapsed, key];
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
	const drop = (column: ColumnKey) => {
		const task = carried.current;
		put();
		if (!task) return;
		const action = dropOn(task, column);
		if (action.kind === "form") go(links.task(task.id, action.act));
		else if (action.kind !== "refuse") move.mutate({ task, kind: action.kind });
	};

	return (
		<Group align="stretch" gap="sm" wrap="nowrap" h="100%" opacity={board.stale ? 0.6 : 1} style={{ minHeight: 0 }}>
			{board.columns.map(column => (
				<Column
					key={column.key}
					column={column}
					collapsed={collapsed.includes(column.key)}
					onToggle={() => toggle(column.key)}
					drop={dragged ? dropOn(dragged, column.key) : null}
					carried={carried}
					selected={selected}
					onDrop={() => drop(column.key)}
					note={readyOnly && column.key === "blocked" ? "The ready filter leaves blocked tasks out." : null}
				>
					{task => (
						<TaskCard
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
		</Group>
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
	note,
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
	/** Why the column is empty, when a filter is the reason. */
	note: string | null;
	children(task: Task): ReactNode;
}) {
	const { key, tasks, capped } = column;
	const { label, hint, colour, icon: Icon, empty } = LOOK[key];
	const finished = FINISHED.includes(key);
	const [limit, setLimit] = useState(FINISHED_SHOWN);
	const [over, setOver] = useState(false);
	const accepts = drop !== null && drop.kind !== "refuse";
	if (over && drop === null) setOver(false);

	// The task open in the drawer is shown in its column however far down it is.
	const shown = finished ? tasks.slice(0, Math.max(limit, tasks.findIndex(task => task.id === selected) + 1)) : tasks;
	const hidden = tasks.length - shown.length;
	const total = capped ? `${tasks.length}+` : String(tasks.length);

	const dragHandlers = {
		onDragOver: (event: DragEvent<HTMLElement>) => {
			// Decided from the ref, so a drop works even before the columns have been redrawn for the drag.
			const task = carried.current;
			if (!task || dropOn(task, key).kind === "refuse") return;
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
	const frame = {
		flex: collapsed ? `0 0 ${STRIP_WIDTH}px` : `1 1 ${COLUMN_WIDTH}px`,
		minWidth: collapsed ? STRIP_WIDTH : COLUMN_WIDTH,
		minHeight: 0,
		borderStyle: accepts ? "dashed" : undefined,
		borderColor: accepts ? "var(--mantine-primary-color-filled)" : undefined,
		background: accepts && over ? "var(--mantine-primary-color-light)" : undefined,
	};

	if (collapsed) {
		return (
			<Paper component="section" withBorder p={4} style={frame} aria-label={`${label}: ${total}`} {...dragHandlers}>
				<Tooltip label={`Show ${label}`} withArrow>
					<UnstyledButton h="100%" w="100%" aria-expanded={false} onClick={onToggle}>
						<Stack align="center" gap="sm" py="xs">
							<IconChevronRight size={14} />
							<Badge size="sm" color="gray">
								{total}
							</Badge>
							<Text size="xs" fw={600} tt="uppercase" lts={0.5} c="dimmed" style={{ writingMode: "vertical-rl" }}>
								{label}
							</Text>
						</Stack>
					</UnstyledButton>
				</Tooltip>
			</Paper>
		);
	}
	return (
		<Paper
			component="section"
			withBorder
			p="xs"
			pos="relative"
			style={{ ...frame, display: "flex", flexDirection: "column" }}
			aria-label={`${label}: ${total}`}
			{...dragHandlers}
		>
			<Group gap="xs" wrap="nowrap" px={4} pb={6} style={{ flex: "none" }}>
				<ThemeIcon variant="light" color={colour} size="sm" radius="sm">
					<Icon size={14} />
				</ThemeIcon>
				<Tooltip label={hint} withArrow openDelay={400}>
					<Text fw={600} size="sm">
						{label}
					</Text>
				</Tooltip>
				<Tooltip label={capped ? `Only the ${COLUMN_LIMIT} most recently updated are loaded` : hint} withArrow openDelay={400}>
					<Badge size="sm" color="gray">
						{total}
					</Badge>
				</Tooltip>
				{finished && (
					<Tooltip label={`Hide ${label}`} withArrow>
						<ActionIcon variant="subtle" color="gray" size="sm" ml="auto" aria-expanded={true} onClick={onToggle}>
							<IconChevronLeft size={14} />
						</ActionIcon>
					</Tooltip>
				)}
			</Group>
			<Box style={{ flex: 1, minHeight: 0, overflowY: "auto" }} px={2} pb={drop?.hint == null ? 0 : 36}>
				<Stack gap="xs">
					{tasks.length === 0 && (
						<Text size="xs" c="dimmed" px={4}>
							{note ?? empty}
						</Text>
					)}
					{shown.map(task => (
						<Box key={task.id}>{children(task)}</Box>
					))}
					{hidden > 0 && (
						<UnstyledButton onClick={() => setLimit(limit + FINISHED_MORE)} px={4}>
							<Text size="xs" c="dimmed" ta="center">
								Show {Math.min(hidden, FINISHED_MORE)} more ({hidden} hidden)
							</Text>
						</UnstyledButton>
					)}
					{capped && hidden === 0 && (
						<Text size="xs" c="dimmed" px={4}>
							These are the {COLUMN_LIMIT} most recently updated. Narrow the filter to find older ones.
						</Text>
					)}
				</Stack>
			</Box>
			{/* Over the column's foot, so that showing it does not move the cards under the pointer. */}
			{drop?.hint != null && (
				<Paper
					pos="absolute"
					bottom={8}
					left={8}
					right={8}
					p={6}
					radius="sm"
					bg={accepts ? "var(--mantine-primary-color-filled)" : "var(--mantine-color-default)"}
					style={{ pointerEvents: "none" }}
				>
					<Text size="xs" ta="center" c={accepts ? "var(--mantine-primary-color-contrast)" : "dimmed"}>
						{drop.hint}
					</Text>
				</Paper>
			)}
		</Paper>
	);
}

function TaskCard({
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
	const link = useRef<HTMLDivElement>(null);
	const names = usePeerNames();
	const draggable = task.status === "open" || task.status === "claimed";
	// A task opened by link is brought into sight in its column.
	useEffect(() => {
		if (selected) link.current?.scrollIntoView({ block: "nearest" });
	}, [selected]);
	return (
		<Card
			ref={link}
			// Not an anchor: the card holds links of its own (what it waits for, what holds its
			// area), and an anchor inside an anchor is invalid and browser-dependent.
			role="link"
			tabIndex={0}
			onClick={() => {
				window.location.hash = href.replace(/^#/, "");
			}}
			onKeyDown={event => {
				if (event.key !== "Enter" && event.key !== " ") return;
				if (event.target !== event.currentTarget) return;
				event.preventDefault();
				window.location.hash = href.replace(/^#/, "");
			}}
			padding="sm"
			radius="md"
			aria-current={selected || undefined}
			draggable={draggable}
			onDragStart={event => {
				event.dataTransfer.effectAllowed = "move";
				event.dataTransfer.setData("text/plain", task.title);
				onLift(task);
			}}
			onDragEnd={onPut}
			style={{
				cursor: draggable ? "grab" : "pointer",
				opacity: moving ? 0.55 : undefined,
				borderColor: selected ? "var(--mantine-primary-color-filled)" : undefined,
				overflowWrap: "anywhere",
			}}
		>
			<Stack gap={6}>
				<Text size="sm" fw={600} lh={1.35}>
					{task.title}
				</Text>
				{task.home !== null && (
					<Tooltip
						label="The copy of a task that lives on that linked instance, assigned to a principal of this one"
						withArrow
						multiline
						w={260}
					>
						<Badge size="xs" color="indigo" tt="none" w="fit-content">
							from {instanceLabel(task.home, names)}
						</Badge>
					</Tooltip>
				)}
				{task.waiting_for !== null && <Waiting wait={task.waiting_for} links={links} />}
				{task.description.trim() !== "" && (
					<Text size="xs" c="dimmed" lineClamp={2}>
						{preview(task.description, EXCERPT_CHARS)}
					</Text>
				)}
				{task.areas.length > 0 && (
					<Group gap={4} wrap="wrap">
						{task.areas.map(area => (
							<Tooltip key={area} label="No other task with this label is worked on at the same time" withArrow openDelay={400}>
								<Badge size="xs" color="gray" tt="none">
									{area}
								</Badge>
							</Tooltip>
						))}
					</Group>
				)}
				<Group gap={6} wrap="wrap" align="center">
					<Text size="xs" c="dimmed">
						for
					</Text>
					{task.assignee ? (
						<Person principal={task.assignee} size="xs" />
					) : (
						<Text size="xs" c="dimmed">
							nobody yet
						</Text>
					)}
					<Text size="xs" c="dimmed">
						by
					</Text>
					<Person principal={task.created_by} size="xs" />
				</Group>
				{task.status === "claimed" && task.assignee && <Presence info={info} task={task.id} now={now} />}
				<Group gap={6} justify="space-between" wrap="nowrap" align="center">
					<ScopeBadges scope={task.scope} size="xs" />
					<Ago at={task.updated_at} now={now} />
				</Group>
				{error && <Fault error={error} />}
			</Stack>
		</Card>
	);
}

/** Why a task cannot be started yet, with a link to each task it waits for. */
function Waiting({ wait, links }: { wait: TaskWait; links: Links }) {
	return (
		<Stack gap={4}>
			{wait.tasks.map(link => (
				<Group key={link.id} gap={6} wrap="nowrap" align="flex-start">
					<ThemeIcon variant="transparent" color="orange" size="xs">
						<IconHandStop size={13} />
					</ThemeIcon>
					<Text size="xs" c="orange.7" lh={1.3}>
						waits for{" "}
						{/* The card is itself a link: the one inside it must not open the card as well. */}
						<Anchor href={links.task(link.id)} size="xs" onClick={event => event.stopPropagation()}>
							{link.title ?? link.id.slice(0, 8)}
						</Anchor>{" "}
						<Text span size="xs" c="dimmed">
							({link.status}
							{link.status === "cancelled" ? ", so it has to be taken off before this can start" : ""})
						</Text>
					</Text>
				</Group>
			))}
			{wait.areas.map(({ area, held_by }) => (
				<Group key={area} gap={6} wrap="nowrap" align="flex-start">
					<ThemeIcon variant="transparent" color="orange" size="xs">
						<IconLock size={13} />
					</ThemeIcon>
					<Text size="xs" c="orange.7" lh={1.3}>
						<Text span size="xs" fw={600} inherit>
							{area}
						</Text>{" "}
						is held by{" "}
						<Anchor href={links.task(held_by.id)} size="xs" onClick={event => event.stopPropagation()}>
							{held_by.title ?? held_by.id.slice(0, 8)}
						</Anchor>
					</Text>
				</Group>
			))}
		</Stack>
	);
}
