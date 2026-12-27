import type { RootContent } from "hast";
import { common, createLowlight } from "lowlight";
import { memo, type ReactNode } from "react";

const syntax = createLowlight(common);

/** Render only text and the highlighter's spans. A snippet is never HTML, even in an HTML fence. */
function spans(nodes: RootContent[], depth: number): ReactNode[] | null {
	if (depth > 64) return null;
	const result: ReactNode[] = [];
	for (const node of nodes) {
		if (node.type === "text") result.push(node.value);
		else if (node.type === "element") {
			const children = spans(node.children, depth + 1);
			if (!children) return null;
			const classes = node.properties.className;
			result.push(<span key={result.length} className={Array.isArray(classes) ? classes.join(" ") : undefined}>{children}</span>);
		}
	}
	return result;
}

export default memo(function Highlight({ text, lang }: { text: string; lang?: string }) {
	if (lang && !syntax.registered(lang)) return text;
	const tree = lang ? syntax.highlight(lang, text) : syntax.highlightAuto(text, { subset: ["c", "bash", "javascript", "python", "rust", "sql"] });
	// With no positive match, highlightAuto produces an empty tree, not a plain-text node.
	if (!tree.children.length) return text;
	return spans(tree.children, 0) ?? text;
});
