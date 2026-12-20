/**
 * The terminal for the length of the program: the alternate screen, raw input, and giving both
 * back however the program ends. Only a kill that cannot be caught leaves the terminal as it was
 * set; `reset` or `stty sane` puts that right.
 */
import { writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { type InputEvent, InputDecoder } from "./input.ts";

const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?2004h";
const LEAVE = "\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l";
const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1006l\x1b[?1000l";
const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const;

export interface TerminalHandlers {
	input(event: InputEvent): void;
	/** The size changed, or the screen has to be drawn again in full (after a suspend). */
	redraw(): void;
}

export class Terminal {
	readonly #mouse: boolean;
	readonly #handlers: TerminalHandlers;
	readonly #decoder: InputDecoder;
	/** A character's bytes can arrive in two reads. */
	readonly #utf8 = new StringDecoder("utf8");
	#active = false;
	#started = false;

	constructor(mouse: boolean, handlers: TerminalHandlers) {
		this.#mouse = mouse;
		this.#handlers = handlers;
		this.#decoder = new InputDecoder(event => handlers.input(event));
	}

	get columns(): number {
		return process.stdout.columns ?? 80;
	}

	get rows(): number {
		return process.stdout.rows ?? 24;
	}

	start(): void {
		this.#started = true;
		// Whatever ends the process, the terminal is given back first.
		process.on("exit", this.#leave);
		for (const [signal, number] of Object.entries(SIGNALS)) {
			process.on(signal, () => {
				this.#leave();
				process.exit(128 + number);
			});
		}
		process.on("uncaughtException", this.#crash);
		process.on("unhandledRejection", this.#crash);
		process.on("SIGCONT", this.#resume);
		process.stdout.on("resize", this.#handlers.redraw);
		process.stdin.on("data", this.#data);
		this.#enter();
	}

	/** Gives the terminal back and stops listening, so that the process can end by itself. */
	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#leave();
		this.#decoder.stop();
		process.stdin.off("data", this.#data);
		process.stdin.pause();
		process.stdout.off("resize", this.#handlers.redraw);
		process.off("uncaughtException", this.#crash);
		process.off("unhandledRejection", this.#crash);
		process.off("SIGCONT", this.#resume);
	}

	write(data: string): void {
		if (this.#active) process.stdout.write(data);
	}

	/** Ctrl-Z: back to the shell with the terminal as it was; `fg` returns here. */
	suspend(): void {
		this.#leave();
		process.kill(process.pid, "SIGTSTP");
	}

	/** Puts `text` on the system clipboard through the terminal (OSC 52); terminals that do not support it ignore it. */
	copy(text: string): void {
		process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
	}

	#enter(): void {
		if (this.#active) return;
		this.#active = true;
		process.stdin.setRawMode(true);
		process.stdin.resume();
		process.stdout.write(ENTER + (this.#mouse ? MOUSE_ON : ""));
	}

	readonly #leave = (): void => {
		if (!this.#active) return;
		this.#active = false;
		const restore = (this.#mouse ? MOUSE_OFF : "") + LEAVE;
		try {
			// Synchronously: the process may be about to end, and what is queued would be lost.
			writeSync(process.stdout.fd, restore);
		} catch {
			process.stdout.write(restore);
		}
		try {
			process.stdin.setRawMode(false);
		} catch {
			// The terminal is gone (hang-up); there is nothing left to restore.
		}
	};

	readonly #resume = (): void => {
		if (!this.#started) return;
		this.#enter();
		this.#handlers.redraw();
	};

	readonly #crash = (reason: unknown): void => {
		this.#leave();
		const text = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
		process.stderr.write(`know tui stopped on an error it did not expect. The terminal was restored.\n${text}\n`);
		process.exit(1);
	};

	readonly #data = (chunk: Buffer | string): void => {
		this.#decoder.feed(typeof chunk === "string" ? chunk : this.#utf8.write(chunk));
	};
}
