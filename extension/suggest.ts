/**
 * Suggestions at prompt time. Agents rarely think of searching the knowledge base in the middle of
 * a task, so the search is made for them: what the person sends is looked up by meaning, and when
 * entries are close enough the turn gets a short block naming them, by title and id only. The
 * agent decides whether to open one.
 *
 * It must cost nothing when there is nothing to say: no block when nothing clears the threshold
 * (`suggest.min_similarity`, stricter than a search's), when knowd or search by meaning cannot be
 * had, or when the answer is not there in time.
 *
 * An entry that was suggested is not suggested again while that still serves: until the
 * conversation was compacted or cleared (the suggestion is no longer in the agent's view),
 * `suggest.repeat_after` prompts have passed, the entry has a newer revision, or it matches a
 * prompt clearly better than the one it was suggested with. What was suggested is read from the
 * session's branch for every prompt, where each block keeps what it named: the branch is the one
 * record that survives resumes, compactions and moves in the session tree alike.
 */
import type { Entry, EntryResult } from "@know/protocol";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { oneLine } from "./channels.ts";
import type { Client } from "./client.ts";
import type { Toolset, Toolsets } from "./toolsets.ts";

/** `customType` of the block a turn is given; its details ({@link Shown}) say what it named. */
const SUGGEST_TYPE = "know.suggest";
/**
 * By how much an entry has to match a prompt better than the one it was suggested with to be
 * suggested again. Rewordings of one question move the score by a few hundredths; a prompt that
 * is about the entry, where the earlier one only touched on it, moves it by about a tenth.
 */
const CLOSER_BY = 0.08;
/**
 * How long a turn waits for its suggestions, counted from when the person sent the prompt: the
 * search runs while omp prepares the turn, and a slower answer is dropped.
 */
const WAIT_MS = 1_000;
/**
 * How much of a prompt is searched with. Embedding it is what the search costs, about a
 * millisecond a character, and the start of a prompt is where it says what it is about.
 */
const SEARCHED_MAX = 500;
/** How many matches are asked for: enough to say how many there are beyond those named. */
const COUNTED = 10;
/** A prompt with fewer words or characters ("yes", "go on", "try again") says too little to search by. */
const MIN_WORDS = 4;
const MIN_CHARS = 20;
const TITLE_MAX = 100;
/** Prompts whose turn has not started yet: one, unless the person sends more while a run is going. */
const PENDING_MAX = 4;

interface Found {
	entries: EntryResult[];
	/** Pending notes that match as closely: counted, never named. */
	notes: Promise<number>;
}

interface Pending {
	prompt: string;
	asked: number;
	/** Null when there is nothing to suggest or the search could not be made. */
	found: Promise<Found | null>;
}

/** What a block keeps of an entry it named: enough to tell later whether to name it again. */
interface Named {
	id: string;
	revision: number;
	similarity: number;
}

/** The details of a block. */
interface Shown {
	/** How many prompts the session's branch held when the block was made. */
	turn: number;
	entries: Named[];
}

/** An entry to name: `changed` when it was named before and has been revised since. */
interface Suggestion {
	entry: Entry;
	similarity: number;
	changed: boolean;
}

export interface SuggestDeps {
	client: Client;
	toolsets: Toolsets;
	/** The toolset that has know_get: the block says how to open an entry while it is not loaded. */
	knowledge: Toolset;
}

/** The block for `named`, the closest of `total` entries (`more`: there may be others beyond those counted). */
function block(named: readonly Suggestion[], total: number, more: boolean, notes: number, loaded: boolean): string {
	const count = `${more ? "at least " : ""}${total} knowledge base ${total === 1 ? "entry" : "entries"}`;
	const head = named.length < total ? `${count} may bear on this prompt; the closest ${named.length}, by title only:` : `${count} may bear on this prompt, by title only:`;
	const open = loaded ? "know_get with an id opens one." : "know_get with an id opens one, once you have called know, which loads it.";
	const hidden = notes === 0 ? "" : ` ${notes} unreviewed note${notes === 1 ? "" : "s"} also match${notes === 1 ? "es" : ""} (know_query with notes: "include").`;
	const lines = named.map(
		({ entry, changed }) =>
			`- ${oneLine(entry.title, TITLE_MAX)} (${entry.type}, id=${entry.id}${changed ? "; changed since it was last suggested" : ""})`,
	);
	return [`[know] ${head}`, ...lines, `${open}${hidden}`].join("\n");
}

