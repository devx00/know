/**
 * omp extension: connects each agent session to knowd.
 *
 * - Registers the `know_*` tools: the knowledge base (`knowledge.ts`) and channels (`channels.ts`).
 * - Holds one WebSocket per session (`client.ts`), identified by the session id, so subscriptions,
 *   channel memberships and their cursors survive restarts and resumes.
 * - Turns pushed entries and channel messages into session messages via `pi.sendMessage`, which
 *   can wake an idle agent or steer a running one, depending on the feed's `deliver` mode.
 *
 * Imports from `@know/protocol` are type-only: omp loads these files as-is, with no dependencies.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { describeMessage, registerChannelTools } from "./channels.ts";
import { Client } from "./client.ts";
import { describeEvent, registerKnowledgeTools } from "./knowledge.ts";

export default function know(pi: ExtensionAPI): void {
	const client = new Client(pi, { event: describeEvent, message: describeMessage });

	const attach = (_event: unknown, ctx: ExtensionContext): void => {
		client.bind(ctx);
		// Subagents are short-lived: they connect on first tool use instead.
		if (ctx.agent.kind === "main") client.start();
	};
	pi.on("session_start", attach);
	pi.on("session_switch", attach);
	pi.on("session_branch", attach);
	pi.on("session_shutdown", () => client.shutdown());

	registerKnowledgeTools(pi, client);
	registerChannelTools(pi, client);
}
