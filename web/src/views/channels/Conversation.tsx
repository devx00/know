/** The right pane with a conversation open: who it is with, its messages, and the box to post in it. */
import { type ChannelSummary, type Message, parties, type Principal } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Prose } from "../../boundary.tsx";
import { conversation, useChannelChanged, useHistory, useMarkRead } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useConnectionState, useKnowd, useLiveActivity } from "../../knowd.tsx";
import { accessHref, placeHref, taskHref } from "../../route.ts";
import { ScopeChips, ScopeEditor } from "../../scope.tsx";
import { Problem, QueryNote } from "../../ui.tsx";
import {
	Avatar,
	ConversationAvatar,
	conversationHomes,
	conversationTitle,
	principalLabel,
	Role,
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
				<p className="empty channels-empty">This channel is outside your scope: its messages cannot be read.</p>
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
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const homes = summary ? [...conversationHomes(summary).values()] : [];
	return (
		<header className="channels-head">
			<div className="channels-head-top">
				{summary && <ConversationAvatar summary={summary} me={me} />}
				<h2 className="channels-head-title">{summary ? conversationTitle(summary, me) : unknownTitle(name)}</h2>
				<a className="channels-head-search" href={channelsHref({ ...place, creating: null, search: true, here: true })}>
					Search
				</a>
			</div>
			{summary?.kind === "direct" && (
				<p className="channels-head-line" title="Fixed when it was opened: the principals it was opened with and the person each agent among them works for. A person with a person key is one participant however many instances of theirs take part.">
					<span className="channels-head-label">{count(parties(summary.participants).length, "participant")}</span>
					{parties(summary.participants).map(party => (
						<Who key={party.principal.id} party={party} me={me} />
					))}
				</p>
			)}
			{homes.length > 0 && (
				<p className="channels-head-line channels-head-remote">
					<span className="pill remote">across instances</span>
					<span>
						Part of this conversation is on the linked instance {homes.join(", ")}: what is posted here is delivered there, and
						what its participants post arrives here. <a href={placeHref("config", ["instances"])}>Linked instances</a>
					</span>
				</p>
			)}
			{summary?.kind === "topic" && (
				<>
					<p className="channels-head-description">{summary.description}</p>
					<div className="channels-head-line">
						<span>{count(summary.members, "member")}</span>
						<span>{count(summary.messages, "message")}</span>
						<span>created by {principalLabel(summary.created_by)}</span>
						<span className="channels-head-scope" title="Who may join, read and search it">
							<span className="channels-head-label">scope</span> <ScopeChips scope={summary.scope} />
						</span>
						<ScopeEditor
							scope={summary.scope}
							save={async scope => changed(await connection.request({ op: "channel.scope", channel: name, scope }))}
						/>
					</div>
				</>
			)}
		</header>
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
			}
		} else if (lastSeq > before.last && !pinned.current && last?.created_by.id !== me) {
			const arrived = messages.filter(message => message.seq > before.last && message.created_by.id !== me).length;
			setUnseen(waiting => waiting + arrived);
		} else if (pinned.current || lastSeq > before.last) {
			// Following the conversation, or the user just posted: stay on the newest message.
			element.scrollTop = element.scrollHeight;
			pinned.current = true;
		} else if (first?.id !== before.first) {
			// Older messages were added above: keep the ones being read where they are.
			element.scrollTop += element.scrollHeight - before.height;
		}
		shown.current = { first: first?.id, last: lastSeq, height: element.scrollHeight, placed: before.placed || last !== undefined };
	}, [messages, first, last, me]);

	// A shared entry's card gets its height once the entry has arrived, long after the message did.
	const list = useRef<HTMLOListElement>(null);
	useEffect(() => {
		const element = scroller.current;
		if (!element || !list.current) return;
		const observer = new ResizeObserver(() => {
			if (pinned.current) element.scrollTop = element.scrollHeight;
			shown.current.height = element.scrollHeight;
		});
		observer.observe(list.current);
		return () => observer.disconnect();
	}, []);

	const toLatest = () => {
		const element = scroller.current;
		if (!element) return;
		element.scrollTop = element.scrollHeight;
		pinned.current = true;
		setUnseen(0);
	};

	return (
		<div className="channels-chain">
			<div
				className="channels-chain-scroll"
				ref={scroller}
				onScroll={event => {
					const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
					pinned.current = scrollHeight - scrollTop - clientHeight < PINNED_WITHIN_PX;
					if (pinned.current) setUnseen(0);
					if (scrollTop < OLDER_WITHIN_PX && shown.current.placed && hasNextPage && !isFetchingNextPage) void fetchNextPage();
				}}
			>
				{hasNextPage ? (
					<button type="button" className="quiet channels-older" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
						{isFetchingNextPage ? "Loading older messages." : "Load older messages"}
					</button>
				) : (
					first !== undefined && <p className="channels-start">The conversation starts here.</p>
				)}
				<QueryNote query={history} empty={messages.length === 0 && "No messages here yet. Say something."} />
				<ol className="channels-messages" ref={list}>
					{items.map(item => {
						switch (item.kind) {
							case "day":
								return (
									<li key={item.key} className="channels-day">
										<span>{dayLabel(item.at)}</span>
									</li>
								);
							case "unread":
								return (
									<li key={item.key} className="channels-new" ref={divider}>
										<span>New messages</span>
									</li>
								);
							case "run":
								return (
									<li key={item.key} className={item.mine ? "channels-run channels-run-mine" : "channels-run"}>
										<Run by={item.by} mine={item.mine} at={item.at} messages={item.messages} me={me} />
									</li>
								);
						}
					})}
				</ol>
			</div>
			{unseen > 0 && (
				<button type="button" className="primary channels-jump" onClick={toLatest}>
					{count(unseen, "new message")}
				</button>
			)}
		</div>
	);
}

