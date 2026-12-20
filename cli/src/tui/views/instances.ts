/**
 * The Instances sections of Config: the invites this instance hands out, which of its agents
 * other instances may see, and the log of what linked instances asked of it. The instances
 * themselves, and the people on them, are the People page (`people.ts`), which shares the words
 * for a policy and the terms a grant can last.
 */
import type { DiscoveryCard, InviteInfo, PeerInfo, PeerLogEntry, Policy, Principal, RequestInput } from "@know/protocol";
import { count, when } from "../../format.ts";
import { type App, scopeOf, scopeProblem, WAITING_POLL_MS } from "../app.ts";
import { Feed } from "../feed.ts";
import type { Choice, Field, Values } from "../forms.ts";
import { oneLine } from "../term/text.ts";
import { type Action, type DocBuilder, seg, st } from "../ui.ts";
import { listPanes, type Section } from "./section.ts";

/** How a link came about, as the People page reads it out; every way one can, so that none goes unworded. */
export const CAME_ABOUT: Record<NonNullable<PeerInfo["accepted_by"]> | "unknown", string> = {
	person: "a person accepted it",
	person_digits: "a person accepted it, confirmed with digits",
	invite: "it redeemed an invite",
	code: "it redeemed a pairing code",
	auto: "accepted automatically: this instance takes requests without asking (Pairing)",
	auto_accept: "accepted automatically for an agent that takes contact unasked (Discovery)",
	unknown: "not recorded (linked before this was kept)",
};

type PolicyInput = Pick<Extract<RequestInput, { op: "peer.grant" }>, "contact" | "agents" | "read" | "write" | "write_mode" | "tasks" | "claim" | "expires_in" | "expires">;

const GROUP = "Instances";
const LOG_PAGE = 100;
/** How long a grant lasts, as every form that sets one offers it. */
export const LASTS: readonly Choice[] = [
	{ value: "", label: "for good" },
	{ value: "3600", label: "1 hour" },
	{ value: "86400", label: "1 day" },
	{ value: "604800", label: "1 week" },
	{ value: "2592000", label: "30 days" },
];

function durationWords(seconds: number): string {
	if (seconds % 86400 === 0) return count(seconds / 86400, "day");
	if (seconds % 3600 === 0) return count(seconds / 3600, "hour");
	return count(Math.round(seconds / 60), "minute");
}

/** A policy in words, one line per thing it decides. `subject`: who it is about. */
export function policyWords(policy: Policy, subject = "It"): string[] {
	const scopes = (list: "all" | string[], none: string): string => (list === "all" ? "everything" : list.length === 0 ? none : `the scopes ${list.join(", ")}`);
	const agents = policy.agents === "all" ? "every agent" : policy.agents.length === 0 ? "no agent" : policy.agents.map(agent => agent.handle).join(", ");
	return [
		policy.contact ? `${subject} may start conversations unprompted.` : `${subject} may not start conversations unprompted: an attempt becomes a contact request for a person to accept.`,
		`Reaches ${agents}.`,
		`Reads ${scopes(policy.read, "nothing, not even what is public")}.`,
		policy.write !== "all" && policy.write.length === 0 ? "Writes nothing." : `Writes ${scopes(policy.write, "nothing")}, ${policy.write_mode === "direct" ? "applied at once" : "held as proposals for someone to accept"}.`,
		policy.tasks ? "May assign tasks to the agents it reaches." : "May not assign tasks.",
		`Takes open tasks from ${scopes(policy.claim, "nothing")}.`,
		policy.expires === null ? "Does not end." : `Ends ${when(policy.expires)}.`,
	];
}

function scopesText(list: "all" | string[]): string {
	return list === "all" ? "all" : list.join(" ");
}

