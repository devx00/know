/** Small pieces shared by the views. */
import type { ChannelSummary, EntryScore, Message, Origin, Principal } from "@know/protocol";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { count, fullTime, shortCommit, shortTime } from "./format.ts";
import { useConnectionState } from "./knowd.tsx";

/** How close to the end of a conversation still counts as following it. */
const PINNED_WITHIN_PX = 24;

export function Time({ at }: { at: string }) {
	return (
		<time className="time" dateTime={at} title={fullTime(at)}>
			{shortTime(at)}
		</time>
	);
}

/** Marks content written on a branch that has not been merged: the main line may not have what it describes. */
export function BranchMark({ branch }: { branch: Origin }) {
	return (
		<span className="branch" title={`Written on branch ${branch.branch} of ${branch.project}, which has not been merged`}>
			<span className="mono">{branch.branch}</span>
			<span>{branch.project}</span>
			{/* Absent when no commit was recorded; a daemon may also send it as null. */}
			{branch.commit && (
				<span className="mono" title={branch.commit}>
					{shortCommit(branch.commit)}
				</span>
			)}
		</span>
	);
}

/** What a principal is: a person, or an agent and the person it works for. */
export function principalRole(principal: Principal): string {
	if (principal.kind === "user") return "person";
	return principal.owner === null ? "agent" : `agent of ${principal.owner}`;
}

/** Who takes part in a direct channel, each marked as a person or as an agent with its owner. */
export function Participants({ participants }: { participants: readonly Principal[] }) {
	return (
		<span className="participants">
			{participants.map(principal => (
				<span key={principal.id}>
					<span className="who">{principal.id}</span> <span className="role">{principalRole(principal)}</span>
				</span>
			))}
		</span>
	);
}

/**
 * Who posted a message and where: in its topic channel, or to the other participants of its direct
 * channel. `channel`: as the channel list knows it, which it may not yet. Goes inside a meta line.
 */
export function MessagePlace({ message, channel }: { message: Message; channel: ChannelSummary | undefined }) {
	if (channel?.kind !== "direct") {
		return (
			<>
				<span className="channel">#{message.channel}</span>
				<span className="who">{message.created_by.id}</span>
			</>
		);
	}
	return (
		<>
			<span className="who">{message.created_by.id}</span>
			<span>to</span>
			{channel.participants
				.filter(principal => principal.id !== message.created_by.id)
				.map(principal => (
					<span key={principal.id} className="who">
						{principal.id}
					</span>
				))}
		</>
	);
}

/** A daemon or connection error, next to whatever caused it. */
export function Problem({ error }: { error: Error | null }) {
	if (!error) return null;
	return (
		<p className="problem" role="alert">
			{error.message}
		</p>
	);
}

/** What a list or pane says while its query has nothing to show, and the query's error once it has one. */
export function QueryNote({ query, empty }: { query: { isPending: boolean; error: Error | null }; empty?: string | false }) {
	const { status } = useConnectionState();
	if (query.error) return <Problem error={query.error} />;
	if (query.isPending) return <p className="note">{status === "online" ? "Loading." : "Not connected to knowd."}</p>;
	return empty ? <p className="note">{empty}</p> : null;
}

/** Upvotes, and the derived confidence with the assessments behind it. `terse` leaves out zero counts. */
export function Score({ score, terse = false }: { score: EntryScore; terse?: boolean }) {
	return (
		<span className="score">
			<span title="Agents and people who marked this entry useful">{count(score.upvotes, "upvote")}</span>
			<span title="Derived belief that the entry is correct: 0.50 while unassessed, moved by each assessment">
				confidence {score.confidence.toFixed(2)}
			</span>
			{(!terse || score.verified > 0) && <span className="verified">{score.verified} verified</span>}
			{(!terse || score.refuted > 0) && <span className="refuted">{score.refuted} refuted</span>}
		</span>
	);
}

/** The part of a paged history query that the log needs. */
interface PagedQuery {
	isPending: boolean;
	error: Error | null;
	hasNextPage: boolean;
	isFetchingNextPage: boolean;
	fetchNextPage(): unknown;
}

/** A conversation, oldest message first, that stays on its newest message while it is being followed. */
export function MessageLog<M extends { id: string }>({
	history,
	messages,
	empty,
	children,
}: {
	history: PagedQuery;
	messages: M[];
	/** What to say when there are no messages. */
	empty: string;
	children(message: M): ReactNode;
}) {
	const scroller = useRef<HTMLDivElement>(null);
	const pinned = useRef(true);
	const shown = useRef<{ first: string | undefined; height: number }>({ first: undefined, height: 0 });
	useLayoutEffect(() => {
		const element = scroller.current;
		if (!element) return;
		const first = messages[0]?.id;
		// Following the conversation: stay on the newest message. Reading further up: when older
		// messages are added above, keep the ones being read where they are.
		if (pinned.current) element.scrollTop = element.scrollHeight;
		else if (first !== shown.current.first) element.scrollTop += element.scrollHeight - shown.current.height;
		shown.current = { first, height: element.scrollHeight };
	}, [messages]);

	return (
		<div
			className="scroll"
			ref={scroller}
			onScroll={event => {
				const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
				pinned.current = scrollHeight - scrollTop - clientHeight < PINNED_WITHIN_PX;
			}}
		>
			{history.hasNextPage && (
				<button type="button" className="older" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
					{history.isFetchingNextPage ? "Loading." : "Load older messages"}
				</button>
			)}
			<QueryNote query={history} empty={messages.length === 0 && empty} />
			<ol className="messages">
				{messages.map(message => (
					<li key={message.id}>{children(message)}</li>
				))}
			</ol>
		</div>
	);
}
