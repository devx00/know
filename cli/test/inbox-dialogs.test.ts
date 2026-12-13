/**
 * The dialogs the extension puts up for what arrives for the person, and what `/inbox` lists:
 * what each dialog is titled with, how long it stands, where the harmless choice sits, and which
 * sessions may show any of it at all.
 *
 *   bun test cli/test/inbox-dialogs.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { InboxItem, Message, Notification, NotifyAction, Principal, PrincipalInfo, SessionInfo } from "@know/protocol";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { choose, type Dialogs, dialogTitle, formatItem, queueCap } from "../../extension/inbox.ts";

const SAM = "2a4b7c9d-1e3f-45a7-b9c1-d3e5f7a9b1c3";
const DANA = "7b9c1d3e-5f7a-49b1-8c3d-5e7f9a1b3c5d";

const dana: Principal = { id: DANA, handle: "user/dana", kind: "user", project: null, name: "dana", owner: null, home: null };

function message(body: string): Message {
	return {
		id: "11111111-2222-4333-8444-555555555555",
		seq: 7,
		channel: "direct-ab12",
		body,
		created_by: dana,
		session: "s-1",
		created_at: "2026-01-02T03:04:05.000Z",
		request: null,
		task: null,
		entry: null,
		system: false,
	};
}

function item(body: string, asks: boolean): InboxItem {
	return {
		id: "99999999-8888-4777-8666-555555555555",
		for: { id: SAM, handle: "user/sam", kind: "user", project: null, name: "sam", owner: null, home: null },
		channel: "direct-ab12",
		from: dana,
		messages: 1,
		last: message(body),
		state: "new",
		created_at: "2026-01-02T03:04:05.000Z",
		updated_at: "2026-01-02T03:04:05.000Z",
		handed_to: null,
		handoff: null,
		prompt: null,
		asks,
	};
}

function notification(body: string, actions: NotifyAction[]): Notification {
	return {
		id: "99999999-8888-4777-8666-555555555555",
		kind: "message",
		for: item("", true).for,
		from: dana,
		title: "user/dana wrote to you",
		body,
		at: "2026-01-02T03:04:05.000Z",
		item: item(body, true),
		request: null,
		actions,
		asks: true,
	};
}

const REPLY: NotifyAction = {
	id: "respond",
	label: "Reply",
	op: "inbox.respond",
	params: { id: "99999999-8888-4777-8666-555555555555" },
	inputs: [{ name: "body", kind: "text", label: "Your reply to user/dana", required: true }],
};

/** One dialog as it was put up: what it was titled, what it offered and how long it stood. */
interface Put {
	title: string;
	options: string[] | null;
	timeout: number | undefined;
}

interface Options {
	timeout?: number;
	onTimeout?: () => void;
}

/**
 * A session's dialogs, answered from `answers` in the order they are put up; an index in `late`
 * is one nobody answered within its time.
 */
function surface(answers: (string | undefined)[], late: number[] = []) {
	const put: Put[] = [];
	const said: string[] = [];
	const sent: Record<string, unknown>[] = [];
	const answer = (title: string, options: string[] | null, dialog?: Options): Promise<string | undefined> => {
		const at = put.length;
		put.push({ title, options, timeout: dialog?.timeout });
		if (late.includes(at)) {
			dialog?.onTimeout?.();
			return Promise.resolve(undefined);
		}
		return Promise.resolve(answers[at]);
	};
	const ui = {
		select: (title: string, options: (string | { label: string })[], dialog?: Options) =>
			answer(
				title,
				options.map(option => (typeof option === "string" ? option : option.label)),
				dialog,
			),
		input: (title: string, _placeholder?: string, dialog?: Options) => answer(title, null, dialog),
		notify: (message: string) => {
			said.push(message);
		},
	} as unknown as ExtensionUIContext;
	const dialogs: Dialogs = {
		ui,
		me: null,
		agents: () => Promise.resolve([]),
		act: request => {
			sent.push(request);
			return Promise.resolve(item("", true));
		},
		drew: () => {},
		warn: () => {},
	};
	return { dialogs, put, said, sent };
}

function session(workqueue: string | null, role: "agent" | "person"): SessionInfo {
	return {
		title: null,
		cwd: null,
		workqueue,
		workqueue_open: false,
		state: { status: "idle", detail: null, task: null, since: "2026-01-02T03:04:05.000Z" },
		connected_at: "2026-01-02T03:04:05.000Z",
		client: { kind: "extension", protocol: 1, version: null, role, does: null, reads_messages: true, instead: null },
		stale: false,
	};
}

