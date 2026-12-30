import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import Highlight from "../src/views/knowledge/highlight.tsx";

test("a snippet with no detected language remains visible as text", () => {
	const text = "........................";
	expect(renderToStaticMarkup(<Highlight text={text} />)).toBe(text);
	expect(renderToStaticMarkup(<Highlight lang="unknown-language" text="<example>" />)).toBe("&lt;example&gt;");
});

test("highlighted code preserves the words and spacing of the example", () => {
	const text = "int value = 10;\nreturn value;";
	const markup = renderToStaticMarkup(<Highlight lang="c" text={text} />);
	expect(markup).toContain("<span");
	expect(markup.replace(/<[^>]+>/g, "")).toBe(text);
});
