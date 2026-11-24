/**
 * Agents, channels, and the live stream of everything that happens. Messaging is channels only: a
 * topic channel has a name and a purpose, and a direct channel is simply the one between some
 * principals (and the people their agents work for).
 */
import type { ChannelSummary, Message, ServerPush } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import { type Client, Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { channelBlock, dim, entryBlock, isDirect, listing, messageLine, principalBlock, taskLine } from "../format.ts";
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

/** The channel a reference stands for: the name itself, or the direct channel with the principals it lists. */
async function channelOf(knowd: Client, reference: string): Promise<{ name: string; summary: ChannelSummary | null }> {
	if (!namesPrincipals(reference)) return { name: reference, summary: null };
	const summary = await directWith(knowd, reference);
	return { name: summary.name, summary };
}

/**
 * Reading the latest of a direct channel one takes part in acknowledges it; otherwise knowd would
 * push those messages again to every later run. The cursor is one for all of a principal's direct
 * channels, so this also covers older messages in the others.
 */
async function markRead(knowd: Client, channel: string, known: ChannelSummary | null, messages: readonly Message[]): Promise<void> {
	const me = knowd.hello.principal.id;
	const newest = messages.findLast(message => message.created_by.id !== me);
	if (!isDirect(channel) || newest === undefined) return;
	const summary = known ?? (await knowd.request({ op: "channel.list", kind: "direct" })).find(candidate => candidate.name === channel);
	if (summary !== undefined && summary.joined && summary.unread > 0) await knowd.request({ op: "channel.ack", channel, seq: newest.seq });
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
	const channel = await channelOf(knowd, input.arg("channel"));
	const messages = await knowd.request({ op: "channel.history", channel: channel.name, before, limit: input.number("limit") });
	if (before === undefined) await markRead(knowd, channel.name, channel.summary, messages);
	ctx.show(messages, () => listing(messages.map(messageLine), `No messages in ${channel.name}.`, "\n"));
}

async function channelsSearch(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const within = input.text("channel");
	const messages = await knowd.request({
		op: "channel.search",
		text: input.arg("text"),
		channel: within === undefined ? undefined : (await channelOf(knowd, within)).name,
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

async function watch(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	// A message of a direct channel one takes part in arrives twice: as activity, and addressed to this person.
	const shown = new Set<string>();
	const print = (id: string | null, push: ServerPush, text: () => string): void => {
		if (id !== null) {
			if (shown.has(id)) return;
			shown.add(id);
		}
		ctx.print(ctx.json ? JSON.stringify(push) : text());
	};
	knowd.onPush(push => {
		switch (push.push) {
			case "activity":
				if (push.kind === "entry") print(null, push, () => `${dim("entry")} ${entryBlock(push.entry)}`);
				else if (push.kind === "message") print(push.message.id, push, () => messageLine(push.message));
				else print(null, push, () => `${dim(`task ${push.task.status}`)} ${taskLine(push.task)}`);
				break;
			case "message":
				print(push.message.id, push, () => messageLine(push.message));
				// Shown, so not to be sent again. An acknowledgement that fails only means knowd sends it once more.
				knowd.request({ op: "channel.ack", channel: push.channel, seq: push.message.seq }).catch(() => {});
				break;
			case "event":
				// The command line has no subscriptions.
				break;
		}
	});
	await knowd.request({ op: "watch" });
	ctx.note(`Watching knowd at ${knowd.url} as ${knowd.hello.principal.id}. Ctrl-C stops.`);
	const interrupted = Promise.withResolvers<null>();
	process.once("SIGINT", () => interrupted.resolve(null));
	process.once("SIGTERM", () => interrupted.resolve(null));
	const lost = await Promise.race([knowd.ended, interrupted.promise]);
	if (lost !== null) throw new Unreachable(lost);
}

export const MESSAGES: readonly Command[] = [
	{
		path: ["agents"],
		summary: "List the agents and people knowd has seen: who is online, what they work on, whom they work for, who runs a work queue.",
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
		summary: "List the channels, most recently active first: topic channels, and the direct ones between principals.",
		args: [{ name: "filter", description: "Only those whose name, description or participants match.", optional: true, text: true }],
		flags: [
			{ name: "direct", kind: "boolean", description: "Only direct channels." },
			{ name: "topic", kind: "boolean", description: "Only topic channels." },
		],
		run: channelsList,
	},
	{
		path: ["channels", "show"],
		summary: "Show a channel's messages, oldest first.",
		details:
			"Showing the latest messages of a direct channel you take part in marks them as read, together with any older unread ones in your other direct channels (knowd keeps one position for all of them).",
		args: [CHANNEL_OR_PRINCIPALS],
		flags: [BEFORE, limitFlag(200, 50)],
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

	{
		path: ["watch"],
		summary: "Stream new entries, channel messages (direct ones included) and task changes as they happen, until interrupted.",
		details: "With --json, one JSON object per line. Direct messages to you that were waiting are shown first and marked as read.",
		run: watch,
	},
];