/** The fields that set a policy: what a grant, or an invite's grant, lets a linked instance do here. */
export function policyFields(app: App, policy: Policy | null): Field[] {
	const agents = policy === null ? [] : policy.agents;
	const scopeHint = "Selectors separated by spaces, `all` for everything, or empty for nothing. Nothing else is readable to such an instance, not even what is public here, unless * is among them.";
	return [
		{ kind: "toggle", id: "contact", label: "Contact", value: policy?.contact ?? false, hint: "May start conversations with the agents it reaches unprompted. Without it an attempt becomes a contact request." },
		{ kind: "choice", id: "reach", label: "Agents", value: agents === "all" ? "all" : agents.length === 0 ? "none" : "chosen", options: [{ value: "none", label: "none" }, { value: "all", label: "all of them" }, { value: "chosen", label: "the ones chosen below" }], hint: "The local principals it may reach: see though hidden, contact, and with Tasks assign to." },
		{ kind: "multi", id: "agents", label: "Which agents", value: agents === "all" ? [] : agents.map(agent => agent.id), options: app.principalChoices().filter(choice => choice.group === "Agents" || choice.group === "People"), when: values => values.text("reach") === "chosen" },
		{ kind: "text", id: "read", label: "Read scopes", value: policy === null ? "" : scopesText(policy.read), hint: `The scopes whose entries it may search and read, follow the links of, upvote and assess. ${scopeHint}` },
		{ kind: "text", id: "write", label: "Write scopes", value: policy === null ? "" : scopesText(policy.write), hint: `The scopes it may record in. Writing includes reading. ${scopeHint}` },
		{ kind: "choice", id: "write_mode", label: "Writes are", value: policy?.write_mode ?? "proposed", options: [{ value: "proposed", label: "held as proposals for someone here to accept" }, { value: "direct", label: "applied at once" }] },
		{ kind: "toggle", id: "tasks", label: "Tasks", value: policy?.tasks ?? false, hint: "May assign tasks to the agents it reaches, which also lets it talk to them about those tasks." },
		{ kind: "text", id: "claim", label: "Claim scopes", value: policy === null ? "" : scopesText(policy.claim), hint: "The scopes whose open tasks its agents may list and take for themselves. Selectors separated by spaces, `all` for everything, or empty for nothing." },
	];
}

export function policyProblem(values: Values): string | null {
	if (values.text("reach") === "chosen" && values.list("agents").length === 0) return "Choose the agents it reaches, or set Agents to none.";
	for (const id of ["read", "write", "claim"]) {
		const text = values.text(id);
		const problem = text === "all" ? null : scopeProblem(text, true);
		if (problem !== null) return problem;
	}
	return null;
}

export function policyFrom(values: Values): PolicyInput {
	const scopes = (text: string): "all" | string[] => (text === "all" ? "all" : scopeOf(text));
	const reach = values.text("reach");
	const lasts = Number(values.text("lasts"));
	return {
		contact: values.on("contact"),
		agents: reach === "all" ? "all" : reach === "chosen" ? values.list("agents") : [],
		read: scopes(values.text("read")),
		write: scopes(values.text("write")),
		write_mode: values.text("write_mode") === "direct" ? "direct" : "proposed",
		tasks: values.on("tasks"),
		claim: scopes(values.text("claim")),
		...(lasts > 0 ? { expires_in: lasts } : {}),
	};
}

function inviteWords(invite: InviteInfo): string[] {
	if (invite.tier === "mine") return ["Whoever opens it becomes an instance trusted with everything, for good."];
	return [
		...(invite.principal === null ? [] : [`Hands over ${invite.principal.handle}: the bearer may contact and reach it, whatever else it says.`]),
		...policyWords(invite).slice(0, 5),
		invite.expires_in === null ? "The grant does not end once the link is used." : `The grant lasts ${durationWords(invite.expires_in)} once the link is used.`,
		invite.per_principal ? "The grant is only for whoever opens it, not for their whole instance." : "The grant is for the whole instance of whoever opens it.",
	];
}

