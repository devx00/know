/** The right pane with a conversation open: who it is with, its messages, and the box to post in it. */
import { type ChannelSummary, type Delivery, deliveryOf, delivers, type Message, parties, type Principal } from "@know/protocol";
import {
	Anchor,
	Badge,
	Box,
	Button,
	CloseButton,
	Divider,
	Group,
	Paper,
	Popover,
	Stack,
	Text,
	Textarea,
	Title,
	Tooltip,
	UnstyledButton,
} from "@mantine/core";
import { IconPaperclip, IconSearch } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Prose } from "../../boundary.tsx";
import { conversation, useChannelChanged, useGroups, useHistory, useMarkRead } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useConnectionState, useKnowd, useLiveActivity } from "../../knowd.tsx";
import { accessHref, placeHref, taskHref } from "../../route.ts";
import { scopeProblem, splitLines } from "../../scope.tsx";
import { Fault, QueryState, ScopeBadges, ScopeInput } from "../tasks/parts.tsx";
import {
	Avatar,
	ConversationAvatar,
	conversationHomes,
	conversationTitle,
	principalLabel,
	RoleText,
	unknownTitle,
	Who,
} from "./people.tsx";
import { type ChannelsPlace, channelsHref } from "./place.ts";
import { type Attached, EntryCard, EntryPicker } from "./share.tsx";
import { clock, dayLabel, sameDay } from "./time.ts";

/** The most `channel.post` takes. */
const BODY_MAX = 8000;
/** How close to the end of a conversation still counts as following it. */
const PINNED_WITHIN_PX = 32;
/** How close to the start of what is loaded asks for the messages before it. */
const OLDER_WITHIN_PX = 120;
/**
 * How much of the message the top of the view cuts through has to be in view for that message to
 * be the one being read, rather than the first one that begins below the edge. About a line and a
 * half: less than that is the tail of a message already read, often a card that has just taken its
 * height, and holding it would hold the growth in view instead of what is under it.
 */
const READING_WITHIN_PX = 48;
/** Messages from one sender further apart than this are not shown as one run. */
const RUN_GAP_MS = 10 * 60_000;
const NO_HOMES: ReadonlyMap<string, string> = new Map();

/** `summary`: the channel as the list knows it, which one opened by link may not be yet. */
export function Conversation({
	name,
	summary,
	me,
	place,
}: {
	name: string;
	summary: ChannelSummary | undefined;
	me: string | null;
	place: ChannelsPlace;
}) {
	return (
		<>
			<Head name={name} summary={summary} me={me} place={place} />
			{summary?.restricted ? (
				// People are in every scope, so this shows only if the page is somehow not acting as one.
				<Text size="sm" c="dimmed" ta="center" m="auto" p="xl" maw={420}>
					This channel is outside your scope: its messages cannot be read.
				</Text>
			) : (
				<>
					<Chain name={name} summary={summary} me={me} />
					<Compose channel={name} homes={summary ? conversationHomes(summary) : NO_HOMES} />
				</>
			)}
		</>
	);
}

