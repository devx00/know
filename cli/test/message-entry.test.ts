import { expect, test } from "bun:test";
import { Request, type RequestInput } from "@know/protocol";
import { messagingTools } from "./messaging-tools.ts";

const channel = "direct-demo";
const body = "  hello\n";
const entry = "11111111-1111-4111-8111-111111111111";

function session() {
	const posts: RequestInput[] = [];
	const call = messagingTools({
		request(req: RequestInput) {
			if (req.op === "channel.direct") return { name: channel, participants: [] };
			if (req.op !== "channel.post") throw new Error(`Unexpected request: ${req.op}`);
			posts.push(req);
			Request.parse(req);
			return { seq: posts.length };
		},
	});
	return { call, posts };
}

for (const [tool, target] of [
	["know_dm", { to: ["demo/2"] }],
	["know_post", { channel }],
] as const) {
	test.each([{}, { entry: "" }, { entry: " \t\n" }])(`${tool} sends plain text once with %j`, async attachment => {
		const { call, posts } = session();
		await call(tool, { ...target, body, ...attachment });
		expect(posts).toEqual([{ op: "channel.post", channel, body }]);
	});

	test.each([{ entry }, { entry, body }])(`${tool} shares the entry once with %j`, async message => {
		const { call, posts } = session();
		await call(tool, { ...target, ...message });
		expect(posts).toEqual([{ op: "channel.post", channel, ...message }]);
	});

	test(`${tool} does not discard or trim a malformed entry to send the message`, async () => {
		const { call, posts } = session();
		const malformed = ` ${entry}`;
		await expect(call(tool, { ...target, body, entry: malformed })).rejects.toThrow(/UUID/);
		expect(posts).toEqual([{ op: "channel.post", channel, body, entry: malformed }]);
	});
}
