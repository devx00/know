/**
 * Ingestion instructions: markdown files that tell an agent how to bring one source of information
 * into the knowledge base. `<root>/.know/ingest/<name>.md` for a project, `~/.know/ingest/<name>.md`
 * for every project; the project's file wins when both have the name.
 *
 * A file opens with YAML frontmatter (`description` required; `types` and `sources` optional) and
 * the rest is the instructions.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { errorText, isAbsent, parseYaml, readText, writeAtomic } from "./files.ts";
import { checkValue, ConfigError, freeText, isRecord, isStringList, NAME, TYPE_NAME, type ValueSpec } from "./keys.ts";
import { type ConfigPaths, type ConfigProblem, DIR } from "./layers.ts";

export type IngestLayer = "project" | "global";

export interface Ingest {
	name: string;
	layer: IngestLayer;
	path: string;
	/** What it brings into the knowledge base, in one line. */
	description: string;
	/** The knowledge-base types it records. */
	types: string[];
	/** Where it reads from: paths, URLs, commands. */
	sources: string[];
	/** The body: what the agent is to do. */
	instructions: string;
}

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

const DESCRIPTION: ValueSpec = { kind: "string", syntax: freeText("description", 500) };
const TYPES: ValueSpec = { kind: "list", syntax: TYPE_NAME, max: 50 };
const SOURCES: ValueSpec = { kind: "list", syntax: freeText("source", 500), max: 50 };

/** The directory of a layer's ingestion files; null for `project` outside a project. */
export function ingestDir(paths: ConfigPaths, layer: IngestLayer): string | null {
	if (layer === "global") return join(paths.home, "ingest");
	return paths.root === null ? null : join(paths.root, DIR, "ingest");
}

function parseIngest(name: string, layer: IngestLayer, path: string, text: string): Ingest {
	const match = FRONTMATTER.exec(text);
	if (match === null) {
		throw new ConfigError(`${path} must open with YAML frontmatter between two \`---\` lines, holding at least \`description:\`. Add it in an editor.`);
	}
	const front = parseYaml(match[1] ?? "", path);
	if (!isRecord(front)) throw new ConfigError(`The frontmatter of ${path} must be a YAML mapping with at least \`description:\`. Fix it in an editor.`);
	const problem =
		checkValue(DESCRIPTION, front.description) ??
		(front.types === undefined || front.types === null ? null : checkValue(TYPES, front.types)) ??
		(front.sources === undefined || front.sources === null ? null : checkValue(SOURCES, front.sources));
	if (problem !== null || typeof front.description !== "string") {
		throw new ConfigError(`The frontmatter of ${path} is not usable: ${problem ?? "`description` is missing"}. It takes \`description\` (required), \`types\` and \`sources\` (lists).`);
	}
	return {
		name,
		layer,
		path,
		description: front.description,
		types: isStringList(front.types) ? front.types : [],
		sources: isStringList(front.sources) ? front.sources : [],
		instructions: text.slice(match[0].length).trim(),
	};
}

function namesIn(dir: string): string[] {
	try {
		return readdirSync(dir)
			.filter(file => file.endsWith(".md"))
			.map(file => file.slice(0, -".md".length))
			.sort();
	} catch (err) {
		if (isAbsent(err)) return [];
		throw new ConfigError(`Cannot list ${dir}: ${errorText(err)}. Check its permissions.`);
	}
}

/** Every ingestion that applies here, the project's first. Files that cannot be used are reported, not returned. */
export function listIngests(paths: ConfigPaths): { ingests: Ingest[]; problems: ConfigProblem[] } {
	const ingests: Ingest[] = [];
	const problems: ConfigProblem[] = [];
	for (const layer of ["project", "global"] as const) {
		const dir = ingestDir(paths, layer);
		if (dir === null) continue;
		for (const name of namesIn(dir)) {
			const path = join(dir, `${name}.md`);
			if (ingests.some(ingest => ingest.name === name)) continue;
			const nameProblem = NAME.check(name);
			if (nameProblem !== null) {
				problems.push({ source: path, key: null, message: `the file name cannot name an ingestion: expected ${nameProblem}` });
				continue;
			}
			try {
				const text = readText(path);
				if (text !== null) ingests.push(parseIngest(name, layer, path, text));
			} catch (err) {
				if (!(err instanceof ConfigError)) throw err;
				problems.push({ source: path, key: null, message: err.message });
			}
		}
	}
	return { ingests, problems };
}

function checkName(name: string): void {
	const problem = NAME.check(name);
	if (problem !== null) throw new ConfigError(`\`${name}\` cannot name an ingestion: use ${problem}.`);
}

/** One ingestion by name: the project's, else the global one. */
export function readIngest(paths: ConfigPaths, name: string): Ingest {
	checkName(name);
	const tried: string[] = [];
	for (const layer of ["project", "global"] as const) {
		const dir = ingestDir(paths, layer);
		if (dir === null) continue;
		const path = join(dir, `${name}.md`);
		const text = readText(path);
		if (text !== null) return parseIngest(name, layer, path, text);
		tried.push(path);
	}
	throw new ConfigError(
		`There is no ingestion \`${name}\` (looked for ${tried.join(" and ")}). \`know ingest list\` shows the ones there are; \`know ingest new ${name}\` creates it.`,
	);
}

function template(name: string): string {
	return `---
description: What ${name} brings into the knowledge base, in one line
# types: [type.names, it.records]
# sources: ["where it reads from: paths, URLs or commands"]
---
Replace this text with the instructions for the agent that runs the ingestion. Say:

- where the information is and how to read it;
- what to record: which entry types, under which topic, with which scope, and what identifies
  an entry so that a later run updates it instead of recording it twice;
- what to leave out;
- how to tell that the run is complete, and what to report as its result.
`;
}

/** Creates an ingestion from the template and returns its path. An existing file is never replaced. */
export function createIngest(paths: ConfigPaths, name: string, layer: IngestLayer): string {
	checkName(name);
	const dir = ingestDir(paths, layer);
	if (dir === null) {
		throw new ConfigError(
			`There is no project here (no ${DIR}/ directory in the working directory or above it). Create one with \`know init\`, or create the ingestion for every project with \`--global\`.`,
		);
	}
	const path = join(dir, `${name}.md`);
	if (readText(path) !== null) throw new ConfigError(`${path} already exists. Edit it, or choose another name.`);
	writeAtomic(path, template(name));
	return path;
}
