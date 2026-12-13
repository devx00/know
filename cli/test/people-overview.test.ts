/**
 * The People page and `know people` are two implementations of the same overview, written apart so
 * that the web and the CLI share no code. That is exactly where they can disagree without anyone
 * noticing: a count that is one too high reads as plausible on screen for ever. These checks seed
 * one instance and compare what the two make of it, person by person and agent by agent.
 *
 *   bun test cli/test/people-overview.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Block, ContactRequest, InstanceInfo, PeerInfo, PersonInfo, PrincipalInfo } from "@know/protocol";
import { agentsOf, buildOverview, type PersonRow } from "../../web/src/views/people/model.ts";
import { peopleOverview } from "../src/commands/people.ts";

const HERE = "0".repeat(64);
const THERE = "b".repeat(64);
const DANA = "11111111-1111-4111-8111-111111111111";
const SAM = "22222222-2222-4222-8222-222222222222";

function principal(over: Partial<PrincipalInfo> & { id: string; handle: string; kind: PrincipalInfo["kind"] }): PrincipalInfo {
	return {
		project: null,
		name: over.handle.replace(/^user\//, ""),
		owner: null,
		home: null,
		person: null,
		sessions: [],
		last_seen: null,
		online: false,
		...over,
	} as PrincipalInfo;
}

/** The instance the review ran against: a person here with two agents, and a person of a linked instance with none. */
const instance: InstanceInfo = { id: HERE, name: "inst-p", endpoint: null, hints: [], relays: [], speaks: null } as unknown as InstanceInfo;
const dana = principal({ id: DANA, handle: "user/dana", kind: "user" });
const sam = principal({ id: SAM, handle: "user/sam@inst-q", kind: "user", home: THERE });
const principals: PrincipalInfo[] = [
	dana,
	sam,
	principal({ id: "33333333-3333-4333-8333-333333333333", handle: "infra", kind: "agent", project: "infra", owner: DANA }),
	principal({ id: "44444444-4444-4444-8444-444444444444", handle: "api", kind: "agent", project: "api", owner: DANA }),
];
const peer: PeerInfo = {
	id: THERE,
	name: "inst-q",
	given_name: "inst-q",
	status: "accepted",
	tier: "peer",
	connected: true,
	last_seen: null,
	created_at: "2026-12-13T00:00:00.000Z",
	accepted_at: "2026-12-13T00:00:00.000Z",
	accepted_by: "invite",
	grants: [],
	granted: null,
	undelivered: 0,
	wants_code: false,
	code_closed: false,
	person: null,
	proven: false,
	speaks: null,
	outdated: null,
	missing: [],
} as unknown as PeerInfo;

const people: PersonInfo[] = [];
const contacts: ContactRequest[] = [];
const blocks: Block[] = [];

const page = buildOverview({ instance, peers: [peer], principals, people, contacts, blocks, discovery: [], me: null, offers: new Set() });
const text = peopleOverview({ instance, peers: [peer], principals, persons: people, requests: contacts, blocks, found: [], me: DANA });

/** What the page shows under one person, instance by instance: the agents it counts as theirs. */
function pageAgents(row: PersonRow): Record<string, string[]> {
	const by: Record<string, string[]> = {};
	for (const one of row.instances) by[one.name] = agentsOf(one, row).map(agent => agent.principal.handle).sort();
	return by;
}

describe("a person's agents", () => {
	test("the page counts the agents that work for a person, not the person themselves", () => {
		const [row] = page.people;
		expect(row).toBeDefined();
		expect(pageAgents(row as PersonRow)).toEqual({ "inst-p": ["api", "infra"] });
	});

	test("a person of a linked instance with no agents here has none, not one", () => {
		const row = page.people[1];
		expect(row).toBeDefined();
		expect(pageAgents(row as PersonRow)["inst-q"]).toEqual([]);
	});

	test("the page and `know people` count the same agents on the same instance", () => {
		// Matched by instance rather than by the person's name: the two name a keyless person
		// differently, which is wording; who works for whom is the thing that must agree.
		for (const said of text.instances) {
			const one = page.instances.find(row => row.name === said.name);
			expect(one).toBeDefined();
			expect((one?.agents ?? []).map(agent => agent.principal.handle).sort()).toEqual(said.agents.map(agent => agent.handle).sort());
		}
	});
});

describe("the instances", () => {
	test("both put this instance first and name the same ones", () => {
		expect(page.instances.map(one => one.name)).toEqual(text.instances.map(one => one.name));
		expect(page.instances[0]?.here).toBe(true);
		expect(text.instances[0]?.here).toBe(true);
	});

	test("an instance lists its agents, and no person among them", () => {
		for (const one of page.instances) {
			expect(one.agents.every(agent => agent.principal.kind === "agent")).toBe(true);
		}
	});
});
