/** The filters every data view shares (scope, user, agent, project, search): their URL form, their request form and their controls. */
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useGroups, usePrincipals, useScopes } from "./data.ts";
import { nameProblem } from "./identity.ts";
import type { Params } from "./route.ts";
import { selectorsProblem } from "./scope.tsx";

/** The filters every data view shares, as typed; "" is "not set". */
export interface Who {
	/** A scope selector: `*`, `<project>/*`, `<project>/<name>` or `@<group>`. */
	scope: string;
	/** A person's name (without `user/`): them and the agents that work for them. */
	owner: string;
	/** A principal id. */
	agent: string;
	project: string;
	/** Search text. */
	q: string;
}

export const NO_WHO: Who = { scope: "", owner: "", agent: "", project: "", q: "" };

const FIELDS = ["scope", "owner", "agent", "project", "q"] as const satisfies readonly (keyof Who)[];
/** How long after the last keystroke what is typed is applied. */
const COMMIT_AFTER_MS = 350;
// `PrincipalId` from @know/protocol, restated: importing the schema itself would pull zod into the bundle.
const PRINCIPAL = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const PRINCIPAL_MAX = 170;
const SEARCH_MAX = 500;

/** URL parameters `scope`, `owner`, `agent`, `project`, `q`. */
export function readWho(params: URLSearchParams): Who {
	return {
		scope: params.get("scope") ?? "",
		owner: params.get("owner") ?? "",
		agent: params.get("agent") ?? "",
		project: params.get("project") ?? "",
		q: params.get("q") ?? "",
	};
}

/** The same five keys, for `placeHref`'s `params`. */
export function whoParams(who: Who): Params {
	return { scope: who.scope.trim(), owner: who.owner.trim(), agent: who.agent.trim(), project: who.project.trim(), q: who.q.trim() };
}

/** The request fields the protocol shares: `by` from `agent`, `owner`, `project`; trimmed, unset ones left out. */
export function whoRequest(who: Who): { by?: string; owner?: string; project?: string } {
	const req: { by?: string; owner?: string; project?: string } = {};
	const by = who.agent.trim();
	const owner = who.owner.trim();
	const project = who.project.trim();
	if (by !== "") req.by = by;
	if (owner !== "") req.owner = owner;
	if (project !== "") req.project = project;
	return req;
}

function sameWho(a: Who, b: Who): boolean {
	return FIELDS.every(field => a[field].trim() === b[field].trim());
}

/** Why what is typed in a field cannot be sent to the daemon yet, or null when it can (empty always can). */
function fieldProblem(field: keyof Who, typed: string): string | null {
	const value = typed.trim();
	if (value === "") return null;
	switch (field) {
		case "scope":
			return selectorsProblem([value], undefined);
		case "owner":
			return nameProblem(value) === null ? null : "A person's name, without `user/`: lowercase letters, digits, `.`, `_` or `-`.";
		case "agent":
			return value.length <= PRINCIPAL_MAX && PRINCIPAL.test(value) ? null : "A principal id: `<project>/<name>`, or `user/<name>` for a person.";
		case "project":
			return nameProblem(value) === null ? null : "A project name: lowercase letters, digits, `.`, `_` or `-`.";
		case "q":
			return value.length <= SEARCH_MAX ? null : `Search for at most ${SEARCH_MAX} characters.`;
	}
}

const LABELS: Record<keyof Who, string> = { scope: "Scope", owner: "User", agent: "Agent", project: "Project", q: "Search" };
const PLACEHOLDERS: Record<keyof Who, string> = {
	scope: "Any scope",
	owner: "Anyone",
	agent: "Any principal",
	project: "Any project",
	q: "Words to look for",
};
const TITLES: Record<keyof Who, string> = {
	scope: "A scope selector: *, <project>/*, <project>/<name> or @<group>",
	owner: "A person's name: them and the agents that work for them",
	agent: "A principal id, e.g. billing/main",
	project: "The agents of one project",
	q: "Search text",
};

