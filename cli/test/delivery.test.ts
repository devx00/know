/**
 * What a client makes of a conversation: whether what is posted in it is delivered to the reader,
 * which is the one thing the badge, the unread count and the Observe/Stop control are read from.
 * The formula used to be `observing || joined` in every client, which could not say what a person
 * who takes part and stopped is — the wire now says it, and this holds the clients to it.
 *
 *   bun test cli/test/delivery.test.ts
 */
import { describe, expect, test } from "bun:test";
import { type ChannelSummary, deliveryOf, delivers, type Principal, stoppedAsParty } from "@know/protocol";
import { STOPPED } from "../src/tui/views/channels.ts";
import { channelBlock } from "../src/format.ts";

const SAM: Principal = { id: "11111111-1111-4111-8111-111111111111", handle: "user/sam", kind: "user", project: null, name: "sam", owner: null, home: null };
const API: Principal = { id: "22222222-2222-4222-8222-222222222222", handle: "api", kind: "agent", project: "api", name: "main", owner: SAM.id, home: null };
const WEBAPP: Principal = { id: "33333333-3333-4333-8333-333333333333", handle: "webapp", kind: "agent", project: "webapp", name: "main", owner: SAM.id, home: null };

/** A conversation of sam's agents, as the daemon describes it to sam. */
function conversation(state: Partial<ChannelSummary>): ChannelSummary {
	return {
		name: "direct-ab12",
		kind: "direct",
		description: "Direct channel.",
		created_by: API,
		created_at: "2026-12-13T00:00:00.000Z",
		scope: [],
		restricted: false,
		participants: [API, WEBAPP],
		members: 2,
		messages: 2,
		last_message: null,
		joined: false,
		read_seq: 0,
		unread: 0,
		delivered: false,
		...state,
	};
}

describe("what a conversation delivers to the reader", () => {
	test("one they are a party to and decided nothing about is theirs", () => {
		const summary = conversation({ joined: true, delivered: true, participants: [SAM, API] });
		expect(delivers(summary)).toBe(true);
		expect(deliveryOf(summary)).toBe("party");
	});

	test("one of their agents they only read along in delivers nothing", () => {
		const summary = conversation({});
		expect(delivers(summary)).toBe(false);
		expect(deliveryOf(summary)).toBe("reading");
	});

	test("one they took up delivers, though they are no party to it", () => {
		const summary = conversation({ delivered: true, observing: "on" });
		expect(delivers(summary)).toBe(true);
		expect(deliveryOf(summary)).toBe("observing");
	});

	// The conversation the formula could not describe: they are in it, and they stopped it.
	test("one they take part in and stopped delivers nothing, and is told from never having started", () => {
		const summary = conversation({ joined: true, participants: [SAM, API, WEBAPP], observing: "off" });
		expect(delivers(summary)).toBe(false);
		expect(deliveryOf(summary)).toBe("stopped");
	});

	test("taking that one up again delivers to them while they go on taking part", () => {
		const summary = conversation({ joined: true, participants: [SAM, API, WEBAPP], delivered: true, observing: "on" });
		expect(delivers(summary)).toBe(true);
		expect(deliveryOf(summary)).toBe("observing");
	});

	test("an older daemon, which sent no such field, is read by who takes part, as it meant it", () => {
		const older = conversation({ joined: true, participants: [SAM, API, WEBAPP] });
		delete older.delivered;
		expect(delivers(older)).toBe(true);
		expect(deliveryOf(older)).toBe("party");
	});
});

describe("what `know channels list` marks it with", () => {
	const marks = (state: Partial<ChannelSummary>): string => channelBlock(conversation(state)).split("\n")[0] ?? "";

	test("a conversation they stopped says so, and is not left to pass for one of their own", () => {
		expect(marks({ joined: true, participants: [SAM, API, WEBAPP], observing: "off" })).toContain("stopped, nothing delivered to you");
	});

	test("one they only read along in is read only", () => {
		expect(marks({})).toContain("your agents', read only");
	});

	test("one they observe says that", () => {
		expect(marks({ delivered: true, observing: "on" })).toContain("observing");
	});

	test("one that is simply theirs is marked with nothing of this", () => {
		const line = marks({ joined: true, delivered: true, participants: [SAM, API] });
		expect(line).not.toContain("observing");
		expect(line).not.toContain("stopped");
		expect(line).not.toContain("your agents'");
	});
});

describe("what a reader who stopped a conversation is told", () => {
	// `stopped` covers two people, and the one sentence that served both told one of them that it
	// was still a party to a conversation it had only ever read along in.
	const asParty = conversation({ joined: true, participants: [SAM, API, WEBAPP], observing: "off" });
	const asReader = conversation({ observing: "off" });

	test("both are stopped, and only one of them takes part", () => {
		expect([deliveryOf(asParty), deliveryOf(asReader)]).toEqual(["stopped", "stopped"]);
		expect([stoppedAsParty(asParty), stoppedAsParty(asReader)]).toEqual([true, false]);
	});

	test("the two are not told the same thing", () => {
		const forParty = STOPPED[stoppedAsParty(asParty) ? "party" : "reading"];
		const forReader = STOPPED[stoppedAsParty(asReader) ? "party" : "reading"];
		expect(forParty).not.toBe(forReader);
	});

	test("a party is told they are still one; a reader is not told anything of the sort", () => {
		expect(STOPPED[stoppedAsParty(asParty) ? "party" : "reading"]).toContain("still a party to it");
		expect(STOPPED[stoppedAsParty(asReader) ? "party" : "reading"]).not.toContain("party");
	});

	test("both are told how to take it up again", () => {
		for (const summary of [asParty, asReader]) expect(STOPPED[stoppedAsParty(summary) ? "party" : "reading"]).toContain("takes it up again");
	});

	test("a conversation that is not stopped is no party to this question", () => {
		expect(stoppedAsParty(conversation({ joined: true, delivered: true, participants: [SAM, API] }))).toBe(false);
	});
});
