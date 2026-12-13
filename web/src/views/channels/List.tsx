/** The left pane of Messaging: the inbox pinned at the top, then every conversation, most recently active first, with what was last said in it. */
import { type ChannelSummary, type Delivery, deliveryOf, delivers, type Message, type Principal } from "@know/protocol";
import { Anchor, Badge, Box, Button, Group, NavLink, ScrollArea, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconInbox, IconPlus, IconSearch } from "@tabler/icons-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { preview } from "../../boundary.tsx";
import { useHandles, usePrincipals } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useLiveActivity } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { isPublic } from "../../scope.tsx";
import { refersTo } from "../../ui.tsx";
import { QueryState } from "../tasks/parts.tsx";
import { ConversationAvatar, conversationMatches, conversationTitle, counterparts, partyTitle, principalLabel, RoleText } from "./people.tsx";
import { type ChannelsPlace, channelsHref, conversationHref, inboxHref, KINDS, type Kind } from "./place.ts";
import { SharedTitle } from "./share.tsx";
import { listTime } from "./time.ts";

const KIND_LABELS: Record<Kind, string> = { all: "All", topic: "Topic", direct: "Direct" };
const NONE: Record<Kind, string> = {
	all: "No conversations yet.",
	topic: "No topic channels yet.",
	direct: "No direct conversations yet.",
};
/** A preview is one line; more of the body than this never fits in it. */
const PREVIEW_MAX = 160;
/**
 * Under this the pane has no room for what the filter box and the link beside the kinds say in
 * full: "Filter conversations" needs 126px and the box keeps 167px of the pane for its icon, its
 * padding and the New button beside it.
 */
const NARROW_PANE_PX = 296;

