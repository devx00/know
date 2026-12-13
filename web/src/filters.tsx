/**
 * The filters every data view shares (scope, user, agent, project, search): their URL form, their
 * request form and their controls, and the multi-select that every filter with several values is picked with.
 */
import { isUuid, type PrincipalInfo } from "@know/protocol";
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useGroups, usePrincipals, useScopes } from "./data.ts";
import { count, splitTags } from "./format.ts";
import type { Params } from "./route.ts";
import { selectorsProblem } from "./scope.tsx";
import { homeName, refersTo } from "./ui.tsx";

/** The filters every data view shares. An empty list or text is "not set"; several values in a list are alternatives. */
export interface Who {
	/** Scope selectors: `*`, `<project>/*`, `<project>`, `<project>/<name>` or `@<group>`. */
	scope: string[];
	/** People by principal id: them and the agents that work for them. */
	owner: string[];
	/** Principals by id, which a rename leaves alone: a link keeps meaning who it meant. */
	agent: string[];
	project: string[];
	/** Search text. */
	q: string;
}

export const NO_WHO: Who = { scope: [], owner: [], agent: [], project: [], q: "" };

type ListField = Exclude<keyof Who, "q">;
const FIELDS = ["scope", "owner", "agent", "project", "q"] as const satisfies readonly (keyof Who)[];
/** How long after the last keystroke what is typed in the search box is applied. */
const COMMIT_AFTER_MS = 350;
const SEARCH_MAX = 500;
/** How many alternatives the daemon takes for one filter. */
export const CHOICES_MAX = 20;
/** From how many choices on a multi-select's list gets a box to narrow it by typing. */
const FIND_FROM = 8;
/** The least room left between a multi-select's list and the window's edge. */
const EDGE_PX = 12;

/** A list filter as the URL has it: values separated by commas (or spaces, in links written by hand), each once. */
export function readList(param: string | null): string[] {
	return [...new Set(splitTags(param ?? ""))];
}

/** URL parameters `scope`, `owner`, `agent`, `project` (each comma-separated) and `q`. */
export function readWho(params: URLSearchParams): Who {
	return {
		scope: readList(params.get("scope")),
		owner: readList(params.get("owner")),
		agent: readList(params.get("agent")),
		project: readList(params.get("project")),
		q: params.get("q") ?? "",
	};
}

/** The same five keys, for `placeHref`'s `params`. */
export function whoParams(who: Who): Params {
	return { scope: who.scope.join(","), owner: who.owner.join(","), agent: who.agent.join(","), project: who.project.join(","), q: who.q.trim() };
}

/** The request fields the protocol shares: `by` from `agent`, `owner`, `project`; unset ones left out. */
export function whoRequest(who: Who): { by?: string[]; owner?: string[]; project?: string[] } {
	const req: { by?: string[]; owner?: string[]; project?: string[] } = {};
	if (who.agent.length > 0) req.by = who.agent;
	if (who.owner.length > 0) req.owner = who.owner;
	if (who.project.length > 0) req.project = who.project;
	return req;
}

/** One thing a multi-select offers. */
export interface Choice {
	value: string;
	/** What stands for the value on the button and in the list; the value itself when left out. */
	label?: string;
	/** A few words after the label in the list: what the value means, or how much it holds. */
	hint?: string;
	/** The heading the choice is listed under. Choices of one group follow each other. */
	group?: string;
}

/**
 * A filter that takes several values: a button that says what is chosen and opens a list of
 * checkboxes. Ticking applies at once. The list is moved through with the arrow keys, Space ticks,
 * Escape closes it and returns to the button, and so does a click anywhere else.
 */
