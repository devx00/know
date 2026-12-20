import type { EditEvent, Key } from "@stencil-hq/tern";
import type { KeyEvent } from "../tui/term/input.ts";

const names: Record<string, string> = { escape: "esc", page_up: "pgup", page_down: "pgdn" };

/** Use the same key names as the pane controllers, without decoding the tty twice. */
export function keyEvent(key: Key): KeyEvent {
	const text = key.text ?? "";
	let name = names[key.name] ?? key.name;
	if (key.shift && name === "tab") name = "backtab";
	else if (key.ctrl || key.meta || key.alt) name = `${key.ctrl ? "ctrl-" : ""}${key.meta ? "cmd-" : ""}${key.alt ? "alt-" : ""}${name}`;
	else if (key.shift && name === "enter") name = "shift-enter";
	else if (text && name !== "space" && name !== "paste") name = text;
	return { kind: "key", name, text };
}

export interface FieldOptions {
	placeholder?: string;
	submit?: () => void;
	onFocus?: () => void;
	multiline?: boolean;
	focus?: boolean;
	secret?: boolean;
}

const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Tern owns selection, soft wraps and IME, not the buffer. Offsets on the wire are UTF-16. */
export class Field {
	cursor: number;
	readonly #undo: { text: string; cursor: number }[] = [];

	constructor(public text: string, public change: (text: string) => void, public options: FieldOptions) {
		this.cursor = text.length;
	}

	#replace(from: number, to: number, insert: string, cursor: number): void {
		const value = this.options.multiline ? insert.replace(/\r\n?/g, "\n") : insert.replace(/[\r\n]+/g, " ");
		const next = this.text.slice(0, from) + value + this.text.slice(to);
		if (next !== this.text) {
			if (!this.options.secret) {
				this.#undo.push({ text: this.text, cursor: this.cursor });
				if (this.#undo.length > 50) this.#undo.shift();
			}
			this.text = next;
			this.change(next);
		}
		this.cursor = Math.max(0, Math.min(next.length, cursor + value.length - insert.length));
	}

	edit(event: EditEvent): void {
		if (event.len === this.text.length) this.#replace(event.from, event.to, event.text, event.cursor);
	}

	undo(): void {
		const last = this.#undo.pop();
		if (!last) return;
		this.cursor = last.cursor;
		this.text = last.text;
		this.change(last.text);
	}

	/** False leaves navigation or submission to the enclosing form. */
	key({ name, text }: KeyEvent): boolean {
		const at = this.cursor;
		const before = (): number => clusters.segment(this.text).containing(at - 1)?.index ?? 0;
		const after = (): number => at + (clusters.segment(this.text).containing(at)?.segment.length ?? 0);
		const start = (): number => at === 0 ? 0 : this.text.lastIndexOf("\n", at - 1) + 1;
		const end = (): number => {
			const next = this.text.indexOf("\n", at);
			return next === -1 ? this.text.length : next;
		};
		switch (name) {
			case "enter":
			case "ctrl-enter":
			case "cmd-enter":
				if (this.options.submit) {
					this.options.submit();
					return true;
				}
				if (name !== "enter") return false;
			// falls through
			case "ctrl-j":
			case "shift-enter":
			case "alt-enter":
				if (!this.options.multiline) return false;
				this.#replace(at, at, "\n", at + 1);
				break;
			case "left": case "ctrl-b": this.cursor = before(); break;
			case "right": case "ctrl-f": this.cursor = after(); break;
			case "home": case "ctrl-a": this.cursor = start(); break;
			case "end": case "ctrl-e": this.cursor = end(); break;
			case "backspace": {
				const from = before();
				this.#replace(from, at, "", from);
				break;
			}
			case "ctrl-d": case "delete": this.#replace(at, after(), "", at); break;
			case "ctrl-u": this.#replace(start(), at, "", start()); break;
			case "ctrl-k": this.#replace(at, end(), "", at); break;
			case "ctrl-w": case "alt-backspace": {
				const from = this.text.slice(0, at).replace(/\S*\s*$/, "").length;
				this.#replace(from, at, "", from);
				break;
			}
			case "ctrl-z": case "cmd-z": this.undo(); break;
			default:
				if (!text) return false;
				this.#replace(at, at, text, at + text.length);
		}
		return true;
	}
}
