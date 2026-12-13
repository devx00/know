/** The left pane: every conversation, most recently active first, with what was last said in it. */
import type { ChannelSummary, Message, Principal } from "@know/protocol";
import { useMemo } from "react";
import { preview } from "../../boundary.tsx";
import { useHandles, usePrincipals } from "../../data.ts";
import { count, fullTime } from "../../format.ts";
import { useLiveActivity } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { isPublic } from "../../scope.tsx";
import { QueryNote, refersTo } from "../../ui.tsx";
import { ConversationAvatar, conversationMatches, conversationTitle, counterparts, partyTitle, principalLabel, Role } from "./people.tsx";
import { type ChannelsPlace, channelsHref, conversationHref, KINDS, type Kind } from "./place.ts";
import { SharedTitle } from "./share.tsx";
import { listTime } from "./time.ts";

const KIND_LABELS: Record<Kind, string> = { all: "All", topic: "Topic", direct: "Direct" };
const NONE: Record<Kind, string> = {
	all: "No conversations yet.",
	topic: "No topic channels yet.",
	direct: "No direct conversations yet.",
};
/** A preview is one line; more of the body than this never fits in it. */
const PREVIEW_MAX = 160;

/** A channel with what `watch` pushed since the list was last fetched laid over it. */
interface Row {
	summary: ChannelSummary;
	latest: Message | null;
	unread: number;
	/** When it was last active: its latest message, or its creation while it has none. */
	active: string;
}

function rowsOf(channels: readonly ChannelSummary[], pushed: readonly Message[], me: string | null): Row[] {
	const rows = channels.map((summary): Row => {
		const known = summary.last_message?.seq ?? 0;
		// Newest first.
		const fresh = summary.restricted ? [] : pushed.filter(message => message.channel === summary.name && message.seq > known);
		const latest = fresh[0] ?? summary.last_message;
		return {
			summary,
			latest,
			unread: summary.unread + fresh.filter(message => message.created_by.id !== me && message.seq > summary.read_seq).length,
			active: latest?.created_at ?? summary.created_at,
		};
	});
	return rows.sort((a, b) => Date.parse(b.active) - Date.parse(a.active));
}