/** Makes one session's `pi` add suggestions to the prompts its person sends. */
export function registerSuggestions(pi: ExtensionAPI, deps: SuggestDeps): void {
	const { client, toolsets, knowledge } = deps;
	let pending: Pending[] = [];
	const z = pi.zod;
	const shown = z.object({
		turn: z.number(),
		entries: z.array(z.object({ id: z.string(), revision: z.number(), similarity: z.number() })),
	});

	/**
	 * What the agent still has in view of earlier suggestions: the entries named since the
	 * conversation was last compacted or cleared, each as it was last named, and how many prompts
	 * the branch holds now.
	 */
	const view = (ctx: ExtensionContext): { seen: Map<string, Named & { turn: number }>; turn: number } => {
		const seen = new Map<string, Named & { turn: number }>();
		let turn = 0;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message") {
				if (entry.message.role === "user") turn++;
			} else if (entry.type === "compaction" || entry.type === "reset_boundary") {
				// What replaced the conversation up to here does not carry the suggestions made in it.
				seen.clear();
			} else if (entry.type === "custom_message" && entry.customType === SUGGEST_TYPE) {
				const details = shown.safeParse(entry.details);
				if (details.success) for (const named of details.data.entries) seen.set(named.id, { ...named, turn: details.data.turn });
			}
		}
		return { seen, turn };
	};

	const search = async (prompt: string, minSimilarity: number): Promise<Found | null> => {
		const query = { semantic: prompt.slice(0, SEARCHED_MAX), min_similarity: minSimilarity };
		try {
			const entries = await client.request({ op: "entry.query", ...query, limit: COUNTED });
			// Counting embeds the prompt a second time: asked only when there is something to suggest.
			const notes = entries.some(entry => !entry.restricted)
				? client.request({ op: "note.matching", ...query }).then(
						({ count }) => count,
						() => 0,
					)
				: Promise.resolve(0);
			return { entries, notes };
		} catch {
			// knowd is not reachable, or cannot search by meaning right now: the prompt goes on as it is.
			return null;
		}
	};

	// The search starts as soon as the person has sent the prompt, ahead of the turn it belongs to.
	pi.on("input", (event, ctx) => {
		// What a command or another extension sends is not the person's prompt; subagents are prompted by agents.
		if (event.source === "extension" || ctx.agent.kind !== "main") return;
		client.bind(ctx);
		const { suggest } = client.project.config;
		const prompt = event.text.trim();
		if (!suggest.enabled || prompt.startsWith("/") || prompt.startsWith("!")) return;
		if (prompt.length < MIN_CHARS || prompt.split(/\s+/).length < MIN_WORDS) return;
		pending = [...pending.slice(1 - PENDING_MAX), { prompt, asked: Date.now(), found: search(prompt, suggest.min_similarity) }];
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return undefined;
		// omp may have expanded the prompt, or joined several the person queued: the latest it contains is the one searched for.
		const index = pending.findLastIndex(candidate => event.prompt.includes(candidate.prompt));
		const asked = pending[index];
		if (asked === undefined) return undefined;
		// The ones before it were delivered without starting a turn of their own.
		pending = pending.slice(index + 1);
		const late = Promise.withResolvers<null>();
		const timer = setTimeout(() => late.resolve(null), Math.max(0, WAIT_MS - (Date.now() - asked.asked)));
		try {
			const found = await Promise.race([asked.found, late.promise]);
			if (found === null) return undefined;
			const { seen, turn } = view(ctx);
			const { suggest } = client.project.config;
			const fresh = found.entries.flatMap((entry): Suggestion[] => {
				// A stub has no title to show.
				if (entry.restricted) return [];
				const similarity = entry.similarity ?? 0;
				const before = seen.get(entry.id);
				if (before === undefined) return [{ entry, similarity, changed: false }];
				const changed = entry.revision > before.revision;
				const again = changed || turn - before.turn >= suggest.repeat_after || similarity >= before.similarity + CLOSER_BY;
				return again ? [{ entry, similarity, changed }] : [];
			});
			const named = fresh.slice(0, suggest.max);
			if (named.length === 0) return undefined;
			// An aside to the entries: they are named without it when it is not there in time.
			const notes = (await Promise.race([found.notes, late.promise])) ?? 0;
			const loaded = toolsets.state().some(toolset => toolset.id === knowledge.id && toolset.loaded);
			const details: Shown = {
				turn,
				entries: named.map(({ entry, similarity }) => ({ id: entry.id, revision: entry.revision, similarity })),
			};
			return {
				message: {
					customType: SUGGEST_TYPE,
					content: block(named, fresh.length, found.entries.length === COUNTED, notes, loaded),
					display: true,
					details,
					// Know's words, not the person's.
					attribution: "agent",
				},
			};
		} finally {
			clearTimeout(timer);
		}
	});
}
