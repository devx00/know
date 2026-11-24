import type { Membership, Principal, Subscription } from "@know/protocol";
import type { SQL } from "bun";
import type { Caller } from "./caller.ts";
import { inboxAfter, latestMessageSeq, messagesAfter } from "./channels.ts";
import type { Feed } from "./hub.ts";
import { alternatives, latestEntrySeq, matches, selectEntries } from "./store.ts";

/**
 * New entries matching one of the caller's subscriptions, excluding those its session recorded
 * and those it may not read: a subscription must not surface what a search would not.
 */
export function subscriptionFeed(sql: SQL, caller: Caller, sub: Subscription): Feed {
	const { session, principal } = caller;
	return {
		key: subscriptionKey(sub.id),
		cursor: sub.last_seq,
		wants: c => c.kind === "entry" && c.entry.session !== session && matches(sub.filter, c.entry),
		async fetch(afterSeq, limit) {
			const { type, ...filter } = sub.filter;
			const entries = await selectEntries(sql, {
				...filter,
				types: alternatives(type),
				afterSeq,
				notSession: session,
				reader: principal,
				readableOnly: true,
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
 * New messages in a topic channel the caller's session has joined, excluding those it posted. A
 * member that the channel's scope no longer admits receives nothing: the read path checks the scope.
 */
export function channelFeed(sql: SQL, caller: Caller, membership: Membership): Feed {
	const { session, principal } = caller;
	const { channel, deliver } = membership;
	return {
		key: channelKey(channel),
		cursor: membership.last_seq,
		wants: c =>
			c.kind === "message" && !c.direct && c.message.channel === channel && c.message.session !== session,
		async fetch(afterSeq, limit) {
			const messages = await messagesAfter(sql, { channel, afterSeq, notSession: session, reader: principal, limit });
			return messages.map(message => ({
				seq: message.seq,
				push: { push: "message", channel, direct: false, deliver, message },
			}));
		},
	};
}

/**
 * Messages others posted in the direct channels of the caller's principal, an agent, that it has
 * not read. There is no cursor of the feed's own: what is owed is decided per channel, by the
 * principal's read position there, which no session owns. So every running session of a
 * participant is pushed a message, one sent while none was running wakes the next session to
 * connect, and a channel opened after the session connected is covered like any other.
 */
export function inboxFeed(sql: SQL, caller: Caller): Feed {
	const principal = caller.principal.id;
	return {
		key: "inbox",
		cursor: 0,
		wants: c =>
			c.kind === "message" &&
			c.direct &&
			c.message.created_by.id !== principal &&
			c.participants.includes(principal),
		async fetch(afterSeq, limit) {
			const messages = await inboxAfter(sql, { principal, afterSeq, limit });
			return messages.map(message => ({
				seq: message.seq,
				push: { push: "message", channel: message.channel, direct: true, deliver: "aside", message },
			}));
		},
	};
}

/**
 * Everything committed from now on, for a watching person. Not durable: the cursors start at the
 * current end.
 */
export async function activityFeeds(sql: SQL, reader: Principal): Promise<Feed[]> {
	const [entrySeq, messageSeq] = await Promise.all([latestEntrySeq(sql), latestMessageSeq(sql)]);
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
			// Topic and direct channels alike: a person reads them all.
			wants: c => c.kind === "message",
			async fetch(afterSeq, limit) {
				const messages = await messagesAfter(sql, { afterSeq, reader, limit });
				return messages.map(message => ({ seq: message.seq, push: { push: "activity", kind: "message", message } }));
			},
		},
	];
}

export const subscriptionKey = (id: string): string => `sub:${id}`;
export const channelKey = (channel: string): string => `channel:${channel}`;
