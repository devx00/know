/**
 * Everything committed, newest first: `#/activity?scope=&owner=&agent=&project=&q=&kinds=`.
 * Mantine throughout, so it wears no `.legacy` wrapper and needs no stylesheet of its own.
 */
import type { ChannelSummary, Message, Principal } from "@know/protocol";
import { Badge, Button, Card, Checkbox, Drawer, Group, Indicator, ScrollArea, Stack, Text, Title } from "@mantine/core";
import { IconFilter } from "@tabler/icons-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { preview } from "../boundary.tsx";
import { type ActivityFilter, useActivity, useChannels, useHandles, usePrincipals } from "../data.ts";
import { idOf, NO_WHO, readList, readWho, type Who, whoParams, whoRequest } from "../filters.tsx";
import { fullTime, shortTime } from "../format.ts";
import { useConnectionState, useLiveActivity } from "../knowd.tsx";
import { type ActivityItem, activityKey } from "../live.ts";
import { channelHref, entryHref, go, placeHref, taskHref, usePlace } from "../route.ts";
import { refersTo, worksFor } from "../ui.tsx";
import { Avatar, counterparts, partyTitle } from "./channels/people.tsx";
import { SharedTitle } from "./channels/share.tsx";
import { SearchBox, WhoFilters } from "./tasks/Filters.tsx";
import { Fault, QueryState } from "./tasks/parts.tsx";

const KINDS = ["entry", "message", "task"] as const;
type Kind = (typeof KINDS)[number];
const KIND_CHOICES = [
	{ value: "entry", label: "Entries" },
	{ value: "message", label: "Messages" },
	{ value: "task", label: "Tasks" },
] as const satisfies readonly { value: Kind; label: string }[];
/** How long live items that only the daemon can place are collected before it is asked: one question for a burst. */
const ASK_AFTER_MS = 400;

/** Whether `has` holds for one of the values a filter names; a filter that names none lets everything through. */
function among(wanted: string | string[] | undefined, has: (value: string) => boolean): boolean {
	return wanted === undefined || (Array.isArray(wanted) ? wanted : [wanted]).some(has);
}

type Handles = Readonly<Record<string, string>>;

/**
 * Whether a principal passes the conditions on who did something: each condition by any of its
 * values. `handles`: the directory's handles by id, which say whose agent it is.
 */
function passes(principal: Principal, { by, owner, project }: ActivityFilter, handles: Handles): boolean {
	return (
		among(by, ref => refersTo(ref, principal)) &&
		among(owner, person => worksFor(principal, person, handles)) &&
		among(project, name => principal.project === name)
	);
}

/** Whether a pushed item belongs in the stream under `filter`; null when only the daemon can tell. */
function belongs(item: ActivityItem, filter: ActivityFilter, handles: Handles): boolean | null {
	if (filter.kinds && !filter.kinds.includes(item.kind)) return false;
	// Whose agent somebody is cannot be told before the directory is here.
	if (filter.owner !== undefined && Object.keys(handles).length === 0) return null;
	if (item.kind === "task") {
		const { created_by, assignee } = item.task;
		const involved = assignee === null ? [created_by] : [created_by, assignee];
		if (!involved.some(principal => passes(principal, filter, handles))) {
			const { by, owner, project } = filter;
			const alone: ActivityFilter[] = [{ by }, { owner }, { project }];
			// A condition neither of them meets rules the task out. Each condition met by a different one of them does not settle it.
			return alone.some(condition => !involved.some(principal => passes(principal, condition, handles))) ? false : null;
		}
	} else if (!passes(item.kind === "entry" ? item.entry.revised_by : item.message.created_by, filter, handles)) {
		return false;
	}
	// Which scopes name the selector and what a text query finds are the daemon's to say.
	return filter.scope === undefined && filter.text === undefined ? true : null;
}

