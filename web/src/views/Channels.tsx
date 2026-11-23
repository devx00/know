import type { ChannelSummary } from "@know/protocol";
import { useMemo, useState } from "react";
import { conversation, useChannelRescoped, useChannels, useHistory, useMessageSearch } from "../data.ts";
import { count } from "../format.ts";
import { useKnowd, useLiveActivity } from "../knowd.tsx";
import { HOME, href, navigate, type Route } from "../route.ts";
import { isPublic, ScopeChips, ScopeEditor } from "../scope.tsx";
import { MessageLog, QueryNote, Time } from "../ui.tsx";

type ChannelsRoute = Extract<Route, { view: "channels" }>;

export function Channels({ route }: { route: ChannelsRoute }) {
	const { channel, search, here } = route;
	const channels = useChannels();
	const list = channels.data ?? [];
	return (
		<div className={channel === null && search === "" ? "split" : "split selected"}>
			<section className="master">
				<QueryNote query={channels} empty={list.length === 0 && "No channels yet."} />
				<ul className="rows">
					{list.map(summary => (
						<li key={summary.name}>
							<a
								className={summary.name === channel ? "row current" : "row"}
								href={href({ view: "channels", channel: summary.name, search: "", here: false })}
								aria-current={summary.name === channel || undefined}
							>
								<span className="row-head">
									<span className="row-title channel">#{summary.name}</span>
									{summary.last_message_at === null ? (
										<span className="time">no messages</span>
									) : (
										<Time at={summary.last_message_at} />
									)}
								</span>
								<span className="excerpt">{summary.description}</span>
								<span className="row-meta">
									<span>{count(summary.members, "member")}</span>
									<span>{count(summary.messages, "message")}</span>
									{!isPublic(summary.scope) && <ScopeChips scope={summary.scope} />}
									{summary.restricted && <span>outside your scope</span>}
								</span>
							</a>
						</li>
					))}
				</ul>
			</section>
			<section className="detail chat">
				<a className="back" href={href(HOME.channels)}>
					All channels
				</a>
				{/* Keyed by the applied search, so back/forward resets what is typed to what is shown. */}
				<SearchForm key={href(route)} route={route} />
				{search !== "" ? (
					<SearchResults text={search} channel={here ? channel : null} />
				) : channel !== null ? (
					<Conversation key={channel} name={channel} summary={list.find(summary => summary.name === channel)} />
				) : (
					<p className="note">Select a channel to follow it, or search the messages of all channels.</p>
				)}
			</section>
		</div>
	);
}

function SearchForm({ route }: { route: ChannelsRoute }) {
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
				{route.channel !== null && <option value="here">Only #{route.channel}</option>}
			</select>
			<button type="submit">Search</button>
			{route.search !== "" && <a href={href({ ...route, search: "" })}>Close search</a>}
		</form>
	);
}

function SearchResults({ text, channel }: { text: string; channel: string | null }) {
	const results = useMessageSearch(text, channel);
	const messages = results.data ?? [];
	return (
		<div className="scroll">
			<p className="hint">
				Messages matching "{text}" {channel === null ? "in all channels" : `in #${channel}`}, best match first.
			</p>
			<QueryNote query={results} empty={messages.length === 0 && "No messages match."} />
			<ul className="rows">
				{messages.map(message => (
					<li key={message.id}>
						<a className="row" href={href({ view: "channels", channel: message.channel, search: "", here: false })}>
							<span className="row-head">
								<span className="row-meta">
									<span className="channel">#{message.channel}</span>
									<span className="who">{message.created_by.id}</span>
								</span>
								<Time at={message.created_at} />
							</span>
							<span className="prose">{message.body}</span>
						</a>
					</li>
				))}
			</ul>
		</div>
	);
}

function Conversation({ name, summary }: { name: string; summary: ChannelSummary | undefined }) {
	const { connection } = useKnowd();
	const rescoped = useChannelRescoped();
	return (
		<>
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
							save={async scope => rescoped(await connection.request({ op: "channel.scope", channel: name, scope }))}
						/>
					</>
				)}
			</header>
			{summary?.restricted ? (
				// People are in every scope, so this shows only if the page is somehow not acting as one.
				<p className="note">This channel is outside your scope: its messages cannot be read.</p>
			) : (
				<Messages name={name} />
			)}
		</>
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
					</div>
					<p className="prose">{message.body}</p>
				</>
			)}
		</MessageLog>
	);
}