function Head({ name, summary, me, place }: { name: string; summary: ChannelSummary | undefined; me: string | null; place: ChannelsPlace }) {
	const homes = summary ? [...conversationHomes(summary).values()] : [];
	return (
		<Stack
			component="header"
			gap={6}
			px="md"
			py="xs"
			style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)" }}
		>
			<Group gap="sm" wrap="nowrap">
				{summary && <ConversationAvatar summary={summary} me={me} />}
				<Title order={3} fz="md" flex={1} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
					{summary ? conversationTitle(summary, me) : unknownTitle(name)}
				</Title>
				<Button
					variant="subtle"
					size="compact-sm"
					leftSection={<IconSearch size={14} />}
					component="a"
					href={channelsHref({ ...place, creating: null, search: true, here: true })}
				>
					Search
				</Button>
			</Group>
			{summary?.kind === "direct" && (
				<Group gap="md" align="baseline" wrap="wrap">
					<Tooltip
						withArrow
						multiline
						w={360}
						label="Fixed when it was opened: the principals it was opened with. The person an agent works for is not one of them; they read the conversation and may answer in it. A person with a person key is one participant however many instances of theirs take part."
					>
						<Text size="xs" c="dimmed" tt="uppercase" lts={0.4}>
							{count(parties(summary.participants).length, "participant")}
						</Text>
					</Tooltip>
					{parties(summary.participants).map(party => (
						<Who key={party.principal.id} party={party} me={me} />
					))}
				</Group>
			)}
			{summary?.kind === "direct" && (!summary.joined || canDecide(summary, me)) && <Observing summary={summary} />}
			{homes.length > 0 && (
				<Group gap="xs" align="baseline" wrap="nowrap">
					<Badge size="xs" variant="light" color="indigo" tt="none" style={{ flex: "none" }}>
						across instances
					</Badge>
					<Text size="xs" c="dimmed">
						Part of this conversation is on the linked instance {homes.join(", ")}: what is posted here is delivered there, and what
						its participants post arrives here. <Anchor inherit href={placeHref("config", ["instances"])}>Linked instances</Anchor>
					</Text>
				</Group>
			)}
			{summary?.kind === "topic" && (
				<>
					<Text size="sm" c="dimmed" style={{ overflowWrap: "anywhere" }}>
						{summary.description}
					</Text>
					<Group gap="md" align="center" wrap="wrap">
						<Text size="xs" c="dimmed">
							{count(summary.members, "member")}
						</Text>
						<Text size="xs" c="dimmed">
							{count(summary.messages, "message")}
						</Text>
						<Text size="xs" c="dimmed">
							created by {principalLabel(summary.created_by)}
						</Text>
						<Group gap={6} align="center" wrap="wrap">
							<Text size="xs" c="dimmed" tt="uppercase" lts={0.4}>
								scope
							</Text>
							<ScopeBadges scope={summary.scope} size="xs" />
						</Group>
						<ScopeChange channel={name} scope={summary.scope} />
					</Group>
				</>
			)}
		</Stack>
	);
}

/**
 * Whether the reader may decide what a conversation they take part in delivers to them: one of
 * their agents is in it and two others are left talking to each other, which makes it a
 * conversation of their agents whoever put them in it. Their own agent writing to them alone, or
 * a conversation with somebody else's principals, is addressed to them and the daemon refuses it.
 */
function canDecide(summary: ChannelSummary, me: string | null): boolean {
	const others = summary.participants.filter(party => party.id !== me);
	return others.length >= 2 && summary.participants.some(party => party.kind === "agent" && party.owner === me);
}

/**
 * A conversation of the reader's agents: what it means, and the one control that decides whether
 * what is said there reaches them. Who takes part does not change either way, so the conversation
 * keeps its name and its history — which is why a conversation they were made a party to before
 * this rule, and go on receiving, can be stopped here as well.
 */
function Observing({ summary }: { summary: ChannelSummary }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	// What the daemon says is delivered, and nothing worked out from who takes part: a person who
	// takes part and stopped is offered the same Observe here as one who never started.
	const delivery = deliveryOf(summary);
	const reaches = delivers(summary);
	const change = useMutation({
		mutationFn: async () => changed(await connection.request({ op: "channel.observe", channel: summary.name, observing: !reaches })),
	});
	return (
		<Group gap="xs" align="baseline" wrap="nowrap">
			<Badge size="xs" variant="light" color={reaches ? "teal" : "gray"} tt="none" style={{ flex: "none" }}>
				{BADGE[delivery]}
			</Badge>
			<Text size="xs" c="dimmed">
				{SAYS[delivery]}
			</Text>
			<Button variant="default" size="compact-xs" loading={change.isPending} onClick={() => change.mutate()} style={{ flex: "none" }}>
				{reaches ? "Stop observing" : "Observe"}
			</Button>
		</Group>
	);
}

/** What the badge in the header says of each state a conversation of one's agents can be in. */
const BADGE: Record<Delivery, string> = {
	party: "a party to it",
	observing: "observing",
	stopped: "stopped",
	reading: "your agents'",
};

/** What is said beside that badge. */
const SAYS: Record<Delivery, string> = {
	party:
		"You are a party to this conversation of your agents, from before a person read along in them: what is posted here is delivered to you and counts as unread. Stopping leaves who takes part, and the conversation, exactly as they are.",
	observing: "You are observing this conversation: what is posted here is delivered to you and counts as unread.",
	stopped:
		"You stopped this conversation: you read every word of it and nothing in it is delivered to you or counts as unread, though you are still a party to it. Observe takes it up again.",
	reading: "A conversation of your agents. You read it and are no party to it; nothing in it is delivered to you. Writing here makes you observe it.",
};

