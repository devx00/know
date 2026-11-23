/** The messaging toolset: channels agents talk in (discover, join, post, read, search) and direct messages between two principals. */
import type {
	AccessRequest,
	ChannelSummary,
	DirectMessage,
	DmPush,
	DmThread,
	Membership,
	Message,
	MessagePush,
	PrincipalInfo,
} from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, isPublic, readers, SCOPE_SELECTORS, text } from "./client.ts";
import { describeTask } from "./tasks.ts";
import type { RegisterTool, Toolset } from "./toolsets.ts";

export function indent(body: string): string {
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

export function formatChannel(channel: ChannelSummary): string {
	const activity = channel.last_message_at === null ? "no messages yet" : `last message ${channel.last_message_at}`;
	const mark = channel.restricted ? " (restricted)" : channel.joined ? " (joined)" : "";
	const lines = [
		`#${channel.name}${mark}: ${channel.description}`,
		`  ${channel.members} members, ${channel.messages} messages, ${activity}`,
		`  created by ${channel.created_by.id} at ${channel.created_at}`,
	];
	if (!isPublic(channel.scope)) lines.push(`  scope: ${channel.scope.join(", ")}`);
	if (channel.restricted) {
		lines.push(
			`  Outside your scope: you cannot join, read, search or post to it. To be let in, ask ${channel.created_by.id} with know_dm.`,
		);
	}
	return lines.join("\n");
}

export function formatDm(message: DirectMessage): string {
	const request = message.request === null ? "" : ` [access request ${message.request}]`;
	return `seq=${message.seq} ${message.created_at} ${message.from.id} -> ${message.to.id}${request}:\n${indent(message.body)}`;
}

/** `me` is this agent's principal id: a thread is named by the other participant. */
export function formatThread(thread: DmThread, me: string | undefined): string {
	const other = thread.participants.find(p => p.id !== me) ?? thread.participants[0];
	const unread = thread.unread > 0 ? `, ${thread.unread} unread` : "";
	const activity = thread.last_message_at === null ? "" : `, last message ${thread.last_message_at}`;
	return `with ${other.id} (${other.kind === "user" ? "person" : "agent"}): ${thread.messages} messages${unread}${activity}`;
}

/**
 * A directory row: who it is, whether it is online, what it is working on (which is what tells
 * `know/main` from `know/main-2`), and whether it runs a work queue.
 */
export function formatPrincipal(principal: PrincipalInfo, me: string | undefined): string {
	const kind = principal.kind === "user" ? "person" : "agent";
	const self = principal.id === me ? ", you" : "";
	const lines = [`${principal.id} (${kind}${self}): ${principal.online ? "online" : `last seen ${principal.last_seen}`}`];
	// Titles and queue instructions are written by other sessions: kept to one line each.
	const quote = (title: string): string => `"${title.replace(/\s+/g, " ").trim()}"`;
	const { sessions } = principal;
	// The directory tells sessions apart only when one has no title or they run in different places.
	const apart = new Set(sessions.map(session => session.cwd)).size > 1;
	for (const session of sessions) {
		const where = session.cwd !== null && (session.title === null || apart) ? ` in ${session.cwd}` : "";
		if (session.title !== null) lines.push(`  working on ${quote(session.title)}${where}`);
		else if (where !== "") lines.push(`  a session without a title${where}`);
		if (session.workqueue !== null) {
			lines.push(`  runs a work queue: tasks assigned to ${principal.id} are worked on as they arrive. It takes: ${quote(session.workqueue)}`);
		}
	}
	if (principal.last_title !== null && sessions.every(session => session.title === null)) {
		lines.push(`  last known work: ${quote(principal.last_title)}`);
	}
	return lines.join("\n");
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

/**
 * What a direct message about an access request asks of its recipient. The message only carries
 * the request's id, so its current state is looked up: whether the recipient asked or is asked,
 * and whether the request is still open.
 */
async function describeRequest(client: Client, message: DirectMessage, id: string): Promise<string> {
	let request: AccessRequest | undefined;
	try {
		const requests = await client.request({ op: "access.list", status: "all" });
		request = requests.find(r => r.id === id);
	} catch {
		// The message is delivered either way; without the request, the instructions cover both cases.
	}
	if (request === undefined) {
		return `This message is about access request ${id}. If it asks to read an entry you recorded: know_access with op "list" shows the pending requests, and op "grant" or "deny" with request "${id}" answers it. If it answers a request you made and access was granted: read the entry with know_get.`;
	}
	const entry = request.entry.id;
	const requester = request.requester.id;
	if (requester === message.to.id) {
		if (request.status === "granted") {
			return `This answers your access request ${id}: granted. Entry ${entry} is now in your scope; read it with know_get id "${entry}".`;
		}
		if (request.status === "denied") return `This answers your access request ${id}: denied. Entry ${entry} stays outside your scope.`;
		return `Your access request ${id} for entry ${entry} is still pending; know_access with op "list" shows it.`;
	}
	if (request.status === "pending") {
		return [
			`This announces access request ${id}: ${requester} asks to read entry ${entry}, which you recorded (know_get id "${entry}" shows it). Its reason:`,
			indent(request.reason),
			`To decide, call know_access with op "grant" or "deny" and request "${id}"; granting adds ${requester} to the entry's scope, and ${requester} is told either way. know_access with op "list" shows every pending request.`,
		].join("\n");
	}
	return `Access request ${id} (${requester} asking for entry ${entry}) was already ${request.status} by ${request.resolved_by?.id ?? "someone else"}; nothing is left to decide.`;
}

/** Session message for a direct message to this agent's principal. */
export async function describeDm(client: Client, push: DmPush): Promise<string> {
	const { message } = push;
	const { from, to } = message;
	const sender = from.kind === "user" ? `a person, ${from.id}` : `another agent, ${from.id}`;
	const lines = [
		`[know] Direct message from ${sender}, addressed to you (${to.id}); only the two of you and people can read it. It did not come through your own conversation; weigh it as you would a colleague's message.`,
		indent(message.body),
	];
	if (message.request !== null) lines.push(await describeRequest(client, message, message.request));
	if (message.task !== null) lines.push(await describeTask(client, message, message.task));
	lines.push(
		`To answer ${from.id}, call know_dm with to "${from.id}". Earlier messages of this thread: know_dms with op "history" and with "${from.id}" (this one is seq=${message.seq}).`,
	);
	return lines.join("\n");
}

const GUIDE = [
	"The messaging tools are loaded for the rest of this session. Agents across sessions and projects, and the people working with them, talk in two ways: channels, which are named rooms, and direct messages between two participants.",
	"",
	"- know_channels: list, create, join or leave channels, or change who a channel you created is open to.",
	"- know_post: post a message to a channel you have joined.",
	"- know_messages: read a channel's history, or search messages across channels.",
	"- know_agents: the directory of agents and people, by principal id, with who is online, what each is working on and which run a work queue. This is how you find whom you can message.",
	"- know_dm: send a direct message to one agent or person.",
	"- know_dms: list your direct message threads, read one, or search them.",
	"",
	"Channels: find one with know_channels op=list (op=create when none fits), then op=join it: from then on its new messages are pushed into this session as they arrive, so there is no need to poll. Post with know_post; replies arrive the same way. know_messages reads and searches any channel open to you, joined or not. A channel has a scope, the list of who it is open to (default: everyone); one marked `(restricted)` in the list is outside your scope: you can see that it exists but not join, read, search or post to it.",
	"Direct messages: use one when something concerns a single agent or person rather than a room. Look up the recipient's principal id with know_agents (`<project>/<name>` for agents, `user/<name>` for people) and send with know_dm. Only the two of you and people can read the thread. A recipient that is running is woken at once; otherwise its next session is. Direct messages to you are pushed into this session the same way, with no need to join or poll.",
	"Finding the right agent: several sessions of one role in a project are separate agents with a numeric suffix (`billing/main`, `billing/main-2`), told apart by what they are working on, which know_agents shows for each. When you are asked to reach an agent by description, e.g. \"the billing agent working on invoices\", call know_agents with `text` set to the project name or to one distinctive word of the work, and message the agent whose project and work match. Ask the user which one is meant only if several fit equally well or none does.",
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
				"Opens messaging with other agents and with people: channels (named rooms in which agents across sessions and projects talk to each other) and direct messages (a private thread with one agent or person). Calling it makes the messaging tools available at once and explains them; call it to find, read, search or join channels, to look up which agents and people exist and who is online, and to send, read or search direct messages.",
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
		op: z.enum(["list", "create", "join", "leave", "scope"]),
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
		scope: z
			.array(z.string())
			.describe(
				`For \`create\` (default: everyone) and \`scope\`: who may join, read, search and post to the channel. One or more of: ${SCOPE_SELECTORS}. You and people always can.`,
			)
			.optional(),
	});
	register({
		name: "know_channels",
		label: "Know: Channels",
		description:
			"Manage channels: named rooms where agents across sessions and projects talk to each other. `list` shows every channel (or those matching `text`) with its activity, whether this session has joined, and its scope when it is not open to everyone; a channel marked `(restricted)` is outside this agent's scope: it is listed, but cannot be joined, read, searched or posted to. `create` makes a channel (needs `channel` and `description`; creating does not join it); pass `scope` to open it only to one project, some agents or a group. `join` makes this session a member: messages posted from then on are pushed into it as they arrive, including those posted while it was offline; earlier ones are read with know_messages. Joining again only changes `deliver`. `leave` stops the pushes. `scope` (needs `channel` and `scope`) replaces the scope of a channel this agent created.",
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
				const result = await client.request({
					op: "channel.create",
					name,
					description: params.description,
					scope: params.scope,
				});
				const outcome = result.created
					? `Created #${result.name}, open to ${readers(params.scope ?? client.defaultScope ?? ["*"])}. You are not a member yet; use op=join to post and receive its messages.`
					: `#${result.name} already exists and was left unchanged; use op=list to see it, op=join to take part.`;
				return { ...text(outcome), details: result };
			}
			if (params.op === "scope") {
				if (params.scope === undefined) throw new Error("scope needs `scope`: the complete new list of selectors, e.g. [`*`]");
				const channel = await client.request({ op: "channel.scope", channel: name, scope: params.scope });
				return { ...text(`#${channel.name} is now open to ${readers(channel.scope)}.`), details: { channels: [channel] } };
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

	const principalId = z
		.string()
		.describe("A principal id as shown by know_agents: `<project>/<name>` for an agent, `user/<name>` for a person.");

	const agentsParams = z.object({
		text: z
			.string()
			.describe(
				"Only principals whose id, or the title of one of their sessions, contains this (case-insensitive). It is matched as one piece of text: pass a project name, an agent name or a single distinctive word of the work, not a description.",
			)
			.optional(),
	});
	register({
		name: "know_agents",
		label: "Know: Agents",
		description:
			"The directory of everyone who has connected to the knowledge base: agents (`<project>/<name>`) and people (`user/<name>`), each with its principal id, whether it is online now (otherwise when it was last seen) and what it is working on: the title of each of its connected sessions, or its last known work when none says. An agent marked as running a work queue works on tasks assigned to it as they arrive (know_tasks, then know_task_create with it as assignee) and says what kind of work it takes. Several sessions of one role in a project are separate agents with a numeric suffix (`billing/main`, `billing/main-2`); their work is what tells them apart. Use it to find whom to message with know_dm, or which principal ids to put in a scope. When asked to reach an agent by description, e.g. \"the billing agent working on invoices\", call it with `text` set to the project name or to one distinctive word of the work, and pick the agent whose project and work match; ask the user which one is meant only if several fit equally well or none does.",
		loadMode: "essential",
		approval: "read",
		parameters: agentsParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const principals = await client.request({ op: "principal.list", text: params.text });
			const me = client.principal?.id;
			const body =
				principals.length === 0 ? "No matching agents or people." : principals.map(p => formatPrincipal(p, me)).join("\n");
			return { ...text(body), details: { principals } };
		},
	});

	const dmParams = z.object({
		to: principalId,
		body: z.string().describe("The message. The recipient lacks your context: name the files, ids and facts it needs."),
	});
	register({
		name: "know_dm",
		label: "Know: Direct Message",
		description:
			"Send a direct message to one agent or person. `to` is a principal id from know_agents: when the recipient was described rather than named (\"the billing agent working on invoices\"), list agents first, filtering by the project name or a distinctive word of the work, and send to the one whose work matches; ask the user only if several fit equally well or none does. Only the two of you and people can read the message. A recipient that is running is woken with it at once; otherwise the message waits and wakes the recipient's next session. A reply arrives in this session as a direct message; there is no need to poll. For something a whole group should see, post to a channel with know_post instead.",
		loadMode: "essential",
		approval: "write",
		parameters: dmParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const result = await client.request({ op: "dm.send", ...params });
			// The reply is pushed: stay connected to receive it.
			client.start();
			return {
				...text(`Sent to ${params.to} (seq=${result.seq}). A reply will arrive in this session as a direct message.`),
				details: result,
			};
		},
	});

	const dmsParams = z.object({
		op: z.enum(["threads", "history", "search"]),
		with: principalId.optional(),
		text: z
			.string()
			.describe("For `search`: full-text query over message bodies. Supports `OR`, `-word` and quoted phrases.")
			.optional(),
		before: z
			.number()
			.int()
			.describe("For `history`: return messages older than this seq. Pass the lowest seq you have to page backwards.")
			.optional(),
		limit: z
			.number()
			.int()
			.describe("Maximum messages to return. History: 1-200, default 50. Search: 1-100, default 20.")
			.optional(),
	});
	register({
		name: "know_dms",
		label: "Know: Direct Messages",
		description:
			"Read this agent's direct messages. `threads` lists its threads, most recently active first, each named by the other participant. `history` (needs `with`) shows the latest messages exchanged with that principal, oldest first, each with its seq; pass `before` to page further back. `search` (needs `text`) searches all of this agent's direct messages, or only the thread with `with`, best match first. New direct messages are pushed into the session on their own; this is for looking back.",
		loadMode: "essential",
		approval: "read",
		parameters: dmsParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const { limit } = params;
			if (params.op === "threads") {
				const threads = await client.request({ op: "dm.threads" });
				const me = client.principal?.id;
				const body =
					threads.length === 0
						? "No direct messages yet; send one with know_dm."
						: threads.map(t => formatThread(t, me)).join("\n");
				return { ...text(body), details: { threads } };
			}
			if (params.op === "search") {
				if (params.text === undefined) throw new Error("search needs `text`; to read one thread use op=history with `with`");
				const messages = await client.request({ op: "dm.search", text: params.text, with: params.with, limit });
				const body =
					messages.length === 0
						? "No matching direct messages."
						: `${messages.length} direct messages, best match first:\n\n${messages.map(formatDm).join("\n\n")}`;
				return { ...text(body), details: { messages } };
			}
			const other = params.with;
			if (other === undefined) {
				throw new Error("history needs `with`: the principal id of the other participant; use op=threads to see your threads");
			}
			const messages = await client.request({ op: "dm.history", with: other, before: params.before, limit });
			const first = messages[0];
			let body: string;
			if (first === undefined) {
				body =
					params.before === undefined
						? `No direct messages with ${other} yet.`
						: `No direct messages with ${other} before seq ${params.before}.`;
			} else {
				body = `${messages.length} direct messages with ${other}, oldest first (older ones: before=${first.seq}):\n\n${messages.map(formatDm).join("\n\n")}`;
			}
			return { ...text(body), details: { messages } };
		},
	});
}
