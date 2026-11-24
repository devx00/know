/** Making a directory a Know project. */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorText, isDirectory, readText, writeAtomic } from "./files.ts";
import { ensureGuide } from "./guide.ts";
import { ConfigError } from "./keys.ts";
import { type ConfigPaths, DIR, type Env, ensureConfigFile, globalDir } from "./layers.ts";

/** What must stay out of the repository: personal settings and machine-local state. */
const IGNORED = ["config.local.yaml", "state.yaml"];

export interface InitResult {
	root: string;
	/** Paths this call made. */
	created: string[];
	/** Paths that were already there and were left as they are. */
	kept: string[];
}

/**
 * Makes `dir` a project: `.know/` with `config.yaml`, a `guide.md` to write the project's
 * conventions in, `ingest/`, and a `.gitignore` for the files that are not to be committed. Safe
 * to repeat: what exists is kept.
 */
export function initProject(dir: string, env: Env = process.env): InitResult {
	const root = resolve(dir);
	const know = join(root, DIR);
	const paths: ConfigPaths = { home: globalDir(env), root };
	if (know === paths.home) {
		throw new ConfigError(`${know} is the global configuration directory, so ${root} cannot be a project. Run this in the project's own directory.`);
	}
	const result: InitResult = { root, created: [], kept: [] };
	const made = (file: { path: string; created: boolean }): void => {
		(file.created ? result.created : result.kept).push(file.path);
	};
	const ingest = join(know, "ingest");
	const hadIngest = isDirectory(ingest);
	if (!hadIngest) {
		try {
			mkdirSync(ingest, { recursive: true });
		} catch (err) {
			throw new ConfigError(`Cannot create ${ingest}: ${errorText(err)}. Check that ${root} exists and is writable.`);
		}
	}
	made(ensureConfigFile(paths, "project"));
	made(ensureGuide(paths, "project"));
	made({ path: ingest, created: !hadIngest });
	const gitignore = join(know, ".gitignore");
	const existing = readText(gitignore);
	const lines = existing === null ? [] : existing.split(/\r?\n/).map(line => line.trim());
	const missing = IGNORED.filter(name => !lines.includes(name));
	if (missing.length > 0) {
		const before = existing === null || existing === "" ? "" : existing.endsWith("\n") ? existing : `${existing}\n`;
		writeAtomic(gitignore, `${before}${missing.join("\n")}\n`);
	}
	made({ path: gitignore, created: existing === null });
	return result;
}
