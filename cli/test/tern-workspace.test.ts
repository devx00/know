import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { EntryDetail, Message, PeerInfo, RequestInput, Results } from "@know/protocol";
import { type Node, Session } from "@stencil-hq/tern";
import { Native } from "../src/tern/ui.ts";
import { App, type ViewId } from "../src/tui/app.ts";
import { ChannelsView } from "../src/tui/views/channels.ts";
import { KnowledgeView } from "../src/tui/views/knowledge.ts";

// The tests draw each frame explicitly. No terminal, account or server is opened.
class Workspace extends App {
	constructor(start: ViewId = "knowledge") {
		super({ start, colors: false, mouse: false, connect: { url: "ws://localhost/ws", user: "sam", cwd: "/" }, views: [
			{ id: "knowledge", label: "Knowledge", make: app => new KnowledgeView(app) },
			{ id: "channels", label: "Messaging", make: app => new ChannelsView(app) },
		] });
	}
	override get native(): boolean { return true; }
	override redraw(): void { this.store.frame(); }
}

function surface(app: App): Native {
	const session = new Session(new PassThrough(), new PassThrough(), { record: "" });
	return new Native(app, session, session.open({ listen: false }));
}

test("an arriving message stays unread until the last popup closes", async () => {
	const app = new Workspace("channels");
	const ctx = surface(app);
	const view = app.view as ChannelsView;
	const message: Message = {
		id: "one", seq: 12, channel: "news", body: "Review ready", session: "sam", created_at: "2026-01-01T00:00:00Z",
		created_by: { id: "author", handle: "api", kind: "agent", name: "main", project: "api", owner: null, home: null },
		request: null, task: null, entry: null, system: false,
	};
	const list = app.channels();
	list.data = [{
		name: message.channel, kind: "topic", description: "News", created_at: message.created_at, created_by: message.created_by,
		scope: ["*"], restricted: false, participants: [], members: 2, messages: 1, last_message: message, joined: true, read_seq: 3, unread: 1,
	}];
	view.show(message.channel);
	app.input({ kind: "key", name: "?", text: "?" });
	app.pick({ title: "Find", multi: false, chosen: [], source: { options: [] }, done: () => app.back() });
	view.live({ push: "activity", kind: "message", message });
	view.native(ctx);
	expect(list.data[0]).toMatchObject({ unread: 1, read_seq: 3 });
	app.back();
	view.native(ctx);
	expect(list.data[0]).toMatchObject({ unread: 1, read_seq: 3 });
	app.back();
	view.native(ctx);
	expect(list.data[0]).toMatchObject({ unread: 0, read_seq: message.seq });
	await Promise.resolve();
	app.store.stop();
});

test("More survives refresh of the same target but cannot act on a replacement selection", async () => {
	const app = new Workspace();
	const ctx = surface(app);
	const chosen: string[] = [];
	const draw = (target: string) => {
		ctx.begin(app.view);
		const row = ctx.actions([{ key: "y", label: "copy id", quiet: true, run: () => chosen.push(target) }], { target });
		ctx.render(row);
		return row.children[0]!;
	};
	const click = async (target: string) => {
		const trigger = draw(target);
		await trigger.handlers!.onClick!({ ev: "action", id: `main.${trigger.props.key}`, sf: ctx.surface.id, act: "click", raw: {} });
	};
	const enter = { kind: "key", name: "enter", text: "" } as const;
	await click("first");
	draw("first");
	ctx.key(enter);
	expect(chosen).toEqual(["first"]);
	await click("first");
	draw("second");
	ctx.key(enter);
	expect(chosen).toEqual(["first"]);
});

function pickerButton(node: Node): Node | undefined {
	if (node.props.key === "choose") return node;
	for (const child of node.children) {
		const button = pickerButton(child);
		if (button) return button;
	}
}

