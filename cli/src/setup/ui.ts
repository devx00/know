/** How the wizard talks to the person. Every question can be passed with Enter, which keeps what is there. */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

export interface Option<T extends string> {
	value: T;
	label: string;
}

export interface Ui {
	say(text: string): void;
	/** A line of text; undefined when the person passed (Enter). `check` says why a value will not do. */
	text(question: string, now: string | null, check?: (value: string) => string | null): Promise<string | undefined>;
	/** Yes or no; Enter gives `fallback`. */
	yes(question: string, fallback: boolean): Promise<boolean>;
	/** One of `options`, by number or by value; undefined when the person passed. */
	pick<T extends string>(question: string, options: readonly Option<T>[], now: T | null): Promise<T | undefined>;
	/** Text that is not shown while typed; empty when the person passed. */
	secret(question: string): Promise<string>;
}

/** The person closed the input or pressed Ctrl-C in the middle of the questions. */
export class Cancelled extends Error {
	constructor() {
		super("Cancelled: nothing was changed.");
	}
}

/** `Ui` over one way of reading a line: the terminal, or a list of prepared lines in a test. */
export function lineUi(say: (text: string) => void, line: (prompt: string, hidden: boolean) => Promise<string>): Ui {
	return {
		say,
		text: async (question, now, check) => {
			for (;;) {
				const typed = (await line(`${question}${now === null ? "" : ` [${now}]`}: `, false)).trim();
				if (typed === "") return undefined;
				const problem = check?.(typed) ?? null;
				if (problem === null) return typed;
				say(`  ${problem}`);
			}
		},
		yes: async (question, fallback) => {
			for (;;) {
				const typed = (await line(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `, false)).trim().toLowerCase();
				if (typed === "") return fallback;
				if (typed === "y" || typed === "yes") return true;
				if (typed === "n" || typed === "no") return false;
				say("  Answer y or n, or press Enter to keep what is in capitals.");
			}
		},
		pick: async (question, options, now) => {
			say(question);
			options.forEach((option, index) => {
				say(`  ${index + 1}. ${option.label}${option.value === now ? "  (now)" : ""}`);
			});
			for (;;) {
				const typed = (await line(`Choose 1-${options.length}, or Enter to keep it as it is: `, false)).trim();
				if (typed === "") return undefined;
				const chosen = options[Number(typed) - 1] ?? options.find(option => option.value === typed);
				if (chosen !== undefined) return chosen.value;
				say(`  Type a number from 1 to ${options.length}.`);
			}
		},
		secret: question => line(`${question}: `, true),
	};
}

/** The wizard on the terminal. `close` gives the terminal back. */
export function terminalUi(): { ui: Ui; close(): void } {
	let hidden = false;
	// readline echoes what is typed by writing it to its output: dropping that is what hides a key.
	const output = new Writable({
		write(chunk, _encoding, done) {
			if (!hidden) process.stdout.write(chunk);
			done();
		},
	});
	const readline = createInterface({ input: process.stdin, output, terminal: true });
	let closed = false;
	let waiting: ((err: Error) => void) | null = null;
	readline.on("close", () => {
		closed = true;
		waiting?.(new Cancelled());
	});
	// Without a listener readline only pauses on Ctrl-C, and the wizard would sit there.
	readline.on("SIGINT", () => readline.close());
	const line = (prompt: string, hide: boolean): Promise<string> => {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		if (closed) {
			reject(new Cancelled());
			return promise;
		}
		waiting = reject;
		// The prompt goes through readline, which redraws it when the line is edited; hiding starts after it is out.
		readline.question(prompt, answer => {
			waiting = null;
			hidden = false;
			if (hide) process.stdout.write("\n");
			resolve(answer);
		});
		hidden = hide;
		return promise;
	};
	return {
		ui: lineUi(text => {
			process.stdout.write(`${text}\n`);
		}, line),
		close: () => {
			waiting = null;
			readline.close();
		},
	};
}
