/**
 * What the clients print for a message: the plain case, one removed here, and one whose copy on
 * the other instance was removed. The plain case is the one that broke when `removed` was typed
 * as always present and knowd left it out of `channel.list`.
 *
 *   bun test cli/test/messages.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { ChannelSummary, Message, Principal } from "@know/protocol";
import { channelBlock, elsewhereLine, messageLine, removedLine } from "../src/format.ts";

const SAM: Principal = { id: "11111111-1111-4111-8111-111111111111", handle: "user/sam", kind: "user", project: null, name: "sam", owner: null, home: null };
const DANA: Principal = { id: "22222222-2222-4222-8222-222222222222", handle: "user/dana@acme", kind: "user", project: null, name: "dana", owner: null, home: "f".repeat(64) };

function message(extra: Partial<Message> = {}): Message {
	return {
		id: "33333333-3333-4333-8333-333333333333",
		seq: 7,
		channel: "deploys",
		body: "the release is held",
		created_by: SAM,
		session: "s1",
		created_at: "2026-12-13T00:00:00.000Z",
		request: null,
		task: null,
		entry: null,
		system: false,
		...extra,
	};
}

function summary(last: Message | null): ChannelSummary {
	return {
		name: "deploys",
		kind: "topic",
		description: "deploy announcements",
		scope: ["*"],
		created_by: SAM,
		created_at: "2026-12-13T00:00:00.000Z",
		members: 1,
		messages: 1,
		unread: 0,
		joined: true,
		restricted: false,
		participants: [],
		last_message: last,
		read_seq: 0,
	};
}

describe("a message that was not removed", () => {
	// A knowd that knows nothing of removal sends no `removed` key at all; it must read as a
	// plain message, not as one that was removed by nobody.
	test("prints its text when the daemon says nothing about removal", () => {
		const shown = messageLine(message(), new Map());
		expect(shown).toContain("the release is held");
		expect(shown).not.toContain("removed");
	});

	test("and the channel preview shows its text, not a tombstone", () => {
		expect(channelBlock(summary(message()))).toContain("the release is held");
		expect(channelBlock(summary(message()))).not.toContain("removed");
	});
});

describe("a message removed here", () => {
	const gone = message({ body: "", removed: { by: SAM, at: "2026-12-13T01:00:00.000Z" } });

	test("says who removed it instead of its text", () => {
		expect(removedLine(gone)).toBe("(removed by user/sam)");
		expect(messageLine(gone, new Map())).toContain("(removed by user/sam)");
	});

	test("and the channel preview says the same", () => {
		expect(channelBlock(summary(gone))).toContain("(removed by user/sam)");
	});
});

describe("a message the other instance removed", () => {
	// A removal never crosses: this instance keeps the text and says that the other party's copy
	// is gone, so neither side can erase what the other received.
	const theirs = message({ removed_elsewhere: { by: DANA, at: "2026-12-13T02:00:00.000Z" } });

	test("keeps its text and says whose copy went", () => {
		expect(elsewhereLine(theirs)).toBe("(removed on their instance by user/dana@acme)");
		const shown = messageLine(theirs, new Map());
		expect(shown).toContain("the release is held");
		expect(shown).toContain("(removed on their instance by user/dana@acme)");
	});

	test("a message nobody removed anywhere says neither", () => {
		expect(elsewhereLine(message())).toBeNull();
	});
});
