/** What the terminal sends, decoded: keys by name, pasted text, and the mouse. */

export interface KeyEvent {
	kind: "key";
	/**
	 * `a`, `A`, `?`, `space`, `enter`, `esc`, `tab`, `backtab`, `backspace`, `delete`, `up`, `down`,
	 * `left`, `right`, `home`, `end`, `pgup`, `pgdn`, `f1`...; with a modifier `ctrl-c`, `alt-enter`.
	 */
	name: string;
	/** What the key types into a text field; "" for keys that type nothing. */
	text: string;
}

export interface PasteEvent {
	kind: "paste";
	text: string;
}

export interface MouseEvent {
	kind: "mouse";
	what: "press" | "up" | "down";
	/** Screen cell, from 0. */
	x: number;
	y: number;
}

export type InputEvent = KeyEvent | PasteEvent | MouseEvent;

const CSI_KEYS: Record<string, string> = {
	A: "up",
	B: "down",
	C: "right",
	D: "left",
	H: "home",
	F: "end",
	Z: "backtab",
	"1~": "home",
	"2~": "insert",
	"3~": "delete",
	"4~": "end",
	"5~": "pgup",
	"6~": "pgdn",
	"7~": "home",
	"8~": "end",
	"11~": "f1",
	"12~": "f2",
	"13~": "f3",
	"14~": "f4",
	"15~": "f5",
};
const SS3_KEYS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", P: "f1", Q: "f2", R: "f3", S: "f4" };
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
/** How long a lone ESC waits for the rest of a sequence before it is the Escape key. */
const ESC_WAIT_MS = 40;

function key(name: string, text = ""): KeyEvent {
	return { kind: "key", name, text };
}

function modified(name: string, modifier: number): string {
	// xterm: 1 + (1 shift, 2 alt, 4 ctrl).
	const bits = modifier - 1;
	return `${bits & 4 ? "ctrl-" : ""}${bits & 2 ? "alt-" : ""}${bits & 1 ? "shift-" : ""}${name}`;
}

function plain(char: string): KeyEvent {
	const code = char.codePointAt(0) ?? 0;
	if (char === "\r" || char === "\n") return key(char === "\n" ? "ctrl-j" : "enter");
	if (char === "\t") return key("tab");
	if (char === "\x7f" || char === "\b") return key("backspace");
	if (char === " ") return key("space", " ");
	if (code === 0) return key("ctrl-space");
	if (code < 27) return key(`ctrl-${String.fromCharCode(code + 96)}`);
	if (code < 32) return key(`ctrl-${String.fromCharCode(code + 64).toLowerCase()}`);
	return key(char, char);
}

/** Turns the bytes of standard input into events. Sequences may arrive in pieces; `feed` keeps what is unfinished. */
export class InputDecoder {
	#pending = "";
	#pasting: string | null = null;
	#timer: Timer | undefined;
	readonly #emit: (event: InputEvent) => void;

	constructor(emit: (event: InputEvent) => void) {
		this.#emit = emit;
	}

	feed(data: string): void {
		clearTimeout(this.#timer);
		this.#pending += data;
		this.#drain(false);
		if (this.#pending !== "") {
			this.#timer = setTimeout(() => {
				this.#drain(true);
			}, ESC_WAIT_MS);
		}
	}

	stop(): void {
		clearTimeout(this.#timer);
	}

	/** `final`: nothing more is coming, so what looks like the start of a sequence is taken as keys. */
	#drain(final: boolean): void {
		for (;;) {
			if (this.#pasting !== null) {
				const end = this.#pending.indexOf(PASTE_END);
				if (end === -1) {
					this.#pasting += this.#pending;
					this.#pending = "";
					return;
				}
				this.#emit({ kind: "paste", text: (this.#pasting + this.#pending.slice(0, end)).replace(/\r\n?/g, "\n") });
				this.#pasting = null;
				this.#pending = this.#pending.slice(end + PASTE_END.length);
				continue;
			}
			if (this.#pending === "") return;
			const used = this.#one(this.#pending, final);
			if (used === 0) return;
			this.#pending = this.#pending.slice(used);
		}
	}

	/** Decodes what `data` starts with and returns how much of it that was; 0 when it is unfinished. */
	#one(data: string, final: boolean): number {
		if (data[0] !== "\x1b") {
			const char = String.fromCodePoint(data.codePointAt(0) ?? 0);
			this.#emit(plain(char));
			return char.length;
		}
		if (data.length === 1) {
			if (!final) return 0;
			this.#emit(key("esc"));
			return 1;
		}
		if (data.startsWith(PASTE_START)) {
			this.#pasting = "";
			return PASTE_START.length;
		}
		const second = data[1] ?? "";
		if (second === "[") {
			// Parameters, then one final byte.
			const match = /^\x1b\[([<?]?[0-9;]*)([@-~])/.exec(data);
			if (match === null) {
				if (!final && /^\x1b\[[<?]?[0-9;]*$/.test(data)) return 0;
				this.#emit(key("esc"));
				return 1;
			}
			this.#csi(match[1] ?? "", match[2] ?? "");
			return match[0].length;
		}
		if (second === "O") {
			if (data.length < 3) {
				if (!final) return 0;
				this.#emit(key("alt-O"));
				return 2;
			}
			const name = SS3_KEYS[data[2] ?? ""];
			if (name !== undefined) this.#emit(key(name));
			return 3;
		}
		if (second === "\x1b") {
			this.#emit(key("esc"));
			return 1;
		}
		const char = String.fromCodePoint(data.codePointAt(1) ?? 0);
		this.#emit(key(`alt-${plain(char).name}`));
		return 1 + char.length;
	}

	#csi(params: string, final: string): void {
		if (params.startsWith("<") && (final === "M" || final === "m")) {
			const [button = 0, x = 1, y = 1] = params.slice(1).split(";").map(Number);
			// Bit 6: the wheel. Bit 5: movement with a button held, which is not acted on.
			if (button & 64) this.#emit({ kind: "mouse", what: button & 1 ? "down" : "up", x: x - 1, y: y - 1 });
			else if (final === "M" && (button & 35) === 0) this.#emit({ kind: "mouse", what: "press", x: x - 1, y: y - 1 });
			return;
		}
		const parts = params.split(";");
		const tilde = final === "~";
		const name = CSI_KEYS[tilde ? `${parts[0]}~` : final];
		if (name === undefined) return;
		const modifier = Number(parts[1] ?? "1");
		this.#emit(key(modifier > 1 ? modified(name, modifier) : name));
	}
}
