/** Where the Messaging page is: `#/channels[/<channel>]?kind=&with=&new=&search=&q=&here=`, or the inbox at `#/inbox[?state=all]`. */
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
	/** The inbox is what the right pane shows: the conversation list keeps it pinned at its top. */
	inbox: boolean;
	/** The inbox shows every item, not only those that wait for an answer. */
	inboxAll: boolean;
}

export function readPlace({ view, path, params }: Place): ChannelsPlace {
	// `#/inbox` is the inbox opened as a conversation; it carries no conversation of its own.
	const inbox = view === "inbox";
	const channel = inbox ? null : (path[0] ?? null);
	const kind = params.get("kind");
	const creating = params.get("new");
	const q = inbox ? "" : (params.get("q") ?? "");
	return {
		channel,
		kind: kind === "topic" || kind === "direct" ? kind : "all",
		involving: inbox ? null : params.get("with") || null,
		creating: !inbox && (creating === "direct" || creating === "topic") ? creating : null,
		search: !inbox && (q !== "" || params.get("search") === "1"),
		q,
		here: channel !== null && params.get("here") === "1",
		inbox,
		inboxAll: inbox && params.get("state") === "all",
	};
}

export function channelsHref(place: ChannelsPlace): string {
	// The inbox keeps the address it had as a page of its own, with the state it is shown in. A form
	// or the search is shown in its place, so a link to one of those is a link to the conversations.
	// The kind rides along: the list beside the inbox is the same list, and narrowing it to topics
	// or to direct conversations must not be undone by opening the inbox.
	if (place.inbox && place.creating === null && !place.search) {
		return placeHref("inbox", [], { state: place.inboxAll ? "all" : null, kind: place.kind === "all" ? null : place.kind });
	}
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

/** The same list, with a conversation open (or none) and neither inbox, form nor search over it. */
export function conversationHref(place: ChannelsPlace, channel: string | null): string {
	return channelsHref({ ...place, channel, creating: null, search: false, q: "", here: false, inbox: false });
}

/** The same list, with the inbox open on the right, showing the items that wait or all of them. */
export function inboxHref(place: ChannelsPlace, all: boolean): string {
	return channelsHref({ ...place, creating: null, search: false, q: "", here: false, inbox: true, inboxAll: all });
}
