/**
 * What `know channels observe` acts on when it is given principals rather than a channel. The
 * conversation meant is the one between those principals, which is already there; resolving it
 * through `channel.direct` opened a conversation between the caller and them instead, and the
 * command then stopped observing a channel nobody had ever written in.
 *
 *   bun test cli/test/observe-target.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { ChannelSummary, Principal, Request } from "@know/protocol";
import type { Client } from "../src/client.ts";
import { existingChannel } from "../src/commands/messages.ts";

const SAM: Principal = { id: "11111111-1111-4111-8111-111111111111", handle: "user/sam", kind: "user", project: null, name: "sam", owner: null, home: null };
const API: Principal = { id: "22222222-2222-4222-8222-222222222222", handle: "api", kind: "agent", project: "api", name: "main", owner: SAM.id, home: null };
const WEBAPP: Principal = { id: "33333333-3333-4333-8333-333333333333", handle: "webapp", kind: "agent", project: "webapp", name: "main", owner: SAM.id, home: null };

function channel(name: string, participants: Principal[]): ChannelSummary {
	return {
		name,
		kind: "direct",
		description: "Direct channel.",
		created_by: API,
		created_at: "2026-12-13T00:00:00.000Z",
		scope: [],
		restricted: false,
		participants,
		members: participants.length,
		messages: 2,
		last_message: null,
		joined: false,
		read_seq: 0,
		unread: 0,
		delivered: true,
		observing: "on",
	};
}

/** A knowd that answers `channel.list` and records every operation it was asked for. */
function host(channels: ChannelSummary[]): { knowd: Client; ops: string[] } {
	const ops: string[] = [];
	const knowd = {
		request(req: Request): Promise<unknown> {
			ops.push(req.op);
			if (req.op === "channel.list") return Promise.resolve(channels);
			throw new Error(`${req.op} was asked for, which changes what the person is looking at`);
		},
	};
	return { knowd: knowd as unknown as Client, ops };
}

describe("the conversation `observe` acts on", () => {
	test("principals name the conversation between them, without opening one", async () => {
		const agents = channel("direct-agents", [API, WEBAPP]);
		const { knowd, ops } = host([channel("direct-with-sam", [API, SAM, WEBAPP]), agents]);
		expect(await existingChannel(knowd, "@api,@webapp")).toBe(agents.name);
		expect(ops).toEqual(["channel.list"]);
	});

	test("a channel's own name is taken as it is", async () => {
		const { knowd, ops } = host([]);
		expect(await existingChannel(knowd, "direct-agents")).toBe("direct-agents");
		expect(ops).toEqual([]);
	});

	test("principals who share no conversation are refused, not given a new one", async () => {
		const { knowd } = host([channel("direct-agents", [API, WEBAPP])]);
		await expect(existingChannel(knowd, "@api,user/sam")).rejects.toThrow(/no conversation between/);
	});
});
