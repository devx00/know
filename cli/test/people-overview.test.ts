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
import { CAME_ABOUT as PAGE_WORDS, agentsOf, buildOverview, type PersonRow } from "../../web/src/views/people/model.ts";
import { cameAbout } from "../src/commands/linking.ts";
import { CAME_ABOUT as TUI_WORDS } from "../src/tui/views/instances.ts";
import { agentsWorkingFor, personRows, theirPrincipalOn } from "../src/tui/views/people.ts";
import { instanceDetail, peopleText } from "../src/format.ts";
import { type PeopleInstanceRow, peopleOverview } from "../src/commands/people.ts";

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

/** The instance the review ran against: its own person with two agents, and a person of a linked instance with none. */
const dana = principal({ id: DANA, handle: "user/dana", kind: "user" });
const instance: InstanceInfo = { id: HERE, name: "inst-p", endpoint: null, hints: [], relays: [], speaks: null, owner: dana, people: [dana] } as unknown as InstanceInfo;
// A person of a linked instance with no person key, which is what most linked parties are: her
// own two agents there, and that instance's knowd, which is its voice and nobody's agent.
const sam = principal({ id: SAM, handle: "user/sam@inst-q", kind: "user", name: "sam", home: THERE });
const principals: PrincipalInfo[] = [
	dana,
	sam,
	principal({ id: "33333333-3333-4333-8333-333333333333", handle: "infra", kind: "agent", project: "infra", owner: DANA }),
	principal({ id: "44444444-4444-4444-8444-444444444444", handle: "api", kind: "agent", project: "api", owner: DANA }),
	principal({ id: "55555555-5555-4555-8555-555555555555", handle: "webapp@inst-q", kind: "agent", project: "webapp", name: "main", owner: SAM, home: THERE }),
	principal({ id: "66666666-6666-4666-8666-666666666666", handle: "api@inst-q", kind: "agent", project: "api", name: "main", owner: SAM, home: THERE }),
	principal({ id: "77777777-7777-4777-8777-777777777777", handle: "know/knowd@inst-q", kind: "agent", project: "know", name: "knowd", owner: null, home: THERE }),
	// An agent of that instance that works for nobody this instance knows: not knowd, so the
	// knowd filter does not hide it, and it must not be handed to a person who owns nothing there.
	principal({ id: "88888888-8888-4888-8888-888888888888", handle: "ops@inst-q", kind: "agent", project: "ops", name: "main", owner: null, home: THERE }),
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
		const row = page.people.find(one => one.name === "dana");
		expect(row).toBeDefined();
		expect(pageAgents(row as PersonRow)).toEqual({ "inst-p": ["api", "infra"] });
	});

	test("a person without a key is a person, named as she is, with her own agents", () => {
		const row = page.people.find(one => one.name === "sam");
		expect(row).toBeDefined();
		expect(pageAgents(row as PersonRow)).toEqual({ "inst-q": ["api@inst-q", "webapp@inst-q"] });
	});

	test("the page and `know people` give the same person the same agents", () => {
		// Matched by person: the three clients must agree on who someone is, not only on how many
		// agents an instance holds, and a keyless person is named by her own name in all of them.
		expect(page.people.map(one => one.name).sort()).toEqual(text.people.map(one => one.name).sort());
		for (const said of text.people) {
			const row = page.people.find(one => one.name === said.name);
			expect(row).toBeDefined();
			const theirs = pageAgents(row as PersonRow);
			for (const one of said.instances) {
				expect(theirs[one.name] ?? []).toEqual(one.agents.map(agent => agent.handle).sort());
			}
		}
	});

	test("the instance's own knowd is nobody's agent", () => {
		for (const one of page.instances) expect(one.agents.some(agent => agent.principal.handle.startsWith("know/knowd"))).toBe(false);
		for (const one of text.instances) expect(one.agents.some(agent => agent.handle.startsWith("know/knowd"))).toBe(false);
	});
});

