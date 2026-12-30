import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { type Node, Session } from "@stencil-hq/tern";
import { Native } from "../src/tern/ui.ts";
import { App } from "../src/tui/app.ts";

// Drive a field directly, with an in-memory clipboard and no terminal or daemon.
class Reader extends App {
	clipboard = "";
	override copy(text: string): void { this.clipboard = text; }
	override redraw(): void { this.store.frame(); }
}

function buttons(node: Node, text: string): Node[] {
	return node.kind === "button" && node.props.text === text ? [node] : node.children.flatMap(child => buttons(child, text));
}

// The first fence and its separator occupy four lines. In the indented example
// the twentieth line is blank, but the following line is still part of the code.
const indented = "    hello\n".repeat(15) + "\n    last";
for (const [limit, block, code] of [
	["line", `~~~\n${"hello\n".repeat(24)}last\n~~~`, "hello\n".repeat(24) + "last"],
	["character", `~~~\n${"a".repeat(2100)}\n~~~`, "a".repeat(2100)],
	["blank line inside indented code", indented, indented.replace(/^    /gm, "")],
] as const) {
	test(`Copy is offered only for complete blocks: ${limit}`, async () => {
		const app = new Reader({ start: "knowledge", views: [], connect: { url: "ws://localhost/ws", user: "sam", cwd: "/" }, colors: false, mouse: false });
		const session = new Session(new PassThrough(), new PassThrough(), { record: "" });
		const ui = new Native(app, session, session.open());
		const field = () => ui.markdown(`~~~\nfirst\n~~~\n\n${block}`, "e/field", "e");
		const click = { ev: "action", sf: "s1", id: "button", act: "click", raw: {} } as const;
		const preview = field();
		expect(buttons(preview, "Copy")).toHaveLength(1);
		await buttons(preview, "Copy")[0]!.handlers!.onClick!(click);
		expect(app.clipboard).toBe("first");
		await buttons(preview, "Show more")[0]!.handlers!.onClick!(click);
		const expanded = buttons(field(), "Copy");
		expect(expanded).toHaveLength(2);
		await expanded[1]!.handlers!.onClick!(click);
		expect(app.clipboard).toBe(code);
	});
}
