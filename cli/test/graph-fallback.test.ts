import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { EntryResult } from "@know/protocol";
import { type Node, Session } from "@stencil-hq/tern";
import { Native } from "../src/tern/ui.ts";
import { App } from "../src/tui/app.ts";
import { KnowledgeView } from "../src/tui/views/knowledge.ts";

function find(root: Node, kind: string, label?: string): Node | undefined {
	if (root.kind === kind && (label === undefined || root.props.text === label || root.props.aria === label)) return root;
	for (const child of root.children) {
		const found = find(child, kind, label);
		if (found) return found;
	}
}

function fixture() {
	class GraphApp extends App {
		override redraw(): void { this.store.frame(); }
	}
	const app = new GraphApp({
		start: "knowledge", views: [{ id: "knowledge", label: "Knowledge", make: app => new KnowledgeView(app) }],
		connect: { url: "ws://localhost/ws", user: "sam", cwd: "/" }, colors: false, mouse: false,
	});
	const session = new Session(new PassThrough(), new PassThrough(), { record: "" });
	Object.assign(session.caps, { kinds: ["web"], features: ["styles"] });
	const ctx = new Native(app, session, session.open());
	const view = app.view as KnowledgeView;
	view.setMode("refs");
	const node = { id: "one", title: "Example", topic: "api", type: "fact", upvotes: 0, confidence: 1, data: {}, restricted: false } as EntryResult;
	view.graph().data = { nodes: [node], edges: [], truncated: false };
	const key = (name: string) => view.nodes.key({ kind: "key", name, text: "" });
	return { view, ctx, key };
}

test("the native fallback takes the graph keys even when Tern advertises a web surface", () => {
	const { view, ctx, key } = fixture();
	// A browser failure changes only visibility in Tern. The host receives no notification before the next key.
	const initial = view.native(ctx);
	expect(find(initial, "web")?.props.url).toContain("embed=graph");
	const image = (root: Node) => find(root, "image")!.props.blob;
	const zoom = (root: Node) => Number(find(root, "slider")!.props.value);
	key("+");
	const larger = view.native(ctx);
	expect(zoom(larger)).toBeGreaterThan(zoom(initial));
	key("-");
	expect(zoom(view.native(ctx))).toBe(zoom(initial));
	key("left");
	expect(image(view.native(ctx))).not.toBe(image(initial));
	key("0");
	expect(image(view.native(ctx))).toBe(image(initial));
});

test("retrying, switching renderers or emptying the graph releases the old keyboard target", async () => {
	const { view, ctx, key } = fixture();
	const click = async (kind: string, text: string) => {
		const node = find(view.native(ctx), kind, text)!;
		await node.handlers!.onClick!({ ev: "action", sf: ctx.surface.id, id: text, act: "click", raw: {} });
	};
	const select = async () => {
		await click("col", "Example");
		expect(find(view.native(ctx), "button", "Deselect")).toBeDefined();
	};
	await select();
	await click("button", "Retry");
	key("enter");
	expect(view.entry.open).toBeNull();
	await click("button", "Native graph");
	await select();
	await click("button", "Interactive graph");
	key("enter");
	expect(view.entry.open).toBeNull();
	await select();
	view.graph().data = { nodes: [], edges: [], truncated: false };
	view.native(ctx);
	key("enter");
	expect(view.entry.open).toBeNull();
});
