/** The Channels part of the URL: `#/channels[/<channel>]?kind=&with=&new=&search=&q=&here=`. */
import { type Place, placeHref } from "../../route.ts";

export const KINDS = ["all", "topic", "direct"] as const;
export type Kind = (typeof KINDS)[number];
export type NewKind = "direct" | "topic";

export interface ChannelsPlace {
	/** The open conversation's channel name. */
	channel: string | null;
	/** Which conversations the list shows. */
	kind: Kind;
	/** A principal, by id (what the page's links carry) or as older links have it by handle: the list shows only the direct channels it takes part in. */
	involving: string | null;
	/** The form for a new conversation is open, on this kind. */
	creating: NewKind | null;
	/** The message search is open. */
	search: boolean;
	/** What is searched for; "" before anything was. */
	q: string;
	/** The search covers only the open conversation. */
	here: boolean;
}

export function readPlace({ path, params }: Place): ChannelsPlace {
	const channel = path[0] ?? null;
	const kind = params.get("kind");
	const creating = params.get("new");
	const q = params.get("q") ?? "";
	return {
		channel,
		kind: kind === "topic" || kind === "direct" ? kind : "all",
		involving: params.get("with") || null,
		creating: creating === "direct" || creating === "topic" ? creating : null,
		search: q !== "" || params.get("search") === "1",
		q,
		here: channel !== null && params.get("here") === "1",
	};
}

export function channelsHref(place: ChannelsPlace): string {
	return placeHref("channels", place.channel === null ? [] : [place.channel], {
		kind: place.kind === "all" ? null : place.kind,
		with: place.involving,
		new: place.creating,
		// The text alone says the search is open.
		search: place.search && place.q === "",
		q: place.search ? place.q : null,
		here: place.search && place.here && place.channel !== null,
	});
}

/** The same list, with a conversation open (or none) and neither form nor search over it. */
export function conversationHref(place: ChannelsPlace, channel: string | null): string {
	return channelsHref({ ...place, channel, creating: null, search: false, q: "", here: false });
}
