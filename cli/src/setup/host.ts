/**
 * Everything `know setup` reaches outside its own process, in one interface: programs it starts,
 * files it reads and writes, knowd. The wizard decides and describes with it; a test gives it one
 * that records instead of doing.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Env, globalDir } from "@know/config";
import type { RequestInput, Results } from "@know/protocol";
import { Client } from "../client.ts";

export interface Ran {
	code: number;
	stdout: string;
	stderr: string;
}

/** The part of a connection to knowd the wizard uses. */
export interface Knowd {
	request<R extends RequestInput>(req: R): Promise<Results[R["op"]]>;
	close(): void;
}

export interface Host {
	platform: NodeJS.Platform;
	/** The person's home directory: `Library/LaunchAgents` is under it. */
	home: string;
	/** The global Know directory: `~/.know`, or what `KNOW_HOME` names. */
	knowHome: string;
	uid: number;
	/** The checkout of Know that holds `compose.yaml`, `link/` and `extension/`; null when none was found. */
	repo: string | null;
	env: Env;
	/** The path of a program on PATH. */
	which(name: string): string | null;
	/** Runs a program that only reports. Null when it could not be started. */
	look(argv: readonly string[], cwd?: string): Promise<Ran | null>;
	/** Runs a program that changes something. */
	run(argv: readonly string[], cwd?: string): Promise<Ran>;
	read(path: string): string | null;
	/** The permission bits of a file; null when it is not there. */
	mode(path: string): number | null;
	write(path: string, content: string, mode: number): void;
	copy(from: string, to: string): void;
	remove(path: string): void;
	/** Why knowd's `/healthz` at `url` did not answer; null when it did. */
	unhealthy(url: string): Promise<string | null>;
	/** Connects to knowd as the person `user`. */
	knowd(url: string, user: string): Promise<Knowd>;
	now(): Date;
	sleep(ms: number): Promise<void>;
}

const LOOK_TIMEOUT_MS = 15_000;

async function spawn(argv: readonly string[], cwd: string | undefined, timeout: number | undefined): Promise<Ran> {
	const child = Bun.spawn([...argv], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { code, stdout, stderr };
}

function isRepo(dir: string): boolean {
	return existsSync(join(dir, "compose.yaml")) && existsSync(join(dir, "link", "Cargo.toml")) && existsSync(join(dir, "extension", "package.json"));
}

/**
 * The Know checkout: the one named, else the one this program was built in (`dist/know`) or runs
 * from (`cli/src`), else the nearest ancestor of the working directory that is one.
 */
export function findRepo(cwd: string, named: string | undefined): string | null {
	if (named !== undefined) return isRepo(resolve(named)) ? realpathSync(resolve(named)) : null;
	const starts: string[] = [];
	try {
		starts.push(dirname(realpathSync(process.execPath)));
	} catch {
		// A program that cannot find itself still has the other places to look.
	}
	starts.push(import.meta.dir, cwd);
	for (const start of starts) {
		for (let dir = resolve(start); ; dir = dirname(dir)) {
			if (isRepo(dir)) return dir;
			if (dirname(dir) === dir) break;
		}
	}
	return null;
}

export function systemHost(options: { cwd: string; repo?: string; env?: Env }): Host {
	const env = options.env ?? process.env;
	return {
		platform: process.platform,
		home: homedir(),
		knowHome: globalDir(env),
		uid: userInfo().uid,
		repo: findRepo(options.cwd, options.repo),
		env,
		which: name => Bun.which(name),
		look: async (argv, cwd) => {
			try {
				return await spawn(argv, cwd, LOOK_TIMEOUT_MS);
			} catch {
				return null;
			}
		},
		run: async (argv, cwd) => {
			try {
				return await spawn(argv, cwd, undefined);
			} catch (err) {
				return { code: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
			}
		},
		read: path => {
			try {
				return statSync(path).isFile() ? readFileSync(path, "utf8") : null;
			} catch {
				return null;
			}
		},
		mode: path => {
			try {
				return statSync(path).mode & 0o777;
			} catch {
				return null;
			}
		},
		write: (path, content, mode) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, content, { mode });
			// `mode` above applies only to a file that was not there.
			chmodSync(path, mode);
		},
		copy: (from, to) => {
			mkdirSync(dirname(to), { recursive: true });
			copyFileSync(from, to);
		},
		remove: path => rmSync(path, { force: true }),
		unhealthy: async url => {
			try {
				const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
				return response.ok ? null : `it answered ${response.status}`;
			} catch (err) {
				return err instanceof Error ? err.message : String(err);
			}
		},
		knowd: (url, user) => Client.connect({ url, user, cwd: options.cwd }),
		now: () => new Date(),
		sleep: ms => Bun.sleep(ms),
	};
}
