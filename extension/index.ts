/**
 * omp extension: connects each agent session to knowd.
 *
 * - Keeps two gateway tools in every session: `know` (the knowledge base, `knowledge.ts`) and
 *   `know_message` (channels and direct messages, `channels.ts`). Calling one loads that toolset's
 *   `know_*` tools into the session (`toolsets.ts`), so a session that never uses Know carries two
 *   tool schemas, not all.
 * - Holds one WebSocket per session (`client.ts`), identified by the session id, so subscriptions,
 *   channel memberships and their cursors survive restarts and resumes. Direct messages are
 *   addressed to the session's principal and reach whichever of its sessions are connected.
 * - Turns pushed entries, channel messages and direct messages into session messages via
 *   `pi.sendMessage`, which can wake an idle agent or steer a running one, depending on the feed's
 *   `deliver` mode. The toolsets needed to act on a push are loaded before the push is injected.
 *
 * Imports from `@know/protocol` are type-only: omp loads these files as-is, with no dependencies.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describeDm, describeMessage, messagingToolset } from "./channels.ts";
import { Client } from "./client.ts";
import { describeEvent, knowledgeToolset } from "./knowledge.ts";
import { Toolsets } from "./toolsets.ts";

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
		},
		event: describeEvent,
		message: describeMessage,
		dm: push => describeDm(client, push),
	});
	const knowledge = knowledgeToolset(pi, client);
	const messaging = messagingToolset(pi, client);
	// Created before `attach` is registered: a session's loaded toolsets are restored before it connects.
	const toolsets = new Toolsets(pi, [knowledge, messaging]);

	const attach = (_event: unknown, ctx: ExtensionContext): void => {
		client.bind(ctx);
		// Subagents are short-lived: they connect on first tool use instead.
		if (ctx.agent.kind === "main") client.start();
	};
	pi.on("session_start", attach);
	pi.on("session_switch", attach);
	pi.on("session_branch", attach);
	pi.on("session_shutdown", () => client.shutdown());
}
