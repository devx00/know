import type { Token, Tokens } from "marked";

/** A full line of code is easier to read in its own block. Keep names and short expressions inline. */
export const CODE_LINE = 80;

/** Inline code has no fence language. Recognize common snippets without running anything. */
function language(text: string): string | undefined {
	if (/^\s*(?:#include\b|#define\b)|\b(?:int|void|char|struct|unsigned|double|float)\s+[*\w]+[\s(=;\[]/.test(text)) return "c";
	if (/^\s*(?:pub\s+)?(?:fn|impl|use)\s+\w/.test(text)) return "rust";
	if (/^\s*(?:def|from|import)\s+\w/.test(text)) return "python";
	if (/^\s*(?:const|let|function|var)\s+\w/.test(text)) return "javascript";
	if (/^\s*(?:select|insert into|update|create table|alter table|with)\s+/i.test(text)) return "sql";
	if (/^\s*[\w./-]+\s+.*(?:\s-|\||>)/.test(text) || /^\s*[\w./-]+\s+-\w/.test(text)) return "bash";
	return undefined;
}

/** Only split paragraph-level code, never markup inside links, tables, headings or existing fences.
 * The native lexer caches its tokens across readers: do not alter them or the original Markdown. */
export function entryBlocks(tokens: readonly Token[]): readonly Token[] {
	let result: Token[] | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const block = tokens[i]!;
		const inline = block.type === "paragraph" || block.type === "text" ? block.tokens : undefined;
		let start = 0;
		if (inline) {
			for (let j = 0; j < inline.length; j++) {
				const token = inline[j]!;
				if (token.type !== "codespan") continue;
				const span = token as Tokens.Codespan;
				if (span.text.length < CODE_LINE && !span.raw.includes("\n")) continue;
				result ??= tokens.slice(0, i);
				if (j > start) result.push({ ...block, tokens: inline.slice(start, j) });
				// Markdown folds newlines inside backticks into spaces. A block can keep the lines.
				const fence = span.raw.includes("\n") ? span.raw.search(/[^`]/) : 0;
				const text = fence ? span.raw.slice(fence, -fence) : span.text;
				result.push({ type: "code", raw: span.raw, text, lang: language(text) });
				start = j + 1;
			}
		}
		if (!start) result?.push(block);
		else if (inline && start < inline.length) result?.push({ ...block, tokens: inline.slice(start) });
	}
	return result ?? tokens;
}
