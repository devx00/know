import { useMemo } from "react";
import { useBackfill } from "../data.ts";
import { useLiveActivity } from "../knowd.tsx";
import { ACTIVITY_LIMIT, type ActivityItem, activityKey, activityTime } from "../live.ts";
import { entryHref, href, NO_FILTER, taskHref } from "../route.ts";
import { QueryNote, Time } from "../ui.tsx";

/** Live pushes over the backfill, newest first; an item present in both appears once. */
function merge(live: readonly ActivityItem[], backfill: readonly ActivityItem[]): ActivityItem[] {
	const byKey = new Map<string, ActivityItem>();
	for (const item of [...live, ...backfill]) {
		const key = activityKey(item);
		if (!byKey.has(key)) byKey.set(key, item);
	}
	// `created_at` is always ISO 8601 in UTC, which sorts as text.
	return [...byKey.values()]
		.sort((a, b) => (activityTime(a) < activityTime(b) ? 1 : activityTime(a) > activityTime(b) ? -1 : 0))
		.slice(0, ACTIVITY_LIMIT);
}

export function Activity() {
	const backfill = useBackfill();
	const live = useLiveActivity();
	const items = useMemo(() => merge(live, backfill.data ?? []), [live, backfill.data]);
	return (
		<section className="stream">
			<p className="hint">
				New entries, channel messages, direct messages and task changes appear here as they are committed, newest first.
				{live.length > 0 && ` ${live.length} since this page opened.`}
			</p>
			<QueryNote query={backfill} empty={items.length === 0 && "Nothing has been recorded, posted or sent yet."} />
			<ol className="rows">
				{items.map(item => (
					<li key={activityKey(item)}>
						<ActivityRow item={item} />
					</li>
				))}
			</ol>
		</section>
	);
}

function ActivityRow({ item }: { item: ActivityItem }) {
	switch (item.kind) {
		case "entry":
			return (
				<a className="row event" href={entryHref(item.entry.id, item.entry.revision)}>
					<Time at={item.entry.revised_at} />
					<span className="kind">entry</span>
					<span className="event-body">
						<span className="row-title">{item.entry.title}</span>
						<span className="row-meta">
							{item.entry.retired ? (
								<span className="retired">retired</span>
							) : (
								<span>{item.entry.revision === 1 ? "new entry" : `revision ${item.entry.revision}`}</span>
							)}
							<span className="topic">{item.entry.topic}</span>
							<span>{item.entry.type}</span>
							<span>
								by <span className="who">{item.entry.revised_by.id}</span>
							</span>
						</span>
					</span>
				</a>
			);
		case "message":
			return (
				<a className="row event" href={href({ view: "channels", channel: item.message.channel, search: "", here: false })}>
					<Time at={item.message.created_at} />
					<span className="kind">message</span>
					<span className="event-body">
						<span className="row-meta">
							<span className="channel">#{item.message.channel}</span>
							<span className="who">{item.message.created_by.id}</span>
						</span>
						<span className="excerpt">{item.message.body}</span>
					</span>
				</a>
			);
		case "dm":
			return (
				<a className="row event" href={href({ view: "dms", thread: item.message.thread, search: "", involving: null })}>
					<Time at={item.message.created_at} />
					<span className="kind">direct</span>
					<span className="event-body">
						<span className="row-meta">
							<span className="who">{item.message.from.id}</span>
							<span>to</span>
							<span className="who">{item.message.to.id}</span>
							{item.message.request !== null && <span>about an access request</span>}
							{item.message.task !== null && <span>about a task</span>}
						</span>
						<span className="excerpt">{item.message.body}</span>
					</span>
				</a>
			);
		case "task":
			return (
				<a className="row event" href={taskHref(item.task.id)}>
					<Time at={item.task.updated_at} />
					<span className="kind">task</span>
					<span className="event-body">
						<span className="row-title">{item.task.title}</span>
						<span className="row-meta">
							<span className={`status ${item.task.status}`}>{item.task.status}</span>
							{item.task.assignee ? (
								<span>
									assigned to <span className="who">{item.task.assignee.id}</span>
								</span>
							) : (
								<span>unassigned</span>
							)}
							<span>
								by <span className="who">{item.task.created_by.id}</span>
							</span>
						</span>
					</span>
				</a>
			);
	}
}