export function MultiSelect({
	label,
	none,
	noun,
	choices,
	value,
	onChange,
	free,
	note,
	title,
}: {
	/** What is being chosen, over the button. */
	label: string;
	/** What the button says when nothing is chosen, e.g. "Any project". */
	none: string;
	/** The plural for more values than the button has room to name, e.g. "projects". */
	noun: string;
	choices: readonly Choice[];
	value: readonly string[];
	onChange(next: string[]): void;
	/**
	 * Given when a value that is not among the choices can be typed and added with Enter: why what
	 * is typed cannot be one, or null when it can.
	 */
	free?(typed: string): string | null;
	/** What having several ticked means, when it is not "any of them". */
	note?: string;
	title?: string;
}) {
	const id = useId();
	const [open, setOpen] = useState(false);
	const [typed, setTyped] = useState("");
	/** Values outside the choices that were ticked at some point while the list is open: they keep their row when unticked. */
	const [loose, setLoose] = useState<readonly string[]>([]);
	/** How far left of the button's own edge the list starts, so that it stays inside the window. */
	const [shift, setShift] = useState(0);
	const root = useRef<HTMLDivElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	const popover = useRef<HTMLDivElement>(null);

	const offered = new Set(choices.map(choice => choice.value));
	// A value from a link, or one typed in, is a choice like any other.
	const all: Choice[] = [
		...[...new Set([...loose, ...value])].filter(chosen => !offered.has(chosen)).map(chosen => ({ value: chosen })),
		...choices,
	];
	const text = typed.trim();
	const needle = text.toLowerCase();
	const shown = all.filter(choice => [choice.value, choice.label, choice.hint, choice.group].some(part => part?.toLowerCase().includes(needle)));
	const exact = all.find(choice => choice.value === text);
	const full = value.length >= CHOICES_MAX;
	const problem = free && text !== "" && !exact ? free(text) : null;
	const addable = free !== undefined && text !== "" && !exact && problem === null && !full;
	const labels = value.map(chosen => all.find(choice => choice.value === chosen)?.label ?? chosen);

	const show = () => {
		setLoose(value.filter(chosen => !offered.has(chosen)));
		setOpen(true);
	};
	const close = (refocus: boolean) => {
		setOpen(false);
		setTyped("");
		if (refocus) button.current?.focus();
	};
	const add = (chosen: string) => {
		if (value.includes(chosen) || full) return;
		if (!offered.has(chosen)) setLoose(current => (current.includes(chosen) ? current : [...current, chosen]));
		onChange([...value, chosen]);
	};

	useLayoutEffect(() => {
		if (!open || !root.current || !popover.current) return;
		const from = root.current.getBoundingClientRect().left;
		const width = popover.current.getBoundingClientRect().width;
		setShift(Math.max(Math.min(from, window.innerWidth - EDGE_PX - width), EDGE_PX) - from);
		// Into the list: its box to type in when it has one, else its first checkbox.
		popover.current?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus();
	}, [open]);
	useEffect(() => {
		if (!open) return;
		const outside = (event: PointerEvent) => {
			if (!(event.target instanceof Node) || root.current?.contains(event.target)) return;
			setOpen(false);
			setTyped("");
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [open]);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape") {
			// Only this list closes, not whatever it sits in.
			event.stopPropagation();
			close(true);
			return;
		}
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const stops = [...(popover.current?.querySelectorAll<HTMLInputElement>("input:not(:disabled)") ?? [])];
		const at = stops.findIndex(stop => stop === document.activeElement);
		const next = Math.min(Math.max(at + (event.key === "ArrowDown" ? 1 : -1), 0), stops.length - 1);
		stops[next]?.focus();
		event.preventDefault();
	};
	const onFindKey = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
		event.preventDefault();
		// The value typed in full, else a new one where those are taken, else the one choice left on the list.
		const meant = exact?.value ?? (addable ? text : shown.length === 1 ? shown[0]?.value : undefined);
		if (meant === undefined) return;
		add(meant);
		setTyped("");
	};

	return (
		<div
			className={value.length > 0 ? "multi set" : "multi"}
			ref={root}
			onBlur={event => {
				// Tabbing out closes it. Focus going nowhere (a click on the list's own padding) does not.
				if (open && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) close(false);
			}}
		>
			<span className="multi-label" id={`${id}-label`}>
				{label}
			</span>
			<button
				ref={button}
				type="button"
				className="multi-button"
				title={labels.length > 2 ? labels.join(", ") : title}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-labelledby={`${id}-label ${id}-value`}
				onClick={() => (open ? close(false) : show())}
			>
				<span id={`${id}-value`}>{labels.length === 0 ? none : labels.length <= 2 ? labels.join(", ") : `${labels.length} ${noun}`}</span>
				<svg viewBox="0 0 10 6" aria-hidden="true">
					<path d="M1 1l4 4 4-4" />
				</svg>
			</button>
			{open && (
				<div ref={popover} className="multi-popover" style={{ left: shift }} role="dialog" aria-label={label} onKeyDown={onKeyDown}>
					{(free !== undefined || all.length >= FIND_FROM) && (
						<input
							type="search"
							className="multi-find"
							value={typed}
							onChange={event => setTyped(event.target.value)}
							onKeyDown={onFindKey}
							placeholder={free ? "Find, or type one and press Enter" : "Find"}
							aria-label={free ? `Find or add: ${label}` : `Find: ${label}`}
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
						/>
					)}
					{addable && (
						<p className="hint">
							Enter adds <span className="mono">{text}</span>.
						</p>
					)}
					{problem !== null && shown.length === 0 && <p className="problem">{problem}</p>}
					{problem === null && !addable && shown.length === 0 && (
						<p className="hint">{all.length === 0 ? "Nothing to choose from yet." : "Nothing matches."}</p>
					)}
					<ul className="multi-list">
						{shown.map((choice, index) => {
							const chosen = value.includes(choice.value);
							return (
								<Fragment key={choice.value}>
									{choice.group !== undefined && choice.group !== shown[index - 1]?.group && <li className="multi-group">{choice.group}</li>}
									<li>
										<label className="choice">
											<input
												type="checkbox"
												checked={chosen}
												disabled={!chosen && full}
												onChange={() => (chosen ? onChange(value.filter(other => other !== choice.value)) : add(choice.value))}
											/>
											<span className="multi-name">{choice.label ?? choice.value}</span>
											{choice.hint !== undefined && <span className="hint">{choice.hint}</span>}
										</label>
									</li>
								</Fragment>
							);
						})}
					</ul>
					<div className="multi-foot">
						<span className="hint">
							{full ? `At most ${CHOICES_MAX} at once.` : (note ?? (value.length === 0 ? "Tick any number." : `${value.length} ticked: any of them matches.`))}
						</span>
						<button
							type="button"
							className="quiet"
							disabled={value.length === 0}
							onClick={() => {
								onChange([]);
								// The button goes dead with nothing left to clear; focus stays in the list.
								popover.current?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus();
							}}
						>
							Clear
						</button>
					</div>
				</div>
			)}
		</div>
	);
}

