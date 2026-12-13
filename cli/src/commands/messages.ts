/**
 * Agents and channels. Messaging is channels only: a topic channel has a name and a purpose, and a
 * direct channel is simply the one between some principals (and the people their agents work for).
 */
import { type ChannelSummary, isUuid, REMOVAL_PROTOCOL } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Client } from "../client.ts";
import type { Context } from "../context.ts";
import { channelBlock, listing, messageLine, partyNames, principalBlock, removedLine } from "../format.ts";
import { given, limitFlag, PRINCIPAL_FORMS, SELECTORS, scopeFlag, seeing, sharedEntries } from "./shared.ts";

const KINDS = ["direct", "topic"] as const;

const PRINCIPALS =
	"one or several principals separated by commas, each by address, handle or id, e.g. `@sam`, `@api` or `@sam,@infra/review` (`know resolve` shows whom one names)";
const CHANNEL_OR_PRINCIPALS = {
	name: "channel",
	description: `A channel's name, or for the direct channel with them: ${PRINCIPALS}. A bare word is a channel's name here: write a project's main agent as \`@api\`.`,
} as const;
const BEFORE = { name: "before", kind: "integer", value: "seq", description: "The messages before this one (its `#` number) instead of the latest." } as const;
const SHARING =
	"Readers see the entry's title and type under the message, and read it with `know get`. Sharing gives nobody access: to whoever may not read the entry it shows as restricted.";
const ENTRY = {
	name: "entry",
	kind: "string",
	value: "id",
	description: "Share this knowledge entry with the message; the text is then optional. `know share` is the short form.",
} as const;

async function agents(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const text = input.optionalArg("filter");
	const principals = await knowd.request({ op: "principal.list", text });
	const handles = new Map(principals.map(principal => [principal.id, principal.handle]));
	// An agent names its owner by id, and a filter may have left the owner out of what was listed.
	if (!ctx.json && text !== undefined && principals.some(principal => principal.owner !== null && !handles.has(principal.owner))) {
		for (const principal of await knowd.request({ op: "principal.list" })) handles.set(principal.id, principal.handle);
	}
	const ids = input.on("ids");
	ctx.show(principals, () =>
		listing(
			principals.map(principal => {
				// The person a remote agent works for is known here only if that instance showed them too.
				const owner = principal.owner === null ? null : (handles.get(principal.owner) ?? (principal.home === null ? principal.owner : null));
				return principalBlock(principal, owner, ids);
			}),
			"Nobody matches.",
			"\n",
		),
	);
}

async function agentsRename(ctx: Context, input: Input): Promise<void> {
	const named = input.arg("principal");
	const knowd = await ctx.knowd();
	const principal = await knowd.request({ op: "principal.rename", principal: named, handle: input.arg("handle") });
	ctx.show(principal, () => {
		const follow =
			principal.id === knowd.hello.principal.id
				? `That is you: set \`user.name\` to match (\`know config set --global user.name ${principal.name}\`), or your next command acts as a new person with the old handle.`
				: "Its sessions still declare the handle they are configured with: change the project or agent name they connect as, or the next one becomes a new principal with the old handle.";
		return `${named} is now ${principal.handle} (id ${principal.id}). What it wrote, takes part in and was granted stays with it.\n${follow}`;
	});
}

/**
 * Whether a reference that could be a channel's name names principals instead: an address starts
 * with `@`, a handle of several parts has a `/` or an `@`, none of which a channel name can; an id
 * is a UUID. Several are separated by commas. A bare word is a channel.
 */
function namesPrincipals(reference: string): boolean {
	return reference.includes(",") || reference.includes("/") || reference.includes("@") || isUuid(reference.trim());
}

/** The direct channel between the caller and the principals `to` names, made if there is none yet. */
function directWith(knowd: Client, to: string): Promise<ChannelSummary> {
	const ids = to
		.split(",")
		.map(id => id.trim())
		.filter(id => id !== "");
	return seeing(knowd, ids, () => knowd.request({ op: "channel.direct", with: ids }));
}

/** The name of the channel a reference stands for: itself, or the direct channel with the principals it lists. */
async function channelName(knowd: Client, reference: string): Promise<string> {
	return namesPrincipals(reference) ? (await directWith(knowd, reference)).name : reference;
}