/** This instance as others reach it, which is what its invites and its log are about. */
function aboutInstance(app: App, doc: DocBuilder): void {
	const loaded = app.use("inst|instance", () => app.request({ op: "instance.get" }), WAITING_POLL_MS);
	const info = loaded.data;
	if (info === undefined) {
		doc.note(loaded.error ?? "Loading…");
		return;
	}
	const id = info.id;
	if (id === null) {
		doc.text(info.name ?? "This instance", st.bold);
		doc.text("This instance has no link endpoint yet, so it has no id and cannot be linked with other instances. Everything else in Know works as before.");
		doc.note("To enable it, run `know-link run` on the host and give knowd the secret it creates (KNOW_LINK_SECRET_FILE). The steps are in docs/collaboration.md, under “Running a linked instance”.");
		return;
	}
	doc.line([seg(info.name ?? "This instance", st.bold), seg(info.linked ? "  link endpoint attached" : "  link endpoint detached", info.linked ? st.good : st.warn)]);
	doc.field("Instance id", id);
	doc.field("Dialled at", info.hints.length > 0 ? info.hints.join(", ") : "no direct address reported");
	doc.field("Relays", info.relays.length > 0 ? info.relays.join(", ") : "none reported");
	doc.link("Copy the instance id", () => app.copy(id, "this instance's id"), "copy-id");
	doc.link("The instances it is linked with, what each may do here and the requests that wait are on People", () => app.go({ view: "people" }), "people");
	if (!info.linked) doc.text("The link endpoint is not attached. Nothing reaches or leaves this instance until it is back (`know-link status` on the host says why). Everything below can still be set up in the meantime.", st.warn);
}

