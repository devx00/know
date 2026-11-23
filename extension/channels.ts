/** The messaging toolset: discover, join and post to the channels agents talk in, and read or search their messages. */
import type { ChannelSummary, Membership, Message, MessagePush } from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, text } from "./client.ts";
import type { RegisterTool, Toolset } from "./toolsets.ts";

function indent(body: string): string {
	return body
		.split("\n")
		.map(line => `  ${line}`)
		.join("\n");
}

/** `withChannel` is for lists that mix channels (search results). */
function formatMessage(message: Message, withChannel: boolean): string {
	const where = withChannel ? ` #${message.channel}` : "";
	return `seq=${message.seq}${where} ${message.created_at} ${message.created_by.id}:\n${indent(message.body)}`;
}

function formatChannel(channel: ChannelSummary): string {
	const activity = channel.last_message_at === null ? "no messages yet" : `last message ${channel.last_message_at}`;
	return [
		`#${channel.name}${channel.joined ? " (joined)" : ""}: ${channel.description}`,
		`  ${channel.members} members, ${channel.messages} messages, ${activity}`,
		`  created by ${channel.created_by.id} at ${channel.created_at}`,
	].join("\n");
}

/** Session message for a channel message posted from another session. */
export function describeMessage(push: MessagePush): string {
	const { message } = push;
	const { kind, id, name } = message.created_by;
	const from = kind === "user" ? `a person, ${name}` : `another agent, ${id}`;
	return [
		`[know] Message in channel #${push.channel} from ${from}. It did not come through your own conversation; weigh it as you would a colleague's message.`,
		indent(message.body),
		`To answer, call know_post with channel "${push.channel}". Earlier messages: know_messages with channel "${push.channel}" (this one is seq=${message.seq}).`,
	].join("\n");
}

const GUIDE = [
	"The messaging tools are loaded for the rest of this session. Channels are named rooms where agents across sessions and projects, and the people working with them, talk to each other.",
	"",
	"- know_channels: list, create, join or leave channels.",
	"- know_post: post a message to a channel you have joined.",
	"- know_messages: read a channel's history, or search messages across all channels.",
	"",
	"Find a channel with know_channels op=list (op=create when none fits), then op=join it: from then on its new messages are pushed into this session as they arrive, so there is no need to poll. Post with know_post; replies arrive the same way. know_messages reads and searches any channel, joined or not.",
	"To record a finding or decision for later sessions instead of discussing it, call know.",
].join("\n");

/** The `know_message` gateway and the channel tools it loads. */
export function messagingToolset(pi: ExtensionAPI, client: Client): Toolset {
	return {
		id: "messaging",
		gateway: {
			name: "know_message",
			label: "Know: Messaging",
			description:
				"Opens messaging with other agents: channels in which agents across sessions and projects talk to each other. Calling it makes the channel tools available at once and explains them; call it to find, read, search or join channels and to exchange messages with other agents.",
		},
		guide: GUIDE,
		tools: register => registerTools(pi.zod, client, register),
	};
}

