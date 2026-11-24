/**
 * Toolsets: groups of tools that stay out of the model's context until the agent asks for them.
 *
 * Each toolset has one always-loaded gateway tool. Calling it activates the toolset's tools in the
 * session and returns a guide to them. omp forgets tool activation when a session is resumed, so
 * every load is recorded as a session entry and re-applied whenever the session or its branch changes.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { text } from "./client.ts";

/** `customType` of the session entry that records a loaded toolset. */
const LOADED_ENTRY = "know.toolset";

/** Payload of a {@link LOADED_ENTRY} session entry. */
interface LoadedEntry {
	id: string;
}

function isLoadedEntry(data: unknown): data is LoadedEntry {
	return typeof data === "object" && data !== null && "id" in data && typeof data.id === "string";
}

export type RegisterTool = ExtensionAPI["registerTool"];

export interface Toolset {
	/** Recorded in the sessions that load the toolset: changing it unloads the toolset from them. */
	id: string;
	/** The only part of the toolset in every session's context, so `description` must say when to call it. */
	gateway: { name: string; label: string; description: string };
	/**
	 * What the gateway returns: each tool with a one-line purpose, and how they fit together. Asked
	 * for at each call, since part of it may depend on where the session works.
	 */
	guide(): string;
	/** Registers the toolset's tools through `register`, which keeps them inactive until the toolset is loaded. */
	tools(register: RegisterTool): void;
}

/** Registers toolsets with one session's `pi` and tracks which of them that session has loaded. */
export class Toolsets {
	readonly #pi: ExtensionAPI;
	/** Member tool names by toolset id. */
	readonly #members = new Map<string, string[]>();
	/** Ids of the toolsets recorded as loaded on the session's current branch. */
	#loaded = new Set<string>();
	/** Changes to the active tools run one at a time: each reads the list and then replaces it. */
	#changes: Promise<void> = Promise.resolve();

	/**
	 * `ready` runs before a gateway loads its toolset and throws when the session cannot use Know at
	 * all, so that the agent learns why from the first call rather than from the tools it just loaded.
	 */
	constructor(pi: ExtensionAPI, toolsets: readonly Toolset[], ready: (ctx: ExtensionContext) => void) {
		this.#pi = pi;
		// Hoisted into a const: written inline in the tool definition it infers `unknown` params.
		const noParams = pi.zod.object({});
		for (const toolset of toolsets) {
			const names: string[] = [];
			toolset.tools(tool => {
				names.push(tool.name);
				pi.registerTool({ ...tool, defaultInactive: true });
			});
			this.#members.set(toolset.id, names);
			pi.registerTool({
				...toolset.gateway,
				loadMode: "essential",
				approval: "read",
				parameters: noParams,
				execute: async (_id, _params, _signal, _onUpdate, ctx) => {
					ready(ctx);
					await this.load(toolset);
					return { ...text(toolset.guide()), details: { toolset: toolset.id, tools: names } };
				},
			});
		}
		const restore = (_event: unknown, ctx: ExtensionContext): Promise<void> => this.#restore(ctx);
		pi.on("session_start", restore);
		pi.on("session_switch", restore);
		pi.on("session_branch", restore);
		pi.on("session_tree", restore);
	}

	/** Makes `toolset`'s tools callable and records that in the session. Repeating it changes nothing. */
	load(toolset: Toolset): Promise<void> {
		return this.#change(async () => {
			const recorded = this.#loaded.has(toolset.id);
			await this.#activate(new Set(this.#loaded).add(toolset.id));
			if (recorded) return;
			this.#pi.appendEntry<LoadedEntry>(LOADED_ENTRY, { id: toolset.id });
			this.#loaded.add(toolset.id);
		});
	}

	/** Every toolset's id with whether the session's current branch has loaded it. */
	state(): { id: string; loaded: boolean }[] {
		return [...this.#members.keys()].map(id => ({ id, loaded: this.#loaded.has(id) }));
	}

	/** Re-reads what the session's current branch has loaded and makes the active tools match it. */
	#restore(ctx: ExtensionContext): Promise<void> {
		return this.#change(() => {
			const loaded = new Set<string>();
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "custom" && entry.customType === LOADED_ENTRY && isLoadedEntry(entry.data)) {
					loaded.add(entry.data.id);
				}
			}
			this.#loaded = loaded;
			return this.#activate(loaded);
		});
	}

	/** Turns the tools of the toolsets in `loaded` on and those of every other toolset off. */
	async #activate(loaded: ReadonlySet<string>): Promise<void> {
		const active = this.#pi.getActiveTools();
		const off = new Set<string>();
		const missing: string[] = [];
		for (const [id, names] of this.#members) {
			for (const name of names) {
				if (!loaded.has(id)) off.add(name);
				else if (!active.includes(name)) missing.push(name);
			}
		}
		const kept = active.filter(name => !off.has(name));
		if (missing.length === 0 && kept.length === active.length) return;
		await this.#pi.setActiveTools([...kept, ...missing]);
	}

	#change(step: () => Promise<void>): Promise<void> {
		const done = this.#changes.then(step);
		// A failed change is reported to its caller; it must not fail the ones queued behind it.
		this.#changes = done.catch(() => {});
		return done;
	}
}