function invitesSection(app: App): Section {
	const create = (): void =>
		app.form({
			title: "New invite",
			intro: "An invite is a link that links whoever opens it with this instance at once. The link is shown once: the token in it is stored nowhere else.",
			fields: [
				{ kind: "choice", id: "tier", label: "For", options: [{ value: "peer", label: "a colleague: carries the grant set below" }, { value: "mine", label: "one of my own instances: trusted with everything, for good" }] },
				{ kind: "pick", id: "principal", label: "Hands over", options: [{ value: "", label: "(no agent in particular)" }, ...app.principalChoices("agents").filter(choice => choice.group === "Agents")], when: values => values.text("tier") === "peer", hint: "Optional: the link then names this agent, and the grant lets the bearer contact and reach it." },
				...policyFields(app, null).map((field): Field => ({ ...field, when: values => values.text("tier") === "peer" && (field.when?.(values) ?? true) })),
				{ kind: "choice", id: "lasts", label: "Grant lasts", options: LASTS, when: values => values.text("tier") === "peer", hint: "Counted from when the link is used." },
				{ kind: "toggle", id: "per_principal", label: "Only the opener", when: values => values.text("tier") === "peer", hint: "The grant is for the remote principal that opens the link, not for its whole instance." },
				{ kind: "text", id: "uses", label: "Uses", value: "1", when: values => values.text("tier") === "peer", hint: "How many times the link can be used, 1 to 1000." },
				{ kind: "choice", id: "valid", label: "Link is valid", value: "86400", options: [{ value: "3600", label: "1 hour" }, { value: "86400", label: "1 day" }, { value: "604800", label: "1 week" }, { value: "2592000", label: "30 days" }, { value: "", label: "until revoked" }] },
				{ kind: "toggle", id: "short", label: "A pairing code too", hint: "Besides the link, eight characters (ABCD-EFGH) to read out, good for ten minutes at most. The other side enters it with this instance's id (Connect, by a pairing code)." },
				{ kind: "text", id: "note", label: "Note", hint: "What it is for; shown in the list of invites." },
			],
			submit: "Create the invite",
			check: values => {
				if (values.text("tier") === "mine") return null;
				const uses = Number(values.text("uses"));
				return Number.isInteger(uses) && uses >= 1 && uses <= 1000 ? policyProblem(values) : "Uses is a whole number from 1 to 1000.";
			},
			run: async values => {
				const mine = values.text("tier") === "mine";
				const valid = Number(values.text("valid"));
				const principal = values.text("principal");
				const note = values.text("note");
				const made = await app.request({
					op: "invite.create",
					short: values.on("short"),
					tier: mine ? "mine" : "peer",
					valid_for: valid > 0 ? valid : null,
					...(note === "" ? {} : { note }),
					...(mine ? {} : { ...policyFrom(values), per_principal: values.on("per_principal"), uses: Number(values.text("uses")), ...(principal === "" ? {} : { principal }) }),
				});
				app.store.invalidate("inst|");
				app.read("The invite: shown this once", doc => {
					doc.text("Hand it to whoever is to open it (Connect, on their instance). It cannot be shown again.");
					doc.blank().text(made.url, st.bold);
					doc.blank().link("Copy the link to the clipboard", () => app.copy(made.url, "the invite link"), "copy");
					const code = made.invite.code;
					if (code !== null) {
						doc.blank().field("Pairing code", code, st.bold);
						doc.field("Good until", made.invite.code_until === null ? "it is used" : when(made.invite.code_until));
						doc.field("With this instance's id", app.use("inst|instance", () => app.request({ op: "instance.get" })).data?.id ?? "(not known yet)", st.dim);
						// The same code as one link: nothing to read out, and it runs out with the code.
						if (made.code_url !== undefined) {
							doc.blank().text(made.code_url, st.bold);
							doc.link("Copy the link that carries the code", () => app.copy(made.code_url ?? "", "the link with the pairing code"), "copy-code");
							doc.text("An instance older than this one reads that link as a plain address and asks to be linked without an invite.", st.dim);
						}
					}
					doc.blank();
					for (const line of inviteWords(made.invite)) doc.text(line, st.dim);
				});
				return undefined;
			},
		});
	const { items, panes } = listPanes<InviteInfo>({
		title: () => "Invites",
		about: doc => aboutInstance(app, doc),
		load: () => app.use("inst|invites", () => app.request({ op: "invite.list" }), WAITING_POLL_MS),
		key: invite => invite.id,
		row: invite => [
			[seg(invite.tier === "mine" ? "For one of my own instances" : `For a colleague${invite.principal === null ? "" : `: hands over ${invite.principal.handle}`}`, st.bold), seg(invite.usable ? "  usable" : invite.revoked_at !== null ? "  revoked" : "  used up or expired", invite.usable ? st.good : st.dim)],
			[seg(`  used ${invite.used} of ${invite.uses} · ${invite.valid_until === null ? "valid until revoked" : `valid until ${when(invite.valid_until)}`}${invite.note === null ? "" : ` · ${oneLine(invite.note)}`}`, st.dim)],
		],
		empty: "No invite yet. n creates a link that links whoever opens it with this instance.",
		detailTitle: "Invite",
		detail: (doc, invite) => {
			doc.text(invite.tier === "mine" ? "For one of my own instances" : "For a colleague", st.bold);
			if (invite.note !== null) doc.text(invite.note);
			doc.heading("What it gives");
			for (const line of inviteWords(invite)) doc.text(line, st.plain, 2);
			doc.heading("The link");
			doc.field("Used", `${invite.used} of ${invite.uses}`);
			doc.field("Valid", invite.valid_until === null ? "until revoked" : `until ${when(invite.valid_until)}`);
			doc.field("Created", `by ${invite.created_by.handle}, ${when(invite.created_at)}`);
			if (invite.revoked_at !== null) doc.field("Revoked", when(invite.revoked_at));
			doc.blank().note("The link itself was shown once, when the invite was created. Revoking stops a usable one being used; grants it already started stay.");
		},
		actions: invite => [
			{ key: "n", label: "new invite", help: "Create an invite: for one of your own instances, or for a colleague with a grant you set.", run: create },
			...(invite?.usable === true
				? [
						{
							key: "v",
							label: "revoke",
							help: "Stop the invite being used. Grants it already started stay.",
							run: () =>
								app.confirm("Revoke the invite", "The link stops working. Grants it already started stay; revoke those under Linked.", "Revoke", async () => {
									await app.request({ op: "invite.revoke", id: invite.id });
									app.store.invalidate("inst|");
									return "The invite is revoked.";
								}),
						},
					]
				: []),
		],
	});
	return { id: "invites", label: "Invites", group: GROUP, panes: () => panes, select: id => (items.want = id) };
}

