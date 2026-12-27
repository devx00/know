import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { join } from "node:path";
import { messagingToolset } from "../../extension/channels.ts";
import type { Client } from "../../extension/client.ts";
import type { RegisterTool } from "../../extension/toolsets.ts";

// Only protocol depends on zod; a static import here would require a hoisted dependency.
const { z } = (await import(Bun.resolveSync("zod", join(import.meta.dir, "../../protocol")))) as { z: ExtensionAPI["zod"] };

interface Registered {
	name: string;
	parameters: { parse(input: unknown): unknown };
	execute(id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: ExtensionContext): Promise<{
		content: { text: string }[];
		details: unknown;
	}>;
}

/** Call the registered messaging tools through their input schemas, without starting an omp session. */
export function messagingTools(client: object) {
	const tools = new Map<string, Registered>();
	const register = (tool: Registered): void => void tools.set(tool.name, tool);
	const api = { zod: z } as unknown as ExtensionAPI;
	const session = { bind() {}, start() {}, ...client } as unknown as Client;
	messagingToolset(api, session).tools(register as unknown as RegisterTool);
	return async (name: string, args: Record<string, unknown>) => {
		const tool = tools.get(name);
		if (!tool) throw new Error(`Unknown messaging tool: ${name}`);
		return tool.execute("call", tool.parameters.parse(args), undefined, undefined, {} as ExtensionContext);
	};
}
