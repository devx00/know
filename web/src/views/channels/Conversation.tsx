/** The right pane with a conversation open: who it is with, its messages, and the box to post in it. */
import { type ChannelSummary, type Delivery, deliveryOf, delivers, type Message, parties, type Principal, stoppedAsParty } from "@know/protocol";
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
/**
 * How many frames in a row the chain tries to put the message being read back where it belongs
 * before it gives up on reaching it. Each try is a layout, so the chase is bounded; giving up keeps
 * the reading position and the debt, and any further layout or input starts the tries again.
 */
const RECONCILE_TRIES = 8;
/**
 * How far around the view the snapshot of the last valid render reaches, as a multiple of the view.
 * Enough that a page of older messages landing, or a reader scrolling a screen while the layout is
 * between widths, still finds the message they were reading in it.
 */
const SNAPSHOT_SCREENS = 1;
/**
 * How far the range the scroller exposes may stand from the range the chain holds before that is a
 * failure of the extent rather than rounding. The extent's height is stated in whole pixels and the
 * scroller's own padding is outside the percentage it is worked out from, so a few pixels either
 * way mean nothing; anything more means the extent is not what the chain said it was.
 */
const RANGE_SLACK_PX = 16;

/** What the chain measured and corrected, and then accepted as the layout the reader is seeing. */
interface Accepted {
	width: number;
	clientHeight: number;
	flowHeight: number;
}

/** A message as the last accepted layout rendered it: where it stood in the flow and how tall it was. */
interface Rendered {
	id: string;
	offsetTop: number;
	height: number;
}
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
				{delivery === "stopped" ? STOPPED[stoppedAsParty(summary) ? "party" : "reading"] : SAYS[delivery]}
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
	// `stopped` is split by whether the reader takes part: see STOPPED below.
	stopped: "",
	reading: "A conversation of your agents. You read it and are no party to it; nothing in it is delivered to you. Writing here makes you observe it.",
};

/**
 * What "stopped" means, by whether the reader is a party to the conversation: one who takes part
 * is still addressed by what is said there and needs telling so, and one who only reads along is
 * not, and would be told something untrue by the other sentence.
 */