type DiscoveryRow = { everyone: boolean } | DiscoveryCard;

function discoverySection(app: App): Section {
	const set = (principal: Principal | null, listed: boolean | null, description?: string): void =>
		app.act(
			app.request({ op: "discovery.set", listed, ...(principal === null ? {} : { principal: principal.id }), ...(description === undefined ? {} : { description }) }).then(() => {
				app.store.invalidate("inst|discovery");
				return principal === null ? `Agents without a setting of their own are now ${listed === true ? "listed" : "hidden"}.` : `${principal.handle} is now ${listed === null ? "as the default says" : listed ? "listed" : "hidden"}.`;
			}),
		);
	const address = (principal: Principal | null): void =>
		app.act(
			app.request({ op: "peer.url", ...(principal === null ? {} : { principal: principal.id }) }).then(({ url }) => {
				app.copy(url, principal === null ? "this instance's address" : `the address of ${principal.handle}`);
				return undefined;
			}),
		);
	const load = () => app.use("inst|discovery", () => app.request({ op: "discovery.list" }), WAITING_POLL_MS);
	const { items, panes } = listPanes<DiscoveryRow>({
		title: () => "Discoverable agents",
		load: () => {
			const loaded = load();
			return { data: loaded.data === undefined ? undefined : [{ everyone: loaded.data.listed_default }, ...loaded.data.cards], error: loaded.error, loading: loaded.loading };
		},
		key: row => ("everyone" in row ? "#default" : row.principal.id),
		header: () => [[seg("Whether linked instances see an agent's card and can ask to contact it.", st.dim)], [seg("Being listed grants nothing, and neither does an address.", st.dim)]],
		row: row => {
			if ("everyone" in row) return [[seg("Default for all agents", st.bold), seg(row.everyone ? "  listed" : "  hidden", row.everyone ? st.good : st.dim)], [seg("  applies to every agent without a setting of its own", st.dim)]];
			const standard = load().data?.listed_default ?? false;
			const listed = row.listed ?? standard;
			return [
				[seg(row.principal.handle, st.who | st.bold), seg(listed ? "  listed" : "  hidden", listed ? st.good : st.dim), seg(row.listed === null ? " (the default)" : " (its own setting)", st.dim), seg(row.auto_accept ? "  takes contact unasked" : "", st.warn)],
				[seg(`  ${row.description === null ? "no description on its card" : oneLine(row.description)}`, st.dim)],
			];
		},
		empty: "Nothing to list yet.",
		actions: row => {
			const instance: Action = { key: "Y", label: "instance address", help: "Copy this instance's know:// address. An address grants nothing: whoever uses it asks.", quiet: true, run: () => address(null) };
			if (row === undefined) return [instance];
			if ("everyone" in row) return [{ key: "t", label: row.everyone ? "hide by default" : "list by default", help: "Change the default for agents without a setting of their own.", run: () => set(null, !row.everyone) }, instance];
			return [
				{
					key: "A",
					label: row.auto_accept ? "ask me again" : "take contact unasked",
					help: "Whether a request to contact this agent is accepted without a person being asked. A risk, and off unless turned on.",
					run: () => {
						const save = async (): Promise<string> => {
							await app.request({ op: "discovery.set", principal: row.principal.id, listed: row.listed, auto_accept: !row.auto_accept });
							app.store.invalidate("inst|discovery");
							return row.auto_accept ? `Contact with ${row.principal.handle} waits for you again.` : `${row.principal.handle} takes contact without being asked.`;
						};
						if (row.auto_accept) app.act(save());
						else app.confirm(`Let ${row.principal.handle} be contacted unasked`, "Any linked instance that may reach it opens a conversation with it without you deciding. This is the same risk as accepting pairings automatically, for one agent.", "Turn it on", save);
					},
				},
				{ key: "t", label: "listed / hidden / default", help: "Cycle the agent's own setting: listed, hidden, or as the default says.", run: () => set(row.principal, row.listed === null ? true : row.listed ? false : null) },
				{
					key: "e",
					label: "describe",
					help: "Change the description on the agent's card.",
					run: () =>
						app.form({
							title: `Describe ${row.principal.handle}`,
							intro: "What linked instances read on its card.",
							fields: [{ kind: "area", id: "description", label: "Description", value: row.description ?? "" }],
							submit: "Save",
							check: values => (values.text("description").length > 500 ? "At most 500 characters." : null),
							run: async values => {
								await app.request({ op: "discovery.set", principal: row.principal.id, listed: row.listed, description: values.text("description") });
								app.store.invalidate("inst|discovery");
								return "The card is saved.";
							},
						}),
				},
				{ key: "y", label: "copy address", help: "Copy the agent's know:// address. An address grants nothing.", run: () => address(row.principal) },
				instance,
			];
		},
	});
	return { id: "discovery", label: "Discoverable", group: GROUP, panes: () => panes, select: id => (items.want = id) };
}

