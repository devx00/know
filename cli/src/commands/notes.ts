/** Notes: free text left in passing, unreviewed until curation or a person resolves it. */
import { type Command, type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import { failingText, readFailing } from "../curate/pass.ts";
import { count, dim, listing, noteBlock } from "../format.ts";
import { choice, given, idByPrefix, limitFlag, ownerFlags, ownerOf, PRINCIPAL_FORMS, scopeFlag } from "./shared.ts";

const OUTCOMES = ["promoted", "merged", "discarded"] as const;

const TEST =
	"The test for leaving one: would another agent, a month from now, be wrong or lose real time without this, and could it not get it from the code or the docs?";

async function note(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const written = await knowd.request({
		op: "note.add",
		text: input.arg("text"),
		about: input.texts("about"),
		context: input.text("context") ?? `Written with the know command line in ${ctx.cwd}`.slice(0, 2000),
		scope: given(input.texts("scope")),
		topic: input.text("topic"),
	});
	ctx.show(
		written,
		() => `Noted ${written.id}, readable by ${written.scope.join(", ")}. It is pending until curation (\`know curate\`) or \`know notes resolve\` settles it.`,
	);
}

async function notes(ctx: Context, input: Input): Promise<void> {
	if (input.on("all") && input.on("resolved")) throw new UsageError("--all lists pending and resolved notes, --resolved only resolved ones: give one, or neither for the pending ones.");
	// The notes an entry came from are resolved ones: asking for them is asking for those.
	const status = input.on("all") ? "all" : input.on("resolved") || input.text("entry") !== undefined ? "resolved" : "pending";
	const knowd = await ctx.knowd();
	const found = await knowd.request({
		op: "note.list",
		status,
		by: input.text("by"),
		...ownerOf(input),
		about: input.text("about"),
		entry: input.text("entry"),
		limit: input.number("limit"),
	});
	// Why the pending ones are not being turned into knowledge, when that is what is happening:
	// `know curate --watch` runs elsewhere, and its failures are read here or in `know setup --check`.
	const failing = readFailing(ctx.loaded.paths.home);
	ctx.show(found, () => {
		const which = status === "all" ? "" : `${status} `;
		return [
			listing(found.map(noteBlock), status === "pending" ? "No notes are pending." : "No notes match.", "\n"),
			dim(`${count(found.length, `${which}note`)}, most recently written or resolved first.`),
			...(failing === null ? [] : [failingText(failing)]),
		].join("\n\n");
	});
}

async function resolve(ctx: Context, input: Input): Promise<void> {
	const outcome = choice(OUTCOMES, input.need("outcome"));
	if (outcome === undefined) throw new UsageError(`--outcome is one of ${OUTCOMES.join(", ")}.`);
	const entries = input.texts("entry");
	if (outcome === "discarded" && entries.length > 0) throw new UsageError("A discarded note became nothing: leave out --entry, or give the outcome it had.");
	if (outcome !== "discarded" && entries.length === 0) {
		throw new UsageError(`A ${outcome} note names what it became: --entry <id> for each entry it was ${outcome === "merged" ? "merged into" : "promoted to"}.`);
	}
	const knowd = await ctx.knowd();
	const id = await idByPrefix(
		input.arg("id"),
		{ kind: "note", lists: "`know notes --all`", label: note => `${note.status} · ${note.text.split("\n")[0] ?? ""}` },
		() => knowd.request({ op: "note.list", status: "all", limit: 200 }),
	);
	const resolved = await knowd.request({ op: "note.resolve", id, outcome, entries, reason: input.need("reason") });
	ctx.show(resolved, () => `Resolved.\n${noteBlock(resolved)}`);
}

export const NOTES: readonly Command[] = [
	{
		path: ["note"],
		summary: "Leave a note: something worth knowing, in your own words, with nothing else to choose.",
		details: `A note is the cheap way to add to the knowledge base: no type, topic, tags or fields. It is unreviewed, so searches leave it out unless asked (\`know search --notes include\`), until curation (\`know curate\`) makes proper entries of it, merges it into one, or discards it.\n\n${TEST}`,
		args: [{ name: "text", description: "What is worth knowing. Its first line serves as its title.", text: true }],
		flags: [
			{ name: "about", kind: "string", value: "id", many: true, description: "An entry the note corrects, adds to or concerns." },
			scopeFlag("Who may read it; everyone when not given (you are a person)."),
			{ name: "topic", kind: "string", value: "topic", description: "Where it is filed until it is resolved; `notes` when not given." },
			{ name: "context", kind: "text", value: "text", description: "What you were doing when you wrote it; where you ran the command when not given." },
		],
		run: note,
	},
	{
		path: ["notes"],
		summary: "List the pending notes: what was left in passing and not yet turned into knowledge.",
		details:
			"Each note is shown whole, with what it is about and, once resolved, what became of it and why. `know notes --entry <id>` lists the notes an entry was promoted or merged from.",
		flags: [
			{ name: "all", kind: "boolean", description: "Resolved notes too." },
			{ name: "resolved", kind: "boolean", description: "Only resolved notes, most recently resolved first." },
			{ name: "by", kind: "string", value: "principal", description: `Only notes this principal wrote: ${PRINCIPAL_FORMS}.` },
			...ownerFlags("notes", "written by"),
			{ name: "about", kind: "string", value: "id", description: "Only notes about this entry." },
			{ name: "entry", kind: "string", value: "id", description: "Only the resolved notes this entry was promoted or merged from." },
			limitFlag(200, 50),
		],
		run: notes,
	},
	{
		path: ["notes", "resolve"],
		summary: "Resolve a pending note by hand: say what became of it. Curation does this for you.",
		details:
			"The note is retired with the outcome and reason kept. `promoted`: you recorded proper entries from it (`know put`). `merged`: you added what it says to existing entries (`know put --update`). Both name those entries with --entry. `discarded`: it does not pass the test, repeats what is known, or is wrong. A resolution cannot be changed.",
		args: [{ name: "id", description: "The note's id, or the start of it (`know notes`)." }],
		flags: [
			{ name: "outcome", kind: "string", choices: OUTCOMES, required: true, description: "What became of it." },
			{ name: "entry", kind: "string", value: "id", many: true, description: "An entry it was promoted to or merged into; not for `discarded`." },
			{ name: "reason", kind: "text", value: "text", required: true, description: "What it became, or why it was not kept." },
		],
		run: resolve,
	},
];
