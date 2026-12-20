import { describe, expect, test } from "bun:test";
import { Field, keyEvent } from "../src/tern/input.ts";
import { destination } from "../src/tern/route.ts";

const daemon = "wss://know.example/ws";

describe("opening a Know link in Tern", () => {
	test("wiki links keep the remote revision separate from the set of instances being searched", () => {
		const place = destination("https://know.example/#/knowledge/wiki?topic=api&entry=abc&rev=3&at=laptop&in=acme,laptop&q=cache+miss&meaning=1", daemon);
		expect(place).toMatchObject({
			view: "knowledge", mode: "wiki", topic: "api", entry: { id: "abc", instance: "laptop", revision: 3 },
			find: { instances: ["acme", "laptop"], q: "cache miss", meaning: true },
		});
	});

	test("an encoded slash is part of one setting, not another path segment", () => {
		expect(destination("#/config/branches/api%2Fweb", daemon)).toEqual({ view: "config", section: "branches", item: "api/web" });
	});

	test("a different origin or a malformed path never navigates this instance", () => {
		for (const link of ["https://know.example@other.example/#/inbox", "http://know.example/#/tasks", "#/tasks/%c0", "know://other"]) {
			expect(destination(link, daemon)).toBeNull();
		}
	});
});

describe("native Tern text editing", () => {
	test("a queued selection edit does not overwrite newer typing, and undo restores the caret", () => {
		const edits: string[] = [];
		const field = new Field("abcd", text => edits.push(text), {});
		const edit = { ev: "edit", sf: "know", id: "field", from: 1, to: 3, text: "山", len: 4, cursor: 2, raw: {} } as const;
		field.edit(edit);
		field.edit(edit);
		field.key({ kind: "key", name: "!", text: "!" });
		field.undo();
		expect(edits).toEqual(["a山d", "a山!d", "a山d"]);
		expect(field.cursor).toBe(2);
	});

	test("deleting a grapheme does not leave a combining mark or split a surrogate pair", () => {
		let saved = "";
		const field = new Field("a\u0308𐐀z", text => { saved = text; }, {});
		for (const name of ["left", "backspace", "backspace"]) field.key({ kind: "key", name, text: "" });
		expect(saved).toBe("z");
		expect(field.cursor).toBe(0);
	});

	test("Shift-Enter inserts a line without submitting, Enter sends the whole draft once", () => {
		const sent: string[] = [];
		let draft = "first";
		const field = new Field(draft, text => { draft = text; }, { multiline: true, submit: () => sent.push(draft) });
		const enter = { name: "enter", ctrl: false, meta: false, alt: false, shift: true };
		field.key(keyEvent(enter));
		field.key({ kind: "key", name: "paste", text: "second\r\nthird" });
		field.key(keyEvent({ ...enter, shift: false }));
		expect(sent).toEqual(["first\nsecond\nthird"]);
	});
});