const SELECTS: Record<ListField, { label: string; none: string; noun: string; title: string }> = {
	scope: { label: "Scope", none: "Any scope", noun: "scopes", title: "Where it belongs: what carries any of the scopes ticked" },
	owner: { label: "User", none: "Anyone", noun: "people", title: "A person: them and the agents that work for them" },
	agent: { label: "Agent", none: "Any agent", noun: "agents", title: "The principal that did it" },
	project: { label: "Project", none: "Any project", noun: "projects", title: "The agents of a project" },
};

/** What the directory, the groups and the scope list offer for each field; a view with controls of its own reads them too. */
export function useChoices(): Record<ListField, Choice[]> {
	const principals = usePrincipals("").data ?? [];
	const groups = useGroups().data ?? [];
	const scopes = useScopes().data ?? [];
	// Projects and their `<project>/*` scopes are this instance's: no scope selector matches a principal of a linked one.
	const local = principals.filter(principal => principal.home === null);
	const projects = [...new Set(local.flatMap(principal => (principal.project === null ? [] : [principal.project])))].sort();
	const people = principals
		.filter(principal => principal.kind === "user")
		.sort((a, b) => Number(a.home !== null) - Number(b.home !== null) || a.handle.localeCompare(b.handle));
	const scope: Choice[] = [
		{ value: "*", hint: "everyone" },
		...projects.map((project): Choice => ({ value: `${project}/*`, hint: "a project's agents" })),
		...groups.map((group): Choice => ({ value: `@${group.name}`, hint: "group" })),
	];
	for (const listed of scopes) {
		const known = scope.find(choice => choice.value === listed.selector);
		if (known) known.hint = listed.open ? "open" : known.hint;
		else scope.push({ value: listed.selector, hint: listed.open ? "open" : "has grants" });
	}
	return {
		scope,
		owner: people.map((person): Choice => {
			const home = homeName(person);
			return {
				value: person.id,
				label: home === null ? person.name : `${person.name}@${home}`,
				hint: count(principals.filter(principal => principal.owner === person.id).length, "agent"),
			};
		}),
		agent: principals
			.map((principal): Choice & { rank: number } => {
				const home = homeName(principal);
				return home === null
					? { value: principal.id, label: principal.handle, group: principal.project ?? "People", rank: principal.project === null ? 1 : 0 }
					: { value: principal.id, label: principal.handle, group: `On ${home}`, rank: 2 };
			})
			// Projects in order, people after them, then each linked instance's principals.
			.sort((a, b) => a.rank - b.rank || (a.group ?? "").localeCompare(b.group ?? "") || (a.label ?? "").localeCompare(b.label ?? "")),
		project: projects.map((project): Choice => ({ value: project, hint: count(local.filter(principal => principal.project === project).length, "agent") })),
	};
}

