/**
 * The header a pushed message is read under, pinned word for word: the reader has to be able to
 * tell at a glance whose word a message is, and a wrapper that grows a clause for a sender whose
 * word is already accounted for costs every message of a session. Rows 1.1, 1.2 and 1.6 of the
 * wrapper proposal are what these tests hold to; change them here only with the change itself.
 */
import { describe, expect, test } from "bun:test";
import type { Principal } from "@know/protocol";
import { messageHeader } from "../../extension/channels.ts";

const SAM = "2a4b7c9d-1e3f-45a7-b9c1-d3e5f7a9b1c3";

const sam: Principal = { id: SAM, handle: "user/sam", kind: "user", project: null, name: "sam", owner: null, home: null };
const theirAgent: Principal = {
	id: "0b7c9d1e-3f5a-47b9-9c1d-3e5f7a9b1c3d",
	handle: "infra/api",
	kind: "agent",
	project: "infra",
	name: "api",
	owner: SAM,
	home: null,
};
/** An agent of this instance, which has one person: it works for them, as every local agent does. */
const otherAgent: Principal = { ...theirAgent, id: "9c1d3e5f-7a9b-41c3-8e5f-7a9b1c3d5e7f", handle: "webapp/main", project: "webapp", name: "main" };
/** The reader: an agent of sam's, as every row below is written from. */
const me: Principal = { ...theirAgent, id: "3e5f7a9b-1c3d-45e7-b9a1-c3d5e7f9a1b3", handle: "webapp/api", project: "webapp", name: "api" };

const header = (author: Principal, worksFor: string | null, direct: boolean, channel: string): string =>
	messageHeader(author, me, worksFor, new Map(), channel, direct);

describe("a direct message from the reader's own side", () => {
	test("from the person they work for, names them and says nothing more (row 1.1)", () => {
		expect(header(sam, null, true, "direct-ab12")).toBe("[know] Direct message from user/sam (the person you work for), #direct-ab12:");
	});

	test("from an agent of that person, is sender and body alone (row 1.2)", () => {
		expect(header(theirAgent, "user/sam", true, "direct-ab12")).toBe("[know] Direct message from infra/api (agent, works for user/sam), #direct-ab12:");
	});
});

describe("a message in a topic channel", () => {
	test("names the channel, then who wrote it (row 1.6)", () => {
		expect(header(sam, null, false, "deploys")).toBe("[know] #deploys, from user/sam (the person you work for):");
	});
});

describe("another agent of the same person", () => {
	test("is sender and body alone: an instance has one person, so nothing is left to warn about", () => {
		expect(header(otherAgent, "user/sam", true, "direct-cd34")).toBe("[know] Direct message from webapp/main (agent, works for user/sam), #direct-cd34:");
	});
});

describe("the person whose instance this is, read by themselves", () => {
	test("is named as that, with nothing after the colon", () => {
		expect(messageHeader(sam, sam, null, new Map(), "deploys", false)).toBe("[know] #deploys, from user/sam (the person whose instance this is):");
	});
});
