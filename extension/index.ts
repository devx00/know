/**
 * omp extension: connects each agent session to knowd.
 *
 * - Keeps three gateway tools in every session: `know` (the knowledge base, `knowledge.ts`),
 *   `know_message` (topic channels and direct messages, `channels.ts`) and `know_tasks` (task
 *   tracking, `tasks.ts`). Calling one loads that toolset's `know_*` tools into the session
 *   (`toolsets.ts`), so a session that never uses Know carries four tool schemas, not all. The
 *   fourth is `know_note` (`notes.ts`): leaving a note must not take loading anything first.
 * - Looks up what the person sends in the knowledge base and, when entries are close enough,
 *   names them to the agent with that prompt (`suggest.ts`).
 * - Holds one WebSocket per session (`client.ts`), identified by the session id, so subscriptions,
 *   topic channel memberships and their cursors survive restarts and resumes. Direct channels
 *   belong to the session's principal: their messages reach whichever of its sessions are connected.
 * - Gives every top-level session a principal of its own: it asks knowd for its identity
 *   exclusively, and keeps the one knowd assigns when another session holds that (`know/2`). It
 *   also tells knowd its title, which is how other agents and people tell such sessions apart, the
 *   person it works for, without whom it does not connect, and what it is doing right now
 *   (`presence.ts`): working, waiting for someone, or idle.
 * - Reads the layered configuration of the directory the session works in (`project.ts`, on top of
 *   `../config`): where knowd is, who the session is, the scopes of what it creates and where it
 *   searches, how the project records its knowledge, what to do on feature branches, and the
 *   project's ingestion instructions and routines.
 * - Turns pushed entries and channel messages, direct ones included, into session messages via
 *   `pi.sendMessage`, which can wake an idle agent or steer a running one, depending on the feed's
 *   `deliver` mode. The toolsets needed to act on a push are loaded before the push is injected.
 * - Lets the agent use a `know://` address its person was handed, talk to agents of linked
 *   instances and give out its own address (`instances.ts`), and says of everything that comes
 *   from another instance whose instance that is. It grants nothing: that is for people.
 * - Searches the person's other instances along with this one, marks what is held elsewhere
 *   wherever it is shown, and remembers where each entry was shown from, so that the tools that
 *   take an entry's id reach it there (`federation.ts`).
 * - Gives the person driving the session the `/know` command (`commands.ts`) to steer all of this
 *   without asking the agent: who the session acts as, the scope of what it creates, what it
 *   follows, reading, messaging and tasks, and the project's ingestions, routines and branches. It
 *   adds no tools.
 * - Gives that person `/workqueue` and `/delegate` (`work.ts`): the first turns the session into a
 *   worker for the tasks assigned to it, the second has its agent hand work to another agent.
 * - Gives them `/workers` (`workers.ts`): a pool of worker sessions that take the ready tasks of a
 *   scope, each in a worktree of its own, and one orchestrator that reviews and integrates what
 *   they hand it. A session started that way runs its brief as a work queue.
 * - Shows the person what was written to them through Know while they sit in a session, with the
 *   choice to answer, set aside, block or hand it to an agent, and gives them `/inbox` and `/block`
 *   (`inbox.ts`). That runs on a connection of its own, as the person: none of it is the agent's.
 *
 * Imports from `@know/protocol` are type-only: omp loads these files as-is, with no dependencies.
 * The only runtime imports are relative files, `../config` among them, and built-ins.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describeMessage, messagingToolset, registerMessageContext } from "./channels.ts";
import { Client } from "./client.ts";
import { registerCommands } from "./commands.ts";
import { registerInbox } from "./inbox.ts";
import { describeEvent, knowledgeToolset } from "./knowledge.ts";
import { registerNote } from "./notes.ts";
import { Presence } from "./presence.ts";
import { registerSuggestions } from "./suggest.ts";
import { tasksToolset } from "./tasks.ts";
import { Toolsets } from "./toolsets.ts";
import { registerWork, type Work } from "./work.ts";
import { registerWorkers } from "./workers.ts";

// omp runs this factory once per session, subagent sessions included, all in one process: what a
// session has connected to or loaded lives in this closure, never at module level.
export default function know(pi: ExtensionAPI): void {
	/** The proposals whose notice this session's agent was told the meaning of. */
	const explainedProposals = new Set<string>();
	// Registered before connecting: trusted guidance precedes every incoming message in context.
	registerMessageContext(pi);
	const client: Client = new Client(pi, {
		// A subscription, a membership or a direct channel can outlive the tools that were loaded with
		// it (resume, tree navigation), and an agent woken by a push needs them to act on it.
		prepare: async push => {
			if (push.push === "event") return toolsets.load(knowledge);
			await toolsets.load(messaging);
			// Access requests are answered and their entries read with the knowledge tools.
			if (push.message.request !== null) await toolsets.load(knowledge);
			// A message about a task is acted on with the task tools.
			if (push.message.task !== null) await toolsets.load(tasks);
		},
		event: describeEvent,
		// A message about a task this session's work queue or delegations cover carries what they say.
		message: async push => work.annotate(push, await describeMessage(client, push, explainedProposals)),
	});
	// Created first: its handlers run before the others', so the state a session is in is known by
	// the time it connects.
	const presence = new Presence(pi, client);
	const knowledge = knowledgeToolset(pi, client);
	const messaging = messagingToolset(pi, client);
	const tasks = tasksToolset(pi, client, task => presence.touchTask(task));
	// Created before `attach` is registered: a session's loaded toolsets are restored before it connects.
	const toolsets = new Toolsets(pi, [knowledge, messaging, tasks], ctx => {
		client.bind(ctx);
		// A session that has nobody to work for cannot connect: the gateway says how to set that.
		client.project.owner();
	});
	// Likewise registered before `attach`: what the user set up for a session (its identity, default
	// scope, work queue) is restored before it connects.
	const work: Work = registerWork(pi, { client, toolsets, tasks, presence });
	registerCommands(pi, { client, toolsets, knowledge, messaging, work });
	registerWorkers(pi, { client, work });
	registerNote(pi, client);
	registerInbox(pi, client);
	registerSuggestions(pi, { client, toolsets, knowledge, messaging });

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
