import { expect, test } from "bun:test";
import { messagingTools } from "./messaging-tools.ts";

test("know_agents searches locally with omitted or blank selectors", async () => {
	const agent = {
		id: "1", handle: "demo/review", kind: "agent", home: null, owner: null,
		online: false, last_seen: "yesterday", last_title: null, sessions: [],
	};
	const call = messagingTools({
		directory: (text: string) => text === "demo" ? [agent] : [],
		request: () => [],
	});
	for (const selectors of [{}, { address: "" }, { instance: "" }, { address: "", instance: "" }, { address: " \t", instance: "\n" }]) {
		const result = await call("know_agents", { text: "demo", ...selectors });
		expect(result.content[0]?.text).toContain("demo/review");
	}
});

test("know_agents searches the linked directory when only the address is blank", async () => {
	const call = messagingTools({
		request({ op, peer, text }: { op: string; peer?: string; text?: string }) {
			if (op === "peer.list") return [];
			expect(peer).toBe("lab");
			if (op === "peer.granted") return null;
			expect(text).toBe("demo");
			return [];
		},
	});
	const result = await call("know_agents", { address: " ", instance: "lab", text: "demo" });
	expect(result.content[0]?.text).toContain("lab shows you no matching agents");
});

test("know_agents resolves an address in preference to an instance", async () => {
	const call = messagingTools({
		directory: () => [],
		request: ({ address }: { address: string }) => ({ address, principal: { id: "1", handle: "demo", kind: "agent" }, person: null }),
	});
	const result = await call("know_agents", { address: "@demo", instance: "lab" });
	expect(result.content[0]?.text).toContain("@demo names:");
});

test("know_agents passes nonblank selectors unchanged and surfaces lookup errors", async () => {
	const call = messagingTools({
		directory: () => [],
		async request({ address, peer }: { address?: string; peer?: string }) {
			throw new Error(`Unknown selector: [${address ?? peer}]`);
		},
	});
	await expect(call("know_agents", { address: " @missing ", instance: "lab" })).rejects.toThrow("Unknown selector: [ @missing ]");
	await expect(call("know_agents", { instance: " missing " })).rejects.toThrow("Unknown selector: [ missing ]");
});