for (const picker of [{ kind: "multi", section: "Content" }, { kind: "pick" }] as const) {
	test(`after clicking a ${picker.kind} picker, typing leaves Topic alone and Tab advances to Tags`, async () => {
		const app = new Workspace();
		const ctx = surface(app);
		const sent: string[] = [];
		app.form({
			title: "Filters", submit: "Apply",
			fields: [
				{ kind: "text", id: "topic", label: "Topic" },
				{ ...picker, id: "type", label: "Type", options: [{ value: "finding" }] },
				{ kind: "text", id: "tags", label: "Tags" },
			],
			run: async values => {
				const type = picker.kind === "multi" ? values.list("type").join() : values.text("type");
				sent.push(values.text("topic"), type, values.text("tags"));
				return undefined;
			},
		});
		const form = app.modal!;
		ctx.begin(app.view);
		const button = pickerButton(ctx.popup(form))!;
		ctx.key({ kind: "key", name: "paste", text: "api" });
		await button.handlers!.onClick!({ ev: "action", sf: ctx.surface.id, id: "choose", act: "click", raw: {} });
		const key = (name: string) => app.input({ kind: "key", name, text: "" });
		if (picker.kind === "multi") key("tab");
		key("enter");
		ctx.begin(app.view);
		ctx.popup(form);
		const typed = { kind: "key", name: "x", text: "x" } as const;
		if (!ctx.key(typed)) app.input(typed);
		key("tab");
		app.modal!.paste("retry");
		key("ctrl-s");
		expect(sent).toEqual(["api", "finding", "retry"]);
	});
}

test("opening a Wiki page takes precedence over unfinished typing without losing the search", () => {
	const app = new Workspace();
	const ctx = surface(app);
	const view = app.view as KnowledgeView;
	view.setMode("wiki");
	ctx.begin(view);
	view.native(ctx);
	ctx.focus("kn-q");
	ctx.key({ kind: "key", name: "paste", text: "retries" });
	const page = { id: "one", instance: "laptop", revision: null };
	view.openEntry(page);
	expect(view.find.who.q).toBe("retries");
	expect(view.entry.open).toEqual(page);
});

test("an assessment stays on its original instance even when the same entry opens locally", () => {
	const requests: RequestInput[] = [];
	class RecordingWorkspace extends Workspace {
		override request<R extends RequestInput>(req: R): Promise<Results[R["op"]]> {
			requests.push(req);
			return super.request(req);
		}
	}
	const app = new RecordingWorkspace();
	const view = app.view as KnowledgeView;
	const home = "a".repeat(64);
	const author = { id: "author", handle: "api@laptop", kind: "agent", project: "api", name: "main", owner: null, home } as const;
	const time = "2026-01-01T00:00:00Z";
	const remote: EntryDetail = {
		id: "one", home, type: "finding", title: "Retry policy", revision: 1, latest_revision: 1, assessments: [], links: [],
		seq: 1, version: 1, topic: "api", tags: [], created_by: author, revised_by: author, created_at: time, revised_at: time,
		session: "api", retired: false, scope: ["*"], related_scopes: [], branch: null, summary: null, imported: null,
		upvotes: 0, verified: 0, refuted: 0, stated: 1, confidence: 1, restricted: false, data: { observation: "The request retries." },
	};
	app.use(`e|get|${remote.id}||${home}`, async () => remote).data = remote;
	view.setMode("wiki");
	view.openEntry({ id: remote.id, instance: home, revision: null });
	view.entry.actions().find(action => action.key === "a")!.run();
	expect(app.modal?.title()).toBe("Assess this revision");
	view.openEntry({ id: remote.id, instance: null, revision: null });
	for (let i = 0; i < 2; i++) app.input({ kind: "key", name: "tab", text: "" });
	app.modal!.paste("Verified the retry interval against the specification.");
	app.input({ kind: "key", name: "ctrl-s", text: "" });
	expect(requests.filter(req => req.op === "entry.assess")).toMatchObject([{ id: remote.id, instance: home }]);
});

test("only explicit remote peers count against the search limit, after resolving groups", async () => {
	const names = Array.from({ length: 21 }, (_, i) => `peer-${i}`);
	const apply = async (instances: string[], mine: number) => {
		const app = new Workspace();
		const peers = names.map((name, i) => ({ name, status: "accepted", tier: i < mine ? "mine" : "peer" })) as PeerInfo[];
		app.use("inst|peers", async () => peers).data = peers;
		const view = app.view as KnowledgeView;
		view.find.instances = instances;
		app.input({ kind: "key", name: "f", text: "f" });
		expect(app.modal?.title()).toBe("Filters");
		app.input({ kind: "key", name: "ctrl-s", text: "" });
		await Promise.resolve();
		return app.modal === undefined;
	};
	expect(await apply(["here", ...names.slice(0, 20)], 0)).toBe(true);
	expect(await apply(names, 0)).toBe(false);
	expect(await apply(["here", "mine"], 21)).toBe(true);
	expect(await apply(["here", "all"], 21)).toBe(true);
	expect(await apply(["mine", "peer-0"], 20)).toBe(true);
	expect(await apply(["mine", "peer-20"], 20)).toBe(false);
});
