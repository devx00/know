/** How things read in the TUI, and the filters the data views share. */
import type { EntryResult, EntryScore, PrincipalInfo } from "@know/protocol";
import { count } from "../format.ts";
import type { App } from "./app.ts";
import type { Choice, Field, Values } from "./forms.ts";
import type { Seg } from "./term/text.ts";
import { seg, st } from "./ui.ts";

// Restated from @know/protocol (`NOTE_TYPE`), which the CLI takes only types from.
export const NOTE_TYPE = "note";

const two = (n: number): string => String(n).padStart(2, "0");

/** `14:05`, local time. */
export function clock(iso: string): string {
	const at = new Date(iso);
	return `${two(at.getHours())}:${two(at.getMinutes())}`;
}

/** The local day `iso` falls on, as a heading: `Wednesday 9 December 2026`, or `Today`. */
export function day(iso: string): string {
	const at = new Date(iso);
	const today = new Date();
	if (at.toDateString() === today.toDateString()) return "Today";
	return at.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

/** What stands for an entry where only one line of it fits. */
export function entryLabel(entry: EntryResult): string {
	return entry.restricted ? (entry.summary ?? "Restricted entry") : entry.title;
}

/** What has to be known about an entry before its title is believed: `[note, unreviewed]`, `[retired]`, where it is kept. */
export function entryMarks(app: App, entry: EntryResult): Seg[] {
	const marks: Seg[] = [];
	if (entry.type === NOTE_TYPE) marks.push(seg(entry.retired ? "[note, resolved] " : "[note, unreviewed] ", st.warn));
	else if (entry.retired) marks.push(seg("[retired] ", st.warn));
	if (entry.restricted) marks.push(seg("[restricted] ", st.warn));
	if (entry.home !== null) marks.push(seg(`[on ${app.peerName(entry.home)}] `, st.accent));
	if (entry.imported !== null) marks.push(seg("[imported] ", st.accent));
	return marks;
}

/** An entry's confidence and upvotes in a few columns: `0.90 unchecked ▲2`, `0.74 ✓2 ✗1 ▲0`. */
export function scoreText(score: EntryScore): string {
	const basis = score.verified + score.refuted === 0 ? "unchecked" : `✓${score.verified} ✗${score.refuted}`;
	return `conf ${score.confidence.toFixed(2)} ${basis} ▲${score.upvotes}`;
}

/** How much an entry counts in rankings, as the daemon weighs it: usefulness times belief. */
export function weight(score: EntryScore): number {
	return (1 + Math.log(1 + score.upvotes)) * (0.5 + score.confidence);
}

/** Whether a principal is connected, and what its busiest session does: `● working`, `○ offline`. */
export function presence(principal: PrincipalInfo | undefined): Seg {
	if (principal === undefined) return seg("");
	if (principal.home !== null) return seg(`on ${principal.handle.slice(principal.handle.lastIndexOf("@") + 1)}`, st.accent);
	if (!principal.online) return seg("○ offline", st.dim);
	const statuses = principal.sessions.map(session => session.state.status);
	const status = statuses.includes("working") ? "working" : statuses.includes("waiting") ? "waiting" : "idle";
	return seg(`● ${status}`, status === "working" ? st.good : status === "waiting" ? st.warn : st.plain);
}

/** The filters every data view has: scope, user (a person and their agents), agent, project and text. */
export interface Who {
	scope: string[];
	owner: string[];
	agent: string[];
	project: string[];
	q: string;
}

export function noWho(): Who {
	return { scope: [], owner: [], agent: [], project: [], q: "" };
}

/** `by`, `owner` and `project` of a request, as far as the filters set them. */
export function whoRequest(who: Who): { by?: string[]; owner?: string[]; project?: string[] } {
	const req: { by?: string[]; owner?: string[]; project?: string[] } = {};
	if (who.agent.length > 0) req.by = who.agent;
	if (who.owner.length > 0) req.owner = who.owner;
	if (who.project.length > 0) req.project = who.project;
	return req;
}

/** The scopes there are to filter by: everyone, each project, each group, and every selector with settings. */
export function scopeChoices(app: App): Choice[] {
	const scopes = app.use("scopes|list", () => app.request({ op: "scope.list" })).data ?? [];
	const groups = app.use("groups|list", () => app.request({ op: "group.list" })).data ?? [];
	const projects = new Set(app.people().flatMap(principal => (principal.project === null || principal.home !== null ? [] : [principal.project])));
	const all = new Map<string, Choice>([["*", { value: "*", hint: "everyone" }]]);
	for (const project of [...projects].sort()) all.set(`${project}/*`, { value: `${project}/*`, hint: "a project" });
	for (const group of groups) all.set(`@${group.name}`, { value: `@${group.name}`, hint: `group of ${count(group.members.length, "member")}` });
	for (const scope of scopes) if (!all.has(scope.selector)) all.set(scope.selector, { value: scope.selector, hint: scope.open ? "open" : "restricted" });
	return [...all.values()];
}

export function projectChoices(app: App): Choice[] {
	const projects = new Set(app.people().flatMap(principal => (principal.project === null ? [] : [principal.project])));
	return [...projects].sort().map(value => ({ value }));
}

/** The form fields of the shared filters. Several values of one filter are alternatives. */
export function whoFields(app: App, who: Who): Field[] {
	const labels = new Map(app.people().map(principal => [principal.id, principal.handle]));
	return [
		{ kind: "text", id: "q", label: "Search", value: who.q, hint: "Words to look for. Empty: no narrowing by text." },
		{ kind: "multi", id: "scope", label: "Scope", value: who.scope, options: () => scopeChoices(app), hint: "Only what has one of these selectors in its scope." },
		{ kind: "multi", id: "owner", label: "User", value: who.owner, labels, options: () => app.principalChoices("people"), hint: "A person and the agents that work for them." },
		{ kind: "multi", id: "agent", label: "Agent", value: who.agent, labels, options: () => app.principalChoices("all") },
		{ kind: "multi", id: "project", label: "Project", value: who.project, options: () => projectChoices(app) },
	];
}

export function whoFrom(values: Values): Who {
	return { scope: values.list("scope"), owner: values.list("owner"), agent: values.list("agent"), project: values.list("project"), q: values.text("q") };
}

/** What narrows a view, in words, for its status line; empty when nothing does. */
export function whoParts(app: App, who: Who): string[] {
	const handles = (ids: readonly string[]): string => ids.map(id => app.handleOf(id) ?? id.slice(0, 8)).join(", ");
	const parts: string[] = [];
	if (who.q.trim() !== "") parts.push(`“${who.q.trim()}”`);
	if (who.scope.length > 0) parts.push(`scope ${who.scope.join(", ")}`);
	if (who.owner.length > 0) parts.push(`user ${handles(who.owner)}`);
	if (who.agent.length > 0) parts.push(`agent ${handles(who.agent)}`);
	if (who.project.length > 0) parts.push(`project ${who.project.join(", ")}`);
	return parts;
}

/** The status line of a view that is narrowed. */
export function narrowed(parts: readonly string[]): Seg[] | null {
	return parts.length === 0 ? null : [seg("Showing only: ", st.dim), seg(parts.join(" · ")), seg("  (f changes, X clears)", st.dim)];
}
