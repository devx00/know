/**
 * Config: everything that sets up how knowledge is shared, one section at a time. A section is a
 * list and what is read beside it; what the messaging plan adds (blocks, discovery methods,
 * pairing) is one more `Section` in `SECTIONS` below or in `instances.ts`. Instances and the
 * people on them are not here: they are the People page.
 */
import type { AccessRequest, BranchInfo, EntryDetail, EntryStub, Group, Handoff, Proposal, ScopeInfo, TypeSummary } from "@know/protocol";
import type { Node } from "@stencil-hq/tern";
import { count, elapsed, when, yaml } from "../../format.ts";
import type { Native } from "../../tern/ui.ts";
import { type App, type Place, View, WAITING_POLL_MS } from "../app.ts";
import type { KeyEvent } from "../term/input.ts";
import type { Canvas } from "../term/screen.ts";
import { type Line, oneLine } from "../term/text.ts";
import { type Action, ListBox, Pane, seg, st } from "../ui.ts";
import { instanceSections } from "./instances.ts";
import { identitySections, pendingIdentity } from "./identity.ts";
import { ItemsPane, listPanes, type Section } from "./section.ts";
import { settingsSections } from "./settings.ts";

const GROUP_MEMBER = /^[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*)$/;
const RESTRICTABLE = /^(@[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*\/(\*|[a-z0-9][a-z0-9._-]*))$/;

function pendingAccess(app: App): number {
	return app.use("access|pending", () => app.request({ op: "access.list", status: "pending" }), WAITING_POLL_MS).data?.length ?? 0;
}

function pendingProposals(app: App): number {
	return app.use("proposals|received|pending", () => app.request({ op: "proposal.list", direction: "received", status: "pending" }), WAITING_POLL_MS).data?.length ?? 0;
}

/** How many things wait for the person's answer: the count on the Config tab. */
export function waitingCount(app: App): number {
	return pendingAccess(app) + pendingProposals(app) + pendingIdentity(app) + pendingHandoffs(app);
}

function accessSection(app: App): Section {
	let status: "pending" | "all" = "pending";
	const wants = (request: AccessRequest): string => (request.entry !== null ? `to read an entry (${request.entry.type} · ${request.entry.topic})` : `access to the scope ${request.scope}`);
	const resolve = (request: AccessRequest, grant: boolean): void =>
		app.act(
			app.request({ op: "access.resolve", id: request.id, grant }).then(now => {
				app.store.invalidate("access|");
				app.store.invalidate("e|");
				app.store.invalidate("scopes|");
				return `${now.requester.handle}'s request is ${now.status}; they are told by direct message.`;
			}),
		);
	const { items, panes } = listPanes<AccessRequest>({
		title: () => `Access requests: ${status === "pending" ? "waiting" : "all"}`,
		// A request for a scope is announced to nobody, so the list is asked for again while it is on screen.
		load: () => app.use(`access|${status}`, () => app.request({ op: "access.list", status }), WAITING_POLL_MS),
		key: request => request.id,
		row: request => [
			[seg(request.requester.handle, st.who | st.bold), seg(` asks ${wants(request)}`)],
			[seg(`  ${request.status} · asked ${elapsed(request.created_at)} ago · ${oneLine(request.reason)}`, request.status === "pending" ? st.warn : st.dim)],
		],
		empty: "No access request waits for an answer. t lists the answered ones too.",
		detailTitle: "Request",
		detail: (doc, request) => {
			doc.line([seg(request.requester.handle, st.who | st.bold), seg(` asks ${wants(request)}`)]);
			doc.blank().field("Reason", request.reason);
			doc.field("Asked", when(request.created_at));
			doc.field("Status", `${request.status}${request.resolved_by !== null && request.resolved_at !== null ? ` by ${request.resolved_by.handle}, ${when(request.resolved_at)}` : ""}`);
			const entry = request.entry;
			if (entry !== null) {
				doc.heading("The entry");
				doc.field("Summary", entry.summary ?? "(no public summary)");
				doc.field("Scope", entry.scope.join(", "));
				doc.field("Recorded", `by ${entry.created_by.handle}, ${when(entry.created_at)}`);
				doc.link("Open the entry", () => app.go({ view: "knowledge", entry: { id: entry.id, instance: null } }), "entry");
				doc.note("Granting adds the requester to the entry's scope.");
			} else doc.blank().note("Granting admits the requester to the scope: it is added to the scope's grants.");
		},
		actions: request => [
			...(request?.status === "pending"
				? [
						{ key: "a", label: "grant", help: "Grant the request: the requester is told by direct message.", run: () => resolve(request, true) },
						{ key: "d", label: "deny", help: "Deny the request: the requester is told by direct message.", run: () => resolve(request, false) },
					]
				: []),
			{ key: "t", label: status === "pending" ? "show all" : "only waiting", help: "List the answered requests too, or only those that wait.", run: () => (status = status === "pending" ? "all" : "pending") },
		],
	});
	return { id: "access", label: "Access requests", waiting: () => pendingAccess(app), panes: () => panes, select: id => (items.want = id) };
}

/** What a proposal would record, or an entry records, by field: its title, topic, tags, summary and each top-level key of its data. */
function fieldsOf(content: { title: string; topic: string; tags: readonly string[]; summary: string | null; data: Record<string, unknown> }): Map<string, unknown> {
	return new Map<string, unknown>([["Title", content.title], ["Topic", content.topic], ["Tags", content.tags], ["Public summary", content.summary], ...Object.entries(content.data).map(([key, value]): [string, unknown] => [`data.${key}`, value])]);
}

function valueText(value: unknown): string {
	if (value === undefined) return "(not set)";
	if (value === null) return "(none)";
	return typeof value === "object" ? yaml(value) : String(value);
}

/**
 * Hand-offs: inbox items a person handed to a new session, waiting for whatever starts sessions on
 * this machine to pick them up. The TUI cannot start one — that is the host's, `know handoff` on
 * the machine that runs the agents — so this says what is waiting and what became of it, which is
 * the part a person could not see here at all before.
 */
function handoffsSection(app: App): Section {
	let status: "pending" | "all" = "pending";
	const { items, panes } = listPanes<Handoff>({
		title: () => `Hand-offs: ${status === "pending" ? "waiting for a host" : "all"}`,
		// Nothing pushes these into a client: they are pushed to whatever sent `handoff.watch`.
		load: () => app.use(`handoff|${status}`, () => app.request({ op: "handoff.list", status }), WAITING_POLL_MS),
		key: handoff => handoff.id,
		row: handoff => [
			[seg(handoff.for.handle, st.who | st.bold), seg(`  ${oneLine(handoff.brief)}`)],
			[
				seg(
					`  ${handoff.status === "pending" ? "waiting for a host" : handoff.status === "claimed" ? `taken by ${handoff.host ?? "a host"}` : handoff.status === "started" ? `started as ${handoff.session?.handle ?? "a session"}` : `failed: ${oneLine(handoff.error ?? "")}`} · from ${handoff.from.handle} · ${elapsed(handoff.created_at)} ago`,
					handoff.status === "failed" ? st.bad : handoff.status === "pending" ? st.warn : st.dim,
				),
			],
		],
		empty: "No hand-off is waiting. t lists the ones already taken.",
		detailTitle: "Hand-off",
		detail: (doc, handoff) => {
			doc.text(handoff.brief, st.bold);
			doc.field("For", handoff.for.handle);
			doc.field("From", handoff.from.handle);
			doc.field("State", handoff.status);
			if (handoff.host !== null) doc.field("Host", handoff.host);
			if (handoff.session !== null) doc.field("Session", handoff.session.handle);
			if (handoff.error !== null) doc.field("Failed", handoff.error);
			if (handoff.project !== null) doc.field("Project", handoff.project);
			if (handoff.cwd !== null) doc.field("Directory", handoff.cwd);
			if (handoff.prompt !== null) doc.blank().text("With the prompt", st.bold).text(handoff.prompt);
			doc.field("Created", when(handoff.created_at), st.dim);
			doc.blank().note("A session is started by whatever runs the agents on this machine (`know handoff`), not from here. Enter opens the conversation it came from.");
		},
		actions: handoff => [
			...(handoff === undefined
				? []
				: [{ key: "enter", label: "the conversation", help: "Open the channel the item was handed from.", run: () => app.go({ view: "channels", channel: handoff.channel }) }]),
			{ key: "t", label: status === "pending" ? "show all" : "only waiting", help: "List the hand-offs already taken too, or only those that wait.", run: () => (status = status === "pending" ? "all" : "pending") },
		],
	});
	return { id: "handoffs", label: "Hand-offs", waiting: () => pendingHandoffs(app), panes: () => panes, select: id => (items.want = id) };
}

/** Hand-offs no host has taken yet: what the Config badge counts of them. */
export function pendingHandoffs(app: App): number {
	return app.use("handoff|pending", () => app.request({ op: "handoff.list", status: "pending" }), WAITING_POLL_MS).data?.length ?? 0;
}

function proposalsSection(app: App): Section {
	let direction: "received" | "sent" = "received";
	let status: "pending" | "all" = "pending";
	const { items, panes } = listPanes<Proposal>({
		title: () => `Proposals ${direction}: ${status === "pending" ? "waiting" : "all"}`,
		load: () => app.use(`proposals|${direction}|${status}`, () => app.request({ op: "proposal.list", direction, status }), WAITING_POLL_MS),
		key: proposal => proposal.id,
		row: proposal => [
			[seg(proposal.proposer.handle, st.who | st.bold), seg(proposal.base_revision === null ? " proposes a new entry: " : " proposes a change to: "), seg(proposal.put.title)],
			[seg(`  ${proposal.status} · ${direction === "received" ? "from" : "on"} ${proposal.peer.name} · ${elapsed(proposal.created_at)} ago`, proposal.status === "pending" ? st.warn : st.dim)],
		],
		empty: "No proposal waits. t switches between received and sent, s lists the answered ones too.",
		detailTitle: "Proposal",
		detail: (doc, proposal) => {
			const { put } = proposal;
			doc.text(put.title, st.bold);
			doc.field("By", `${proposal.proposer.handle}, ${when(proposal.created_at)}`);
			doc.field(direction === "received" ? "From" : "Made on", proposal.peer.name);
			doc.field("Status", `${proposal.status}${proposal.resolved_at === null ? "" : `, ${when(proposal.resolved_at)}${proposal.resolved_by === null ? "" : ` by ${proposal.resolved_by.handle}`}`}${proposal.revision === null ? "" : `: it became revision ${proposal.revision}`}`);
			if (proposal.reason !== null) doc.field("Reason", proposal.reason);
			if (put.change !== null) doc.field("Why", put.change);
			const proposed = fieldsOf(put);
			if (proposal.base_revision === null) {
				doc.heading("Everything the new entry would record");
				doc.field("Type", put.type);
				if (put.scope !== null) doc.field("Scope", put.scope.join(", "));
				for (const [label, value] of proposed) doc.field(label, valueText(value));
				return;
			}
			// What it is compared with is the entry as it is on the instance the proposal was made on: this one, for a received proposal.
			const current: EntryDetail | EntryStub | undefined = direction === "received" ? app.use(`e|get|${proposal.entry}||`, () => app.request({ op: "entry.get", id: proposal.entry })).data : undefined;
			if (direction === "received") doc.link("Open the entry it would revise", () => app.go({ view: "knowledge", entry: { id: proposal.entry, instance: null } }), "entry");
			if (current === undefined || current.restricted) {
				doc.heading(`What it would record (against revision ${proposal.base_revision})`);
				for (const [label, value] of proposed) doc.field(label, valueText(value));
				return;
			}
			if (proposal.status === "pending" && current.revision !== proposal.base_revision) {
				doc.blank().text(`The entry was revised since this was written (it is at revision ${current.revision}, the proposal was made against ${proposal.base_revision}): it can only be rejected.`, st.warn);
			}
			const before = fieldsOf(current);
			let unchanged = 0;
			doc.heading("The proposed change, field by field");
			for (const label of new Set([...before.keys(), ...proposed.keys()])) {
				const was = before.get(label);
				const now = proposed.get(label);
				if (JSON.stringify(was) === JSON.stringify(now)) {
					unchanged++;
					continue;
				}
				doc.line([seg(label, st.bold)]);
				doc.text(`- ${valueText(was)}`, st.bad, 2);
				doc.text(`+ ${valueText(now)}`, st.good, 2);
			}
			doc.note(`${count(unchanged, "field")} unchanged.`);
		},
		actions: proposal => [
			...(proposal?.status === "pending" && direction === "received"
				? [
						{
							key: "a",
							label: "accept",
							help: "Accept the proposal: it is applied as a revision (or a new entry) attributed to the proposer, who is told.",
							run: () =>
								app.confirm("Accept the proposal", `“${proposal.put.title}” is applied as ${proposal.base_revision === null ? "a new entry" : "a new revision"} attributed to ${proposal.proposer.handle}, who is told by direct message.`, "Accept", async () => {
									const now = await app.request({ op: "proposal.resolve", id: proposal.id, accept: true });
									app.store.invalidate("proposals|");
									app.store.invalidate("e|");
									return `Accepted${now.revision === null ? "" : `: it is revision ${now.revision}`}.`;
								}),
						},
						{
							key: "x",
							label: "reject",
							help: "Reject the proposal, with a reason the proposer is told.",
							run: () =>
								app.form({
									title: "Reject the proposal",
									intro: `${proposal.proposer.handle} is told by direct message, with the reason.`,
									fields: [{ kind: "text", id: "reason", label: "Reason" }],
									submit: "Reject",
									check: values => (values.text("reason").length < 3 ? "Say why, in at least 3 characters." : null),
									run: async values => {
										await app.request({ op: "proposal.resolve", id: proposal.id, accept: false, reason: values.text("reason") });
										app.store.invalidate("proposals|");
										return "Rejected.";
									},
								}),
						},
					]
				: []),
			{ key: "t", label: direction === "received" ? "show sent" : "show received", help: "Switch between proposals made here by linked instances and those this instance made elsewhere.", run: () => (direction = direction === "received" ? "sent" : "received") },
			{ key: "s", label: status === "pending" ? "show all" : "only waiting", help: "List the answered proposals too, or only those that wait.", run: () => (status = status === "pending" ? "all" : "pending") },
		],
	});
	return { id: "proposals", label: "Proposals", waiting: () => pendingProposals(app), panes: () => panes, select: id => (items.want = id) };
}

function groupsSection(app: App): Section {
	const edit = (group: Group | undefined): void =>
		app.form({
			title: group === undefined ? "New group" : `Edit @${group.name}`,
			intro: "A group is a named set of members that scopes refer to as @<group>. Groups do not nest.",
			fields: [
				...(group === undefined ? [{ kind: "text" as const, id: "name", label: "Name", hint: "Lowercase letters, digits, `.`, `_` and `-`." }] : []),
				{ kind: "text", id: "description", label: "Description", value: group?.description ?? "" },
				{ kind: "area", id: "members", label: "Members", value: group?.members.join("\n") ?? "", hint: "One per line or separated by spaces: <project>/* for a whole project, <project>/<name> for one principal." },
			],
			submit: group === undefined ? "Create" : "Save",
			check: values => {
				if (group === undefined && values.text("name") === "") return "Give the group a name.";
				if (values.text("description") === "") return "Describe what the group is.";
				const wrong = values.text("members").split(/[\s,]+/).find(member => member !== "" && !GROUP_MEMBER.test(member));
				return wrong === undefined ? null : `\`${wrong}\` is not a member: write <project>/* or <project>/<name>.`;
			},
			run: async values => {
				const saved = await app.request({ op: "group.put", name: group?.name ?? values.text("name"), description: values.text("description"), members: values.text("members").split(/[\s,]+/).filter(member => member !== "") });
				app.store.invalidate("groups|");
				return `@${saved.name} has ${count(saved.members.length, "member")}.`;
			},
		});
	const { items, panes } = listPanes<Group>({
		title: () => "Groups",
		load: () => app.use("groups|list", () => app.request({ op: "group.list" })),
		key: group => group.name,
		row: group => [[seg(`@${group.name}`, st.bold), seg(`  ${count(group.members.length, "member")}`, st.dim)], [seg(`  ${oneLine(group.description)}`, st.dim)]],
		empty: "No group yet. n creates one.",
		detailTitle: "Group",
		detail: (doc, group) => {
			doc.text(`@${group.name}`, st.bold);
			doc.text(group.description);
			doc.field("Changed", when(group.updated_at));
			doc.heading(`Members (${group.members.length})`);
			if (group.members.length === 0) doc.note("None: scopes that name the group admit nobody through it.");
			for (const member of group.members) doc.text(member, st.plain, 2);
		},
		actions: group => [
			{ key: "n", label: "new group", help: "Create a group.", run: () => edit(undefined) },
			...(group === undefined
				? []
				: [
						{ key: "e", label: "edit", help: "Change the group's description and members.", run: () => edit(group) },
						{
							key: "x",
							label: "delete",
							help: "Delete the group.",
							run: () =>
								app.confirm(`Delete @${group.name}`, "Scopes that still name the group admit nobody through it.", "Delete", async () => {
									await app.request({ op: "group.delete", name: group.name });
									app.store.invalidate("groups|");
									return `@${group.name} is deleted.`;
								}),
						},
					]),
		],
	});
	return { id: "groups", label: "Groups", panes: () => panes, select: id => (items.want = id) };
}

function scopesSection(app: App): Section {
	const changed = (now: ScopeInfo, what: string): string => {
		app.store.invalidate("scopes|");
		// What a search may name changed with it.
		app.store.invalidate("e|");
		return `${now.selector} ${what}.`;
	};
	const set = (scope: ScopeInfo | undefined): void =>
		app.form({
			title: scope === undefined ? "Open or restrict a scope" : `Describe ${scope.selector}`,
			intro: "An open scope can be searched by anyone who names it; a restricted one only by those it admits or who were granted access.",
			fields: [
				...(scope === undefined ? [{ kind: "text" as const, id: "selector", label: "Selector", hint: "<project>/*, <project>/<name> or @<group>. `*` is everyone and always open." }] : []),
				{ kind: "toggle", id: "open", label: "Open", value: scope?.open ?? false },
				{ kind: "text", id: "description", label: "Description", value: scope?.description ?? "", hint: "What belongs in the scope." },
			],
			submit: "Save",
			check: values => (scope === undefined && !RESTRICTABLE.test(values.text("selector")) ? "Write a selector: <project>/*, <project>/<name> or @<group>." : null),
			run: async values => changed(await app.request({ op: "scope.set", selector: scope?.selector ?? values.text("selector"), open: values.on("open"), description: values.text("description") }), "is saved"),
		});
	const { items, panes } = listPanes<ScopeInfo>({
		title: () => "Scopes",
		load: () => app.use("scopes|list", () => app.request({ op: "scope.list" })),
		key: scope => scope.selector,
		row: scope => [
			[seg(scope.selector, st.bold), seg(scope.open ? "  open" : "  restricted", scope.open ? st.good : st.warn), seg(scope.grants.length === 0 ? "" : `  ${count(scope.grants.length, "grant")}`, st.dim)],
			[seg(`  ${scope.description === null ? "(no description)" : oneLine(scope.description)}`, st.dim)],
		],
		empty: "No scope is open or has grants yet. n opens or restricts one.",
		detailTitle: "Scope",
		detail: (doc, scope) => {
			doc.line([seg(scope.selector, st.bold), seg(scope.open ? "  open: anyone who names it may search it" : "  restricted: only those it admits, and those granted access", scope.open ? st.good : st.warn)]);
			if (scope.description !== null) doc.text(scope.description);
			doc.heading(`Granted access (${scope.grants.length})`);
			if (scope.grants.length === 0) doc.note("Nobody beyond those the selector names. g grants a principal access.");
			for (const principal of scope.grants) doc.line([seg("  "), seg(principal.handle, st.who)]);
		},
		actions: scope => [
			{ key: "n", label: "set a scope", help: "Open or restrict a selector that is not listed yet, and describe it.", run: () => set(undefined) },
			...(scope === undefined
				? []
				: [
						{ key: "o", label: scope.open ? "restrict" : "open", help: "Open the scope, or restrict it.", run: () => app.act(app.request({ op: "scope.set", selector: scope.selector, open: !scope.open }).then(now => changed(now, now.open ? "is open" : "is restricted"))) },
						{ key: "e", label: "describe", help: "Change the scope's description (and whether it is open).", run: () => set(scope) },
						{
							key: "a",
							label: "grant",
							help: "Admit a principal to the scope.",
							run: () =>
								app.pick({
									title: `Grant access to ${scope.selector}`,
									multi: false,
									chosen: [],
									source: { options: () => app.principalChoices().filter(choice => !scope.grants.some(principal => principal.id === choice.value)) },
									done: ([principal]) => {
										if (principal !== undefined) app.act(app.request({ op: "scope.grant", selector: scope.selector, principal }).then(now => changed(now, `now admits ${count(now.grants.length, "granted principal")}`)));
									},
								}),
						},
						...(scope.grants.length === 0
							? []
							: [
									{
										key: "v",
										label: "revoke",
										help: "End a principal's grant to the scope.",
										run: () =>
											app.pick({
												title: `Revoke access to ${scope.selector}`,
												multi: false,
												chosen: [],
												source: { options: scope.grants.map(principal => ({ value: principal.id, label: principal.handle })) },
												done: ([principal]) => {
													if (principal !== undefined) app.act(app.request({ op: "scope.revoke", selector: scope.selector, principal }).then(now => changed(now, "lost that grant")));
												},
											}),
									},
								]),
					]),
		],
	});
	return { id: "scopes", label: "Scopes", panes: () => panes, select: id => (items.want = id) };
}

function branchesSection(app: App): Section {
	interface Row {
		project: string;
		branch: BranchInfo;
	}
	const end = (row: Row, merge: boolean): void =>
		app.confirm(
			merge ? `Merge ${row.branch.name}` : `Abandon ${row.branch.name}`,
			merge
				? `The branch ${row.branch.name} of ${row.project} was merged: its ${count(row.branch.entries, "entry", "entries")} become main-line content and lose the mark.`
				: `The branch ${row.branch.name} of ${row.project} was dropped without merging: the ${count(row.branch.entries, "entry", "entries")} whose current revision was written on it are retired. Their history stays.`,
			merge ? "It was merged" : "Abandon it",
			async () => {
				const result = merge ? `${(await app.request({ op: "branch.merge", project: row.project, name: row.branch.name })).entries} entries lost the mark` : `${(await app.request({ op: "branch.abandon", project: row.project, name: row.branch.name })).retired} entries were retired`;
				app.store.invalidate("branches|");
				app.store.invalidate("e|");
				return `${row.branch.name}: ${result}.`;
			},
		);
	const { items, panes } = listPanes<Row>({
		title: () => "Unmerged branches",
		load: () => {
			// Branches are kept per project; the projects are those the directory's agents work in.
			const projects = [...new Set(app.people().flatMap(principal => (principal.project === null || principal.home !== null ? [] : [principal.project])))].sort();
			const lists = projects.map(project => ({ project, list: app.use(`branches|${project}`, () => app.request({ op: "branch.list", project })) }));
			return {
				data: lists.flatMap(({ project, list }) => (list.data ?? []).map(branch => ({ project, branch }))),
				error: lists.find(({ list }) => list.error !== null)?.list.error ?? null,
				loading: lists.some(({ list }) => list.loading && list.data === undefined),
			};
		},
		key: row => `${row.project}:${row.branch.name}`,
		row: row => [
			[seg(row.branch.name, st.bold), seg(`  of ${row.project}`, st.dim)],
			[seg(`  ${count(row.branch.entries, "entry", "entries")} marked · last written ${elapsed(row.branch.last_written)} ago${row.branch.commit === null ? "" : ` · commit ${row.branch.commit.slice(0, 10)}`}`, st.dim)],
		],
		empty: "No project has knowledge marked with an unmerged branch.",
		actions: row =>
			row === undefined
				? []
				: [
						{ key: "m", label: "merged", help: "Say the branch was merged: its content becomes main-line content.", run: () => end(row, true) },
						{ key: "x", label: "abandon", help: "Say the branch was dropped: the entries written on it are retired.", run: () => end(row, false) },
					],
	});
	return { id: "branches", label: "Branches", panes: () => panes, select: id => (items.want = id) };
}

function typesSection(app: App): Section {
	/** The version of each type that is read, when it is not the latest. */
	const shown = new Map<string, number>();
	const step = (type: TypeSummary | undefined, by: number): void => {
		if (type === undefined) return;
		shown.set(type.name, Math.max(1, Math.min(type.version, (shown.get(type.name) ?? type.version) + by)));
	};
	const { items, panes } = listPanes<TypeSummary>({
		title: () => "Types (read only)",
		load: () => app.use("types|list", () => app.request({ op: "type.list" })),
		key: type => type.name,
		row: type => [[seg(type.name, st.bold), seg(`  v${type.version}`, st.dim)], [seg(`  ${oneLine(type.description)}`, st.dim)]],
		empty: "No type is defined yet: `know types define`, or an agent, defines one.",
		detailTitle: "Type",
		detail: (doc, summary) => {
			const version = shown.get(summary.name) ?? summary.version;
			const loaded = app.use(`types|get|${summary.name}|${version}`, () => app.request({ op: "type.get", name: summary.name, version }));
			const type = loaded.data;
			doc.line([seg(summary.name, st.bold), seg(`  version ${version} of ${summary.version}`, st.dim)]);
			if (summary.version > 1) doc.note("[ and ] read the version before and after.");
			if (type === undefined) {
				doc.note(loaded.error ?? "Loading…");
				return;
			}
			doc.text(type.description);
			doc.field("Key", type.key === null ? "none: any number of entries" : `${type.key.join(", ")}: at most one live entry per key`);
			doc.field("Search", type.embed ? "embedded for search by meaning" : "not embedded: not found by meaning");
			doc.field("Announced", type.notify ? "new entries and revisions are pushed to subscribers" : "not pushed");
			doc.field("Defined", when(type.created_at));
			doc.heading(`Reference fields (${type.refs.length})`);
			if (type.refs.length === 0) doc.note("None.");
			for (const ref of type.refs) doc.field(ref.field, `${ref.many ? "several entries" : "one entry"} of ${ref.type === "*" ? "any type" : `type ${ref.type}`}`);
			doc.heading("JSON Schema");
			doc.text(yaml(type.schema));
			doc.blank().note("Types are defined with `know types define` or by an agent, not here.");
		},
		actions: type => {
			// Only where there is a version to step to.
			const version = type === undefined ? 1 : (shown.get(type.name) ?? type.version);
			return [
				...(version > 1 ? [{ key: "[", label: "older version", help: "Read the version before.", run: () => step(type, -1) }] : []),
				...(type !== undefined && version < type.version ? [{ key: "]", label: "newer version", help: "Read the version after.", run: () => step(type, 1) }] : []),
			];
		},
	});
	return { id: "types", label: "Types", panes: () => panes, select: id => (items.want = id) };
}

type MenuRow = Section | { heading: string };

class MenuPane extends Pane {
	override min = 22;
	override grow = 0;
	readonly list = new ListBox<MenuRow>(1, row => ("heading" in row ? `#${row.heading}` : row.id));
	constructor(readonly view: ConfigView) {
		super();
		this.list.heading = row => "heading" in row;
		const rows: MenuRow[] = [];
		let group: string | undefined;
		for (const section of view.sections) {
			if (section.group !== undefined && section.group !== group) rows.push({ heading: section.group });
			group = section.group;
			rows.push(section);
		}
		this.list.set(rows);
	}

	title(): string {
		return "Config";
	}

	get section(): Section | undefined {
		const row = this.list.selected;
		return row === undefined || "heading" in row ? undefined : row;
	}

	#row(row: MenuRow): Line[] {
		if ("heading" in row) return [[seg(row.heading, st.dim)]];
		const waiting = row.waiting?.() ?? 0;
		return [[seg(`${row.group === undefined ? "" : "  "}${row.label}`), seg(waiting > 0 ? `  ●${waiting}` : "", st.warn)]];
	}

	render(c: Canvas, focused: boolean): void {
		this.list.render(c, focused, row => this.#row(row), "");
	}

	/** The sections to choose from, as Tern draws them: choosing one goes into it. */
	native(ctx: Native): Node {
		return ctx.list(this.list, row => this.#row(row), "", () => {
			this.view.focus = 1;
		});
	}

	override key(event: KeyEvent): boolean {
		return this.list.key(event);
	}

	override click(_x: number, y: number): void {
		this.list.click(y);
	}

	override actions(): Action[] {
		return [{ key: "enter", label: "open", help: "Go into the section.", run: () => (this.view.focus = 1) }];
	}
}