/** Watches the pane itself, not the window: how wide it is depends on the window and on the layout. */
function useNarrowPane(pane: RefObject<HTMLDivElement | null>): boolean {
	const [narrow, setNarrow] = useState(false);
	useEffect(() => {
		const element = pane.current;
		if (!element) return;
		const observer = new ResizeObserver(entries => {
			const entry = entries.at(-1);
			if (entry) setNarrow(entry.contentRect.width < NARROW_PANE_PX);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [pane]);
	return narrow;
}
/** What a conversation is marked with in the list, where it is not simply one the reader is a party to. */
const ALONG: Record<Delivery, { label: string; title: string } | null> = {
	party: null,
	observing: {
		label: "observing",
		title: "You observe this conversation of your agents, so what is posted here is delivered to you and counts as unread",
	},
	stopped: {
		label: "stopped",
		title: "You stopped this conversation: you read it, and nothing in it is delivered to you or counts as unread",
	},
	reading: {
		label: "your agents'",
		title: "A conversation of your agents: you read it, and nothing in it is delivered to you or counts as unread",
	},
};

/** A channel with what `watch` pushed since the list was last fetched laid over it. */
interface Row {
	summary: ChannelSummary;
	latest: Message | null;
	unread: number;
	/** When it was last active: its latest message, or its creation while it has none. */
	active: string;
}

function rowsOf(channels: readonly ChannelSummary[], pushed: readonly Message[], me: string | null): Row[] {
	const rows = channels.map((summary): Row => {
		const known = summary.last_message?.seq ?? 0;
		// Newest first.
		const fresh = summary.restricted ? [] : pushed.filter(message => message.channel === summary.name && message.seq > known);
		const latest = fresh[0] ?? summary.last_message;
		return {
			summary,
			latest,
			// Unread follows what is delivered: a conversation the reader stopped, or only reads
			// along in, counts nothing however much is said in it.
			unread: delivers(summary) ? summary.unread + fresh.filter(message => message.created_by.id !== me && message.seq > summary.read_seq).length : 0,
			active: latest?.created_at ?? summary.created_at,
		};
	});
	return rows.sort((a, b) => Date.parse(b.active) - Date.parse(a.active));
}

export function ChannelList({
	channels,
	place,
	me,
	filter,
	onFilter,
	waiting,
}: {
	channels: { data: ChannelSummary[] | undefined; isPending: boolean; error: Error | null };
	place: ChannelsPlace;
	me: string | null;
	/** What is typed in the filter box. */
	filter: string;
	onFilter(text: string): void;
	/** How many conversations wait for the person's answer: what the pinned inbox row shows. */
	waiting: number;
}) {
	const live = useLiveActivity();
	const handles = useHandles();
	const { involving, kind } = place;
	// Who the link names, once the directory is here; until then they go by what the link says.
	const involved = usePrincipals("").data?.find(principal => involving !== null && refersTo(involving, principal));
	const all = channels.data;
	const rows = useMemo(
		() =>
			rowsOf(
				all ?? [],
				live.flatMap(item => (item.kind === "message" ? [item.message] : [])),
				me,
			),
		[all, live, me],
	);
	const words = filter.toLowerCase().split(/\s+/).filter(word => word !== "");
	const shown = rows.filter(({ summary }) => {
		if (involving !== null) {
			if (summary.kind !== "direct" || !summary.participants.some(principal => refersTo(involving, principal))) return false;
		} else if (kind !== "all" && summary.kind !== kind) return false;
		return conversationMatches(summary, words, handles);
	});
	const empty =
		shown.length > 0
			? false
			: words.length > 0
				? "No conversation matches the filter."
				: involving !== null
					? "No direct conversation with this principal yet."
					: NONE[kind];
	const pane = useRef<HTMLDivElement>(null);
	const narrow = useNarrowPane(pane);
	return (
		<Stack
			component="section"
			aria-label="Conversations"
			h="100%"
			gap={0}
			ref={pane}
			style={{ minHeight: 0, borderRight: "1px solid var(--mantine-color-default-border)" }}
		>
			<Stack gap="xs" p="sm" style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)" }}>
				<Group gap="xs" wrap="nowrap">
					<TextInput
						type="search"
						flex={1}
						leftSection={<IconSearch size={16} />}
						value={filter}
						onChange={event => onFilter(event.currentTarget.value)}
						// Shortened where the pane is too narrow for it: the full wording was cut off at 900.
						placeholder={narrow ? "Filter" : "Filter conversations"}
						title="Matches a conversation's name, its description and who takes part in it"
						aria-label="Filter conversations"
					/>
					<Tooltip label="Start a direct conversation or create a topic channel" withArrow openDelay={400}>
						<Button
							leftSection={<IconPlus size={16} />}
							onClick={() =>
								go(channelsHref({ ...place, creating: place.kind === "topic" ? "topic" : "direct", search: false, q: "", here: false }))
							}
						>
							New
						</Button>
					</Tooltip>
				</Group>
				{/* Wrapping, so that the link below drops onto its own line rather than against the pane's edge. */}
				<Group gap="xs" justify="space-between">
					{/* Links, not a segmented control: each kind is an address, and "All" has to clear a
					    conversation narrowed to one principal even though no kind is current then. */}
					<Group gap={4} wrap="nowrap" role="navigation" aria-label="Which conversations">
						{KINDS.map(shownKind => {
							const current = shownKind === kind && involving === null;
							return (
								<Button
									key={shownKind}
									size="compact-xs"
									variant={current ? "filled" : "default"}
									aria-current={current ? "true" : undefined}
									component="a"
									// Narrowing the list leaves what the right pane shows alone, the inbox included.
									href={channelsHref({ ...place, kind: shownKind, involving: null })}
								>
									{KIND_LABELS[shownKind]}
								</Button>
							);
						})}
					</Group>
					<Anchor size="xs" style={{ whiteSpace: "nowrap" }} href={channelsHref({ ...place, creating: null, search: true, here: false })}>
						{narrow ? "Search" : "Search messages"}
					</Anchor>
				</Group>
				{involving !== null && (
					<Text size="xs" c="dimmed">
						Direct conversations with{" "}
						<Text span fw={600} inherit>
							{involved ? principalLabel(involved) : involving}
						</Text>
						.{" "}
						{involved?.id !== me && (
							<>
								<Anchor inherit href={channelsHref({ ...place, creating: "direct", search: false, q: "", here: false })}>
									Start one
								</Anchor>
								{" · "}
							</>
						)}
						<Anchor inherit href={channelsHref({ ...place, involving: null, inbox: false })}>
							Show all
						</Anchor>
					</Text>
				)}
			</Stack>
			{/* Pinned above the scroller: what waits for an answer stays in view however far the
			    conversations are scrolled. */}
			<NavLink
				component="a"
				href={inboxHref(place, place.inboxAll)}
				active={place.inbox}
				aria-current={place.inbox ? "true" : undefined}
				py={9}
				style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)" }}
				leftSection={<IconInbox size={22} stroke={1.6} />}
				label={
					<Text size="sm" fw={waiting > 0 ? 700 : 500}>
						Inbox
					</Text>
				}
				description={
					<Group gap={6} wrap="nowrap" align="center">
						<Text size="xs" c="dimmed" truncate="end" flex={1} style={{ minWidth: 0 }}>
							{waiting > 0 ? count(waiting, "conversation") + " waiting for your answer" : "Nothing waits for you"}
						</Text>
						{waiting > 0 && (
							<Badge size="sm" circle={waiting < 10} title={count(waiting, "conversation")} style={{ flex: "none" }}>
								{waiting > 99 ? "99+" : waiting}
							</Badge>
						)}
					</Group>
				}
			/>
			<ScrollArea flex={1} style={{ minHeight: 0 }}>
				<Box p={channels.isPending || channels.error || empty ? "sm" : 0}>
					<QueryState query={channels} empty={empty} />
				</Box>
				{shown.map(row => (
					<ConversationRow
						key={row.summary.name}
						row={row}
						me={me}
						selected={row.summary.name === place.channel}
						to={conversationHref(place, row.summary.name)}
					/>
				))}
			</ScrollArea>
		</Stack>
	);
}

/** Who said the latest message, as a preview names them. */
function sender(principal: Principal, me: string | null): string {
	return principal.id === me ? "You" : principalLabel(principal);
}

function ConversationRow({ row, me, selected, to }: { row: Row; me: string | null; selected: boolean; to: string }) {
	const { summary, latest, unread } = row;
	const direct = summary.kind === "direct";
	// What the daemon says is delivered here, not who takes part: a conversation stopped by one
	// who is still a party to it is marked as stopped rather than left unmarked.
	const along = direct ? ALONG[deliveryOf(summary)] : null;
	const others = counterparts(summary, me);
	const restricted = summary.restricted
		? "Outside your scope: its messages cannot be read"
		: !direct && !isPublic(summary.scope)
			? `Only for ${summary.scope.join(", ")}: others cannot join, read or search it`
			: null;
	return (
		<NavLink
			component="a"
			href={to}
			active={selected}
			aria-current={selected ? "true" : undefined}
			py={9}
			style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}
			leftSection={<ConversationAvatar summary={summary} me={me} />}
			label={
				<Group gap={6} wrap="nowrap" align="baseline">
					<Text size="sm" fw={unread > 0 ? 700 : 500} truncate="end" flex={1} style={{ minWidth: 0 }}>
						{conversationTitle(summary, me)}
					</Text>
					{restricted !== null && (
						<Badge size="xs" variant="outline" color="gray" title={restricted} style={{ flex: "none" }}>
							restricted
						</Badge>
					)}
					{along !== null && (
						<Badge size="xs" variant="light" color={delivers(summary) ? "teal" : "gray"} title={along.title} tt="none" style={{ flex: "none" }}>
							{along.label}
						</Badge>
					)}
					{latest !== null && (
						<Tooltip label={fullTime(latest.created_at)} withArrow openDelay={400}>
							<Text component="time" dateTime={latest.created_at} size="xs" c="dimmed" style={{ flex: "none" }}>
								{listTime(latest.created_at)}
							</Text>
						</Tooltip>
					)}
				</Group>
			}
			description={
				<Stack gap={1}>
					<Group gap={6} wrap="nowrap" align="center">
						{latest !== null ? (
							<Text size="xs" c="dimmed" truncate="end" flex={1} style={{ minWidth: 0 }}>
								<Text span inherit fw={600} c="var(--mantine-color-text)">
									{sender(latest.created_by, me)}:
								</Text>{" "}
								{latest.removed != null ? (
									`removed by ${latest.removed.by.handle}`
								) : latest.body === "" && latest.entry !== null ? (
									<SharedTitle id={latest.entry} />
								) : (
									preview(latest.body, PREVIEW_MAX)
								)}
							</Text>
						) : (
							<Text size="xs" c="dimmed" fs="italic" flex={1} style={{ minWidth: 0 }}>
								{summary.restricted ? "Outside your scope" : "No messages yet"}
							</Text>
						)}
						{unread > 0 && (
							<Badge size="sm" circle={unread < 10} title={count(unread, "unread message")} style={{ flex: "none" }}>
								{unread > 99 ? "99+" : unread}
							</Badge>
						)}
					</Group>
					<Group gap={8} wrap="wrap" style={{ minWidth: 0 }}>
						{direct ? (
							others.map(party => (
								<Text key={party.principal.id} span size="xs" c="dimmed">
									{others.length > 1 && `${partyTitle(party)}: `}
									<RoleText principal={party.principal} me={me} />
								</Text>
							))
						) : (
							<Text span size="xs" c="dimmed">
								{count(summary.members, "member")}
							</Text>
						)}
					</Group>
				</Stack>
			}
		/>
	);
}