/** Replaces a topic channel's scope, from its header. */
function ScopeChange({ channel, scope }: { channel: string; scope: readonly string[] }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const groups = useGroups();
	const [open, setOpen] = useState(false);
	// Keyed by the stored scope, so the form starts from it again once a change is saved.
	const stored = scope.join("\n");
	const [text, setText] = useState(stored);
	const [seen, setSeen] = useState(stored);
	if (seen !== stored) {
		setSeen(stored);
		setText(stored);
	}
	const selectors = splitLines(text);
	const problem = scopeProblem(selectors, groups.data);
	const differs = selectors.join("\n") !== stored;
	const change = useMutation({
		mutationFn: async () => changed(await connection.request({ op: "channel.scope", channel, scope: selectors })),
		onSuccess: () => setOpen(false),
	});
	return (
		<Popover opened={open} onChange={setOpen} position="bottom-start" withArrow width={420} trapFocus>
			<Popover.Target>
				<Button variant="default" size="compact-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
					Change scope
				</Button>
			</Popover.Target>
			<Popover.Dropdown>
				<Stack gap="xs">
					<ScopeInput text={text} onChange={setText} groups={groups.data} label="Who may join, read and search it, one selector per line" />
					<Group gap="sm" wrap="wrap">
						<Button size="compact-sm" disabled={problem !== null || !differs || change.isPending} onClick={() => change.mutate()}>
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
			</Popover.Dropdown>
		</Popover>
	);
}

function subscribeVisibility(listener: () => void): () => void {
	document.addEventListener("visibilitychange", listener);
	return () => document.removeEventListener("visibilitychange", listener);
}

/** Whether the page is on screen: a conversation open in a hidden tab is not being read. */
function usePageVisible(): boolean {
	return useSyncExternalStore(subscribeVisibility, () => document.visibilityState === "visible");
}

type Item =
	| { kind: "day"; key: string; at: string }
	| { kind: "unread"; key: string }
	| { kind: "run"; key: string; by: Principal; mine: boolean; at: string; messages: Message[] };

/** The messages as the chain shows them: split by day, by the read position, and into runs of one sender. */
function itemsOf(messages: readonly Message[], me: string | null, unreadFrom: string | null): Item[] {
	const items: Item[] = [];
	let previous: Message | undefined;
	let run: Extract<Item, { kind: "run" }> | undefined;
	for (const message of messages) {
		if (previous === undefined || !sameDay(previous.created_at, message.created_at)) {
			items.push({ kind: "day", key: `day:${message.id}`, at: message.created_at });
			run = undefined;
		}
		if (message.id === unreadFrom) {
			items.push({ kind: "unread", key: "unread" });
			run = undefined;
		}
		const continues =
			run !== undefined &&
			previous !== undefined &&
			run.by.id === message.created_by.id &&
			Date.parse(message.created_at) - Date.parse(previous.created_at) < RUN_GAP_MS;
		if (run !== undefined && continues) run.messages.push(message);
		else {
			run = {
				kind: "run",
				key: `run:${message.id}`,
				by: message.created_by,
				mine: message.created_by.id === me,
				at: message.created_at,
				messages: [message],
			};
			items.push(run);
		}
		previous = message;
	}
	return items;
}

/** Where the user had read to when the conversation was opened. */
interface Opened {
	readSeq: number;
	unread: number;
}

