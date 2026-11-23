/**
 * omp extension: connects each agent session to knowd.
 *
 * - Keeps three gateway tools in every session: `know` (the knowledge base, `knowledge.ts`),
 *   `know_message` (channels and direct messages, `channels.ts`) and `know_tasks` (task tracking,
 *   `tasks.ts`). Calling one loads that toolset's `know_*` tools into the session (`toolsets.ts`),
 *   so a session that never uses Know carries three tool schemas, not all.
 * - Holds one WebSocket per session (`client.ts`), identified by the session id, so subscriptions,
 *   channel memberships and their cursors survive restarts and resumes. Direct messages are
 *   addressed to the session's principal and reach whichever of its sessions are connected.
 * - Gives every top-level session a principal of its own: it asks knowd for its derived identity
 *   exclusively, and keeps the one knowd assigns when another session holds that (`main-2`). It
 *   also tells knowd its title, which is how other agents and people tell such sessions apart.
 * - Turns pushed entries, channel messages and direct messages into session messages via
 *   `pi.sendMessage`, which can wake an idle agent or steer a running one, depending on the feed's
 *   `deliver` mode. The toolsets needed to act on a push are loaded before the push is injected.
 * - Gives the person driving the session the `/know` command (`commands.ts`) to steer all of this
 *   without asking the agent: who the session acts as, the scope of what it creates, what it
 *   follows, and reading, messaging and tasks. It adds no tools.
 * - Gives that person `/workqueue` and `/delegate` (`work.ts`): the first turns the session into a
 *   worker for the tasks assigned to it, the second has its agent hand work to another agent.
 *
 * Imports from `@know/protocol` are type-only: omp loads these files as-is, with no dependencies.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describeDm, describeMessage, messagingToolset } from "./channels.ts";
import { Client } from "./client.ts";
import { registerCommands } from "./commands.ts";
import { describeEvent, knowledgeToolset } from "./knowledge.ts";
import { tasksToolset } from "./tasks.ts";
import { Toolsets } from "./toolsets.ts";
import { registerWork, type Work } from "./work.ts";

// omp runs this factory once per session, subagent sessions included, all in one process: what a
// session has connected to or loaded lives in this closure, never at module level.
export default function know(pi: ExtensionAPI): void {
	const client: Client = new Client(pi, {
		// A subscription, membership or inbox can outlive the tools that were loaded with it (resume,
		// tree navigation), and an agent woken by a push needs them to act on it.
		prepare: async push => {
			if (push.push === "event") return toolsets.load(knowledge);
			await toolsets.load(messaging);
			// Access requests are answered and their entries read with the knowledge tools.
			if (push.push === "dm" && push.message.request !== null) await toolsets.load(knowledge);
			// A message about a task is acted on with the task tools.
			if (push.push === "dm" && push.message.task !== null) await toolsets.load(tasks);
		},
		event: describeEvent,
		message: describeMessage,
		// A message about a task this session's work queue or delegations cover carries what they say.
		dm: async push => work.annotate(push, await describeDm(client, push)),
	});
	const knowledge = knowledgeToolset(pi, client);
	const messaging = messagingToolset(pi, client);
	const tasks = tasksToolset(pi, client);
	// Created before `attach` is registered: a session's loaded toolsets are restored before it connects.
	const toolsets = new Toolsets(pi, [knowledge, messaging, tasks]);
	// Likewise registered before `attach`: what the user set up for a session (its identity, default
	// scope, work queue) is restored before it connects.
	const work: Work = registerWork(pi, { client, toolsets, tasks });
	registerCommands(pi, { client, toolsets, knowledge, messaging, work });

	const attach = (_event: unknown, ctx: ExtensionContext): void => {
		client.bind(ctx);
		// Subagents are short-lived: they connect on first tool use instead.
		if (ctx.agent.kind === "main") client.start();
	};
	pi.on("session_start", attach);
	pi.on("session_switch", attach);
	pi.on("session_branch", attach);
	pi.on("session_shutdown", () => client.shutdown());
	// omp titles a session some time after its first exchange, and may retitle it, without an
	// event: knowd is told whenever a turn ends and the title is not the one it has.
	pi.on("turn_end", () => client.syncTitle());
	pi.on("agent_end", () => client.syncTitle());
}