function principal(id: string, kind: Principal["kind"], owner: string | null, sessions: SessionInfo[]): PrincipalInfo {
	return {
		id,
		handle: kind === "user" ? "user/sam" : "api/review",
		kind,
		project: kind === "user" ? null : "api",
		name: kind === "user" ? "sam" : "review",
		owner,
		home: null,
		last_seen: "2026-01-02T03:04:05.000Z",
		online: sessions.length > 0,
		presence: sessions.length > 0 ? "online" : "offline",
		sessions,
		last_title: null,
		curator: false,
	};
}

describe("what a dialog is titled with", () => {
	test("who wrote and the first line of what they wrote, then what it asks for", () => {
		expect(dialogTitle(notification("can you look at the deploy?\nit has been red since noon", []), "Your reply to user/dana")).toBe(
			"user/dana wrote: can you look at the deploy?\nYour reply to user/dana",
		);
	});

	test("what nobody wrote is titled by what it is", () => {
		expect(dialogTitle({ from: null, title: "acme asks to be linked with this instance", body: "Give them 123456." }, "The six digits")).toBe(
			"acme asks to be linked with this instance: Give them 123456.\nThe six digits",
		);
	});

	test("the title of an empty message still says who wrote", () => {
		expect(dialogTitle(notification("", []), "Dismiss")).toBe("user/dana wrote\nDismiss");
	});
});

describe("the choice offered for a notification", () => {
	test("leaving it in the inbox comes first, where a stray Enter lands", async () => {
		const { dialogs, put } = surface([undefined]);
		await choose(dialogs, notification("can you look at the deploy?", [REPLY]), [REPLY], 120_000);
		expect(put[0]?.options?.[0]).toBe("Later (it stays in /inbox)");
	});

	test("every dialog of it stands for the same time, not only the first", async () => {
		const { dialogs, put, sent } = surface(["Reply", "on it"]);
		await choose(dialogs, notification("can you look at the deploy?", [REPLY]), [REPLY], 120_000);
		expect(put.map(dialog => dialog.timeout)).toEqual([120_000, 120_000]);
		expect(sent).toEqual([{ id: "99999999-8888-4777-8666-555555555555", op: "inbox.respond", body: "on it" }]);
	});

	test("the field a dialog opens is titled with who wrote and what, not with its bare label", async () => {
		const { dialogs, put } = surface(["Reply", "on it"]);
		await choose(dialogs, notification("can you look at the deploy?", [REPLY]), [REPLY], 120_000);
		expect(put[1]?.title).toBe("user/dana wrote: can you look at the deploy?\nYour reply to user/dana");
	});

	test("a field nobody answers in time leaves it in the inbox and sends nothing", async () => {
		const { dialogs, said, sent } = surface(["Reply"], [1]);
		await choose(dialogs, notification("can you look at the deploy?", [REPLY]), [REPLY], 120_000);
		expect(sent).toEqual([]);
		expect(said).toEqual(["know: left in your inbox; /inbox shows it and lets you act on it"]);
	});
});

describe("which sessions show what arrives for the person", () => {
	const worker = [principal("3e5f7a9b-1c3d-45e7-b9a1-c3d5e7f9a1b3", "agent", SAM, [session("tasks of this repository", "agent")])];
	const beside = principal("0b7c9d1e-3f5a-47b9-9c1d-3e5f7a9b1c3d", "agent", SAM, [session(null, "agent")]);
	const watching = principal(SAM, "user", null, [session(null, "person")]);

	test("a session without a work queue offers the choice", () => {
		expect(queueCap(null, [...worker, beside], SAM)).toBe("ask");
	});

	test("one running a work queue leaves it to a session of theirs that runs none", () => {
		expect(queueCap("tasks of this repository", [...worker, beside], SAM)).toBe("none");
	});

	test("and says it in one line when it is the only session of theirs", () => {
		expect(queueCap("tasks of this repository", [...worker, watching], SAM)).toBe("line");
	});

	test("a session of another person's is none of theirs", () => {
		const other = principal("9c1d3e5f-7a9b-41c3-8e5f-7a9b1c3d5e7f", "agent", DANA, [session(null, "agent")]);
		expect(queueCap("tasks of this repository", [...worker, other], SAM)).toBe("line");
	});
});

describe("what /inbox lists", () => {
	test("an open item that only shows something is marked as not waiting", () => {
		expect(formatItem(item("a note on a task of yours", false), 1)).toContain("shown, not waiting");
	});

	test("one that waits for them says so", () => {
		expect(formatItem(item("can you look at the deploy?", true), 1)).toContain("waits for you");
	});
});