function Chain({ name, summary, me }: { name: string; summary: ChannelSummary | undefined; me: string | null }) {
	const history = useHistory(name);
	const live = useLiveActivity();
	const markRead = useMarkRead();
	const visible = usePageVisible();
	const messages = useMemo(
		() =>
			conversation(
				history.data,
				live.flatMap(item => (item.kind === "message" && item.message.channel === name ? [item.message] : [])),
			),
		[history.data, live, name],
	);

	// Taken once: reading moves the stored position, and the divider stays where the reading began.
	const [opened, setOpened] = useState<Opened | null>(null);
	if (opened === null && summary) setOpened({ readSeq: summary.read_seq, unread: summary.unread });

	const first = messages[0];
	const last = messages.at(-1);
	const { hasNextPage, isFetchingNextPage, fetchNextPage } = history;
	const unreadFrom = useMemo(() => {
		if (opened === null || opened.unread === 0 || first === undefined) return null;
		// With the read position in a page not loaded yet, the first loaded message is not where the unread ones start.
		if (hasNextPage && first.seq > opened.readSeq) return null;
		return messages.find(message => message.seq > opened.readSeq && message.created_by.id !== me)?.id ?? null;
	}, [opened, messages, first, hasNextPage, me]);
	const items = useMemo(() => itemsOf(messages, me, unreadFrom), [messages, me, unreadFrom]);

	const latest = last?.seq ?? null;
	const marked = useRef(0);
	useEffect(() => {
		if (opened === null || latest === null || !visible) return;
		if (latest <= Math.max(marked.current, opened.readSeq)) return;
		marked.current = latest;
		markRead(name, latest);
	}, [opened, latest, visible, markRead, name]);

	const scroller = useRef<HTMLDivElement>(null);
	const divider = useRef<HTMLLIElement>(null);
	const pinned = useRef(true);
	const shown = useRef<{ first: string | undefined; last: number; height: number; placed: boolean }>({
		first: undefined,
		last: -1,
		height: 0,
		placed: false,
	});
	/** The list ol, whose items are measured against the scroller. */
	const list = useRef<HTMLOListElement>(null);
	/**
	 * The message being read, where it sits in the view, and where it sat in the list when the hold
	 * was taken. Measuring the message itself rather than the height the chain grew by is what keeps
	 * it in place: the growth is known only after a layout the page may already have taken (a shared
	 * entry's card, an image), and then the correction is wrong by it. `top` is the reading state:
	 * it holds until the user scrolls again, so that a correction a layout on the way through a
	 * resize made wrong, or the ends of the scroller cut short, is made good by the next one rather
	 * than leaving the reader elsewhere. `offsetTop` says how much has landed above the message
	 * since, which is what a scroll of the user's own answers without undoing itself. The hold is
	 * kept after it has been applied, so that height arriving later is answered too.
	 */
	const anchor = useRef<{ key: string; top: number; offsetTop: number; at: number } | null>(null);
	/**
	 * Takes the hold: which message is being read, and where it is. The anchor is a **message id**:
	 * an item's key is not one, since the day divider at the top is keyed by the first loaded
	 * message of that day and a run by its first message, both of which change the moment older
	 * messages arrive, leaving nothing to find afterwards.
	 */
	const holdPosition = () => {
		const element = scroller.current;
		if (!element || !list.current) return;
		const bubbles = list.current.querySelectorAll<HTMLElement>("[data-message]");
		// Found by halving: the bubbles are in document order, so their tops rise along the list. The
		// hold is taken again on every scroll, and walking a long chain would be that work per event.
		let low = 0;
		let high = bubbles.length - 1;
		let below = -1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			const bubble = bubbles[middle];
			if (!bubble) break;
			if (bubble.offsetTop >= element.scrollTop) {
				below = middle;
				high = middle - 1;
			} else low = middle + 1;
		}
		// The one being read is the first message that begins in the view. The message the top edge
		// cuts through is it only while enough of it is there to be read: a message whose card takes
		// its height seconds later is often no more than a sliver at the edge, and holding that one
		// holds its own growth in the view rather than the message under it, which is what is read.
		const begins = below === -1 ? undefined : bubbles[below];
		const index = below === -1 ? bubbles.length - 1 : below - 1;
		const cut = index < 0 ? undefined : bubbles[index];
		const reading = cut !== undefined && cut.offsetTop + cut.offsetHeight - element.scrollTop >= READING_WITHIN_PX ? cut : (begins ?? cut);
		// Nothing begins in the view: one message is taller than it, and that one is being read.
		const found = reading !== undefined && reading.offsetTop < element.scrollTop + element.clientHeight ? reading : (cut ?? begins);
		const id = found?.dataset.message;
		anchor.current =
			found !== undefined && id !== undefined
				? { key: id, top: found.offsetTop - element.scrollTop, offsetTop: found.offsetTop, at: performance.now() }
				: null;
	};
	/**
	 * When the chain last moved the view itself, and when the reader last worked the scroller. Which
	 * of the two a scroll event belongs to cannot be read off the position it reports: a correction
	 * legal when it was issued is cut short by the layout before anyone sees it, and the clamped
	 * result is the same number a person scrolling to the end would leave. What a person always
	 * leaves is an input: a wheel, a pointer on the scrollbar, a touch, a key. So a scroll counts as
	 * the reader's only when they have worked the scroller since the chain last moved it, and a
	 * clamp can never be mistaken for one. The chain's intent stays pending while the layout is
	 * still moving, so that every event a resize throws off on the way belongs to it too.
	 */
	const corrected = useRef<number | null>(null);
	const reader = useRef(0);
	/** Taken before the scroll it causes is dispatched, which is what the order of the two rests on. */
	const readerMoved = () => {
		reader.current = performance.now();
	};
	const chainMoved = () => {
		corrected.current = performance.now();
	};
	/** The message the hold is on, while it is still in the list. */
	const heldItem = () => {
		const held = anchor.current;
		const item = held === null ? null : (list.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(held.key)}"]`) ?? null);
		return held === null || item === null ? null : { held, item };
	};
	/**
	 * Puts the message being read back where the reader had it, after something took or lost height.
	 * Where it belongs is what the hold says, not what the last correction added: a layout on the
	 * way through a resize is far taller or shorter than the one it settles on, and a correction
	 * measured against that one, or cut short by the ends of the scroller, would leave the reader
	 * wherever the chase ended. The hold itself does not move until the reader scrolls.
	 *
	 * Unless they are scrolling right now. A wheel moves the view before the scroll it causes is
	 * delivered, so between the two the hold is older than the reader: putting the view back then
	 * would undo what they just did, which is a person mistaken for a layout. There the growth is
	 * answered instead and the hold taken again from where they are now.
	 */
	const applyHold = (element: HTMLElement) => {
		const hold = heldItem();
		if (hold === null) return false;
		if (reader.current > hold.held.at) {
			answerGrowth(element);
			holdPosition();
			shown.current.height = element.scrollHeight;
			return true;
		}
		element.scrollTop = Math.max(hold.item.offsetTop - hold.held.top, 0);
		chainMoved();
		anchor.current = { ...hold.held, offsetTop: hold.item.offsetTop };
		shown.current.height = element.scrollHeight;
		return true;
	};
	/**
	 * Answers height that landed above the view since the hold was taken, by moving the view the
	 * same way rather than putting it back where the hold says: the scroll the user is making right
	 * now has already moved it, and that is theirs to keep. The hold is taken again straight after.
	 */
	const answerGrowth = (element: HTMLElement) => {
		const hold = heldItem();
		if (hold === null) return;
		const moved = hold.item.offsetTop - hold.held.offsetTop;
		if (moved !== 0) {
			element.scrollTop = Math.max(element.scrollTop + moved, 0);
			chainMoved();
		}
	};
	/** Messages by others that arrived below while the user was reading further up. */
	const [unseen, setUnseen] = useState(0);
	useLayoutEffect(() => {
		const element = scroller.current;
		if (!element) return;
		const before = shown.current;
		const lastSeq = last?.seq ?? -1;
		if (!before.placed) {
			if (last !== undefined) {
				// Opens where the reading stopped: on the first unread message, or on the newest one.
				element.scrollTop = divider.current ? Math.max(divider.current.offsetTop - 12, 0) : element.scrollHeight;
				pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < PINNED_WITHIN_PX;
				// Held from the start: the divider is placed before the cards above it have their height.
				if (!pinned.current) holdPosition();
			}
		} else if (lastSeq > before.last && !pinned.current && last?.created_by.id !== me) {
			const arrived = messages.filter(message => message.seq > before.last && message.created_by.id !== me).length;
			setUnseen(waiting => waiting + arrived);
		} else if (pinned.current || lastSeq > before.last) {
			// Following the conversation, or the user just posted: stay on the newest message.
			element.scrollTop = element.scrollHeight;
			pinned.current = true;
		} else if (first?.id !== before.first) {
			// Older messages were added above: keep the one being read where it is.
			if (!applyHold(element)) element.scrollTop += element.scrollHeight - before.height;
		}
		shown.current = { first: first?.id, last: lastSeq, height: element.scrollHeight, placed: before.placed || last !== undefined };
	}, [messages, first, last, me]);

	// A shared entry's card gets its height once the entry has arrived, long after the message did.
	useEffect(() => {
		const element = scroller.current;
		if (!element || !list.current) return;
		const observer = new ResizeObserver(() => {
			// Re-applied, not only compensated once the page lands: a card above the message being
			// read takes its height seconds later, and nothing else would bring the view back to it.
			if (pinned.current) {
				element.scrollTop = element.scrollHeight;
				chainMoved();
			} else applyHold(element);
			shown.current.height = element.scrollHeight;
		});
		observer.observe(list.current);
		return () => observer.disconnect();
	}, []);

	const toLatest = () => {
		const element = scroller.current;
		if (!element) return;
		element.scrollTop = element.scrollHeight;
		chainMoved();
		pinned.current = true;
		setUnseen(0);
	};

	return (
		<Box pos="relative" display="flex" style={{ flex: 1, minHeight: 0 }}>
			{/* Not a `ScrollArea`: the chain reads and sets `scrollTop` on this element itself, to open at
			    the read position and to hold the ones being read still while older ones load above them. */}
			<Box
				flex={1}
				px="md"
				pt="sm"
				pb={6}
				// Positioned, so that the read-position divider's `offsetTop` is measured against this scroller.
				pos="relative"
				// `overflowAnchor: none`: the browser's own scroll anchoring moves the view when content is
				// added above, which fights the arithmetic below and leaves it nowhere near the message
				// being read when the scroll sits within a few pixels of the top.
				style={{ minHeight: 0, overflow: "auto", overscrollBehavior: "contain", overflowAnchor: "none" }}
				ref={scroller}
				onScroll={event => {
					const element = event.currentTarget;
					// Whether the chain is looking at a layout that has stopped moving. While it is not —
					// a resize passing through narrower layouts, a card taking its height — neither the
					// position nor the distance to the end says anything about where the reader wants to
					// be, and a correction of the chain's own is still owed an answer from the layout
					// that settles.
					const settled = element.scrollHeight === shown.current.height;
					// The chain's own correction arriving back as an event, including one the layout cut
					// short before anyone saw it: the reader has not worked the scroller since, so the
					// position reported is not theirs, whatever it says. Reading a clamp as a scroll of
					// theirs is how it ends as "they are at the end", which pins the chain there and
					// drops the messages waiting below.
					if (corrected.current !== null && corrected.current >= reader.current) {
						if (settled) corrected.current = null;
						return;
					}
					if (settled) {
						pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < PINNED_WITHIN_PX;
						if (pinned.current) setUnseen(0);
					}
					if (!pinned.current) {
						// Height that landed since the hold was taken is answered here first. A scroll
						// during a card's arrival reaches this before the observer sees the taller list,
						// and taking the hold on what the growth has already pushed down would lose the
						// correction for good. The hold then follows the reading, so that whatever takes
						// its height above the view moves nothing: it is the user's own scroll that
						// decides where the view belongs.
						answerGrowth(element);
						holdPosition();
					}
					if (settled && element.scrollTop < OLDER_WITHIN_PX && shown.current.placed && hasNextPage && !isFetchingNextPage) void fetchNextPage();
				}}
				// What a person leaves behind and a layout does not: the scroll that follows is theirs.
				onWheel={readerMoved}
				onPointerDown={readerMoved}
				onTouchStart={readerMoved}
				onKeyDown={readerMoved}
			>
				{hasNextPage ? (
					<Button
						variant="subtle"
						size="compact-xs"
						display="block"
						mx="auto"
						mb="xs"
						disabled={isFetchingNextPage}
						onClick={() => {
							holdPosition();
							void fetchNextPage();
						}}
					>
						{isFetchingNextPage ? "Loading older messages." : "Load older messages"}
					</Button>
				) : (
					first !== undefined && (
						<Text size="xs" c="dimmed" ta="center" mb="xs">
							The conversation starts here.
						</Text>
					)
				)}
				<Box ta="center" my="lg">
					<QueryState query={history} empty={messages.length === 0 && "No messages here yet. Say something."} />
				</Box>
				{/* A plain list: `Stack` would own the ref, which the chain needs for its own measurements. */}
				<ol
					ref={list}
					style={{ display: "flex", flexDirection: "column", gap: "var(--mantine-spacing-sm)", margin: 0, padding: 0, listStyle: "none" }}
				>
					{items.map(item => {
						switch (item.kind) {
							case "day":
								return (
									<li key={item.key} data-item={item.key}>
										<Divider label={dayLabel(item.at)} labelPosition="center" />
									</li>
								);
							case "unread":
								return (
									<li key={item.key} data-item={item.key} ref={divider}>
										<Divider label="New messages" labelPosition="center" color="indigo" c="indigo" />
									</li>
								);
							case "run":
								return (
									<Group
										key={item.key}
										data-item={item.key}
										component="li"
										gap="xs"
										align="flex-start"
										wrap="nowrap"
										maw="min(78%, 640px)"
										className={item.mine ? "channels-run-mine" : undefined}
										style={{ alignSelf: item.mine ? "flex-end" : undefined }}
									>
										<Run by={item.by} mine={item.mine} at={item.at} messages={item.messages} me={me} />
									</Group>
								);
						}
					})}
				</ol>
			</Box>
			{unseen > 0 && (
				<Button
					size="compact-sm"
					radius="xl"
					pos="absolute"
					bottom={10}
					left="50%"
					style={{ transform: "translateX(-50%)", boxShadow: "var(--mantine-shadow-md)" }}
					onClick={toLatest}
				>
					{count(unseen, "new message")}
				</Button>
			)}
		</Box>
	);
}

