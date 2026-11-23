import type { Membership, Principal, Subscription } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { latestMessageSeq, messagesAfter } from "./channels.ts";
import { directAfter, inboxAfter, inboxCursor, latestDirectSeq } from "./dms.ts";
import type { Feed } from "./hub.ts";
import { latestEntrySeq, matches, selectEntries } from "./store.ts";

/**
 * New entries matching one of the caller's subscriptions, excluding those its session recorded.
 * Entries outside the caller's scope arrive as stubs: the read path decides that, not this feed.
 */
export function subscriptionFeed(sql: SQL, caller: Caller, sub: Subscription): Feed {
	const { session, principal } = caller;
	return {
		key: subscriptionKey(sub.id),
		cursor: sub.last_seq,
		wants: c => c.kind === "entry" && c.entry.session !== session && matches(sub.filter, c.entry),
		async fetch(afterSeq, limit) {
			const entries = await selectEntries(sql, {
				...sub.filter,
				afterSeq,
				notSession: session,
				reader: principal,
				order: "log",
				limit,
			});
			return entries.map(entry => ({
				seq: entry.seq,
				push: { push: "event", sub: sub.id, filter: sub.filter, deliver: sub.deliver, entry },
			}));
		},
	};
}

/**
 * New messages in a channel the caller's session has joined, excluding those it posted. A member
 * that the channel's scope no longer admits receives nothing: the read path checks the scope.
 */
export function channelFeed(sql: SQL, caller: Caller, membership: Membership): Feed {
	const { session, principal } = caller;
	const { channel, deliver } = membership;
	return {
		key: channelKey(channel),
		cursor: membership.last_seq,
		wants: c => c.kind === "message" && c.message.channel === channel && c.message.session !== session,
		async fetch(afterSeq, limit) {
			const messages = await messagesAfter(sql, { channel, afterSeq, notSession: session, reader: principal, limit });
			return messages.map(message => ({ seq: message.seq, push: { push: "message", channel, deliver, message } }));
		},
	};
}

/**
 * Direct messages to the caller's principal. The cursor belongs to the principal, not the session:
 * every running session of the recipient is pushed a message, and one sent while none was running
 * wakes the next session to connect.
 */
export async function inboxFeed(sql: SQL, caller: Caller): Promise<Feed> {
	const principal = caller.principal.id;
	return {
		key: "dm:inbox",
		cursor: await inboxCursor(sql, principal),
		wants: c => c.kind === "dm" && c.message.to.id === principal,
		async fetch(afterSeq, limit) {
			const messages = await inboxAfter(sql, { principal, afterSeq, limit });
			return messages.map(message => ({ seq: message.seq, push: { push: "dm", deliver: "aside", message } }));
		},
	};
}

/**
 * Everything committed from now on, for a watching person. Not durable: the cursors start at the
 * current end.
 */
export async function activityFeeds(sql: SQL, reader: Principal): Promise<Feed[]> {
	const [entrySeq, messageSeq, directSeq] = await Promise.all([
		latestEntrySeq(sql),
		latestMessageSeq(sql),
		latestDirectSeq(sql),
	]);
	return [
		{
			key: "watch:entries",
			cursor: entrySeq,
			wants: c => c.kind === "entry",
			async fetch(afterSeq, limit) {
				const entries = await selectEntries(sql, { afterSeq, reader, order: "log", limit });
				return entries.flatMap(entry =>
					// A person is in every scope, so nothing is restricted; the check only narrows the type.
					entry.restricted ? [] : [{ seq: entry.seq, push: { push: "activity", kind: "entry", entry } }],
				);
			},
		},
		{
			key: "watch:messages",
			cursor: messageSeq,
			wants: c => c.kind === "message",
			async fetch(afterSeq, limit) {
				const messages = await messagesAfter(sql, { afterSeq, reader, limit });
				return messages.map(message => ({ seq: message.seq, push: { push: "activity", kind: "message", message } }));
			},
		},
		{
			key: "watch:dms",
			cursor: directSeq,
			wants: c => c.kind === "dm",
			async fetch(afterSeq, limit) {
				const messages = await directAfter(sql, { afterSeq, limit });
				return messages.map(message => ({ seq: message.seq, push: { push: "activity", kind: "dm", message } }));
			},
		},
	];
}

export const subscriptionKey = (id: string): string => `sub:${id}`;
export const channelKey = (channel: string): string => `channel:${channel}`;
