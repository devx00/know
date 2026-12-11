/**
 * Who a conversation is with: a person with a person key takes part on every instance of theirs
 * and is named once; two people without a key are two parties, whatever they are called.
 *
 *   bun test cli/test/parties.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Principal } from "@know/protocol";
import { partyNames } from "../src/format.ts";

const PERSON = "3f95f147-4eed-8f7f-a398-cc381c89d303";

function person(id: string, handle: string, home: string | null, key: string | null): Principal {
	return { id, handle, kind: "user", project: null, name: handle.replace("user/", ""), owner: null, home, person: key };
}

function agent(id: string, handle: string, owner: string): Principal {
	return { id, handle, kind: "agent", project: handle.split("/")[0] ?? handle, name: "main", owner, home: null };
}

const local = person("p-local", "user/zach", null, PERSON);
const remote = person("p-remote", "user/zach@motion-mbp", "f".repeat(64), PERSON);
const curator = agent("a-curator", "know/curator", local.id);

describe("partyNames", () => {
	test("the instances of one person are one party, named by the local principal", () => {
		expect(partyNames([curator, local, remote])).toEqual(["know/curator", "user/zach (2 instances)"]);
	});

	test("the party is named by the local principal even when a remote one comes first", () => {
		expect(partyNames([remote, local])).toEqual(["user/zach (2 instances)"]);
	});

	test("a person without a key is their own party on each instance", () => {
		const here = person("q-here", "user/sam", null, null);
		const there = person("q-there", "user/sam@acme", "a".repeat(64), null);
		expect(partyNames([here, there])).toEqual(["user/sam", "user/sam@acme"]);
	});

	test("the reader is left out, their other instances with them", () => {
		expect(partyNames([curator, local, remote], local.id)).toEqual(["know/curator"]);
		expect(partyNames([curator, local, remote], remote.id)).toEqual(["know/curator"]);
	});

	test("everyone is named when leaving the reader out would leave nobody", () => {
		expect(partyNames([local, remote], local.id)).toEqual(["user/zach (2 instances)"]);
	});

	test("agents of one person stay separate parties", () => {
		const review = agent("a-review", "know/review", local.id);
		expect(partyNames([curator, review])).toEqual(["know/curator", "know/review"]);
	});
});
