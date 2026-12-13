/**
 * What a `know://` URL is read as. The cases here are the ones where reading it wrongly costs
 * something: a URL carrying both an invite and a pairing code (only one of the two can be spent,
 * so guessing which would leave the other uncounted), a code written without its dash (a typed one
 * is taken that way too), and the refusal text, which travels back to whoever asked and must not
 * carry the URL's secret with it.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { parseKnowUrl } from "../../daemon/src/peers.ts";

/** An instance id is a public key, and the parser checks that it is one: so take a real one. */
const INSTANCE = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const TOKEN = "abcdefghijklmnopqrstuvwxyz234567";

describe("parseKnowUrl", () => {
	test("a pairing code is read with or without its dash", () => {
		expect(parseKnowUrl(`know://${INSTANCE}?code=ABCD-EFGH`).code).toBe("ABCD-EFGH");
		expect(parseKnowUrl(`know://${INSTANCE}?code=ABCDEFGH`).code).toBe("ABCD-EFGH");
		expect(parseKnowUrl(`know://${INSTANCE}?code=abcdefgh`).code).toBe("ABCD-EFGH");
	});

	test("what is no pairing code is refused", () => {
		expect(() => parseKnowUrl(`know://${INSTANCE}?code=NOTACODE1`)).toThrow(/pairing code/);
		expect(() => parseKnowUrl(`know://${INSTANCE}?code=ABC-DEFG`)).toThrow(/pairing code/);
	});

	test("a URL carrying both an invite and a code is refused", () => {
		expect(() => parseKnowUrl(`know://${INSTANCE}?invite=${TOKEN}&code=ABCD-EFGH`)).toThrow(/both/);
	});

	test("one of the two alone is read", () => {
		expect(parseKnowUrl(`know://${INSTANCE}?invite=${TOKEN}`).invite).toBe(TOKEN);
		expect(parseKnowUrl(`know://${INSTANCE}?invite=${TOKEN}`).code).toBeNull();
		expect(parseKnowUrl(`know://${INSTANCE}?code=ABCD-EFGH`).invite).toBeNull();
	});

	test("the refusal does not echo the URL, and says `code=` is expected", () => {
		let said = "";
		try {
			parseKnowUrl(`know://${INSTANCE}?invite=${TOKEN}&code=ABCD-EFGH`);
		} catch (error) {
			said = String(error);
		}
		expect(said).not.toContain(TOKEN);
		expect(said).not.toContain("ABCD-EFGH");
		expect(said).not.toContain(INSTANCE);
		expect(said).toContain("code=");
	});

	test("a URL that does not parse is refused without being repeated", () => {
		let said = "";
		try {
			parseKnowUrl(`https://example.test/?invite=${TOKEN}`);
		} catch (error) {
			said = String(error);
		}
		expect(said).toContain("know:// URL");
		expect(said).not.toContain(TOKEN);
	});
});
