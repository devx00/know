/** Conversations on the left, the selected one on the right. */
import { useState } from "react";
import { useChannels } from "../data.ts";
import { useConnectionState } from "../knowd.tsx";
import { usePlace } from "../route.ts";
import "./channels/channels.css";
import { Conversation } from "./channels/Conversation.tsx";
import { ChannelList } from "./channels/List.tsx";
import { NewPane } from "./channels/New.tsx";
import { conversationHref, readPlace } from "./channels/place.ts";
import { SearchPane } from "./channels/Search.tsx";

export function Channels() {
	const place = readPlace(usePlace());
	const me = useConnectionState().principal?.id ?? null;
	const channels = useChannels();
	// Kept here so it outlives whatever the right pane shows.
	const [filter, setFilter] = useState("");
	const all = channels.data ?? [];
	const { channel, creating, search } = place;
	const occupied = creating !== null || search || channel !== null;
	return (
		<div className={occupied ? "channels channels-open" : "channels"}>
			<ChannelList channels={channels} place={place} me={me} filter={filter} onFilter={setFilter} />
			<section className="channels-pane" aria-label="Conversation">
				<a className="channels-back" href={conversationHref(place, null)}>
					All conversations
				</a>
				{creating !== null ? (
					<NewPane place={place} kind={creating} me={me} />
				) : search ? (
					<SearchPane place={place} channels={all} me={me} />
				) : channel !== null ? (
					<Conversation key={channel} name={channel} summary={all.find(summary => summary.name === channel)} me={me} place={place} />
				) : (
					<p className="empty channels-empty">
						No conversation selected. Pick one on the left, start a new one, or search the messages of all of them.
					</p>
				)}
			</section>
		</div>
	);
}
