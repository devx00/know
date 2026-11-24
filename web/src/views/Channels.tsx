import type { ChannelSummary, Message } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { conversation, useChannelChanged, useChannels, useHistory, useMessageSearch } from "../data.ts";
import { count } from "../format.ts";
import { useConnectionState, useKnowd, useLiveActivity } from "../knowd.tsx";
import { CHANNEL_KINDS, type ChannelKind, channelHref, href, navigate, type Route, taskHref } from "../route.ts";
import { isPublic, ScopeChips, ScopeEditor } from "../scope.tsx";
import { MessageLog, MessagePlace, Participants, Problem, QueryNote, Time } from "../ui.tsx";

type ChannelsRoute = Extract<Route, { view: "channels" }>;

/** The most `channel.post` takes. */
const BODY_MAX = 8000;
const KINDS: Record<ChannelKind, string> = { all: "All", topic: "Topic", direct: "Direct" };
const NO_CHANNELS: Record<ChannelKind, string> = {
	all: "No channels yet.",
	topic: "No topic channels yet.",
	direct: "No direct channels yet. Message on a row under Agents opens one.",
};

/** What a message sent by knowd is about: the access request or the task. */
function SubjectLink({ message }: { message: Message }) {
	if (message.task !== null) return <a href={taskHref(message.task)}>Task</a>;
	if (message.request === null) return null;
	// Resolved requests are only in the full list, and this one may have been answered since.
	return <a href={href({ view: "access", all: true, request: message.request })}>Access request</a>;
}

export function Channels({ route }: { route: ChannelsRoute }) {
	const { channel, search, here, kind, involving } = route;
	const channels = useChannels();
	const all = channels.data ?? [];
	const list = all.filter(summary =>
		involving !== null ? summary.participants.some(principal => principal.id === involving) : kind === "all" || summary.kind === kind,
	);
	const selected = all.find(summary => summary.name === channel);
	return (
		<div className={channel === null && search === "" ? "split" : "split selected"}>
			<section className="master">
				<div className="toolbar">
					<nav className="tabs" aria-label="Which channels">
						{CHANNEL_KINDS.map(shown => (
							<a
								key={shown}
								href={href({ ...route, kind: shown, involving: null })}
								aria-current={(shown === kind && involving === null) || undefined}
							>
								{KINDS[shown]}
							</a>
						))}
					</nav>
				</div>
				{involving !== null && (
					<p className="hint">
						Direct channels <span className="who">{involving}</span> takes part in.{" "}
						<a href={href({ ...route, kind: "all", involving: null })}>Show all channels</a>
					</p>
				)}
				<QueryNote
					query={channels}
					empty={list.length === 0 && (involving === null ? NO_CHANNELS[kind] : "This principal takes part in no direct channel.")}
				/>
				<ul className="rows">
					{list.map(summary => (
						<li key={summary.name}>
							<ChannelRow
								summary={summary}
								selected={summary.name === channel}
								to={href({ ...route, channel: summary.name, search: "", here: false })}
							/>
						</li>
					))}
				</ul>
			</section>
			<section className="detail chat">
				<a className="back" href={href({ ...route, channel: null, search: "", here: false })}>
					All channels
				</a>
				{/* Keyed by the applied search, so back/forward resets what is typed to what is shown. */}
				<SearchForm key={href(route)} route={route} direct={selected?.kind === "direct"} />
				{search !== "" ? (
					<SearchResults text={search} channel={here ? channel : null} channels={all} />
				) : channel !== null ? (
					<Conversation key={channel} name={channel} summary={selected} />
				) : (
					<p className="note">Select a channel to follow it and post in it, or search the messages of all channels.</p>
				)}
			</section>
		</div>
	);
}

function ChannelRow({ summary, selected, to }: { summary: ChannelSummary; selected: boolean; to: string }) {
	const direct = summary.kind === "direct";
	return (
		<a className={selected ? "row current" : "row"} href={to} aria-current={selected || undefined}>
			<span className="row-head">
				{direct ? (
					<span className="row-title">
						<Participants participants={summary.participants} />
					</span>
				) : (
					<span className="row-title channel">#{summary.name}</span>
				)}
				{summary.last_message_at === null ? <span className="time">no messages</span> : <Time at={summary.last_message_at} />}
			</span>
			{!direct && <span className="excerpt">{summary.description}</span>}
			<span className="row-meta">
				{direct ? <span className="kind">direct</span> : <span>{count(summary.members, "member")}</span>}
				<span>{count(summary.messages, "message")}</span>
				{summary.unread > 0 && <span>{summary.unread} unread by you</span>}
				{!direct && !isPublic(summary.scope) && <ScopeChips scope={summary.scope} />}
				{summary.restricted && <span>outside your scope</span>}
			</span>
		</a>
	);
}