describe("the TUI groups them the same way", () => {
	test("a keyless person's agents are the ones that work for her own principal", () => {
		const theirs = principals.filter(one => one.home === THERE);
		expect(agentsWorkingFor(theirs, SAM).map(one => one.handle).sort()).toEqual(["api@inst-q", "webapp@inst-q"]);
	});

	// The defect: with no principal to match, the filter compared against null and kept exactly the
	// principals nobody owns — the instance's own knowd — while dropping the person's real agents.
	test("a person with no principal on an instance has no agents there, not the ownerless ones", () => {
		const theirs = principals.filter(one => one.home === THERE);
		expect(agentsWorkingFor(theirs, undefined)).toEqual([]);
	});

	test("and knowd is not among them, nor is she", () => {
		const theirs = principals.filter(one => one.home === THERE);
		expect(agentsWorkingFor(theirs, SAM).some(one => one.handle.startsWith("know/knowd") || one.kind === "user")).toBe(false);
	});

	test("the row the page's grouping builds for her points at her own principal", () => {
		// The function's contract is not enough: what the view passes it is where the defect lived,
		// so the check walks the rows the view builds and asks them.
		const rows = personRows([], principals, [peer]);
		const row = rows.find(one => one.name === "sam");
		expect(row).toBeDefined();
		const [where] = row?.instances ?? [];
		expect(where).toBeDefined();
		expect(theirPrincipalOn(row as never, where as never)).toBe(SAM);
		expect(agentsWorkingFor(principals.filter(one => one.home === THERE), theirPrincipalOn(row as never, where as never)).map(one => one.handle).sort()).toEqual([
			"api@inst-q",
			"webapp@inst-q",
		]);
	});

	test("the three clients name the same agents for her", () => {
		const row = page.people.find(one => one.name === "sam") as PersonRow;
		const said = text.people.find(one => one.name === "sam");
		const tui = agentsWorkingFor(principals.filter(one => one.home === THERE), SAM).map(one => one.handle).sort();
		expect(pageAgents(row)["inst-q"]).toEqual(tui);
		expect((said?.instances[0]?.agents ?? []).map(one => one.handle).sort()).toEqual(tui);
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

describe("how a link came about", () => {
	// The three surfaces word the ways apart, so a way recorded by the daemon can be worded in one
	// and left stale in another. Digits are the case that was: they are the second half of an
	// answer a person gave, not a pairing code anyone holding it could have redeemed.
	const digits = "a person accepted it, confirmed with digits";

	test("the page, the TUI and `know peers` all say digits are digits", () => {
		expect(PAGE_WORDS.person_digits).toBe(digits);
		expect(TUI_WORDS.person_digits).toBe(digits);
		expect(cameAbout({ ...peer, accepted_by: "person_digits" })).toBe(digits);
	});

	test("and none of them calls them a pairing code", () => {
		for (const words of [PAGE_WORDS.person_digits, TUI_WORDS.person_digits, cameAbout({ ...peer, accepted_by: "person_digits" })]) {
			expect(words).not.toContain("pairing code");
		}
		// A pairing code is still a pairing code: the two ways must not be worded as one.
		expect(PAGE_WORDS.code).toContain("pairing code");
		expect(PAGE_WORDS.code).not.toBe(PAGE_WORDS.person_digits);
	});

	test("a link with nothing recorded is not credited to anyone", () => {
		expect(cameAbout({ ...peer, accepted_by: null })).toContain("not recorded");
		expect(TUI_WORDS.unknown).toContain("not recorded");
	});
});

describe("against a daemon from before an instance had an owner", () => {
	// `instance.get` grew `owner` and `people` with the one-person rule, so an older daemon sends
	// neither. `know people` has to say that rather than read through the absent field, which threw
	// where the instance's own row is drawn.
	const older = { id: HERE, name: "inst-p", endpoint: null, hints: [], relays: [], speaks: null } as unknown as InstanceInfo;
	const old = peopleOverview({ instance: older, peers: [peer], principals, persons: people, requests: contacts, blocks, found: [], me: DANA });

	test("the instance's row says the daemon does not report one, not that nobody is chosen", () => {
		const here = old.instances.find(row => row.here);
		expect(here?.owner).toBeUndefined();
		const shown = instanceDetail(here as PeopleInstanceRow);
		expect(shown).toContain("this instance's daemon is older and does not report an owner");
		expect(shown).not.toContain("not chosen");
	});

	test("and the listing is drawn with everything else in it", () => {
		const listing = peopleText(old, false);
		expect(listing).toContain("this instance's daemon is older and does not report an owner");
		expect(listing).toContain("user/dana");
	});
});