/** Removes a message: the page acts as the person using it, and only a person may. */
function Remove({ id }: { id: string }) {
	const { connection } = useKnowd();
	const remove = useMutation({ mutationFn: () => connection.request({ op: "message.remove", id }) });
	return (
		<button
			type="button"
			className="channels-remove"
			title="Remove this message on this instance: its text goes and who removed it is shown in its place. The other party is told and keeps its own copy until someone there removes it."
			disabled={remove.isPending}
			onClick={() => {
				if (window.confirm("Remove this message here? Its text goes on this instance and cannot be brought back. The other party keeps its copy until someone there removes it.")) remove.mutate();
			}}
		>
			Remove
		</button>
	);
}

/** One sender's consecutive messages under one name. */
function Run({ by, mine, at, messages, me }: { by: Principal; mine: boolean; at: string; messages: readonly Message[]; me: string | null }) {
	return (
		<>
			{!mine && <Avatar principal={by} small />}
			<div className="channels-run-body">
				<div className="channels-run-by">
					{mine ? (
						<span className="channels-run-name">You</span>
					) : (
						<>
							<span className="channels-run-name">{principalLabel(by)}</span>
							<span className={`channels-role channels-role-${by.kind}`}>
								<Role principal={by} me={me} />
							</span>
						</>
					)}
					<time className="time" dateTime={at} title={fullTime(at)}>
						{clock(at)}
					</time>
				</div>
				{messages.map(message => (
					<div key={message.id} className="channels-bubble" title={fullTime(message.created_at)}>
						{message.removed != null ? (
							<p className="channels-bubble-text channels-removed">Removed by {principalLabel(message.removed.by)}</p>
						) : (
							message.body !== "" && <Prose text={message.body} className="channels-bubble-text" />
						)}
						{/* The other instance removed its copy; this one keeps the text and says so. */}
						{message.removed_elsewhere != null && (
							<p className="channels-removed">Removed on their instance by {principalLabel(message.removed_elsewhere.by)}</p>
						)}
						{message.removed == null && <Remove id={message.id} />}
						{message.entry !== null && <EntryCard id={message.entry} />}
						{message.task !== null && (
							<a className="channels-subject" href={taskHref(message.task)}>
								Open the task
							</a>
						)}
						{message.request !== null && (
							<a className="channels-subject" href={accessHref(message.request)}>
								Open the access request
							</a>
						)}
					</div>
				))}
			</div>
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
		<form
			className="channels-compose"
			onSubmit={event => {
				event.preventDefault();
				send();
			}}
		>
			<div className="channels-compose-attach">
				{attached !== null ? (
					<button type="button" className="share-chip" title="Remove the attached entry" onClick={() => setAttached(null)}>
						Entry: {attached.label} <span aria-hidden="true">×</span>
					</button>
				) : picking ? (
					<EntryPicker
						onPick={entry => {
							setAttached(entry);
							setPicking(false);
						}}
						onCancel={() => setPicking(false)}
					/>
				) : (
					<button type="button" className="quiet" onClick={() => setPicking(true)}>
						Attach entry
					</button>
				)}
			</div>
			<textarea
				rows={2}
				value={text}
				onChange={event => setText(event.target.value)}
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
			<button type="submit" className="primary" disabled={!ready || post.isPending}>
				{post.isPending ? "Sending" : "Send"}
			</button>
			<Problem error={post.error} />
			{/* What was posted is kept and read later: the warning says nobody is reading it now, not that it failed. */}
			{post.data?.warning !== undefined && (
				<p className="hint channels-compose-note" role="status">
					{post.data.warning}
				</p>
			)}
			{post.data?.undelivered !== undefined && (
				<p className="hint channels-compose-note" role="status">
					Posted here, but {post.data.undelivered.map(id => homes.get(id) ?? "the other instance").join(", ")} could not be reached.
					It is delivered, in order, once that instance is back.
				</p>
			)}
		</form>
	);
}