export function ChannelList({
	channels,
	place,
	me,
	filter,
	onFilter,
}: {
	channels: { data: ChannelSummary[] | undefined; isPending: boolean; error: Error | null };
	place: ChannelsPlace;
	me: string | null;
	/** What is typed in the filter box. */
	filter: string;
	onFilter(text: string): void;
}) {
	const live = useLiveActivity();
	const handles = useHandles();
	const { involving, kind } = place;
	// Who the link names, once the directory is here; until then they go by what the link says.
	const involved = usePrincipals("").data?.find(principal => involving !== null && refersTo(involving, principal));
	const all = channels.data;
	const rows = useMemo(
		() =>
			rowsOf(
				all ?? [],
				live.flatMap(item => (item.kind === "message" ? [item.message] : [])),
				me,
			),
		[all, live, me],
	);
	const words = filter.toLowerCase().split(/\s+/).filter(word => word !== "");
	const shown = rows.filter(({ summary }) => {
		if (involving !== null) {
			if (summary.kind !== "direct" || !summary.participants.some(principal => refersTo(involving, principal))) return false;
		} else if (kind !== "all" && summary.kind !== kind) return false;
		return conversationMatches(summary, words, handles);
	});
	const empty =
		shown.length > 0
			? false
			: words.length > 0
				? "No conversation matches the filter."
				: involving !== null
					? "No direct conversation with this principal yet."
					: NONE[kind];
	return (
		<section className="channels-list" aria-label="Conversations">
			<div className="channels-list-head">
				<div className="channels-list-top">
					<input
						type="search"
						className="channels-filter"
						value={filter}
						onChange={event => onFilter(event.target.value)}
						placeholder="Filter by name, description or participant"
						aria-label="Filter conversations"
					/>
					<button
						type="button"
						className="primary"
						title="Start a direct conversation or create a topic channel"
						onClick={() => go(channelsHref({ ...place, creating: place.kind === "topic" ? "topic" : "direct", search: false, q: "", here: false }))}
					>
						New
					</button>
				</div>
				<div className="channels-list-top">
					<nav className="segmented" aria-label="Which conversations">
						{KINDS.map(shownKind => (
							<a
								key={shownKind}
								href={channelsHref({ ...place, kind: shownKind, involving: null })}
								aria-current={shownKind === kind && involving === null ? "true" : undefined}
							>
								{KIND_LABELS[shownKind]}
							</a>
						))}
					</nav>
					<a className="channels-search-link" href={channelsHref({ ...place, creating: null, search: true, here: false })}>
						Search messages
					</a>
				</div>
				{involving !== null && (
					<p className="hint channels-involving">
						Direct conversations with <span className="who">{involved ? principalLabel(involved) : involving}</span>.{" "}
						{involved?.id !== me && (
							<>
								<a href={channelsHref({ ...place, creating: "direct", search: false, q: "", here: false })}>Start one</a>
								{" · "}
							</>
						)}
						<a href={channelsHref({ ...place, involving: null })}>Show all</a>
					</p>
				)}
			</div>
			<div className="channels-list-rows">
				<QueryNote query={channels} empty={empty} />
				<ul>
					{shown.map(row => (
						<li key={row.summary.name}>
							<ConversationRow
								row={row}
								me={me}
								selected={row.summary.name === place.channel}
								to={conversationHref(place, row.summary.name)}
							/>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}

/** Who said the latest message, as a preview names them. */
function sender(principal: Principal, me: string | null): string {
	return principal.id === me ? "You" : principalLabel(principal);
}

function ConversationRow({ row, me, selected, to }: { row: Row; me: string | null; selected: boolean; to: string }) {
	const { summary, latest, unread } = row;
	const direct = summary.kind === "direct";
	const others = counterparts(summary, me);
	return (
		<a className={selected ? "channels-row channels-row-current" : "channels-row"} href={to} aria-current={selected ? "true" : undefined}>
			<ConversationAvatar summary={summary} me={me} />
			<span className="channels-row-body">
				<span className="channels-row-line">
					<span className={unread > 0 ? "channels-row-title channels-row-unread" : "channels-row-title"}>
						{conversationTitle(summary, me)}
					</span>
					{summary.restricted ? (
						<span className="pill channels-restricted" title="Outside your scope: its messages cannot be read">
							restricted
						</span>
					) : (
						!direct &&
						!isPublic(summary.scope) && (
							<span className="pill channels-restricted" title={`Only for ${summary.scope.join(", ")}: others cannot join, read or search it`}>
								restricted
							</span>
						)
					)}
					{latest !== null && (
						<time className="time" dateTime={latest.created_at} title={fullTime(latest.created_at)}>
							{listTime(latest.created_at)}
						</time>
					)}
				</span>
				<span className="channels-row-line">
					{latest !== null ? (
						<span className="channels-row-preview">
							<span className="channels-row-sender">{sender(latest.created_by, me)}:</span>{" "}
							{latest.removed != null ? (
								`removed by ${latest.removed.by.handle}`
							) : latest.body === "" && latest.entry !== null ? (
								<SharedTitle id={latest.entry} />
							) : (
								preview(latest.body, PREVIEW_MAX)
							)}
						</span>
					) : (
						<span className="channels-row-preview channels-row-quiet">
							{summary.restricted ? "Outside your scope" : "No messages yet"}
						</span>
					)}
					{unread > 0 && (
						<span className="channels-unread" title={`${count(unread, "unread message")}`}>
							{unread > 99 ? "99+" : unread}
						</span>
					)}
				</span>
				<span className="channels-row-recipients">
					{direct ? (
						others.map(party => (
							<span key={party.principal.id} className={`channels-role channels-role-${party.principal.kind}`}>
								{others.length > 1 && `${partyTitle(party)}: `}
								<Role principal={party.principal} me={me} />
							</span>
						))
					) : (
						<span>{count(summary.members, "member")}</span>
					)}
				</span>
			</span>
		</a>
	);
}
