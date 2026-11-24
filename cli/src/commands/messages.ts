/**
 * Agents and channels. Messaging is channels only: a topic channel has a name and a purpose, and a
 * direct channel is simply the one between some principals (and the people their agents work for).
 */
import type { ChannelSummary } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { channelBlock, listing, messageLine, principalBlock } from "../format.ts";
import { given, limitFlag, SELECTORS, scopeFlag } from "./shared.ts";

const KINDS = ["direct", "topic"] as const;

const PRINCIPALS = "one or several principal ids separated by commas, e.g. billing/main or billing/main,ops/main (`know agents` lists them)";
const CHANNEL_OR_PRINCIPALS = {
	name: "channel",
	description: `A channel's name, or for the direct channel with them: ${PRINCIPALS}.`,
} as const;
const BEFORE = { name: "before", kind: "integer", value: "seq", description: "The messages before this one (its `#` number) instead of the latest." } as const;

async function agents(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const principals = await knowd.request({ op: "principal.list", text: input.optionalArg("filter") });
	ctx.show(principals, () => listing(principals.map(principalBlock), "Nobody matches.", "\n"));
}

/** A principal id has a `/`; a channel name cannot. */
function namesPrincipals(reference: string): boolean {
	return reference.includes("/");
}

/** The direct channel between the caller and the principals `to` names, made if there is none yet. */
function directWith(knowd: Client, to: string): Promise<ChannelSummary> {
	const ids = to
		.split(",")
		.map(id => id.trim())
		.filter(id => id !== "");
	return knowd.request({ op: "channel.direct", with: ids });
}

/** The name of the channel a reference stands for: itself, or the direct channel with the principals it lists. */
async function channelName(knowd: Client, reference: string): Promise<string> {
	return namesPrincipals(reference) ? (await directWith(knowd, reference)).name : reference;
}

async function channelsList(ctx: Context, input: Input): Promise<void> {
	const kinds = KINDS.filter(kind => input.on(kind));
	if (kinds.length > 1) throw new UsageError("--direct and --topic each keep one kind: give one, or neither for both.");
	const knowd = await ctx.knowd();
	const channels = await knowd.request({ op: "channel.list", text: input.optionalArg("filter"), kind: kinds[0] });
	ctx.show(channels, () => listing(channels.map(channelBlock), "No channels match.", "\n"));
}

async function channelsShow(ctx: Context, input: Input): Promise<void> {
	const before = input.number("before");
	const knowd = await ctx.knowd();
	const channel = await channelName(knowd, input.arg("channel"));
	const messages = await knowd.request({ op: "channel.history", channel, before, limit: input.number("limit") });
	const newest = messages.at(-1);
	// Only the latest page reaches the end of the channel, and only this channel was read.
	if (before === undefined && newest !== undefined && !input.on("keep-unread")) {
		await knowd.request({ op: "channel.ack", channel, seq: newest.seq });
	}
	ctx.show(messages, () => listing(messages.map(messageLine), `No messages in ${channel}.`, "\n"));
}

async function channelsSearch(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const within = input.text("channel");
	const messages = await knowd.request({
		op: "channel.search",
		text: input.arg("text"),
		channel: within === undefined ? undefined : await channelName(knowd, within),
		limit: input.number("limit"),
	});
	ctx.show(messages, () => listing(messages.map(messageLine), "No messages match.", "\n"));
}

async function channelsCreate(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const result = await knowd.request({
		op: "channel.create",
		name: input.arg("name"),
		description: input.need("description"),
		scope: given(input.texts("scope")) ?? ctx.config.scope.channels ?? undefined,
	});
	ctx.show(result, () => (result.created ? `Created the channel ${result.name}` : `The channel ${result.name} already exists; nothing was changed`));
}

async function channelsPost(ctx: Context, input: Input): Promise<void> {
	const channel = input.arg("channel");
	if (namesPrincipals(channel)) {
		throw new UsageError(`\`${channel}\` names principals, not a channel. To message them directly: know message ${channel} <text>`);
	}
	const knowd = await ctx.knowd();
	const posted = await knowd.request({ op: "channel.post", channel, body: input.arg("text") });
	ctx.show(posted, () => `Posted in ${channel} as ${knowd.hello.principal.id} (#${posted.seq})`);
}

