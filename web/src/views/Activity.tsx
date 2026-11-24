import type { ChannelSummary } from "@know/protocol";
import { useMemo } from "react";
import { useBackfill, useChannels } from "../data.ts";
import { useLiveActivity } from "../knowd.tsx";
import { ACTIVITY_LIMIT, type ActivityItem, activityKey, activityTime } from "../live.ts";
import { channelHref, entryHref, taskHref } from "../route.ts";
import { MessagePlace, Problem, QueryNote, Time } from "../ui.tsx";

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
	const channels = useChannels();
	const items = useMemo(() => merge(live, backfill.data ?? []), [live, backfill.data]);
	const byName = useMemo(
		() => new Map(channels.data?.map((channel): [string, ChannelSummary] => [channel.name, channel])),
		[channels.data],
	);
	return (
		<section className="stream">
			<p className="hint">
				New entries, messages in topic and direct channels, and task changes appear here as they are committed, newest
				first.
				{live.length > 0 && ` ${live.length} since this page opened.`}
			</p>
			<QueryNote query={backfill} empty={items.length === 0 && "Nothing has been recorded or posted yet."} />
			<Problem error={channels.error} />
			<ol className="rows">
				{items.map(item => (
					<li key={activityKey(item)}>
						<ActivityRow item={item} channels={byName} />
					</li>
				))}
			</ol>
		</section>
	);
}

/** `channels`: the known channels by name, which tell a direct channel's message from a topic channel's. */
function ActivityRow({ item, channels }: { item: ActivityItem; channels: ReadonlyMap<string, ChannelSummary> }) {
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
		case "message": {
			const channel = channels.get(item.message.channel);
			return (
				<a className="row event" href={channelHref(item.message.channel)}>
					<Time at={item.message.created_at} />
					<span className="kind">{channel?.kind === "direct" ? "direct" : "message"}</span>
					<span className="event-body">
						<span className="row-meta">
							<MessagePlace message={item.message} channel={channel} />
							{item.message.request !== null && <span>about an access request</span>}
							{item.message.task !== null && <span>about a task</span>}
						</span>
						<span className="excerpt">{item.message.body}</span>
					</span>
				</a>
			);
		}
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