/** `direct`: the selected channel is a direct one, which has no name worth showing. */
function SearchForm({ route, direct }: { route: ChannelsRoute; direct: boolean }) {
	const [text, setText] = useState(route.search);
	const [here, setHere] = useState(route.here);
	return (
		<form
			className="search"
			onSubmit={event => {
				event.preventDefault();
				navigate({ ...route, search: text.trim(), here });
			}}
		>
			<input
				type="search"
				value={text}
				onChange={event => setText(event.target.value)}
				placeholder="Search messages"
				aria-label="Search messages"
				maxLength={500}
			/>
			<select
				value={here ? "here" : "all"}
				onChange={event => setHere(event.target.value === "here")}
				disabled={route.channel === null}
				aria-label="Where to search"
			>
				<option value="all">All channels</option>
				{route.channel !== null && <option value="here">{direct ? "Only this direct channel" : `Only #${route.channel}`}</option>}
			</select>
			<button type="submit">Search</button>
			{route.search !== "" && <a href={href({ ...route, search: "" })}>Close search</a>}
		</form>
	);
}

/** `channel` null: every channel. `channels`: the list, which tells a direct channel's messages from a topic channel's. */
function SearchResults({ text, channel, channels }: { text: string; channel: string | null; channels: readonly ChannelSummary[] }) {
	const results = useMessageSearch(text, channel);
	const messages = results.data ?? [];
	return (
		<div className="scroll">
			<p className="hint">
				Messages matching "{text}" {channel === null ? "in all channels, topic and direct" : "in this channel"}, best match first.
			</p>
			<QueryNote query={results} empty={messages.length === 0 && "No messages match."} />
			<ul className="messages">
				{messages.map(message => (
					<li key={message.id}>
						<div className="byline">
							<MessagePlace message={message} channel={channels.find(summary => summary.name === message.channel)} />
							<Time at={message.created_at} />
							<a href={channelHref(message.channel)}>Open channel</a>
							<SubjectLink message={message} />
						</div>
						<p className="prose">{message.body}</p>
					</li>
				))}
			</ul>
		</div>
	);
}

/** `summary`: the channel as the list knows it, which one opened by link may not be yet. */
function Conversation({ name, summary }: { name: string; summary: ChannelSummary | undefined }) {
	return (
		<>
			{summary?.kind === "direct" ? <DirectHead summary={summary} /> : <TopicHead name={name} summary={summary} />}
			{summary?.restricted ? (
				// People are in every scope, so this shows only if the page is somehow not acting as one.
				<p className="note">This channel is outside your scope: its messages cannot be read.</p>
			) : (
				<>
					<Messages name={name} />
					<Compose channel={name} />
				</>
			)}
		</>
	);
}

function TopicHead({ name, summary }: { name: string; summary: ChannelSummary | undefined }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	return (
		<header className="chat-head">
			<h2>#{name}</h2>
			{summary && (
				<>
					<p className="hint">
						{summary.description} Created by {summary.created_by.id}.
					</p>
					<p className="hint scope-line">
						Who may join, read and search it: <ScopeChips scope={summary.scope} />
					</p>
					<ScopeEditor
						scope={summary.scope}
						save={async scope => changed(await connection.request({ op: "channel.scope", channel: name, scope }))}
					/>
				</>
			)}
		</header>
	);
}

function DirectHead({ summary }: { summary: ChannelSummary }) {
	return (
		<header className="chat-head">
			<h2>
				<Participants participants={summary.participants} />
			</h2>
			<p className="hint">
				A direct channel, <span className="mono">{summary.name}</span>. Its participants are fixed: the principals it was
				opened with and the person each agent among them works for. Every session of a participant is pushed its messages.
				Only the participants and people can read it.
			</p>
		</header>
	);
}

function Messages({ name }: { name: string }) {
	const history = useHistory(name);
	const live = useLiveActivity();
	const messages = useMemo(
		() =>
			conversation(
				history.data,
				live.flatMap(item => (item.kind === "message" && item.message.channel === name ? [item.message] : [])),
			),
		[history.data, live, name],
	);
	return (
		<MessageLog history={history} messages={messages} empty="No messages in this channel yet.">
			{message => (
				<>
					<div className="byline">
						<span className="who">{message.created_by.id}</span>
						<Time at={message.created_at} />
						<SubjectLink message={message} />
					</div>
					<p className="prose">{message.body}</p>
				</>
			)}
		</MessageLog>
	);
}

/**
 * Posts as the person using the page. `channel.post` answers with only the new message's id; the
 * message itself comes back as activity, like anyone's, and that alone is what adds it to the log.
 */
function Compose({ channel }: { channel: string }) {
	const { connection } = useKnowd();
	const me = useConnectionState().principal?.id;
	const [text, setText] = useState("");
	const post = useMutation({
		mutationFn: (body: string) => connection.request({ op: "channel.post", channel, body }),
		// Whatever was typed while the message was on its way stays.
		onSuccess: (_posted, body) => setText(current => (current.trim() === body ? "" : current)),
	});
	const body = text.trim();
	const send = () => {
		if (body !== "" && !post.isPending) post.mutate(body);
	};
	return (
		<form
			className="compose"
			onSubmit={event => {
				event.preventDefault();
				send();
			}}
		>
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
				placeholder={`Message${me ? ` as ${me}` : ""}. Enter sends, Shift+Enter starts a new line.`}
				aria-label="Message"
			/>
			<button type="submit" className="primary" disabled={body === "" || post.isPending}>
				Send
			</button>
			<Problem error={post.error} />
		</form>
	);
}