/** History under the pushed items that belong, newest first; an item in both appears once, as its latest state. */
function merge(pushed: readonly ActivityItem[], loaded: readonly ActivityItem[]): ActivityItem[] {
	const byKey = new Map<string, ActivityItem>();
	for (const item of [...pushed, ...loaded]) {
		const known = byKey.get(activityKey(item));
		// `at` is always ISO 8601 in UTC, which sorts as text.
		if (!known || item.at > known.at) byKey.set(activityKey(item), item);
	}
	return [...byKey.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** How many filters narrow the stream, for the badge on the button that opens them. */
function appliedCount(who: Who, kinds: readonly Kind[]): number {
	const some = kinds.length > 0 && kinds.length < KINDS.length ? 1 : 0;
	return who.scope.length + who.owner.length + who.agent.length + who.project.length + (who.q.trim() === "" ? 0 : 1) + some;
}

export function Activity() {
	const { params } = usePlace();
	const who = readWho(params);
	// The kinds ticked, in the order the view lists them; none ticked is all of them.
	const named = readList(params.get("kinds"));
	const kinds = KINDS.filter(kind => named.includes(kind));
	const text = who.q.trim();
	const filter: ActivityFilter = whoRequest(who);
	if (kinds.length > 0 && kinds.length < KINDS.length) filter.kinds = kinds;
	if (who.scope.length > 0) filter.scope = who.scope;
	if (text !== "") filter.text = text;

	const history = useActivity(filter);
	const live = useLiveActivity();
	const channels = useChannels();
	const handles = useHandles();
	const principals = usePrincipals("");
	const loaded = useMemo(() => history.data?.pages.flatMap(page => page.items) ?? [], [history.data]);
	const filterKey = JSON.stringify(filter);
	const items = useMemo(
		() =>
			merge(
				live.filter(item => belongs(item, filter, handles) === true),
				loaded,
			),
		// `filter` is rebuilt on every render; its text says when it changed.
		[live, loaded, filterKey, handles],
	);
	const byName = useMemo(
		() => new Map(channels.data?.map((channel): [string, ChannelSummary] => [channel.name, channel])),
		[channels.data],
	);

	// The newest pushed item already looked at, and the question to the daemon that is waiting to be asked.
	const judged = useRef(live[0]);
	const asking = useRef<number | null>(null);
	useEffect(() => {
		const last = judged.current;
		judged.current = live[0];
		const known = last ? live.indexOf(last) : -1;
		const arrived = known === -1 ? live : live.slice(0, known);
		if (asking.current !== null || !arrived.some(item => belongs(item, filter, handles) === null)) return;
		asking.current = window.setTimeout(() => {
			asking.current = null;
			void history.refetch();
		}, ASK_AFTER_MS);
		// Only a push asks; a changed filter is a new query, fetched in its own right.
	}, [live]);
	useEffect(
		() => () => {
			if (asking.current !== null) window.clearTimeout(asking.current);
			asking.current = null;
		},
		[],
	);

	// A link written before ids names principals by handle and people by name, which knowd still
	// resolves. The controls show who that is, and the next change writes the ids.
	const listed = principals.data ?? [];
	const shown: Who = {
		...who,
		agent: who.agent.map(ref => idOf(ref, listed, false) ?? ref),
		owner: who.owner.map(ref => idOf(ref, listed, true) ?? ref),
	};
	const [filtersOpen, setFiltersOpen] = useState(false);
	const applied = appliedCount(who, kinds);

	const href = (next: Who, listedKinds: readonly string[]) =>
		placeHref("activity", [], { ...whoParams(next), kinds: listedKinds.join(",") });
	const setWho = (next: Who) => go(href(next, kinds), { replace: true });
	const setKinds = (next: readonly string[]) => go(href(shown, KINDS.filter(kind => next.includes(kind))), { replace: true });

	return (
		<Stack h="100%" gap="md" p="md" style={{ minHeight: 0 }}>
			<Group justify="space-between" align="center" wrap="nowrap">
				<Group gap="sm" align="baseline">
					<Title order={2}>Activity</Title>
					<Text size="sm" c="dimmed">
						newest first
					</Text>
				</Group>
				<Live />
			</Group>

			<Group gap="sm" wrap="wrap" role="search">
				<SearchBox who={who} onChange={setWho} label="Search titles, messages and tasks" />
				<Checkbox.Group
					value={[...kinds]}
					onChange={setKinds}
					aria-label="Which of entries, messages and tasks are listed"
					title="Which of entries, messages and tasks are listed; none ticked is everything"
				>
					<Group gap="md" wrap="nowrap">
						{KIND_CHOICES.map(choice => (
							<Checkbox key={choice.value} value={choice.value} size="xs" label={choice.label} />
						))}
					</Group>
				</Checkbox.Group>
				<Indicator label={applied} size={16} disabled={applied === 0}>
					<Button variant="default" leftSection={<IconFilter size={16} />} onClick={() => setFiltersOpen(true)}>
						Filters
					</Button>
				</Indicator>
			</Group>

			<Text size="sm" c="dimmed" maw="90ch">
				New entries and revisions, messages in topic and direct channels, and tasks by their latest change, newest first. What is
				committed while this is open appears at the top. User, agent and project narrow by who revised the entry, posted the message, or
				created or is assigned the task; a scope leaves out direct channels, which have none.
			</Text>

			<QueryState query={history} empty={items.length === 0 && "Nothing matches these filters."} />
			<Fault error={channels.error} />
			<Fault error={principals.error} />

			{/* `offsetScrollbars` keeps the bar beside the rows rather than over the time at their right edge. */}
			<ScrollArea flex={1} type="auto" offsetScrollbars="y" style={{ minHeight: 0 }}>
				{/* What the last query answered, while the next one is on its way. */}
				<Stack gap="xs" maw={1100} opacity={history.isPlaceholderData ? 0.55 : 1} component="ol" style={{ listStyle: "none", padding: 0 }}>
					{items.map(item => (
						<li key={activityKey(item)}>
							<ActivityRow item={item} channels={byName} />
						</li>
					))}
				</Stack>
				{history.hasNextPage && (
					<Button
						mt="md"
						variant="default"
						size="compact-sm"
						loading={history.isFetchingNextPage}
						onClick={() => void history.fetchNextPage()}
					>
						Load older
					</Button>
				)}
			</ScrollArea>

			{/* The drawer's own header carries the title; inside it only the way to undo what is ticked. */}
			<Drawer opened={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters" position="left" size={320} padding="lg">
				<Stack gap="lg">
					{applied > 0 && (
						<Group justify="flex-end">
							<Button size="compact-xs" variant="subtle" onClick={() => go(href(NO_WHO, []))}>
								Clear {applied}
							</Button>
						</Group>
					)}
					<WhoFilters who={shown} onWho={setWho} />
				</Stack>
			</Drawer>
		</Stack>
	);
}

/** Whether what is committed elsewhere is reaching this page: the stream only grows by itself while the daemon is connected. */
function Live() {
	const online = useConnectionState().status === "online";
	return (
		<Badge
			size="sm"
			variant="dot"
			color={online ? "teal" : "gray"}
			tt="none"
			role="status"
			title={online ? "New activity appears at the top as it is committed" : "The stream stops growing until the daemon is back"}
		>
			{online ? "Live" : "Not connected"}
		</Badge>
	);
}

/** When something happened, in short and in full on hover. */
function When({ at }: { at: string }) {
	return (
		<Text component="time" size="xs" c="dimmed" ff="monospace" title={fullTime(at)} dateTime={at}>
			{shortTime(at)}
		</Text>
	);
}

/** Where a message was posted: its topic channel, or the other participants of its direct channel. */
function MessagePlace({ message, channel }: { message: Message; channel: ChannelSummary | undefined }) {
	if (channel?.kind !== "direct") {
		return (
			<Badge size="xs" variant="light" color="gray" tt="none">
				#{message.channel}
			</Badge>
		);
	}
	return (
		<>
			<Text span size="xs" c="dimmed">
				to
			</Text>
			{counterparts(channel, message.created_by.id).map(party => (
				<Text key={party.principal.id} span size="xs" fw={600}>
					{partyTitle(party)}
				</Text>
			))}
		</>
	);
}

/** `channels`: the known channels by name, which tell a direct channel's message from a topic channel's. */
function ActivityRow({ item, channels }: { item: ActivityItem; channels: ReadonlyMap<string, ChannelSummary> }) {
	switch (item.kind) {
		// The feed carries no notes: the built-in `note` type is recorded with `notify` false
		// (daemon/migrations/018_notes.sql), and both `activity.list` and `watch` take only
		// revisions of a type that notifies. So an entry row here is never a note.
		case "entry": {
			const { entry } = item;
			return (
				<Row principal={entry.revised_by} href={entryHref(entry.id, entry.revision)} at={item.at} title={entry.title}>
					<Text span size="xs" fw={600}>
						{entry.revised_by.handle}
					</Text>
					<Text span size="xs" c="dimmed">
						{entry.retired
							? "retired an entry"
							: entry.revision === 1
								? "recorded an entry"
								: `made revision ${entry.revision} of an entry`}
					</Text>
					<Badge size="xs" variant="light" color="gray" tt="none">
						{entry.topic}
					</Badge>
					<Badge size="xs" variant="light" color={entry.retired ? "orange" : "blue"} tt="none">
						{entry.type}
					</Badge>
				</Row>
			);
		}
		case "message": {
			const { message } = item;
			const body =
				message.removed != null ? (
					`removed by ${message.removed.by.handle}`
				) : message.body === "" && message.entry !== null ? (
					<SharedTitle id={message.entry} />
				) : (
					preview(message.body)
				);
			return (
				<Row principal={message.created_by} href={channelHref(message.channel)} at={item.at} title={body} dim>
					<Text span size="xs" fw={600}>
						{message.created_by.handle}
					</Text>
					<MessagePlace message={message} channel={channels.get(message.channel)} />
					{message.request !== null && (
						<Text span size="xs" c="dimmed">
							about an access request
						</Text>
					)}
					{message.task !== null && (
						<Text span size="xs" c="dimmed">
							about a task
						</Text>
					)}
					{message.entry !== null && (
						<Text span size="xs" c="dimmed">
							sharing an entry
						</Text>
					)}
				</Row>
			);
		}
		case "task": {
			const { task } = item;
			return (
				<Row principal={task.assignee ?? task.created_by} href={taskHref(task.id)} at={item.at} title={task.title}>
					<Badge size="xs" variant="light" color="gray" tt="none">
						task {task.status}
					</Badge>
					<Text span size="xs" c="dimmed">
						{task.assignee ? (
							<>
								assigned to{" "}
								<Text span inherit fw={600}>
									{task.assignee.handle}
								</Text>
							</>
						) : (
							"unassigned"
						)}
					</Text>
					<Text span size="xs" c="dimmed">
						created by{" "}
						<Text span inherit fw={600}>
							{task.created_by.handle}
						</Text>
					</Text>
				</Row>
			);
		}
	}
}

/**
 * One line of the stream: who, what they did, when, and what it was called. The whole card is the
 * link, so nothing inside it may be one; `title` is therefore text, never an anchor.
 */
function Row({
	principal,
	href,
	at,
	title,
	children,
	dim = false,
}: {
	principal: Principal;
	href: string;
	at: string;
	title: ReactNode;
	children: ReactNode;
	dim?: boolean;
}) {
	return (
		<Card component="a" href={href} withBorder padding="xs" radius="sm">
			<Group gap="sm" wrap="nowrap" align="flex-start">
				<Avatar principal={principal} small />
				<Stack gap={2} style={{ flex: 1, minWidth: 0 }}>
					<Group gap={6} wrap="wrap" align="baseline">
						{children}
					</Group>
					<Text size="sm" c={dim ? "dimmed" : undefined} lineClamp={2}>
						{title}
					</Text>
				</Stack>
				<When at={at} />
			</Group>
		</Card>
	);
}