/** What the directory, the groups and the scope list offer for each field. */
function useSuggestions(): Record<Exclude<keyof Who, "q">, string[]> {
	const principals = usePrincipals("").data ?? [];
	const groups = useGroups().data ?? [];
	const scopes = useScopes().data ?? [];
	const projects = [...new Set(principals.flatMap(principal => (principal.project === null ? [] : [principal.project])))].sort();
	const people = new Set<string>();
	for (const principal of principals) {
		const person = principal.kind === "user" ? principal.id : principal.owner;
		if (person !== null) people.add(person.replace(/^user\//, ""));
	}
	return {
		scope: [
			...new Set(["*", ...projects.map(project => `${project}/*`), ...groups.map(group => `@${group.name}`), ...scopes.map(scope => scope.selector)]),
		],
		owner: [...people].sort(),
		agent: principals.map(principal => principal.id).sort(),
		project: projects,
	};
}

/**
 * One row of filter controls: scope, user, agent, project (each a text input with suggestions from
 * the directory, groups and scope list) and a search box, plus a "Clear" button when any is set.
 * `fields` picks and orders the controls (default: all five). Typing is committed after a short
 * pause and on Enter. `children` are a view's own controls, placed after the shared ones.
 */
export function FilterBar({
	value,
	onChange,
	fields = FIELDS,
	searchLabel = LABELS.q,
	children,
}: {
	value: Who;
	onChange(next: Who): void;
	fields?: readonly (keyof Who)[];
	searchLabel?: string;
	children?: ReactNode;
}) {
	const id = useId();
	const suggestions = useSuggestions();
	const [draft, setDraft] = useState(value);
	// The value the draft was last reconciled with, and the last one this bar asked for.
	const [seen, setSeen] = useState(value);
	const [sent, setSent] = useState<Who | null>(null);
	if (!sameWho(seen, value)) {
		setSeen(value);
		// A value this bar did not ask for (back/forward, a link) replaces what is typed; its own
		// arriving late must not undo what was typed since.
		if (sent === null || !sameWho(sent, value)) setDraft(value);
		setSent(null);
	}
	const latest = useRef({ value, onChange });
	useEffect(() => {
		latest.current = { value, onChange };
	});
	const commit = (next: Who) => {
		// A field that cannot be sent yet holds the others back too: the view would only show the daemon refusing it.
		if (fields.some(field => fieldProblem(field, next[field]) !== null) || sameWho(next, latest.current.value)) return;
		setSent(next);
		latest.current.onChange(next);
	};
	useEffect(() => {
		const timer = window.setTimeout(() => commit(draft), COMMIT_AFTER_MS);
		return () => window.clearTimeout(timer);
		// Only typing restarts the pause: `commit` reads the rest when it runs.
	}, [draft]);
	const set = FIELDS.some(field => draft[field].trim() !== "" || value[field].trim() !== "");
	return (
		<div className="filter-bar" role="search">
			{fields.map(field => {
				const problem = fieldProblem(field, draft[field]);
				return (
					<label key={field} className={field === "q" ? "filter-field filter-search" : "filter-field"}>
						{field === "q" ? searchLabel : LABELS[field]}
						<input
							type={field === "q" ? "search" : "text"}
							value={draft[field]}
							onChange={event => setDraft(current => ({ ...current, [field]: event.target.value }))}
							onKeyDown={event => {
								if (event.key === "Enter" && !event.nativeEvent.isComposing) commit(draft);
							}}
							list={field === "q" ? undefined : `${id}-${field}`}
							placeholder={PLACEHOLDERS[field]}
							title={problem ?? TITLES[field]}
							aria-invalid={problem !== null || undefined}
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
						/>
						{field !== "q" && (
							<datalist id={`${id}-${field}`}>
								{suggestions[field].map(suggestion => (
									<option key={suggestion} value={suggestion} />
								))}
							</datalist>
						)}
					</label>
				);
			})}
			{set && (
				<button
					type="button"
					className="quiet"
					onClick={() => {
						setDraft(NO_WHO);
						commit(NO_WHO);
					}}
				>
					Clear
				</button>
			)}
			{children}
		</div>
	);
}
