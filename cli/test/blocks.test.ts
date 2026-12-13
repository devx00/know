/**
 * How a block names whom it refuses. A person this instance knows is named as a person is; a
 * stranger's name is their own word from the certificate they showed at the desk, so it is quoted
 * rather than printed as though it were a handle here.
 *
 *   bun test cli/test/blocks.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Block, Principal } from "@know/protocol";
import { blockBlock } from "../src/commands/people.ts";

const BY: Principal = { id: "11111111-1111-4111-8111-111111111111", handle: "user/sam", kind: "user", project: null, name: "sam", owner: null, home: null };
const KEY = "a".repeat(64);

function block(person: Block["person"]): Block {
	return {
		id: "22222222-2222-4222-8222-222222222222",
		what: "person",
		principal: null,
		person,
		instance: null,
		reason: null,
		created_by: BY,
		created_at: "2026-12-13T00:00:00.000Z",
		expires: null,
		lifted_at: null,
		active: true,
	};
}

describe("blockBlock", () => {
	test("a person this instance knows is named as a person is", () => {
		const shown = blockBlock(block({ id: "33333333-3333-4333-8333-333333333333", name: "dana", known: true, seen: true }));
		expect(shown).toContain("the person @dana");
	});

	test("a stranger's chosen name is quoted, not printed as a handle", () => {
		const shown = blockBlock(block({ id: KEY, name: "dana:acme", known: false, seen: true }));
		expect(shown).toContain('the person "dana:acme"');
		expect(shown).not.toContain("@dana:acme");
	});

	test("an older daemon, which says neither, is taken as a stranger", () => {
		const shown = blockBlock(block({ id: KEY, name: "dana:acme" }));
		expect(shown).toContain('"dana:acme"');
	});
});