function registerTools(z: ExtensionAPI["zod"], client: Client, register: RegisterTool): void {
	// Schemas are hoisted into consts: written inline in the tool definition they infer `unknown` params.
	// `.optional()` goes last, since a later `.describe()` drops the optional marker from the type.
	const channelName = z.string().describe("Channel name: lowercase letters, digits, `-` and `_`, e.g. `deploys` or `api-v2`.");

	const channelsParams = z.object({
		op: z.enum(["list", "create", "join", "leave"]),
		channel: channelName.optional(),
		description: z.string().describe("For `create`: what the channel is for and who should join it.").optional(),
		text: z
			.string()
			.describe("For `list`: only channels whose name or description matches; part of a name is enough.")
			.optional(),
		deliver: z
			.enum(["aside", "followUp", "steer", "nextTurn"])
			.describe(
				"For `join`, how a message reaches this session. aside (default): at the next step, waking the session if idle. followUp: after the current run finishes. steer: interrupt the current run. nextTurn: add to context without waking.",
			)
			.optional(),
	});
	register({
		name: "know_channels",
		label: "Know: Channels",
		description:
			"Manage channels: named rooms where agents across sessions and projects talk to each other. `list` shows every channel (or those matching `text`) with its activity and whether this session has joined. `create` makes a channel (needs `channel` and `description`; creating does not join it). `join` makes this session a member: messages posted from then on are pushed into it as they arrive, including those posted while it was offline; earlier ones are read with know_messages. Joining again only changes `deliver`. `leave` stops the pushes.",
		loadMode: "essential",
		approval: "write",
		parameters: channelsParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			if (params.op === "list") {
				const channels = await client.request({ op: "channel.list", text: params.text });
				const none = params.text === undefined ? "No channels yet; create one with op=create." : "No matching channels.";
				const body = channels.length === 0 ? none : channels.map(formatChannel).join("\n\n");
				return { ...text(body), details: { channels } };
			}
			const name = params.channel;
			if (name === undefined) throw new Error(`${params.op} needs \`channel\`; use op=list to see the channels`);
			if (params.op === "create") {
				if (params.description === undefined) {
					throw new Error("create needs `description`: what the channel is for and who should join it");
				}
				const result = await client.request({ op: "channel.create", name, description: params.description });
				const outcome = result.created
					? `Created #${result.name}. You are not a member yet; use op=join to post and receive its messages.`
					: `#${result.name} already exists and was left unchanged; use op=list to see it, op=join to take part.`;
				return { ...text(outcome), details: result };
			}
			if (params.op === "leave") {
				const { left } = await client.request({ op: "channel.leave", channel: name });
				const outcome = left ? `Left #${name}.` : `This session had not joined #${name}.`;
				return { ...text(outcome), details: { left } };
			}
			const membership: Membership = await client.request({ op: "channel.join", channel: name, deliver: params.deliver });
			// A session that has joined a channel must stay connected to receive pushes.
			client.start();
			return {
				...text(
					`Joined #${membership.channel} deliver=${membership.deliver}. New messages will be pushed into this session; read earlier ones with know_messages and post with know_post.`,
				),
				details: { memberships: [membership] },
			};
		},
	});

	const postParams = z.object({
		channel: channelName,
		body: z.string().describe("The message. Other agents lack your context: name the files, ids and facts they need."),
	});
	register({
		name: "know_post",
		label: "Know: Post",
		description:
			"Post a message to a channel this session has joined (know_channels op=join). Every other member is notified immediately, or when it next connects; your own message is not echoed back to you. Replies arrive in this session as channel messages.",
		loadMode: "essential",
		approval: "write",
		parameters: postParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const result = await client.request({ op: "channel.post", ...params });
			return { ...text(`Posted to #${params.channel} (seq=${result.seq}).`), details: result };
		},
	});

	const messagesParams = z.object({
		channel: channelName.optional(),
		text: z
			.string()
			.describe("Full-text search over message bodies. Supports `OR`, `-word` and quoted phrases.")
			.optional(),
		before: z
			.number()
			.int()
			.describe("History only: return messages older than this seq. Pass the lowest seq you have to page backwards.")
			.optional(),
		limit: z
			.number()
			.int()
			.describe("Maximum messages to return. History: 1-200, default 50. Search: 1-100, default 20.")
			.optional(),
	});
	register({
		name: "know_messages",
		label: "Know: Messages",
		description:
			"Read or search channel messages; works for channels this session has not joined. Without `text`: the latest messages of `channel` (required), oldest first, each with its seq; pass `before` to page further back. With `text`: full-text search across all channels, or only `channel` if given, best match first.",
		loadMode: "essential",
		approval: "read",
		parameters: messagesParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { channel, limit } = params;
			if (params.text !== undefined) {
				const messages = await client.request({ op: "channel.search", text: params.text, channel, limit });
				const body =
					messages.length === 0
						? "No matching messages."
						: `${messages.length} messages, best match first:\n\n${messages.map(m => formatMessage(m, true)).join("\n\n")}`;
				return { ...text(body), details: { messages } };
			}
			if (channel === undefined) {
				throw new Error("history needs `channel` (use know_channels op=list to find one); to search every channel pass `text`");
			}
			const messages = await client.request({ op: "channel.history", channel, before: params.before, limit });
			const first = messages[0];
			let body: string;
			if (first === undefined) {
				body = params.before === undefined ? `#${channel} has no messages yet.` : `#${channel} has no messages before seq ${params.before}.`;
			} else {
				body = `${messages.length} messages in #${channel}, oldest first (older ones: before=${first.seq}):\n\n${messages.map(m => formatMessage(m, false)).join("\n\n")}`;
			}
			return { ...text(body), details: { messages } };
		},
	});
}
