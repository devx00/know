/** What every command handler is given: the configuration, the daemon on demand, output and questions. */
import { createInterface } from "node:readline/promises";
import { type Config, type LoadedConfig, loadConfig, requireUser } from "@know/config";
import { UsageError } from "./args.ts";
import { Client } from "./client.ts";

export interface Context {
	loaded: LoadedConfig;
	config: Config;
	cwd: string;
	/** `--json`: print results as JSON. */
	json: boolean;
	/** Whether a person can be asked: standard input and output are both terminals. */
	interactive: boolean;
	/** The connection to knowd, made on first use. Rejects with `Unreachable` when it cannot be made. */
	knowd(): Promise<Client>;
	/** A line of the result, on standard output. */
	print(text: string): void;
	/** Something beside the result, on standard error. */
	note(text: string): void;
	/** The result: `raw` as JSON under `--json`, otherwise the text `human` makes of it. */
	show(raw: unknown, human: () => string): void;
	/** Returns once the person agreed (or `--yes` was given); otherwise throws and nothing is to be changed. */
	confirm(question: string): Promise<void>;
	/** One line typed by the person. Only when `interactive`. */
	ask(question: string): Promise<string>;
	/** The help text for the words after `know`. */
	help(words: readonly string[]): string;
}

export interface ContextOptions {
	cwd: string;
	json: boolean;
	yes: boolean;
	help(words: readonly string[]): string;
}

export function createContext(options: ContextOptions): { ctx: Context; close(): void } {
	const loaded = loadConfig({ cwd: options.cwd });
	const note = (text: string): void => {
		process.stderr.write(`${text}\n`);
	};
	for (const problem of loaded.problems) {
		note(`know: ignoring ${problem.key === null ? "" : `\`${problem.key}\` in `}${problem.source}: ${problem.message}`);
	}
	const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
	let client: Promise<Client> | null = null;
	const ask = async (question: string): Promise<string> => {
		const readline = createInterface({ input: process.stdin, output: process.stderr });
		try {
			return await readline.question(question);
		} finally {
			readline.close();
		}
	};
	const ctx: Context = {
		loaded,
		config: loaded.config,
		cwd: options.cwd,
		json: options.json,
		interactive,
		knowd: () => {
			// Inside the promise, so that a missing `user.name` rejects like any other failure to connect.
			client ??= (async () => Client.connect({ url: loaded.config.daemon.url, user: requireUser(loaded), cwd: options.cwd }))();
			return client;
		},
		print: text => {
			process.stdout.write(`${text}\n`);
		},
		note,
		show: (raw, human) => {
			process.stdout.write(`${options.json ? JSON.stringify(raw, null, 2) : human()}\n`);
		},
		confirm: async question => {
			if (options.yes) return;
			if (!interactive) throw new UsageError(`${question} Not asking, because this is not a terminal: pass --yes to go ahead.`);
			const answer = await ask(`${question} [y/N] `);
			if (!/^y(es)?$/i.test(answer.trim())) throw new Error("Cancelled: nothing was changed.");
		},
		ask,
		help: options.help,
	};
	return {
		ctx,
		close: () => {
			// A failed connection has nothing to close.
			client?.then(
				connected => connected.close(),
				() => {},
			);
		},
	};
}
