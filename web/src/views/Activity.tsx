import type { ChannelSummary, Message, Principal } from "@know/protocol";
import { useEffect, useMemo, useRef } from "react";
import { preview } from "../boundary.tsx";
import { type ActivityFilter, useActivity, useChannels, useHandles } from "../data.ts";
import { FilterBar, MultiSelect, readList, readWho, type Who, whoParams, whoRequest } from "../filters.tsx";
import { useLiveActivity } from "../knowd.tsx";
import { type ActivityItem, activityKey } from "../live.ts";
import { channelHref, entryHref, go, placeHref, taskHref, usePlace } from "../route.ts";
import { Avatar, isNote, NoteMark, Problem, QueryNote, refersTo, Time, worksFor } from "../ui.tsx";
import { counterparts, partyTitle } from "./channels/people.tsx";
import { SharedTitle } from "./channels/share.tsx";

const KINDS = ["entry", "message", "task"] as const;
type Kind = (typeof KINDS)[number];
const KIND_CHOICES = [
	{ value: "entry", label: "Entries" },
	{ value: "message", label: "Messages" },
	{ value: "task", label: "Tasks" },
] as const satisfies readonly { value: Kind; label: string }[];
/** How long live items that only the daemon can place are collected before it is asked: one question for a burst. */
const ASK_AFTER_MS = 400;

/** Whether `has` holds for one of the values a filter names; a filter that names none lets everything through. */
function among(wanted: string | string[] | undefined, has: (value: string) => boolean): boolean {
	return wanted === undefined || (Array.isArray(wanted) ? wanted : [wanted]).some(has);
}

type Handles = Readonly<Record<string, string>>;

/**
 * Whether a principal passes the conditions on who did something: each condition by any of its
 * values. `handles`: the directory's handles by id, which say whose agent it is.
 */
function passes(principal: Principal, { by, owner, project }: ActivityFilter, handles: Handles): boolean {
	return (
		among(by, ref => refersTo(ref, principal)) &&
		among(owner, person => worksFor(principal, person, handles)) &&
		among(project, name => principal.project === name)
	);
}

/** Whether a pushed item belongs in the stream under `filter`; null when only the daemon can tell. */
function belongs(item: ActivityItem, filter: ActivityFilter, handles: Handles): boolean | null {
	if (filter.kinds && !filter.kinds.includes(item.kind)) return false;
	// Whose agent somebody is cannot be told before the directory is here.
	if (filter.owner !== undefined && Object.keys(handles).length === 0) return null;
	if (item.kind === "task") {
		const { created_by, assignee } = item.task;
		const involved = assignee === null ? [created_by] : [created_by, assignee];
		if (!involved.some(principal => passes(principal, filter, handles))) {
			const { by, owner, project } = filter;
			const alone: ActivityFilter[] = [{ by }, { owner }, { project }];
			// A condition neither of them meets rules the task out. Each condition met by a different one of them does not settle it.
			return alone.some(condition => !involved.some(principal => passes(principal, condition, handles))) ? false : null;
		}
	} else if (!passes(item.kind === "entry" ? item.entry.revised_by : item.message.created_by, filter, handles)) {
		return false;
	}
	// Which scopes name the selector and what a text query finds are the daemon's to say.
	return filter.scope === undefined && filter.text === undefined ? true : null;
}

