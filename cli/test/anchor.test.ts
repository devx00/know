/**
 * Which message a conversation holds its place by. The choice decides where the reader is put back
 * after the chain re-lays the messages out, so the one thing that must never happen is adopting a
 * message the view is not on: the offset is then measured against a message somewhere else in the
 * conversation, and putting it "back" leaves the reader a screen from where they were reading.
 */
import { describe, expect, test } from "bun:test";
import { chooseHeld, type Rendered } from "../../web/src/views/channels/anchor.ts";

/** Ten messages of 100px, 20px apart, starting at 0: the last ends at 1180. */
const rows: Rendered[] = Array.from({ length: 10 }, (_, n) => ({ id: `m${n}`, offsetTop: n * 120, height: 100 }));
const VIEW = 561;
/** Where the row the id names begins, and where it ends. */
const span = (id: string) => {
	const row = rows.find(each => each.id === id);
	if (row === undefined) throw new Error(`no row ${id}`);
	return row;
};

describe("chooseHeld", () => {
	test("the message the top of the view is on is the one held", () => {
		expect(chooseHeld(rows, 0, VIEW, null)).toEqual({ id: "m0", adopted: true });
		expect(chooseHeld(rows, 380, VIEW, null)).toEqual({ id: "m3", adopted: true });
		expect(chooseHeld(rows, 455, VIEW, null)).toEqual({ id: "m3", adopted: true });
		const held = chooseHeld(rows, 725, VIEW, null);
		expect(held?.adopted).toBe(true);
		const row = span(held?.id ?? "");
		expect(row.offsetTop).toBeLessThanOrEqual(725);
		expect(725).toBeLessThan(row.offsetTop + row.height);
	});

	test("a stranded band adopts nothing: every row is above the view", () => {
		// What a snapshot left behind looks like — rows from a band the view has long since left,
		// while the reader is thousands of pixels further down the conversation.
		expect(chooseHeld(rows, 32633, VIEW, null)).toBeNull();
	});

	test("a stranded band keeps the message already held and says it adopted nothing", () => {
		// The message held is still rendered, so it stays held, and the caller is told the rows had
		// nothing to offer. What must not happen is the choice moving to some other message that
		// the view is nowhere near.
		for (const prior of ["m0", "m4", "m9"]) {
			expect(chooseHeld(rows, 32633, VIEW, prior)).toEqual({ id: prior, adopted: false });
		}
	});

	test("in the gap between two messages the one below the gap is held", () => {
		const inGap = 1060;
		expect(rows.some(row => row.offsetTop <= inGap && inGap < row.offsetTop + row.height)).toBe(false);
		expect(chooseHeld(rows, inGap, VIEW, null)).toEqual({ id: "m9", adopted: true });
	});

	test("a gap with nothing below it inside the view adopts nothing", () => {
		const inGap = 1060;
		// A view ten pixels tall cannot reach m9, which begins twenty pixels below the gap.
		expect(chooseHeld(rows, inGap, 10, null)).toBeNull();
	});

	test("an anchor on a message that has gone is replaced only by one the view is on", () => {
		// The held message was removed, so it is not among the rows any more.
		expect(chooseHeld(rows, 380, VIEW, "gone")).toEqual({ id: "m3", adopted: true });
		expect(chooseHeld(rows, 32633, VIEW, "gone")).toBeNull();
	});
});
