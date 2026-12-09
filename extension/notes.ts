/**
 * Notes: the cheap way for an agent to contribute to the knowledge base. A note is free text with
 * nothing to choose, and `know_note` is among every session's tools with no toolset to load first,
 * because a contribution that takes a detour is not made. What keeps that from filling the
 * knowledge base with noise is the test in the tool's description, and that a note stays out of
 * searches until curation has made proper entries of it.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, readers, text } from "./client.ts";

/** `NoteAdd.context` in @know/protocol. */
const CONTEXT_MAX = 2000;

/**
 * Asked at the end of the result that completes a Know task: the one moment an agent is prompted
 * to contribute. The test itself is in the description of know_note, which every session has.
 */
export const COMPLETION_QUESTION =
	"One question before you move on: did this work teach you anything that passes the test for a note (see know_note)? If so, leave one; if not, leave nothing.";

/** What the session was doing when it wrote a note: its title, where it runs and the Know task it holds. */
function context(client: Client): string | undefined {
	const { title, cwd, state } = client;
	const parts = [
		...(title === undefined ? [] : [`session "${title}"`]),
		...(cwd === undefined ? [] : [`in ${cwd}`]),
		...(state.task === undefined ? [] : [`on task ${state.task}`]),
	];
	return parts.length === 0 ? undefined : parts.join(", ").slice(0, CONTEXT_MAX);
}

/** Registers `know_note` with one session's `pi`, active from the start. */
export function registerNote(pi: ExtensionAPI, client: Client): void {
	const z = pi.zod;
	// Hoisted into a const: written inline in the tool definition it infers `unknown` params.
	const noteParams = z.object({
		text: z
			.string()
			.describe("What is worth knowing, written to stand on its own: name the files, versions and facts. Its first line serves as its title."),
		about: z
			.array(z.string())
			.describe("Ids of the knowledge base entries the note corrects, adds to or concerns, when you have them.")
			.optional(),
	});
	pi.registerTool({
		name: "know_note",
		label: "Know: Note",
		// In every session's context: kept to the test and what a note is.
		description:
			"Leave a note in the shared Know knowledge base for other agents and later sessions: one call, free text, nothing else to choose. The test: would another agent, a month from now, be wrong or lose real time without this, and could it not get it from the code or the docs? What passes: a cause that took effort to find, a decision and its reason, behaviour that contradicts what one would assume, a dead end. What does not: anything that can be read off the repository, progress reports, what you did. A note is unreviewed: searches leave it out unless they ask for notes, until curation makes proper entries of it or discards it.",
		loadMode: "essential",
		approval: "write",
		parameters: noteParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const note = await client.request({ op: "note.add", text: params.text, about: params.about, context: context(client) });
			return {
				...text(`Noted (id=${note.id}), readable by ${readers(note.scope)}. Curation takes it from here; nothing more is asked of you.`),
				details: { note },
			};
		},
	});
}
