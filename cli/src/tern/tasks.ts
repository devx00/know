/**
 * What the native Tasks and Activity screens share: the search box and the filters by who, which
 * the web UI shares between the same two pages (web/src/views/tasks/Filters.tsx).
 */
import { type Node, span, ui } from "@stencil-hq/tern";
import type { App } from "../tui/app.ts";
import type { Choice } from "../tui/forms.ts";
import { projectChoices, scopeChoices, type Who, whoParts } from "../tui/show.ts";
import type { Native } from "./ui.ts";

/** How long after the last keystroke what is typed in the search box is applied. */
const COMMIT_AFTER_MS = 350;
/** The longest text `task.list` and `activity.list` take. */
const SEARCH_MAX = 500;

const FIELDS = [
	{ field: "scope", label: "Scope", title: "Where it belongs: what carries any of the scopes ticked" },
	{ field: "owner", label: "User", title: "A person: them and the agents that work for them" },
	{ field: "agent", label: "Agent", title: "The principal that did it" },
	{ field: "project", label: "Project", title: "The agents of a project" },
] as const satisfies readonly { field: Exclude<keyof Who, "q">; label: string; title: string }[];

function choicesOf(app: App, field: (typeof FIELDS)[number]["field"]): readonly Choice[] {
	switch (field) {
		case "scope":
			return scopeChoices(app);
		case "owner":
			return app.principalChoices("people");
		case "agent":
			return app.principalChoices("all");
		case "project":
			return projectChoices(app);
	}
}

/** How many filters narrow a view, for the button that clears them. */
export function appliedCount(who: Who): number {
	return who.scope.length + who.owner.length + who.agent.length + who.project.length + (who.q.trim() === "" ? 0 : 1);
}

/**
 * The search box: what is typed is applied a moment after the typing stops, and at once on Enter,
 * so that a word is one request and not one per letter.
 */
export class Search {
	#draft: string | null = null;
	#timer: Timer | undefined;

	constructor(
		readonly key: string,
		readonly placeholder: string,
		/** The text that is applied now. */
		readonly applied: () => string,
		readonly apply: (text: string) => void,
	) {}

	/** Forgets what is typed and not yet applied: the filters were set from somewhere else. */
	drop(): void {
		clearTimeout(this.#timer);
		this.#draft = null;
	}

	#commit(): void {
		const text = this.#draft;
		this.drop();
		if (text !== null && text !== this.applied()) this.apply(text);
	}

	node(ctx: Native): Node {
		return ctx.input(
			this.key,
			this.#draft ?? this.applied(),
			next => {
				this.#draft = next.slice(0, SEARCH_MAX);
				clearTimeout(this.#timer);
				this.#timer = setTimeout(() => {
					this.#commit();
					ctx.app.redraw();
				}, COMMIT_AFTER_MS);
			},
			{ placeholder: this.placeholder, submit: () => this.#commit() },
		);
	}
}

/**
 * The four shared filters (scope, user, agent, project), each a button that opens its ticked list:
 * what is ticked there is applied when the list closes. `who` is read when a list closes, not when
 * it opens: another filter may have changed under it.
 */
export function whoButtons(ctx: Native, who: () => Who, set: (next: Who) => void): Node[] {
	const app = ctx.app;
	const now = who();
	return FIELDS.map(({ field, label, title }) => {
		const chosen = now[field];
		return ui.button(
			{
				key: `who-${field}`,
				size: "sm",
				on: chosen.length > 0,
				title,
				onClick: () => {
					app.pick({
						title: `Filter by ${label.toLowerCase()}`,
						multi: true,
						chosen: who()[field],
						source: { options: () => choicesOf(app, field) },
						done: values => {
							set({ ...who(), [field]: values });
							app.redraw();
						},
					});
				},
			},
			chosen.length === 0 ? label : `${label} · ${chosen.length}`,
		);
	});
}

/** What narrows the view, in words, with the way to undo all of it; nothing when nothing does. */
export function narrowedBy(ctx: Native, who: Who, more: readonly string[], applied: number, clear: () => void): Node | null {
	if (applied === 0) return null;
	return ui.row(
		{ key: "narrowed", gap: "sm", align: "center", wrap: true },
		ui.text(span("Showing only: ", "muted"), [...whoParts(ctx.app, who), ...more].join(" · ")),
		ctx.button(`Clear ${applied}`, clear, "quiet", "Take every filter off"),
	);
}