/**
 * The id of whoever a link written before ids names: a principal by its handle (`<project>/main`
 * read as `<project>`), or with `person` a person of this instance by bare name. Null when the
 * directory has nobody of that handle, as after a rename.
 */
export function idOf(ref: string, directory: readonly PrincipalInfo[], person: boolean): string | null {
	if (isUuid(ref)) return ref;
	const named = directory.find(
		principal => refersTo(ref, principal) || (person && principal.kind === "user" && principal.home === null && principal.name === ref),
	);
	return named?.id ?? null;
}

/**
 * One row of filter controls: scope, user, agent, project (each a multi-select of what the
 * directory, the groups and the scope list know; a scope can also be typed) and a search box,
 * plus a "Clear" button when any is set. `fields` picks and orders the controls (default: all
 * five). A tick applies at once, typing after a short pause and on Enter. `children` are a view's
 * own controls, placed after the shared ones.
 */
export function FilterBar({
	value,
	onChange,
	fields = FIELDS,
	searchLabel = "Search",
	children,
}: {
	value: Who;
	onChange(next: Who): void;
	fields?: readonly (keyof Who)[];
	searchLabel?: string;
	children?: ReactNode;
}) {
	const choices = useChoices();
	const applied = value.q.trim();
	const [draft, setDraft] = useState(value.q);
	// The search text the draft was last reconciled with, and the last one this bar asked for.
	const [seen, setSeen] = useState(applied);
	const [sent, setSent] = useState<string | null>(null);
	if (seen !== applied) {
		setSeen(applied);
		// A text this bar did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent !== applied) setDraft(value.q);
		setSent(null);
	}
	const typed = draft.trim();
	const problem = typed.length > SEARCH_MAX ? `Search for at most ${SEARCH_MAX} characters.` : null;
	// A link written before ids names principals by handle and people by name, which knowd still
	// resolves. The controls show who that is, and the next change writes the ids. The link is not
	// rewritten by itself: between a navigation and its `hashchange` a bar can render with the
	// parameters of the view that is about to replace its own, and would write them into its own link.
	const directory = usePrincipals("").data ?? [];
	const shown: Who = {
		...value,
		agent: value.agent.map(ref => idOf(ref, directory, false) ?? ref),
		owner: value.owner.map(ref => idOf(ref, directory, true) ?? ref),
	};
	const latest = useRef({ value: shown, onChange });
	useEffect(() => {
		latest.current = { value: shown, onChange };
	});
	/** Asks for the filters with `change` applied, and with what is typed in the search box if it can be sent. */
	const apply = (change: Partial<Who>) => {
		const current = latest.current.value;
		const q = change.q ?? (problem === null ? typed : current.q.trim());
		if (q !== current.q.trim()) setSent(q);
		latest.current.onChange({ ...current, ...change, q });
	};
	useEffect(() => {
		const timer = window.setTimeout(() => {
			if (problem === null && typed !== latest.current.value.q.trim()) apply({});
		}, COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
		// Only typing restarts the pause: `apply` reads the rest when it runs.
	}, [draft]);
	const set = typed !== "" || applied !== "" || [value.scope, value.owner, value.agent, value.project].some(list => list.length > 0);
	return (
		<div className="filter-bar" role="search">
			{fields.map(field =>
				field === "q" ? (
					<label key={field} className="filter-field filter-search">
						{searchLabel}
						<input
							type="search"
							value={draft}
							onChange={event => setDraft(event.target.value)}
							onKeyDown={event => {
								if (event.key === "Enter" && !event.nativeEvent.isComposing && problem === null) apply({});
							}}
							placeholder="Words to look for"
							title={problem ?? "Search text"}
							aria-invalid={problem !== null || undefined}
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
						/>
					</label>
				) : (
					<MultiSelect
						key={field}
						{...SELECTS[field]}
						choices={choices[field]}
						value={shown[field]}
						onChange={next => apply({ [field]: next })}
						free={field === "scope" ? selector => selectorsProblem([selector], undefined) : undefined}
					/>
				),
			)}
			{set && (
				<button
					type="button"
					className="quiet"
					onClick={() => {
						setDraft("");
						apply(NO_WHO);
					}}
				>
					Clear
				</button>
			)}
			{children}
		</div>
	);
}