const STOPPED: Record<"party" | "reading", string> = {
	party:
		"You stopped this conversation: you read every word of it and nothing in it is delivered to you or counts as unread, though you are still a party to it. Observe takes it up again.",
	reading:
		"You stopped this conversation of your agents: you read every word of it and nothing in it is delivered to you or counts as unread. Observe takes it up again.",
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
	const shown = useRef<{ first: string | undefined; last: number; placed: boolean }>({ first: undefined, last: -1, placed: false });
	/** The list ol, whose items are measured against the scroller. */
	const list = useRef<HTMLOListElement>(null);
	/**
	 * The reading position, as two things that keep their meaning across any layout: **which**
	 * message is being read, by its id, and **how far into that message** the top of the view sits.
	 * Neither is a document offset, so neither goes stale when the chain re-wraps: the message is
	 * found again by id in the settled layout and the view put back that far into it. Measuring the
	 * message rather than the height the chain grew by is what keeps it in place to begin with — the
	 * growth is known only after a layout the page may already have taken (a shared entry's card, an
	 * image), and a correction by that height is then wrong by it.
	 */
	const anchor = useRef<{ key: string; within: number } | null>(null);
	/**
	 * The messages around the view as the last accepted layout rendered them. A new reading position
	 * is chosen from this and never from a layout that has reflowed and not been accepted: the
	 * message at the top of a chain 41px wide is not the one anybody is reading.
	 */
	const snapshot = useRef<Rendered[]>([]);
	/** The geometry the chain has measured, corrected and accepted as the one the reader is seeing. */
	const accepted = useRef<Accepted | null>(null);
	/** Where the chain itself last put the view, read back from the scroller rather than assumed. */
	const believed = useRef<number | null>(null);
	/**
	 * The debt, kept apart from the accepted geometry: a correction the reading position is owed
	 * that the layout would not take. The geometry can be accepted — it is what the reader is
	 * looking at — while the position it asks for is out of reach. The tries are bounded; giving up
	 * keeps the reading position, and a further layout or any input starts them again. Later real
	 * input supersedes the debt, because then the reader has said where they are themselves.
	 */
	const owed = useRef(false);
	const tries = useRef(0);
	const suspended = useRef(false);
	/**
	 * The range the chain is holding: the furthest `scrollTop` the view has reached or been sent to.
	 * It is published as `--chain-lease` on the extent wrapper, whose height is that range **plus
	 * the view's own height, in CSS** — so the range follows `clientHeight` during the layout that
	 * changes it, rather than being installed from a callback after that layout has already clamped.
	 * Range is not height: this number is a scroll range, and the wrapper's height is what provides
	 * it. It is raised before a correction is applied, and given back only once the position is
	 * legal without it.
	 */
	const reach = useRef(0);
	/**
	 * Times the view moved while the scroller's range was below the lease. The lease is what makes a
	 * clamp impossible, so this is not a state to recover from by reclassifying the movement: it is
	 * the premise failing, counted where the falsification run can read it (`data-chain-breaches`).
	 */
	const breaches = useRef(0);
	/**
	 * The geometry the last reconcile saw. Two readings that agree are what "settled" means here: a
	 * layout still moving says nothing, and movement taken from one of those passes was being
	 * credited to the reader and moving the reading position with it.
	 */
	const measured = useRef<Accepted | null>(null);
	/**
	 * How many movements the chain has put down to the reader. Published as `data-chain-reader`
	 * beside the corrections it made (`data-chain-holds`), so that every scroll event a run observes
	 * can be named from outside: the chain moved it, the reader moved it, or the layout did.
	 */
	const attributed = useRef(0);
	/** How many times the chain has moved the view itself; published as `data-chain-holds`. */
	const holds = useRef(0);
	/** A reconcile asked for before the next frame. */
	const pending = useRef(0);
	/** Whether what moved the view last was focus landing in the chain rather than reading. */
	const focused = useRef(false);
	/**
	 * Whether the reader has asked for the end of the conversation with a trusted `End`, and the ask
	 * is not yet answered. It outlives the move the chain makes to complete it, which is the only
	 * way to tell that move apart from the chain tidying its own range at rest.
	 */
	const endIntent = useRef(false);
	/** The extent wrapper, which owns the scroll range the flow inside it does not always provide. */
	const extent = useRef<HTMLDivElement>(null);

	// A different conversation is a different reading position: nothing of the last one, and no work
	// scheduled for it, may land in this one.
	const keyed = useRef(name);
	if (keyed.current !== name) {
		keyed.current = name;
		anchor.current = null;
		snapshot.current = [];
		accepted.current = null;
		believed.current = null;
		owed.current = false;
		tries.current = 0;
		suspended.current = false;
		reach.current = 0;
		focused.current = false;
		endIntent.current = false;
		measured.current = null;
		pinned.current = true;
		shown.current = { first: undefined, last: -1, placed: false };
		if (pending.current !== 0) {
			cancelAnimationFrame(pending.current);
			pending.current = 0;
		}
		// Back to the state of a chain that has not been measured: no range stated, and nothing
		// clipped, so the next conversation scrolls over all of itself before its first hold.
		extent.current?.style.removeProperty("--chain-lease");
		extent.current?.style.removeProperty("--chain-clip");
	}

	/** Where the conversation ends, which is never where the lease ends. */
	const flowBottom = () => {
		const flow = list.current;
		return flow === null ? 0 : flow.offsetTop + flow.offsetHeight;
	};
	/** What the layout is, to be compared with what was accepted. */
	const geometryOf = (element: HTMLElement): Accepted => ({
		width: element.clientWidth,
		clientHeight: element.clientHeight,
		flowHeight: list.current?.offsetHeight ?? 0,
	});
	/** The range the scroller is exposing. Range is not height: this is what the chain has to own. */
	const exposedRange = (element: HTMLElement) => element.scrollHeight - element.clientHeight;
	/**
	 * The range the conversation itself needs, measured from the flow and not from the scroller: the
	 * extent is a height the chain sets, so anything the flow needs beyond it would be clipped away
	 * rather than scrolled to. Every hold is at least this.
	 */
	const contentRange = (element: HTMLElement) => Math.max(flowBottom() - element.clientHeight, 0);
	/**
	 * Publishes what the extent is: a height the chain states — the range it holds plus the view's
	 * own height, worked out in CSS so that it follows `clientHeight` during the layout that changes
	 * it — and the clipping that makes that height the whole of the scrollable area. A minimum would
	 * only be a floor: intrinsic content could still push the extent, and the scroller, past what is
	 * held, which is the band this exists to close. Until the first hold the extent does not clip,
	 * so a chain that has not been measured yet still scrolls over all of itself.
	 */
	const publishRange = () => {
		const node = extent.current;
		if (node === null) return;
		node.style.setProperty("--chain-lease", `${Math.ceil(reach.current)}px`);
		node.style.setProperty("--chain-clip", "clip");
	};
	/**
	 * Holds a range. What is held is the range the scroller has **exposed**, not the furthest the
	 * view has been: the compositor can carry a reader into range the chain never wrote to, and
	 * range the chain does not hold is range the layout can take away under them. It only ever grows
	 * here; the one way it comes down is a commit, below.
	 */
	const holdRange = (range: number) => {
		if (range <= reach.current) return;
		reach.current = range;
		publishRange();
	};
	/**
	 * Gives range back the only way it may be given back: the view is put inside the range that will
	 * remain, and only then is the range lowered, so that the lowering clamps nothing. Both steps
	 * are the chain's own and the position is read back after them — there is no moment at which the
	 * layout decides where the reader is. It never goes below what the conversation needs, which
	 * would clip the conversation instead of shortening the extent.
	 */
	const commitRange = (element: HTMLElement, range: number) => {
		const limit = Math.max(range, contentRange(element), 0);
		if (limit >= reach.current) {
			holdRange(limit);
			return;
		}
		if (element.scrollTop > limit) element.scrollTop = limit;
		reach.current = limit;
		publishRange();
		believed.current = element.scrollTop;
	};
	/**
	 * The one place the chain moves the view: the first placing, pagination, a card's height, the
	 * reader's own post, the newest message and the jump to it all come through here. The range a
	 * position needs is held before the position is asked for, and the result is read back, because
	 * a write the layout would not take is exactly what the debt is for.
	 */
	const place = (element: HTMLElement, top: number) => {
		holdRange(Math.max(top, contentRange(element)));
		element.scrollTop = top;
		const landed = element.scrollTop;
		believed.current = landed;
		holds.current += 1;
		element.dataset.chainHolds = String(holds.current);
		return landed;
	};
	/** Keeps the messages around the view as this layout rendered them. */
	const takeSnapshot = (element: HTMLElement) => {
		const flow = list.current;
		if (flow === null) return;
		const from = element.scrollTop - SNAPSHOT_SCREENS * element.clientHeight;
		const to = element.scrollTop + (SNAPSHOT_SCREENS + 1) * element.clientHeight;
		const rows: Rendered[] = [];
		for (const bubble of flow.querySelectorAll<HTMLElement>("[data-message]")) {
			const id = bubble.dataset.message;
			if (id === undefined) continue;
			if (bubble.offsetTop + bubble.offsetHeight < from) continue;
			if (bubble.offsetTop > to) break;
			rows.push({ id, offsetTop: bubble.offsetTop, height: bubble.offsetHeight });
		}
		snapshot.current = rows;
	};
	/**
	 * Takes the hold from the snapshot: which message is being read, and where it sits. The one
	 * being read is the first that begins in the view; the message the top edge cuts through is it
	 * only while enough of it is there to be read, since a message whose card has just taken its
	 * height is often no more than a sliver at the edge. The anchor is a **message id**: an item's
	 * key is not one, since the day divider at the top is keyed by the first loaded message of that
	 * day and a run by its first message, both of which change the moment older messages arrive.
	 */
	const holdPosition = (element: HTMLElement) => {
		const rows = snapshot.current;
		const top = element.scrollTop;
		// Found by halving: the rows are in document order, so their tops rise along the snapshot.
		let low = 0;
		let high = rows.length - 1;
		let below = -1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			const row = rows[middle];
			if (!row) break;
			if (row.offsetTop >= top) {
				below = middle;
				high = middle - 1;
			} else low = middle + 1;
		}
		const begins = below === -1 ? undefined : rows[below];
		const index = below === -1 ? rows.length - 1 : below - 1;
		const cut = index < 0 ? undefined : rows[index];
		const reading = cut !== undefined && cut.offsetTop + cut.height - top >= READING_WITHIN_PX ? cut : (begins ?? cut);
		// Nothing begins in the view: one message is taller than it, and that one is being read.
		const found = reading !== undefined && reading.offsetTop < top + element.clientHeight ? reading : (cut ?? begins);
		const id = found?.id;
		// The snapshot says **which** message is being read. How far into it the top of the view sits
		// is measured from the message itself, in the layout in front of the reader: an offset worked
		// out from the snapshot's document positions is an offset in a layout that has gone, and the
		// difference is everything the messages above re-wrapped by. Measured here (content width
		// 371 → 389, no input), the messages above the held one lost 267px between them and the held
		// message's own `offsetTop` fell by 269, while the view stayed where it was: the reader ended
		// 245px further into the message they were reading.
		const item = id === undefined ? null : (list.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(id)}"]`) ?? null);
		anchor.current = id === undefined || item === null ? null : { key: id, within: top - item.offsetTop };
	};
	/** Where the message being read stands now, while it is still in the list. */
	const heldItem = () => {
		const held = anchor.current;
		const item = held === null ? null : (list.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(held.key)}"]`) ?? null);
		return held === null || item === null ? null : { held, item };
	};
	const scheduleReconcile = () => {
		// Suspended means the tries are spent until a layout or the reader says otherwise; both clear
		// it before they ask for this, so nothing here can start the chase again on its own.
		if (suspended.current || pending.current !== 0) return;
		pending.current = requestAnimationFrame(() => reconcile());
	};
	/**
	 * What the chain owes the reading position and what it is holding it by, where a run can read
	 * them: the message being read, how far into it the view sits, and the height of everything
	 * above it. The last of those is what a re-wrap changes, and showing it beside the other two is
	 * what lets a run say whether a slip came from the messages above or from the hold itself.
	 */
	const showDebt = (element: HTMLElement) => {
		element.dataset.chainOwed = owed.current ? "1" : "0";
		const held = anchor.current;
		if (held === null) {
			delete element.dataset.chainHeld;
			delete element.dataset.chainWithin;
			delete element.dataset.chainAbove;
			return;
		}
		element.dataset.chainHeld = held.key;
		element.dataset.chainWithin = String(Math.round(held.within));
		let above = 0;
		for (const bubble of list.current?.querySelectorAll<HTMLElement>("[data-message]") ?? []) {
			if (bubble.dataset.message === held.key) break;
			above += bubble.offsetHeight;
		}
		element.dataset.chainAbove = String(Math.round(above));
	};
	/**
	 * Measure, find the message being read, hold the range it needs, put it back and read the result
	 * — and only then give the range up, once the position is legal without it. The order is the
	 * repair: a range held after a layout has been measured is held too late, and a correction
	 * assumed to have landed is how a clamp passes for a reading position.
	 */
	const reconcile = () => {
		pending.current = 0;
		const element = scroller.current;
		if (!element || !list.current) return;
		// What the conversation needs, and whatever is exposed beyond it, is held first — before
		// anything in this pass can take it away, and without consulting what it protects against.
		holdRange(Math.max(contentRange(element), exposedRange(element)));
		const geometry = geometryOf(element);
		const seen = measured.current;
		measured.current = geometry;
		// Settled is two observations in a row that agree: the layout saying it has stopped moving,
		// not a timer guessing when it has. Nothing is read off a layout that is still moving — not
		// which message is being read, not how tall the view is, not whether the end has been
		// reached. A resize passes through heights the viewport never had (594, 283, 535 for one
		// viewport of 900), and a reading taken in one of those is a reading of nothing.
		const settled =
			seen !== null && seen.width === geometry.width && seen.clientHeight === geometry.clientHeight && seen.flowHeight === geometry.flowHeight;
		const accept = () => {
			accepted.current = geometryOf(element);
			takeSnapshot(element);
		};
		const conversationEnd = Math.max(flowBottom() - element.clientHeight, 0);
		if (pinned.current) {
			// Following the end means the end of the conversation, never the end of a lease: the view
			// goes there first and the range comes down to it after, which is the only order in which
			// no tail is left and nothing is clamped.
			place(element, conversationEnd);
			commitRange(element, conversationEnd);
			if (settled) accept();
			else scheduleReconcile();
			owed.current = false;
			tries.current = 0;
			suspended.current = false;
			showDebt(element);
			return;
		}
		const hold = heldItem();
		if (hold === null) {
			if (settled) accept();
			else scheduleReconcile();
			showDebt(element);
			return;
		}
		const target = Math.max(hold.item.offsetTop + hold.held.within, 0);
		const landed = place(element, target);
		if (Math.abs(landed - target) <= 1) {
			owed.current = false;
			tries.current = 0;
			suspended.current = false;
			if (settled) {
				// At rest, the range the conversation does not need is given back; and when the view
				// stands out in the range that is going, it is moved to the end of the conversation
				// first and the range comes down after. A move of its own changes what is in front of
				// the reader, so the hold is taken again from there — otherwise the next pass would
				// carry them back out into the empty range.
				const moveBack = landed > conversationEnd;
				if (moveBack) place(element, conversationEnd);
				commitRange(element, conversationEnd);
				accept();
				if (moveBack) holdPosition(element);
				// Whose arrival at the end this is comes from the input that asked for it, not from
				// where the view ended up. `End` is the reader asking for the end, and the ask
				// survives the chain's own move completing it: the view did reach the end, and they
				// said to go there, so what was waiting below has been seen. Without that ask the
				// same move is the chain tidying its own range, and it leaves the count alone.
				if (moveBack && endIntent.current && element.scrollTop >= conversationEnd - 1) {
					pinned.current = true;
					setUnseen(0);
				}
				if (moveBack) endIntent.current = false;
			} else scheduleReconcile();
			showDebt(element);
			return;
		}
		// The position the layout will not give is debt, kept apart from the geometry: one is what
		// the reader is looking at, the other is where they were reading.
		if (settled) accept();
		owed.current = true;
		tries.current += 1;
		if (tries.current >= RECONCILE_TRIES) {
			// The position cannot be reached. The reading position and the debt stay as they are, and
			// the range is committed down to the conversation — the view moved inside it first — so
			// the reader is left at the nearest legal place with nothing blank below it, and that
			// place does not become what they are taken to be reading.
			suspended.current = true;
			if (element.scrollTop > conversationEnd) place(element, conversationEnd);
			commitRange(element, conversationEnd);
		} else scheduleReconcile();
		showDebt(element);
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
				place(element, divider.current ? Math.max(divider.current.offsetTop - 12, 0) : Math.max(flowBottom() - element.clientHeight, 0));
				pinned.current = flowBottom() - element.scrollTop - element.clientHeight < PINNED_WITHIN_PX;
				accepted.current = geometryOf(element);
				takeSnapshot(element);
				// Held from the start: the divider is placed before the cards above it have their height.
				if (!pinned.current) holdPosition(element);
			}
		} else if (lastSeq > before.last && !pinned.current && last?.created_by.id !== me) {
			const arrived = messages.filter(message => message.seq > before.last && message.created_by.id !== me).length;
			setUnseen(waiting => waiting + arrived);
		} else if (pinned.current || lastSeq > before.last) {
			// Following the conversation, or the user just posted: stay on the newest message.
			pinned.current = true;
			reconcile();
		} else if (first?.id !== before.first) {
			// Older messages were added above: the message being read is held through the insertion.
			reconcile();
		}
		shown.current = { first: first?.id, last: lastSeq, placed: before.placed || last !== undefined };
	}, [messages, first, last, me]);

	// A shared entry's card gets its height once the entry has arrived, long after the message did.
	useEffect(() => {
		const element = scroller.current;
		if (!element || !list.current) return;
		// Run from the observer, which is after the layout and before the paint, rather than left to
		// the frame after. A layout of any kind also starts the tries again: what could not be
		// reached in the last one may well be reachable in this.
		const observer = new ResizeObserver(() => {
			suspended.current = false;
			tries.current = 0;
			reconcile();
		});
		observer.observe(list.current);
		return () => observer.disconnect();
	}, []);

	// Nothing scheduled outlives the chain it was scheduled for.
	useEffect(
		() => () => {
			if (pending.current !== 0) cancelAnimationFrame(pending.current);
			pending.current = 0;
		},
		[],
	);

	const toLatest = () => {
		const element = scroller.current;
		if (!element) return;
		// An explicit jump: the reader asked to follow the end, so the intent changes with it.
		pinned.current = true;
		focused.current = false;
		reconcile();
		holdPosition(element);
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
				// being read when the scroll sits within a few pixels of the top. `scrollBehavior: auto`
				// is said rather than assumed: smooth scrolling turns one correction into a stream of
				// positions, none of which the chain put there.
				style={{ minHeight: 0, overflow: "auto", overscrollBehavior: "contain", overflowAnchor: "none", scrollBehavior: "auto" }}
				ref={scroller}
				// Focusable, so that a reader on a keyboard can reach the conversation at all: without
				// this nothing inside it takes focus until a message happens to hold a link, and Page
				// keys, Home and End have nowhere to go. A click lands here too.
				tabIndex={0}
				aria-label="Conversation messages"
				onScroll={event => {
					const element = event.currentTarget;
					const landed = element.scrollTop;
					const moved = believed.current === null ? 0 : landed - believed.current;
					believed.current = landed;
					// What the conversation needs, and whatever is exposed beyond it, is held every
					// time, before anything else is decided: the reader can be carried by the
					// compositor into range the chain never wrote to, and range that is not held is
					// range the next layout can take away under them.
					holdRange(Math.max(contentRange(element), exposedRange(element)));
					// The extent is a height the chain states, so the range it exposes is what the
					// chain holds — no less, and no more. Either way round is the premise failing, not
					// something to explain the movement away with: it is counted for the run that has
					// to falsify it, and the movement is treated as it would have been anyway.
					if (reach.current > 0 && Math.abs(exposedRange(element) - reach.current) > RANGE_SLACK_PX) {
						breaches.current += 1;
						element.dataset.chainBreaches = String(breaches.current);
					}
					// The chain's own writes are read back where they are made, so they arrive here
					// having moved nothing. Anything that did move is the reader, or focus landing
					// somewhere, which is a person acting too.
					if (moved === 0) return;
					// Input starts the tries again: what could not be reached before may be now, and
					// in any case the reader has just said where they are.
					suspended.current = false;
					tries.current = 0;
					const geometry = geometryOf(element);
					const was = accepted.current;
					if (was === null || was.width !== geometry.width || was.clientHeight !== geometry.clientHeight || was.flowHeight !== geometry.flowHeight) {
						// Whether the layout changed is decided before the reading position is touched.
						// A movement in a layout the chain has not accepted may be a person or may be
						// the layout, and there is no way here to tell: so it moves nothing, and the
						// correction that follows puts the reading position back where it was. The
						// layouts a resize passes through are not layouts anybody reads in.
						focused.current = false;
						scheduleReconcile();
						return;
					}
					// This layout is one the chain measured twice, corrected and accepted, so what
					// moved in it is the reader: the message they are reading has not changed, it has
					// moved. Counted, so that a run can name every event it sees from outside.
					attributed.current += 1;
					element.dataset.chainReader = String(attributed.current);
					const held = anchor.current;
					if (held !== null) anchor.current = { key: held.key, within: held.within + moved };
					holdPosition(element);
					takeSnapshot(element);
					// `End` goes to the end of the scrollable area, which while range is held is past
					// the conversation. Nothing of it is down there: the view goes to the end of the
					// conversation and the range is committed down to it, in that order.
					if (landed > Math.max(flowBottom() - element.clientHeight, 0) + 1) {
						// The reader has said where they are, which settles any correction still owed.
						owed.current = false;
						place(element, Math.max(flowBottom() - element.clientHeight, 0));
						commitRange(element, Math.max(flowBottom() - element.clientHeight, 0));
						takeSnapshot(element);
						holdPosition(element);
					}
					// Following the end is the reader's intent. Focus landing on a control is a person
					// acting, but it is not them saying they want the newest messages.
					if (!focused.current) {
						pinned.current = flowBottom() - element.scrollTop - element.clientHeight < PINNED_WITHIN_PX;
						if (pinned.current) {
							setUnseen(0);
							// An ask for the end that has been met is spent: the reader is there and has
							// seen what was waiting. Left standing, it would let a later move of the
							// chain's own — a passive commit after a resize — clear a pill for messages
							// that arrived after it.
							endIntent.current = false;
						}
					}
					focused.current = false;
					if (element.scrollTop < OLDER_WITHIN_PX && shown.current.placed && hasNextPage && !isFetchingNextPage) void fetchNextPage();
				}}
				// `End` is the reader asking for the end of the conversation. It is recorded as an ask
				// rather than read off where the view lands, because the browser sends them to the end
				// of the scrollable area — which, while the chain is holding range, is past the last
				// message — and the move that brings them back is the chain's own. The ask survives
				// that move, and only an ask plus an actual arrival at the end counts as the reader
				// having seen what was waiting below.
				//
				// It ends in exactly two ways, and **no scroll ends it**: the chain's completing move
				// consumes it, or the reader does something else. The scroll `End` itself produces lands
				// past the conversation and arrives here as a reader movement; ending the ask there
				// would undo it before the move it exists to survive, which is the bug it fixes. So the
				// ask is held by construction rather than by which of the two happens to run first.
				onKeyDown={event => {
					if (!event.nativeEvent.isTrusted) return;
					endIntent.current = event.key === "End";
				}}
				onWheel={event => {
					if (event.nativeEvent.isTrusted) endIntent.current = false;
				}}
				onPointerDown={event => {
					if (event.nativeEvent.isTrusted) endIntent.current = false;
				}}
				onTouchStart={event => {
					if (event.nativeEvent.isTrusted) endIntent.current = false;
				}}
				// Focus inside the chain scrolls the control into view with no input of its own. It is
				// a person acting, so the position it leaves is theirs to keep; it is not an intent to
				// follow the end, which is what this marks.
				onFocus={() => {
					focused.current = true;
				}}
			>
				{/* The extent: everything the chain shows is inside it, and it owns the whole scroll
				    range. Its height is **stated** — the range the chain holds plus the height of the
				    view, worked out in CSS so that it follows `clientHeight` during the layout that
				    changes it — and what is inside is clipped to it. A minimum would only be a floor:
				    content could grow the extent, and the scroller, past what is held, and the range
				    beyond the hold is exactly what may be taken away under a reader. What keeps the
				    control that removes a message whole is that nothing inside reaches past this box,
				    which is checked rather than declared. The clipping starts off, so a chain whose
				    range the controller has not stated yet scrolls over all of itself. Not positioned:
				    the messages and the unread divider are measured against the scroller. */}
				<div ref={extent} style={{ height: "calc(var(--chain-lease, 0px) + 100%)", overflow: "var(--chain-clip, visible)" }}>
					{hasNextPage ? (
						<Button
							variant="subtle"
							size="compact-xs"
							display="block"
							mx="auto"
							mb="xs"
							disabled={isFetchingNextPage}
							onClick={() => {
								const element = scroller.current;
								if (element) holdPosition(element);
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
				</div>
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

