/** The right pane while messages are searched: in every conversation, or in the open one. */
import type { ChannelSummary } from "@know/protocol";
import { useState } from "react";
import { useMessageSearch } from "../../data.ts";
import { count, fullTime, shortTime } from "../../format.ts";
import { plainText } from "../../markdown.tsx";
import { accessHref, entryHref, go, taskHref } from "../../route.ts";
import { QueryNote } from "../../ui.tsx";
import { ConversationAvatar, conversationTitle, principalLabel, Role, unknownTitle } from "./people.tsx";
import { SharedTitle } from "./share.tsx";
import { type ChannelsPlace, channelsHref, conversationHref } from "./place.ts";

/** The most `channel.search` takes. */
const TEXT_MAX = 500;

export function SearchPane({ place, channels, me }: { place: ChannelsPlace; channels: readonly ChannelSummary[]; me: string | null }) {
	const open = channels.find(summary => summary.name === place.channel);
	const openTitle = place.channel === null ? null : open ? conversationTitle(open, me) : unknownTitle(place.channel);
	return (
		<>
			<header className="channels-head">
				<div className="channels-head-top">
					<h2 className="channels-head-title">Search messages</h2>
					<a className="channels-head-search" href={conversationHref(place, place.channel)}>
						Close search
					</a>
				</div>
				{/* Keyed by what is applied, so back and forward reset what is typed to what is shown. */}
				<SearchForm key={channelsHref(place)} place={place} openTitle={openTitle} />
			</header>
			{place.q === "" ? (
				<p className="empty channels-empty">
					Search the messages of {place.here && openTitle !== null ? openTitle : "every conversation, topic and direct"}.
				</p>
			) : (
				<Results place={place} channels={channels} me={me} />
			)}
		</>
	);
}

/** `openTitle`: what the open conversation is called; null with none open. */
function SearchForm({ place, openTitle }: { place: ChannelsPlace; openTitle: string | null }) {
	const [text, setText] = useState(place.q);
	const [here, setHere] = useState(place.here);
	return (
		<form
			className="channels-search-form"
			onSubmit={event => {
				event.preventDefault();
				go(channelsHref({ ...place, search: true, q: text.trim(), here }));
			}}
		>
			<input
				type="search"
				value={text}
				onChange={event => setText(event.target.value)}
				placeholder="Words in a message"
				aria-label="Search messages"
				maxLength={TEXT_MAX}
				// The pane was opened to type in this.
				autoFocus={place.q === ""}
			/>
			{openTitle !== null && (
				<select value={here ? "here" : "all"} onChange={event => setHere(event.target.value === "here")} aria-label="Where to search">
					<option value="all">Every conversation</option>
					<option value="here">Only {openTitle}</option>
				</select>
			)}
			<button type="submit" disabled={text.trim() === ""}>
				Search
			</button>
		</form>
	);
}

function Results({ place, channels, me }: { place: ChannelsPlace; channels: readonly ChannelSummary[]; me: string | null }) {
	const results = useMessageSearch(place.q, place.here ? place.channel : null);
	const messages = results.data ?? [];
	return (
		<div className="channels-results">
			<QueryNote query={results} empty={messages.length === 0 && "No messages match."} />
			{messages.length > 0 && <p className="hint">{count(messages.length, "message")}, best match first.</p>}
			<ul>
				{messages.map(message => {
					const summary = channels.find(known => known.name === message.channel);
					const by = message.created_by;
					return (
						<li key={message.id} className="channels-result">
							<div className="channels-result-head">
								{summary && <ConversationAvatar summary={summary} me={me} />}
								<a className="channels-result-title" href={conversationHref(place, message.channel)}>
									{summary ? conversationTitle(summary, me) : unknownTitle(message.channel)}
								</a>
								<time className="time" dateTime={message.created_at} title={fullTime(message.created_at)}>
									{shortTime(message.created_at)}
								</time>
							</div>
							<p className="channels-result-text">
								<span className="channels-row-sender">{by.id === me ? "You" : principalLabel(by)}</span>{" "}
								{by.id !== me && (
									<span className={`channels-role channels-role-${by.kind}`}>
										<Role principal={by} me={me} />
									</span>
								)}
							</p>
							<p className="channels-result-text channels-result-body">
								{message.body === "" && message.entry !== null ? <SharedTitle id={message.entry} /> : plainText(message.body)}
							</p>
							<p className="channels-result-links">
								<a href={conversationHref(place, message.channel)}>Open the conversation</a>
								{message.task !== null && <a href={taskHref(message.task)}>Open the task</a>}
								{message.entry !== null && <a href={entryHref(message.entry)}>Open the entry</a>}
								{message.request !== null && <a href={accessHref(message.request)}>Open the access request</a>}
							</p>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