/** Whether the principal `party` is the one `reference` names: by handle, by id, or as `@handle`. */
function names(party: ChannelSummary["participants"][number], reference: string): boolean {
	const wanted = reference.replace(/^@/, "");
	return party.handle === wanted || party.id === wanted;
}

/**
 * The conversation a reference stands for, without opening one: a channel's name as it is, or
 * the direct channel already there between the principals it lists. What is observed is above
 * all a conversation of one's agents, which one is no party to, and `channel.direct` would open
 * a conversation between the caller and those named instead of finding it.
 */
export async function existingChannel(knowd: Client, reference: string): Promise<string> {
	if (!namesPrincipals(reference)) return reference;
	const wanted = reference
		.split(",")
		.map(one => one.trim())
		.filter(one => one !== "");
	const direct = await knowd.request({ op: "channel.list", kind: "direct" });
	const holding = direct.filter(channel => wanted.every(one => channel.participants.some(party => names(party, one))));
	// The conversation between exactly those named, where there is one: a wider one that holds
	// them among others is a different conversation and is named by naming all of it.
	const exact = holding.filter(channel => channel.participants.length === wanted.length);
	const found = exact.length > 0 ? exact : holding;
	const [channel] = found;
	if (!channel) {
		throw new UsageError(
			`no conversation between ${wanted.join(", ")}: \`know channels list --direct\` shows the ones there are, and observing is for the conversations of your agents, which you can name by their channel instead.`,
		);
	}
	if (found.length > 1) {
		throw new UsageError(
			`${wanted.join(", ")} take part in several conversations (${found.map(one => one.name).join(", ")}): name the one you mean by its channel.`,
		);
	}
	return channel.name;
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
	const shared = await sharedEntries(ctx, knowd, messages);
	ctx.show(messages, () => listing(messages.map(message => messageLine(message, shared)), `No messages in ${channel}.`, "\n"));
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
	const shared = await sharedEntries(ctx, knowd, messages);
	ctx.show(messages, () => listing(messages.map(message => messageLine(message, shared)), "No messages match.", "\n"));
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

/** What the message says: its text, which only a shared entry makes optional. */
function bodyOf(input: Input, entry: string | undefined): string {
	const body = input.optionalArg("text") ?? "";
	if (body.trim() === "" && entry === undefined) throw new UsageError("Give the message's text, or --entry <id> to share a knowledge entry, or both.");
	return body;
}

/** Posts as the caller: in the topic channel `reference` names, or with `direct` in the direct channel with the principals it lists. */
async function post(ctx: Context, reference: string, direct: boolean, body: string, entry: string | undefined): Promise<void> {
	const knowd = await ctx.knowd();
	const me = knowd.hello.principal;
	const sharing = entry === undefined ? "" : `, sharing entry ${entry}`;
	if (!direct) {
		const posted = await knowd.request({ op: "channel.post", channel: reference, body, entry });
		ctx.show(posted, () => `Posted in ${reference} as ${me.handle} (#${posted.seq})${sharing}${posted.warning === undefined ? "" : `\n${posted.warning}`}`);
		return;
	}
	const channel = await directWith(knowd, reference);
	const posted = await knowd.request({ op: "channel.post", channel: channel.name, body, entry });
	// A linked instance that could not be reached gets the message when it is back.
	const waiting = posted.undelivered ?? [];
	const peers = waiting.length === 0 ? [] : await knowd.request({ op: "peer.list" });
	ctx.show({ channel, ...posted }, () => {
		const others = partyNames(channel.participants, me.id);
		const sent = `Sent as ${me.handle} to ${others.join(", ")} (#${posted.seq} in ${channel.name})${sharing}`;
		// What was posted is kept and read later: the warning says nobody is reading it now, not that it failed.
		const nobody = posted.warning === undefined ? "" : `\n${posted.warning}`;
		if (waiting.length === 0) return `${sent}${nobody}`;
		const names = waiting.map(id => peers.find(peer => peer.id === id)?.name ?? id);
		return `${sent}${nobody}\nNot delivered yet: ${names.join(", ")} could not be reached. The message is posted here and goes out when ${names.length === 1 ? "that instance is" : "those instances are"} back (\`know peers\` shows what waits).`;
	});
}

async function channelsPost(ctx: Context, input: Input): Promise<void> {
	const channel = input.arg("channel");
	if (namesPrincipals(channel)) {
		throw new UsageError(`\`${channel}\` names principals, not a channel. To message them directly: know message ${channel} <text>`);
	}
	const entry = input.text("entry");
	await post(ctx, channel, false, bodyOf(input, entry), entry);
}

async function share(ctx: Context, input: Input): Promise<void> {
	const channel = input.arg("channel");
	await post(ctx, channel, namesPrincipals(channel), input.optionalArg("text") ?? "", input.arg("entry"));
}

async function messageRemove(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	// A knowd that does not know the op answers with the shape its request union takes, which says
	// nothing to a person: what is wrong is the daemon's age, so that is what is said.
	const spoken = knowd.hello.protocol.version;
	if (spoken < REMOVAL_PROTOCOL) {
		throw new UsageError(
			`This knowd speaks version ${spoken} of the client protocol and removing a message takes version ${REMOVAL_PROTOCOL}: it is too old for \`know message remove\`. Update knowd and try again.`,
		);
	}
	const removed = await knowd.request({ op: "message.remove", id: input.arg("id") });
	ctx.show(removed, () => `Removed. In its place readers see: ${removedLine(removed)}`);
}

/**
 * Stops, or takes up again, observing a conversation of the person's agents: one they read along
 * in without taking part. Writing in such a conversation starts it, so the command is mostly used
 * to stop. Principals name the conversation that is already there ({@link existingChannel}):
 * opening one between the caller and them is the opposite of what was asked for.
 */
async function channelsObserve(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const channel = await existingChannel(knowd, input.arg("channel"));
	const observing = !input.on("stop");
	const now = await knowd.request({ op: "channel.observe", channel, observing });
	ctx.show(now, () =>
		observing
			? `You are observing ${partyNames(now.participants).join(", ")}: what is posted there is delivered to you and counts as unread.`
			: `You no longer observe ${partyNames(now.participants).join(", ")}: you can still read it, and writing in it starts observing again.`,
	);
}

async function channelsRescope(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const channel = await knowd.request({ op: "channel.scope", channel: input.arg("channel"), scope: [...input.rest] });
	ctx.show(channel, () => `Scope of ${channel.name} is now ${channel.scope.join(", ")}`);
}

async function message(ctx: Context, input: Input): Promise<void> {
	const entry = input.text("entry");
	// Whatever is given here names principals: a bare word is a project's main agent or a person, never a channel.
	await post(ctx, input.arg("to"), true, bodyOf(input, entry), entry);
}

export const MESSAGES: readonly Command[] = [
	{
		path: ["agents"],
		summary: "List the agents and people knowd has seen: who is online, and for each connected session what it is doing and for how long.",
		details:
			"A session is `working` (a turn is running), `waiting` (it cannot go on until something happens: an answer, a reply, a task) or `idle`, with what it is working on or waiting for when its client says. Also shown: whom an agent works for, and which sessions run a work queue.\n\nA principal is listed by its handle: `<project>` for a project's main agent, `<project>/<name>` for its other agents, `user/<name>` for people. A handle can be renamed (`know agents rename`). Its id is a UUID that never changes; --ids shows it, and every command that takes a principal takes either, or an address (`know resolve`).\n\nThe agents and people of linked instances that are known here are listed too, with `@<instance>` after the handle, and when this instance last heard of them. `know peers agents <instance>` asks a linked instance who it lets you see and what they are doing now.",
		args: [{ name: "filter", description: "Only those whose handle, or what one of their sessions was working on, contains this.", optional: true }],
		flags: [{ name: "ids", kind: "boolean", description: "Show each principal's id (a UUID) under its handle." }],
		run: agents,
	},
	{
		path: ["agents", "rename"],
		summary: "Give a principal another handle; its id, and with it everything it wrote, takes part in or was granted, stays.",
		details:
			"You may rename anyone. A person stays `user/<name>`; an agent may get another project, another name within it, or both (`<project>` alone makes it that project's main agent), and with another project it is that project's `<project>/*` selectors that admit it from then on. Scopes, groups and grants that name exactly the old handle are rewritten to the new one. Refused when another principal has the handle, or when the name is taken: people's names and project names share one namespace.\n\nSessions still say who they are by project and name, so one that declares the old handle afterwards becomes a new principal: the configuration of whatever connects as it (for you, `user.name`) has to follow the rename.",
		args: [
			{ name: "principal", description: `Who to rename: ${PRINCIPAL_FORMS}.` },
			{ name: "handle", description: "The new handle: `<project>` or `<project>/<name>` for an agent, `user/<name>` for a person." },
		],
		run: agentsRename,
	},
	{
		path: ["message"],
		summary: "Message principals directly, as yourself.",
		details:
			`The message goes to the direct channel between you and them, which is made if there is none yet. The people their agents work for are no party to it; they can read it and may answer as themselves. Recipients see it as written by you (\`user/<user.name>\`), not by an agent.\n\nA message to a person (\`@sam\`) is one conversation wherever they are: it is delivered to every linked instance known for them, what they read on one is read on all, and an answer from any of them is theirs. It waits in their inbox there (\`know inbox\` shows yours). \`@sam:laptop\` names the same person when they have a person key (\`know person\`). An address that fits several people is refused with the list to choose from.\n\nWith --entry the message shares a knowledge entry. ${SHARING}\n\nE.g. \`know message @sam "Lunch?"\`, \`know message @api "The staging database moved."\`, \`know message @sam:laptop/api,@infra/review "Release is on hold."\`.`,
		args: [
			{ name: "to", description: `Who to: ${PRINCIPALS}.` },
			{ name: "text", description: "The message; may be left out with --entry.", optional: true, text: true },
		],
		flags: [ENTRY],
		run: message,
	},
	{
		path: ["share"],
		summary: "Share a knowledge entry in a channel or with principals directly, as yourself.",
		details: `The same as \`know channels post --entry\` and \`know message --entry\`, whichever the second argument calls for. ${SHARING}\n\nE.g. \`know share <id> deploys\`, or \`know share <id> @api,@infra/review "this is why the job fails"\`.`,
		args: [
			{ name: "entry", description: "The entry's id (`know search` finds it). It must be one you may read." },
			CHANNEL_OR_PRINCIPALS,
			{ name: "text", description: "What to say about it.", optional: true, text: true },
		],
		run: share,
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
		details:
			"Showing the latest messages marks this channel, and no other, as read up to the newest one shown. Older pages (--before) change nothing.\n\nA message that shares a knowledge entry has the entry under it: title, type and id (`know get <id>` reads it), or that it is restricted.",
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
		details: `With --entry the message shares a knowledge entry. ${SHARING}`,
		args: [
			{ name: "channel", description: "The channel's name (`know channels list`). For principals, use `know message`." },
			{ name: "text", description: "The message; may be left out with --entry.", optional: true, text: true },
		],
		flags: [ENTRY],
		run: channelsPost,
	},
	{
		path: ["message", "remove"],
		summary: "Remove a message from a channel: its text goes, and who removed it is shown in its place.",
		details:
			"For a message that should not stay: a hostile one, or one that was sent by mistake. The text is deleted on this instance; who removed it and when stay, so readers see that something was removed rather than a gap. It is left out of search and of the previews in `know channels list`, and a delivery that has not gone out yet is dropped. A removal does not cross: a linked instance in the conversation is told that it was removed here and by whom, and keeps its own copy until someone there removes it; one too old to know `message.remove` is not even told. Only you, a person, may remove one, whoever wrote it. It cannot be undone.",
		args: [{ name: "id", description: "The message's id, as `know channels show --json` and `know channels search --json` give it." }],
		run: messageRemove,
	},
	{
		path: ["channels", "observe"],
		summary: "Stop observing a conversation of your agents, or take it up again.",
		details:
			"You read every conversation of your agents and are no party to any of them: nothing in one is delivered to you or counts as unread. Writing in one makes you observe it from then on, so that the answers reach you; this stops that again (--stop), or takes it up without writing, from then on and no further back.\n\nWho takes part never changes, so the conversation keeps its name and its history either way — which is why stopping works for a conversation you are a party to as well, as long as an agent of yours is in it and two others are left talking to each other. Naming principals finds the conversation between them that is already there; it opens none.",
		args: [CHANNEL_OR_PRINCIPALS],
		flags: [{ name: "stop", kind: "boolean", description: "Stop observing it: read it and nothing more." }],
		run: channelsObserve,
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
