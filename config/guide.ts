/**
 * Conventions for agents: `~/.know/guide.md` for every project and `<root>/.know/guide.md` for one.
 * Free Markdown written by a person: when to record, what must be restricted, which topics and
 * tags to use. Agents are given it as written, apart from two things that make a half-written
 * file safe to deliver: HTML comments are removed (the template's prompts and examples are
 * comments), and a heading with nothing under it is left out.
 */
import { join } from "node:path";
import { CATALOG_TOPIC_RULE } from "../protocol/guidance.ts";
import { readText, writeAtomic } from "./files.ts";
import { ConfigError } from "./keys.ts";
import { type ConfigPaths, DIR, type LoadedConfig } from "./layers.ts";

export type GuideLayer = "global" | "project";

/** Conventions that apply to a session. */
export interface Guide {
	layer: "global" | "project";
	path: string;
	/** What agents are to read: never empty. */
	text: string;
}

/** A place a guide can be, whether or not one is there. */
export interface GuideFile {
	layer: GuideLayer;
	path: string;
	exists: boolean;
	/** What it gives agents; empty when the file is missing, blank, or still only the template. */
	text: string;
}

/** The guide file of a layer; null for `project` outside a project. */
export function guideFile(paths: ConfigPaths, layer: GuideLayer): string | null {
	if (layer === "global") return join(paths.home, "guide.md");
	return paths.root === null ? null : join(paths.root, DIR, "guide.md");
}

const HEADING = /^(#{1,6})\s/;
const FENCE = /^\s*(```|~~~)/;

/** What a guide file gives agents: its text without HTML comments and without headings that have nothing under them. */
function conventions(markdown: string): string {
	const kept: string[] = [];
	/** Headings read but not yet known to have anything under them. */
	let pending: { level: number; line: string }[] = [];
	let fenced = false;
	for (const line of markdown.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
		if (FENCE.test(line)) fenced = !fenced;
		const level = fenced ? undefined : HEADING.exec(line)?.[1]?.length;
		if (level !== undefined) {
			// A heading of the same or a higher rank ends the sections before it: those were empty.
			pending = pending.filter(heading => heading.level < level);
			pending.push({ level, line });
		} else if (line.trim() === "") {
			if (pending.length === 0) kept.push("");
		} else {
			for (const heading of pending) kept.push(heading.line, "");
			pending = [];
			kept.push(line);
		}
	}
	return kept
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** The guide files of this place, global first; the project's only inside a project. Throws when one is there but cannot be read. */
export function listGuides(paths: ConfigPaths): GuideFile[] {
	const files: GuideFile[] = [];
	for (const layer of ["global", "project"] as const) {
		const path = guideFile(paths, layer);
		if (path === null) continue;
		const markdown = readText(path);
		files.push({ layer, path, exists: markdown !== null, text: markdown === null ? "" : conventions(markdown) });
	}
	return files;
}

/**
 * The conventions that apply here, global first, then the project's. A file that is missing, blank
 * or still only the template is left out. Throws a `ConfigError` when a file is there but cannot
 * be read.
 */
export function readGuides(loaded: LoadedConfig): Guide[] {
	return listGuides(loaded.paths)
		.filter(file => file.text !== "")
		.map(({ layer, path, text }) => ({ layer, path, text }));
}

const WHERE: Record<GuideLayer, { title: string; reach: string; topics: string; scope: string }> = {
	global: {
		title: "Conventions for agents recording in Know",
		reach: "Agents you start read this file at the beginning of a session, in every project. A project adds its own in <root>/.know/guide.md.",
		topics: "- Topics start with the project's name, then the area: `api.retries`, `api.search.auth`.",
		scope: "- Anything about my own machines and logins is recorded for me alone: scope `user/<my name>`.",
	},
	project: {
		title: "Conventions for agents recording in Know for this project",
		reach: "Agents working in this project read this file at the beginning of a session, after the conventions of the person who started them (~/.know/guide.md). Commit it.",
		topics: "- Topics start with `api.` and name the area, not the task: `api.retries`, `api.search.auth`.",
		scope: "- Everything else is for the project's agents only: scope `api/*`.",
	},
};

/**
 * A guide to start from. Everything but the headings is a comment, so until something is written
 * under a heading the file gives agents nothing (see `conventions`).
 */
function guideTemplate(layer: GuideLayer): string {
	const where = WHERE[layer];
	return `# ${where.title}

<!--
${where.reach}

Write your conventions under the headings, in plain sentences an agent can follow. Agents see
the file as you write it, except that comments like this one are removed and a heading with
nothing under it is left out: as long as you have written nothing, they are given nothing.
The examples in the comments are only examples. To use one, move it out of its comment and
make it true; delete the rest when you are done. \`know guide\` shows what agents will read.
-->

## What to record

<!-- When is something worth an entry, and of which type? For example:
- Record a \`decision\` whenever an approach is chosen over another, with the alternatives and why they lost.
- Record a \`finding\` when the cause of a bug is understood, before fixing it: what was observed, and how to see it again.
- Keep one identity entry per service, tool or piece of software, using an existing type that fits, and update it when its purpose, location or owner changes.
-->

## What not to record

<!-- What would only add noise? For example:
- Nothing the code or the commit history already says: no summaries of changes, no progress notes.
- Nothing you have not checked yourself. A guess goes to the person in the session, not into the knowledge base.
-->

## Topics and tags

<!-- Where entries are filed and how they are tagged, so that they are found again. For example:
${where.topics}
- ${CATALOG_TOPIC_RULE}
- Tags in use: \`adr\` (architecture decisions), \`perf\`, \`security\`, \`flaky-test\`. Reuse one of them before inventing another; \`know tags\` lists the ones that exist.
-->

## Scopes and sensitive material

<!-- Who may read what, and what must never be recorded. For example:
- Credentials, tokens and personal data are never recorded, in any scope. Record where a secret is kept, not the secret.
- Security findings and anything about customers go to the scope \`@security\`, with a summary that gives nothing away.
${where.scope}
-->
`;
}

/** The guide file of a layer, created from the template when it is not there yet: something to open in an editor. */
export function ensureGuide(paths: ConfigPaths, layer: GuideLayer): { path: string; created: boolean } {
	const path = guideFile(paths, layer);
	if (path === null) {
		throw new ConfigError(
			`There is no project here (no ${DIR}/ directory in the working directory or above it), so there is no project guide. Create the project with \`know init\`, or write the conventions for every project with \`know guide edit --global\`.`,
		);
	}
	const created = readText(path) === null;
	if (created) writeAtomic(path, guideTemplate(layer));
	return { path, created };
}
