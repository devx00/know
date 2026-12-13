/**
 * Rendering held where it fails.
 *
 * Every text shown here was written somewhere else — by an agent, a person or another instance —
 * and the Markdown renderer walks it recursively, so text nested deeply enough overflows the stack
 * while it renders. React unmounts the whole tree when a render throws, so without a boundary one
 * such text empties every view that shows text, and empties it again after a reload because the
 * text is still there. Each rendered text gets a boundary of its own and falls back to the words as
 * they were written; a preview, which is a function call rather than a component, falls back the
 * same way.
 */
import { Component, type ReactNode } from "react";
import { Markdown, plainText } from "./markdown.tsx";

/** Past this many characters a text that failed to render is cut: it is already suspect. */
const FAILED_MAX = 2000;

type BoundaryProps = {
	children: ReactNode;
	fallback: ReactNode;
	/** What is being rendered: the boundary tries again when it changes, since a slot in a list is reused. */
	subject?: unknown;
};

/** Holds a failed render where it happened, so that it takes nothing else of the page down. */
export class Boundary extends Component<BoundaryProps, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}

	componentDidUpdate(previous: BoundaryProps): void {
		if (this.state.failed && previous.subject !== this.props.subject) this.setState({ failed: false });
	}

	render(): ReactNode {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}

/** The words as they were written, on one line and cut. The lexer is not asked again: it is what failed. */
function asWritten(text: string, max = FAILED_MAX): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function Unrendered({ text }: { text: string }) {
	return (
		<div className="unrendered">
			<p className="unrendered-text">{asWritten(text)}</p>
			<p className="hint">The marks in this text could not be rendered; its words are above as they were written.</p>
		</div>
	);
}

/** Markdown somebody else wrote. The only way a view should render one: `Markdown` on its own is not held. */
export function Prose({ text, className }: { text: string; className?: string }) {
	return (
		<Boundary subject={text} fallback={<Unrendered text={text} />}>
			<Markdown text={text} className={className} />
		</Boundary>
	);
}

/** The same text on one line with the marks taken off: a preview, an activity line, a title. */
export function preview(text: string, max?: number): string {
	try {
		return plainText(text, max);
	} catch {
		return asWritten(text, max);
	}
}
