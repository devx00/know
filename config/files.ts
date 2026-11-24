/** File access shared by the configuration, state and ingestion readers. All of it is synchronous, so a session can load its configuration before it does anything else. */
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ConfigError } from "./keys.ts";

/** Failures that mean "there is no such file" rather than "something is wrong". */
const ABSENT: Record<string, true> = { ENOENT: true, ENOTDIR: true };

export function isAbsent(err: unknown): boolean {
	return err instanceof Error && "code" in err && typeof err.code === "string" && ABSENT[err.code] === true;
}

export function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** The file's text, or null when there is no such file. */
export function readText(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch (err) {
		if (isAbsent(err)) return null;
		throw new ConfigError(`Cannot read ${path}: ${errorText(err)}. Check the file's permissions.`);
	}
}

export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch (err) {
		if (isAbsent(err)) return false;
		throw new ConfigError(`Cannot look at ${path}: ${errorText(err)}. Check its permissions.`);
	}
}

/** Replaces `path` in one step: a reader sees the old file or the new one, never part of one. */
export function writeAtomic(path: string, text: string): void {
	const temp = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(temp, text);
		renameSync(temp, path);
	} catch (err) {
		rmSync(temp, { force: true });
		throw new ConfigError(`Cannot write ${path}: ${errorText(err)}. Check that the directory exists and is writable.`);
	}
}

export function parseYaml(text: string, path: string): unknown {
	try {
		return Bun.YAML.parse(text);
	} catch (err) {
		throw new ConfigError(`${path} is not valid YAML: ${errorText(err)}. Fix it in an editor.`);
	}
}

/** Block-style YAML that is known to read back as `value`. */
export function toYaml(value: unknown, path: string): string {
	const yaml = `${Bun.YAML.stringify(value, null, 2).trimEnd()}\n`;
	// A value the writer quotes wrongly (selectors such as `*` and `@team` are YAML syntax) must not reach the file.
	if (!Bun.deepEquals(Bun.YAML.parse(yaml), value)) {
		throw new ConfigError(`Refusing to write ${path}: its YAML would not read back as the same values. Edit the file by hand instead.`);
	}
	return yaml;
}
