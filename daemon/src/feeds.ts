import type { Membership, Subscription } from "@know/protocol";
import type { SQL } from "bun";
import { messagesAfter } from "./channels.ts";
import type { Feed } from "./hub.ts";
import { matches, selectEntries } from "./store.ts";

/** New entries matching one of `agentId`'s subscriptions, excluding its own. */
export function subscriptionFeed(sql: SQL, agentId: string, sub: Subscription): Feed {
	return {
		key: subscriptionKey(sub.id),
		cursor: sub.last_seq,
		wants: c => c.kind === "entry" && c.entry.created_by.id !== agentId && matches(sub.filter, c.entry),
		async fetch(afterSeq, limit) {
			const entries = await selectEntries(sql, { ...sub.filter, afterSeq, notBy: agentId, order: "log", limit });
			return entries.map(entry => ({
				seq: entry.seq,
				push: { push: "event", sub: sub.id, filter: sub.filter, deliver: sub.deliver, entry },
			}));
		},
	};
}

/** New messages in a channel `agentId` has joined, excluding its own. */
export function channelFeed(sql: SQL, agentId: string, membership: Membership): Feed {
	const { channel, deliver } = membership;
	return {
		key: channelKey(channel),
		cursor: membership.last_seq,
		wants: c => c.kind === "message" && c.message.channel === channel && c.message.created_by.id !== agentId,
		async fetch(afterSeq, limit) {
			const messages = await messagesAfter(sql, { channel, afterSeq, notBy: agentId, limit });
			return messages.map(message => ({ seq: message.seq, push: { push: "message", channel, deliver, message } }));
		},
	};
}

export const subscriptionKey = (id: string): string => `sub:${id}`;
export const channelKey = (channel: string): string => `channel:${channel}`;