/** History under the pushed items that belong, newest first; an item in both appears once, as its latest state. */
function merge(pushed: readonly ActivityItem[], loaded: readonly ActivityItem[]): ActivityItem[] {
	const byKey = new Map<string, ActivityItem>();
	for (const item of [...pushed, ...loaded]) {
		const known = byKey.get(activityKey(item));
		// `at` is always ISO 8601 in UTC, which sorts as text.
		if (!known || item.at > known.at) byKey.set(activityKey(item), item);
	}
	return [...byKey.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** Everything committed, newest first: `#/activity?scope=&owner=&agent=&project=&q=&kinds=`. */
export function Activity() {
	const { params } = usePlace();
	const who = readWho(params);
	// The kinds ticked, in the order the view lists them; none ticked is all of them.
	const named = readList(params.get("kinds"));
	const kinds = KINDS.filter(kind => named.includes(kind));
	const text = who.q.trim();
	const filter: ActivityFilter = whoRequest(who);
	if (kinds.length > 0 && kinds.length < KINDS.length) filter.kinds = kinds;
	if (who.scope.length > 0) filter.scope = who.scope;
	if (text !== "") filter.text = text;

	const history = useActivity(filter);
	const live = useLiveActivity();
	const channels = useChannels();
	const handles = useHandles();
	const loaded = useMemo(() => history.data?.pages.flatMap(page => page.items) ?? [], [history.data]);
	const filterKey = JSON.stringify(filter);
	const items = useMemo(
		() =>
			merge(
				live.filter(item => belongs(item, filter, handles) === true),
				loaded,
			),
		// `filter` is rebuilt on every render; its text says when it changed.
		[live, loaded, filterKey, handles],
	);
	const byName = useMemo(
		() => new Map(channels.data?.map((channel): [string, ChannelSummary] => [channel.name, channel])),
		[channels.data],
	);

	// The newest pushed item already looked at, and the question to the daemon that is waiting to be asked.
	const judged = useRef(live[0]);
	const asking = useRef<number | null>(null);
	useEffect(() => {
		const last = judged.current;
		judged.current = live[0];
		const known = last ? live.indexOf(last) : -1;
		const arrived = known === -1 ? live : live.slice(0, known);
		if (asking.current !== null || !arrived.some(item => belongs(item, filter, handles) === null)) return;
		asking.current = window.setTimeout(() => {
			asking.current = null;
			void history.refetch();
		}, ASK_AFTER_MS);
		// Only a push asks; a changed filter is a new query, fetched in its own right.
	}, [live]);
	useEffect(
		() => () => {
			if (asking.current !== null) window.clearTimeout(asking.current);
			asking.current = null;
		},
		[],
	);

	const href = (next: Who, shown: readonly string[]) => placeHref("activity", [], { ...whoParams(next), kinds: shown.join(",") });
	return (
		<section className="stream activity">
			<div className="toolbar">
				<FilterBar value={who} onChange={next => go(href(next, kinds), { replace: true })} searchLabel="Search titles, messages and tasks">
					<MultiSelect
						label="Kind"
						none="Everything"
						noun="kinds"
						choices={KIND_CHOICES}
						value={kinds}
						onChange={shown => go(href(who, shown), { replace: true })}
						title="Which of entries, messages and tasks are listed"
					/>
				</FilterBar>
			</div>
			<p className="hint">
				New entries and revisions, messages in topic and direct channels, and tasks by their latest change, newest first.
				What is committed while this is open appears at the top. User, agent and project narrow by who revised the entry,
				posted the message, or created or is assigned the task; a scope leaves out direct channels, which have none.
			</p>
			<QueryNote query={history} empty={items.length === 0 && "Nothing matches these filters."} />
			<Problem error={channels.error} />
			<ol className={history.isPlaceholderData ? "rows stale" : "rows"}>
				{items.map(item => (
					<li key={activityKey(item)}>
						<ActivityRow item={item} channels={byName} />
					</li>
				))}
			</ol>
			{history.hasNextPage && (
				<button type="button" className="activity-older" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
					{history.isFetchingNextPage ? "Loading." : "Load older"}
				</button>
			)}
		</section>
	);
}

/** Where a message was posted: its topic channel, or the other participants of its direct channel. */
function MessagePlace({ message, channel }: { message: Message; channel: ChannelSummary | undefined }) {
	if (channel?.kind !== "direct") return <span className="channel">#{message.channel}</span>;
	return (
		<>
			<span>to</span>
			{counterparts(channel, message.created_by.id).map(party => (
				<span key={party.principal.id} className="who">
					{partyTitle(party)}
				</span>
			))}
		</>
	);
}

/** `channels`: the known channels by name, which tell a direct channel's message from a topic channel's. */
function ActivityRow({ item, channels }: { item: ActivityItem; channels: ReadonlyMap<string, ChannelSummary> }) {
	switch (item.kind) {
		case "entry": {
			const { entry } = item;
			return (
				<a className="row activity-row" href={entryHref(entry.id, entry.revision)}>
					<Avatar principal={entry.revised_by} />
					<span className="activity-body">
						<span className="row-meta">
							<span className="who">{entry.revised_by.handle}</span>
							{isNote(entry) ? (
								<span>{entry.retired ? "resolved a note" : "left a note"}</span>
							) : entry.retired ? (
								<span className="retired">retired an entry</span>
							) : (
								<span>{entry.revision === 1 ? "recorded an entry" : `made revision ${entry.revision} of an entry`}</span>
							)}
							<span className="topic">{entry.topic}</span>
							{isNote(entry) ? <NoteMark resolved={entry.retired} /> : <span>{entry.type}</span>}
						</span>
						<span className="row-title">{entry.title}</span>
					</span>
					<Time at={item.at} />
				</a>
			);
		}
		case "message": {
			const { message } = item;
			return (
				<a className="row activity-row" href={channelHref(message.channel)}>
					<Avatar principal={message.created_by} />
					<span className="activity-body">
						<span className="row-meta">
							<span className="who">{message.created_by.handle}</span>
							<MessagePlace message={message} channel={channels.get(message.channel)} />
							{message.request !== null && <span>about an access request</span>}
							{message.task !== null && <span>about a task</span>}
							{message.entry !== null && <span>sharing an entry</span>}
						</span>
						<span className="excerpt">
							{message.removed != null ? (
								`removed by ${message.removed.by.handle}`
							) : message.body === "" && message.entry !== null ? (
								<SharedTitle id={message.entry} />
							) : (
								preview(message.body)
							)}
						</span>
					</span>
					<Time at={item.at} />
				</a>
			);
		}
		case "task": {
			const { task } = item;
			return (
				<a className="row activity-row" href={taskHref(task.id)}>
					<Avatar principal={task.assignee ?? task.created_by} />
					<span className="activity-body">
						<span className="row-meta">
							<span className="pill">task {task.status}</span>
							{task.assignee ? (
								<span>
									assigned to <span className="who">{task.assignee.handle}</span>
								</span>
							) : (
								<span>unassigned</span>
							)}
							<span>
								created by <span className="who">{task.created_by.handle}</span>
							</span>
						</span>
						<span className="row-title">{task.title}</span>
					</span>
					<Time at={item.at} />
				</a>
			);
		}
	}
}
