import type { Membership, Subscription } from "@know/protocol";
import type { SQL } from "bun";
import { latestMessageSeq, messagesAfter } from "./channels.ts";
import type { Feed } from "./hub.ts";
import { latestEntrySeq, matches, selectEntries } from "./store.ts";

/** New entries matching one of `session`'s subscriptions, excluding those it recorded itself. */
export function subscriptionFeed(sql: SQL, session: string, sub: Subscription): Feed {
	return {
		key: subscriptionKey(sub.id),
		cursor: sub.last_seq,
		wants: c => c.kind === "entry" && c.entry.session !== session && matches(sub.filter, c.entry),
		async fetch(afterSeq, limit) {
			const entries = await selectEntries(sql, { ...sub.filter, afterSeq, notSession: session, order: "log", limit });
			return entries.map(entry => ({
				seq: entry.seq,
				push: { push: "event", sub: sub.id, filter: sub.filter, deliver: sub.deliver, entry },
			}));
		},
	};
}

/** New messages in a channel `session` has joined, excluding those it posted itself. */
export function channelFeed(sql: SQL, session: string, membership: Membership): Feed {
	const { channel, deliver } = membership;
	return {
		key: channelKey(channel),
		cursor: membership.last_seq,
		wants: c => c.kind === "message" && c.message.channel === channel && c.message.session !== session,
		async fetch(afterSeq, limit) {
			const messages = await messagesAfter(sql, { channel, afterSeq, notSession: session, limit });
			return messages.map(message => ({ seq: message.seq, push: { push: "message", channel, deliver, message } }));
		},
	};
}

/** Everything committed from now on, for a watching connection. Not durable: the cursors start at the current end. */
export async function activityFeeds(sql: SQL): Promise<Feed[]> {
	const [entrySeq, messageSeq] = await Promise.all([latestEntrySeq(sql), latestMessageSeq(sql)]);
	return [
		{
			key: "watch:entries",
			cursor: entrySeq,
			wants: c => c.kind === "entry",
			async fetch(afterSeq, limit) {
				const entries = await selectEntries(sql, { afterSeq, order: "log", limit });
				return entries.map(entry => ({ seq: entry.seq, push: { push: "activity", kind: "entry", entry } }));
			},
		},
		{
			key: "watch:messages",
			cursor: messageSeq,
			wants: c => c.kind === "message",
			async fetch(afterSeq, limit) {
				const messages = await messagesAfter(sql, { afterSeq, limit });
				return messages.map(message => ({ seq: message.seq, push: { push: "activity", kind: "message", message } }));
			},
		},
	];
}

export const subscriptionKey = (id: string): string => `sub:${id}`;
export const channelKey = (channel: string): string => `channel:${channel}`;