/** Removes a message: the page acts as the person using it, and only a person may. */
function Remove({ id }: { id: string }) {
	const { connection } = useKnowd();
	const remove = useMutation({ mutationFn: () => connection.request({ op: "message.remove", id }) });
	return (
		<UnstyledButton
			className="channels-remove"
			// Laid out by `channels.css`: it hangs over the corner of the bubble it belongs to rather
			// than taking a row of its own, which a one-line message was three lines tall for.
			style={{ color: "inherit" }}
			title="Remove this message on this instance: its text goes and who removed it is shown in its place. The other party is told and keeps its own copy until someone there removes it."
			disabled={remove.isPending}
			onClick={() => {
				if (
					window.confirm(
						"Remove this message here? Its text goes on this instance and cannot be brought back. The other party keeps its copy until someone there removes it.",
					)
				) {
					remove.mutate();
				}
			}}
		>
			<Text size="xs" c="inherit">
				Remove
			</Text>
		</UnstyledButton>
	);
}

/** One sender's consecutive messages under one name. */
function Run({ by, mine, at, messages, me }: { by: Principal; mine: boolean; at: string; messages: readonly Message[]; me: string | null }) {
	return (
		<>
			{!mine && <Avatar principal={by} small />}
			<Stack gap={3} align={mine ? "flex-end" : "flex-start"} style={{ minWidth: 0 }}>
				<Group gap={6} align="baseline" wrap="wrap">
					{mine ? (
						<Text size="xs" c="dimmed">
							You
						</Text>
					) : (
						<>
							<Text size="xs" fw={600}>
								{principalLabel(by)}
							</Text>
							<RoleText principal={by} me={me} />
						</>
					)}
					<Tooltip label={fullTime(at)} withArrow openDelay={400}>
						<Text component="time" dateTime={at} size="xs" c="dimmed">
							{clock(at)}
						</Text>
					</Tooltip>
				</Group>
				{/* The bubble of a message of one's own is drawn on the palette's own accent pair, not
				    Mantine's: `markdown.css` and `channels.css` colour the Markdown inside it against that pair. */}
				{messages.map(message => (
					<Paper
						key={message.id}
						data-message={message.id}
						className="channels-bubble"
						withBorder
						radius="lg"
						px={11}
						py={6}
						maw="100%"
						title={fullTime(message.created_at)}
						bg={mine ? "var(--accent)" : "var(--mantine-color-body)"}
						c={mine ? "var(--on-accent)" : undefined}
						style={{
							// The control that removes it hangs over its corner.
							position: "relative",
							display: "flex",
							flexDirection: "column",
							alignItems: "flex-start",
							gap: 3,
							borderColor: mine ? "var(--accent)" : undefined,
							// The corner nearest its sender is squared off.
							borderTopLeftRadius: mine ? undefined : 5,
							borderTopRightRadius: mine ? 5 : undefined,
						}}
					>
						{message.removed != null ? (
							<Text size="sm" fs="italic" opacity={0.7}>
								Removed by {principalLabel(message.removed.by)}
							</Text>
						) : (
							message.body !== "" && <Prose text={message.body} className="channels-bubble-text" />
						)}
						{/* The other instance removed its copy; this one keeps the text and says so. */}
						{message.removed_elsewhere != null && (
							<Text size="sm" fs="italic" opacity={0.7}>
								Removed on their instance by {principalLabel(message.removed_elsewhere.by)}
							</Text>
						)}
						{message.removed == null && <Remove id={message.id} />}
						{message.entry !== null && <EntryCard id={message.entry} />}
						{message.task !== null && (
							<Anchor href={taskHref(message.task)} size="xs" fw={600} c={mine ? "inherit" : undefined} underline="always">
								Open the task
							</Anchor>
						)}
						{message.request !== null && (
							<Anchor href={accessHref(message.request)} size="xs" fw={600} c={mine ? "inherit" : undefined} underline="always">
								Open the access request
							</Anchor>
						)}
					</Paper>
				))}
			</Stack>
		</>
	);
}

