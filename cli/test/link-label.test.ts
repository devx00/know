/**
 * Whether a link's words say where it goes. The label beside a link is the only thing that tells a
 * reader a message is not sending them where it reads as sending them, so what matters here is the
 * cases where the words resolve to the real host while reading as something else: a look-alike
 * letter, a slash that is not one, and an address in front of a different host.
 */
import { describe, expect, test } from "bun:test";
import { destination, namedHost, saysDestination } from "../../web/src/link-label.ts";

describe("namedHost", () => {
	test("a bare host and a URL name their host", () => {
		expect(namedHost("api.example")).toBe("api.example");
		expect(namedHost("https://api.example/docs")).toBe("api.example");
		expect(namedHost("API.Example")).toBe("api.example");
	});

	test("words that are not one host name nothing", () => {
		expect(namedHost("")).toBeNull();
		expect(namedHost("read the docs")).toBeNull();
		expect(namedHost("not a url")).toBeNull();
	});
});

describe("saysDestination", () => {
	test("the words are the host", () => {
		expect(saysDestination("api.example", new URL("https://api.example/"))).toBe(true);
		expect(saysDestination("https://api.example/docs", new URL("https://api.example/other"))).toBe(true);
	});

	test("a look-alike letter does not say the host it resolves to", () => {
		// U+0430, which reads as `a`: the real host is `xn--pple-43d.example`.
		const text = "\u0430pple.example";
		const url = new URL("https://\u0430pple.example/");
		expect(url.host).toBe("xn--pple-43d.example");
		expect(saysDestination(text, url)).toBe(false);
		expect(destination(url)).toBe("xn--pple-43d.example");
	});

	test("a fraction slash reads as a path but is part of the host", () => {
		// U+2044 before `login`, so the words read as `good.example/login…`.
		const text = "good.example\u2044login.evil.example.invalid";
		const url = new URL("https://good.example\u2044login.evil.example.invalid/");
		expect(saysDestination(text, url)).toBe(false);
	});

	test("userinfo in the words is not the host", () => {
		const url = new URL("https://evil.example.invalid/");
		expect(saysDestination("https://good.example@evil.example.invalid/", url)).toBe(false);
		expect(saysDestination("good.example@evil.example.invalid", url)).toBe(false);
	});

	test("a bidirectional override does not make the words a host", () => {
		expect(saysDestination("evil.example.invalid\u202e", new URL("https://evil.example.invalid/"))).toBe(true);
		expect(saysDestination("good.example\u202e", new URL("https://evil.example.invalid/"))).toBe(false);
	});

	test("mail says where it sends", () => {
		const dana = new URL("mailto:dana@evil.example.invalid");
		expect(destination(dana)).toBe("dana@evil.example.invalid");
		expect(saysDestination("sam@good.example", dana)).toBe(false);
		expect(saysDestination("dana@evil.example.invalid", dana)).toBe(true);
		expect(saysDestination("Dana@Evil.Example.Invalid", dana)).toBe(true);
	});
});