function logSection(app: App): Section {
	let peer: string | null = null;
	let asked = 0;
	const make = (): Feed<PeerLogEntry> =>
		new Feed<PeerLogEntry>({
			page: LOG_PAGE,
			key: entry => String(entry.seq),
			order: (a, b) => b.seq - a.seq,
			oldestFirst: false,
			fetch: before => app.request({ op: "peer.log", limit: LOG_PAGE, ...(peer === null ? {} : { peer }), ...(before === null ? {} : { before: before.seq }) }),
			changed: () => app.redraw(),
		});
	let feed = make();
	const { items, panes } = listPanes<PeerLogEntry>({
		title: () => `Request log${peer === null ? "" : `: ${app.peerName(peer)}`}`,
		about: doc => aboutInstance(app, doc),
		retry: () => feed.refresh(),
		load: () => {
			// Nothing of it is pushed, so the latest page is asked for again while the log is on screen.
			if (!feed.loading && Date.now() - asked > WAITING_POLL_MS) {
				asked = Date.now();
				feed.refresh();
			}
			return { data: feed.loaded ? feed.items : undefined, error: feed.error, loading: feed.loading };
		},
		key: entry => String(entry.seq),
		header: () => [[seg("Everything linked instances asked of this one, newest first.", st.dim)]],
		row: entry => [
			[seg(`${when(entry.at)}  `, st.dim), seg(entry.principal?.handle ?? entry.peer_name ?? entry.peer.slice(0, 10), st.who), seg(`  ${entry.op}`, st.bold), seg(entry.allowed ? "  allowed" : "  refused", entry.allowed ? st.good : st.bad)],
			[seg(`  ${[entry.detail, entry.allowed ? (entry.grant === null ? "as one of your own instances, or without needing a grant" : "under a grant") : entry.reason].filter(part => part !== null).join(" · ")}`, st.dim)],
		],
		empty: "No linked instance has asked anything of this one yet.",
		actions: () => [
			{
				key: "p",
				label: "one instance",
				help: "Show what one linked instance asked, or all of them.",
				run: () =>
					app.pick({
						title: "Show the requests of",
						multi: false,
						chosen: [peer ?? ""],
						source: { options: [{ value: "", label: "every linked instance" }, ...app.peers().map(one => ({ value: one.id, label: one.name }))] },
						done: ([id]) => {
							peer = id === undefined || id === "" ? null : id;
							feed = make();
							asked = 0;
						},
					}),
			},
			{ key: "o", label: "older", help: "Load the page of the log before the oldest shown.", run: () => feed.older() },
		],
	});
	return { id: "log", label: "Request log", group: GROUP, panes: () => panes, select: id => (items.want = id) };
}

/** The sections of the Instances group, in the order they are listed. */
export function instanceSections(app: App): Section[] {
	return [invitesSection(app), discoverySection(app), logSection(app)];
}
