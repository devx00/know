import { describe, expect, test } from "bun:test";
import type { PrincipalInfo, SessionInfo } from "@know/protocol";
import { hasStatus, matchesStatuses, readStatuses, statusParam, toggleStatus } from "../../web/src/views/agents/status.ts";

function principal(online: boolean, ...statuses: SessionInfo["state"]["status"][]): Pick<PrincipalInfo, "online" | "sessions"> {
	return {
		online,
		sessions: statuses.map(status => ({
			title: null,
			cwd: null,
			workqueue: null,
			workqueue_open: false,
			state: { status, detail: null, task: null, since: "2026-01-02T03:04:05.000Z" },
			connected_at: "2026-01-02T03:04:05.000Z",
			client: { kind: "extension", protocol: 1, version: null, role: "agent", does: null, reads_messages: true, instead: null },
			stale: false,
		})),
	};
}

const working = principal(true, "working");
const waiting = principal(true, "waiting");
const mixed = principal(true, "working", "waiting", "working");
const idle = principal(true, "idle");
const offline = principal(false);
const directory = [working, waiting, mixed, idle, offline];

describe("directory status unions", () => {
	test("working and waiting include either session status, with one card per principal", () => {
		expect(directory.filter(value => matchesStatuses(value, ["working", "waiting"]))).toEqual([working, waiting, mixed]);
	});

	test("overlapping connection and session statuses do not duplicate cards", () => {
		expect(directory.filter(value => matchesStatuses(value, ["online", "working"]))).toEqual([working, waiting, mixed, idle]);
		expect(directory.filter(value => matchesStatuses(value, ["online", "offline"]))).toEqual(directory);
	});

	test("All includes principals without sessions; a session status does not", () => {
		expect(matchesStatuses(offline, [])).toBe(true);
		expect(matchesStatuses(offline, ["idle", "working", "waiting"])).toBe(false);
	});

	test("status filtering preserves an already narrowed directory and counts principals, not sessions", () => {
		const narrowed = [mixed, idle, offline];
		expect(narrowed.filter(value => matchesStatuses(value, ["working", "waiting"]))).toEqual([mixed]);
		expect(narrowed.filter(value => hasStatus(value, "working"))).toEqual([mixed]);
		expect(narrowed.filter(value => hasStatus(value, "offline"))).toEqual([offline]);
		expect(narrowed.filter(value => matchesStatuses(value, []))).toEqual(narrowed);
	});

	test("toggles are additive and removing the final selection restores All", () => {
		const first = toggleStatus([], "waiting");
		const both = toggleStatus(first, "working");
		expect(both).toEqual(["working", "waiting"]);
		const remaining = toggleStatus(both, "waiting");
		expect(remaining).toEqual(["working"]);
		expect(toggleStatus(remaining, "working")).toEqual([]);
		expect(first).toEqual(["waiting"]);
	});
});

describe("directory status URLs", () => {
	test("legacy single-status, All, absent and unknown values remain usable", () => {
		expect(readStatuses(new URLSearchParams("status=working"))).toEqual(["working"]);
		for (const query of ["", "status=all", "status=unknown", "status="]) {
			expect(readStatuses(new URLSearchParams(query))).toEqual([]);
		}
	});

	test("multi-status links are canonical and ignore duplicates and unknown statuses", () => {
		const parsed = readStatuses(new URLSearchParams("status=waiting,working,waiting,unknown&status=offline"));
		expect(parsed).toEqual(["working", "waiting", "offline"]);
		expect(statusParam(parsed)).toBe("working,waiting,offline");
		expect(statusParam(["waiting", "working", "waiting"])).toBe("working,waiting");
		expect(statusParam([])).toBeNull();
		expect(readStatuses(new URLSearchParams("status=working,all"))).toEqual([]);
	});

	test("reading earlier and later URLs restores their own selections without retaining state", () => {
		const earlier = new URLSearchParams("owner=person&agent=worker&project=api&q=review&status=waiting");
		const later = new URLSearchParams(earlier);
		later.set("status", statusParam(toggleStatus(readStatuses(earlier), "working"))!);
		expect(readStatuses(later)).toEqual(["working", "waiting"]);
		expect(readStatuses(earlier)).toEqual(["waiting"]);
		expect(readStatuses(later)).toEqual(["working", "waiting"]);
		later.delete("status");
		expect(readStatuses(later)).toEqual([]);
		expect([...later]).toEqual([["owner", "person"], ["agent", "worker"], ["project", "api"], ["q", "review"]]);
	});
});