/**
 * Posts as the person using the page. `channel.post` answers with only the new message's id; the
 * message itself comes back as activity, like anyone's, and that alone is what adds it to the
 * chain, so it is there once.
 */
function Compose({ channel, homes }: { channel: string; homes: ReadonlyMap<string, string> }) {
	const { connection } = useKnowd();
	const name = useConnectionState().principal?.name;
	const [text, setText] = useState("");
	const [attached, setAttached] = useState<Attached | null>(null);
	const [picking, setPicking] = useState(false);
	const post = useMutation({
		mutationFn: ({ body, entry }: { body: string; entry: string | undefined }) =>
			connection.request({ op: "channel.post", channel, body, entry }),
		// Whatever was typed or attached while the message was on its way stays.
		onSuccess: (_posted, { body, entry }) => {
			setText(current => (current.trim() === body ? "" : current));
			setAttached(current => (current?.id === entry ? null : current));
		},
	});
	const body = text.trim();
	const ready = body !== "" || attached !== null;
	const send = () => {
		if (ready && !post.isPending) post.mutate({ body, entry: attached?.id });
	};
	return (
		<Stack
			component="form"
			gap="xs"
			px="md"
			pt="xs"
			pb="sm"
			style={{ flex: "none", borderTop: "1px solid var(--mantine-color-default-border)" }}
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				send();
			}}
		>
			{attached !== null ? (
				<Badge
					size="lg"
					variant="light"
					tt="none"
					w="fit-content"
					rightSection={<CloseButton size={14} aria-label="Remove the attached entry" onClick={() => setAttached(null)} />}
				>
					Entry: {attached.label}
				</Badge>
			) : picking ? (
				<EntryPicker
					onPick={entry => {
						setAttached(entry);
						setPicking(false);
					}}
					onCancel={() => setPicking(false)}
				/>
			) : (
				<Button variant="subtle" size="compact-xs" w="fit-content" leftSection={<IconPaperclip size={14} />} onClick={() => setPicking(true)}>
					Attach entry
				</Button>
			)}
			<Group gap="xs" align="flex-end" wrap="nowrap">
				<Textarea
					flex={1}
					autosize
					minRows={2}
					maxRows={12}
					value={text}
					onChange={event => setText(event.currentTarget.value)}
					onKeyDown={event => {
						// Enter sends and Shift+Enter starts a new line; the Enter that confirms an input-method composition does neither.
						if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
						event.preventDefault();
						send();
					}}
					maxLength={BODY_MAX}
					placeholder={`Message${name === undefined ? "" : ` as ${name}`}. Enter sends, Shift+Enter starts a new line.`}
					aria-label="Message"
				/>
				<Button type="submit" disabled={!ready || post.isPending}>
					{post.isPending ? "Sending" : "Send"}
				</Button>
			</Group>
			<Fault error={post.error} />
			{/* What was posted is kept and read later: the warning says nobody is reading it now, not that it failed. */}
			{post.data?.warning !== undefined && (
				<Text size="xs" c="dimmed" role="status">
					{post.data.warning}
				</Text>
			)}
			{post.data?.undelivered !== undefined && (
				<Text size="xs" c="dimmed" role="status">
					Posted here, but {post.data.undelivered.map(id => homes.get(id) ?? "the other instance").join(", ")} could not be reached. It is
					delivered, in order, once that instance is back.
				</Text>
			)}
		</Stack>
	);
}