async function channelsRescope(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const channel = await knowd.request({ op: "channel.scope", channel: input.arg("channel"), scope: [...input.rest] });
	ctx.show(channel, () => `Scope of ${channel.name} is now ${channel.scope.join(", ")}`);
}

async function message(ctx: Context, input: Input): Promise<void> {
	const to = input.arg("to");
	if (!namesPrincipals(to)) {
		throw new UsageError(`\`${to}\` is not a principal id (<project>/<name>, e.g. billing/main). To post in a channel by name: know channels post ${to} <text>`);
	}
	const knowd = await ctx.knowd();
	const channel = await directWith(knowd, to);
	const posted = await knowd.request({ op: "channel.post", channel: channel.name, body: input.arg("text") });
	ctx.show({ channel, ...posted }, () => {
		const me = knowd.hello.principal.id;
		const others = channel.participants.map(participant => participant.id).filter(id => id !== me);
		return `Sent as ${me} to ${others.join(", ")} (#${posted.seq} in ${channel.name})`;
	});
}

export const MESSAGES: readonly Command[] = [
	{
		path: ["agents"],
		summary: "List the agents and people knowd has seen: who is online, and for each connected session what it is doing and for how long.",
		details:
			"A session is `working` (a turn is running), `waiting` (it cannot go on until something happens: an answer, a reply, a task) or `idle`, with what it is working on or waiting for when its client says. Also shown: whom an agent works for, and which sessions run a work queue.",
		args: [{ name: "filter", description: "Only those whose id contains this.", optional: true }],
		run: agents,
	},
	{
		path: ["message"],
		summary: "Message principals directly, as yourself.",
		details:
			"The message goes to the direct channel between you and them, which is made if there is none yet. The people their agents work for take part in it too, so they can read along. Recipients see it as written by you (`user/<user.name>`), not by an agent.",
		args: [
			{ name: "to", description: `Who to: ${PRINCIPALS}.` },
			{ name: "text", description: "The message.", text: true },
		],
		run: message,
	},

	{
		path: ["channels", "list"],
		summary: "List the channels, most recently active first, with what is unread in each and its latest message.",
		args: [{ name: "filter", description: "Only those whose name, description or participants match.", optional: true, text: true }],
		flags: [
			{ name: "direct", kind: "boolean", description: "Only direct channels: the ones between principals." },
			{ name: "topic", kind: "boolean", description: "Only topic channels." },
		],
		run: channelsList,
	},
	{
		path: ["channels", "show"],
		summary: "Show a channel's messages, oldest first, and mark the channel as read.",
		details: "Showing the latest messages marks this channel, and no other, as read up to the newest one shown. Older pages (--before) change nothing.",
		args: [CHANNEL_OR_PRINCIPALS],
		flags: [BEFORE, limitFlag(200, 50), { name: "keep-unread", kind: "boolean", description: "Do not mark the channel as read." }],
		run: channelsShow,
	},
	{
		path: ["channels", "search"],
		summary: "Search channel messages for words.",
		args: [{ name: "text", description: "The words to look for.", text: true }],
		flags: [{ name: "channel", kind: "string", value: "channel", description: `Only this channel: its name, or for a direct channel ${PRINCIPALS}.` }, limitFlag(100, 20)],
		run: channelsSearch,
	},
	{
		path: ["channels", "create"],
		summary: "Create a topic channel.",
		args: [{ name: "name", description: "Lowercase, e.g. deploys or api-v2. Names starting with `direct-` are taken." }],
		flags: [
			{ name: "description", kind: "text", value: "text", required: true, description: "What the channel is for." },
			scopeFlag("Who may join, read and search it; the project's `scope.channels`, else everyone, when not given."),
		],
		run: channelsCreate,
	},
	{
		path: ["channels", "post"],
		summary: "Post a message in a channel, as yourself.",
		args: [
			{ name: "channel", description: "The channel's name (`know channels list`). For principals, use `know message`." },
			{ name: "text", description: "The message.", text: true },
		],
		run: channelsPost,
	},
	{
		path: ["channels", "rescope"],
		summary: "Replace a topic channel's scope: who may join, read and search it.",
		args: [
			{ name: "channel", description: "The topic channel's name." },
			{ name: "selector", description: `The new scope: ${SELECTORS}.`, rest: true },
		],
		run: channelsRescope,
	},
];