export class ConfigView extends View {
	readonly sections: readonly Section[];
	readonly #menu: MenuPane;

	constructor(app: App) {
		super(app);
		// Access requests come first: something may be waiting there.
		this.sections = [
			accessSection(app),
			proposalsSection(app),
			handoffsSection(app),
			groupsSection(app),
			scopesSection(app),
			...identitySections(app),
			...instanceSections(app),
			...settingsSections(app),
			branchesSection(app),
			typesSection(app),
		];
		this.#menu = new MenuPane(this);
	}

	panes(): Pane[] {
		return [this.#menu, ...(this.#menu.section?.panes() ?? [])];
	}

	/** The sections, the chosen one's list and what is read beside it, side by side; narrow, one at a time. */
	native(ctx: Native): Node {
		const section = this.#menu.section;
		const [items] = section?.panes() ?? [];
		return ctx.panes(
			[{ title: "Config", grow: 1, body: this.#menu.native(ctx) }, ...(section !== undefined && items instanceof ItemsPane ? items.parts(ctx, this, 1, section.id) : [])],
			this,
		);
	}

	override go(place: Place): void {
		if (place.view !== "config" || place.section === undefined) return;
		const section = this.sections.find(candidate => candidate.id === place.section);
		if (section === undefined) return;
		this.#menu.list.select(section.id);
		if (place.item !== undefined) section.select(place.item);
		this.focus = 1;
	}

	override status(): Line | null {
		return [seg("knowd's shared settings. The configuration files are `know config`'s; entries and types are recorded with `know put` and `know types define`.", st.dim)];
	}
}
