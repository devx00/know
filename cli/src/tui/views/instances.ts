/**
 * The Instances sections of Config: linking this instance with others, and what each may do here.
 * The messaging plan's discovery methods, pairing requests and blocks belong here as further
 * sections of the same group.
 */
import type { ContactRequest, DiscoveryCard, Grant, Granted, InviteInfo, PeerInfo, PeerLogEntry, Policy, Principal, RequestInput } from "@know/protocol";
import { count, elapsed, when } from "../../format.ts";
import { type App, docFor, scopeOf, scopeProblem, WAITING_POLL_MS } from "../app.ts";
import { Feed } from "../feed.ts";
import type { Choice, Field, Values } from "../forms.ts";
import type { Line } from "../term/text.ts";
import { oneLine } from "../term/text.ts";
import { type Action, type DocBuilder, seg, st } from "../ui.ts";
import { listPanes, type Section } from "./section.ts";

/** How a link came about, as the peer pane shows it. */
const CAME_ABOUT: Record<string, string> = {
	person: "a person accepted it",
	invite: "it redeemed an invite",
	code: "it redeemed a pairing code",
	auto: "accepted automatically: this instance takes requests without asking (Pairing)",
	auto_accept: "accepted automatically for an agent that takes contact unasked (Discovery)",
	unknown: "not recorded (linked before this was kept)",
};

type PolicyInput = Pick<Extract<RequestInput, { op: "peer.grant" }>, "contact" | "agents" | "read" | "write" | "write_mode" | "tasks" | "expires_in" | "expires">;

const GROUP = "Instances";
const LOG_PAGE = 100;
const LASTS: readonly Choice[] = [
	{ value: "", label: "for good" },
	{ value: "3600", label: "1 hour" },
	{ value: "86400", label: "1 day" },
	{ value: "604800", label: "1 week" },
	{ value: "2592000", label: "30 days" },
];
const SLUG = /^[a-z0-9][a-z0-9._-]{0,62}$/;

function durationWords(seconds: number): string {
	if (seconds % 86400 === 0) return count(seconds / 86400, "day");
	if (seconds % 3600 === 0) return count(seconds / 3600, "hour");
	return count(Math.round(seconds / 60), "minute");
}

/** A policy in words, one line per thing it decides. `subject`: who it is about. */
function policyWords(policy: Policy, subject = "It"): string[] {
	const scopes = (list: "all" | string[], none: string): string => (list === "all" ? "everything" : list.length === 0 ? none : `the scopes ${list.join(", ")}`);
	const agents = policy.agents === "all" ? "every agent" : policy.agents.length === 0 ? "no agent" : policy.agents.map(agent => agent.handle).join(", ");
	return [
		policy.contact ? `${subject} may start conversations unprompted.` : `${subject} may not start conversations unprompted: an attempt becomes a contact request for a person to accept.`,
		`Reaches ${agents}.`,
		`Reads ${scopes(policy.read, "nothing, not even what is public")}.`,
		policy.write !== "all" && policy.write.length === 0 ? "Writes nothing." : `Writes ${scopes(policy.write, "nothing")}, ${policy.write_mode === "direct" ? "applied at once" : "held as proposals for someone to accept"}.`,
		policy.tasks ? "May assign tasks to the agents it reaches." : "May not assign tasks.",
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
	];
}

export function policyProblem(values: Values): string | null {
	if (values.text("reach") === "chosen" && values.list("agents").length === 0) return "Choose the agents it reaches, or set Agents to none.";
	for (const id of ["read", "write"]) {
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
		...(lasts > 0 ? { expires_in: lasts } : {}),
	};
}

export function pendingContacts(app: App): number {
	return app.use("inst|contacts|pending", () => app.request({ op: "contact.list", status: "pending" }), WAITING_POLL_MS).data?.length ?? 0;
}

type LinkedRow = { heading: string } | { contact: ContactRequest } | { peer: PeerInfo };

function linkedSection(app: App): Section {
	/** The instances asked what this one may do there, and for their agents: both are asked only when the person says so. */
	const askedGranted = new Set<string>();
	const askedAgents = new Set<string>();
	const changed = (said: string, handles = false): string => {
		// A peer that was linked or renamed changes handles everywhere they are shown.
		app.store.invalidate(handles ? "" : "inst|");
		return said;
	};

	const connect = (): void =>
		app.form({
			title: "Connect to an instance",
			intro: "A know:// address or invite link you were given, or a pairing code read out to you with the instance it is for. An invite or a code links the instances at once; an address asks, and that instance's owner decides.",
			fields: [
				{ kind: "choice", id: "by", label: "By", options: [{ value: "url", label: "an address or invite link" }, { value: "code", label: "a pairing code (ABCD-EFGH)" }] },
				{ kind: "text", id: "url", label: "Address", placeholder: "know://…", when: values => values.text("by") === "url" },
				{ kind: "text", id: "code", label: "Code", placeholder: "ABCD-EFGH", when: values => values.text("by") === "code" },
				{ kind: "text", id: "instance", label: "Instance id", when: values => values.text("by") === "code", hint: "The id of the instance the code is for; a found instance's card has it." },
				{ kind: "text", id: "hints", label: "Where to dial it", when: values => values.text("by") === "code", hint: "Optional, separated by spaces: host:port, as the other side reports it." },
				{ kind: "choice", id: "tier", label: "It is", options: [{ value: "peer", label: "someone else's instance: it gets only what it is granted" }, { value: "mine", label: "one of my own: trusted with everything, for good" }] },
				{ kind: "text", id: "note", label: "Note", hint: "Shown to the other instance's owner with the request, when there is no invite or code." },
			],
			submit: "Connect",
			check: values =>
				values.text("by") === "code"
					? values.text("code").length < 8
						? "Write the pairing code, as ABCD-EFGH."
						: values.text("instance").length !== 64
							? "The instance id is 64 hex characters; a code names no instance by itself."
							: null
					: values.text("url").length < 8
						? "Paste the know:// address or invite link."
						: null,
			run: async values => {
				const note = values.text("note");
				const byCode = values.text("by") === "code";
				const hints = values.text("hints").split(/[\s,]+/).filter(part => part !== "");
				const linked = await app.request({
					op: "peer.connect",
					...(byCode ? { code: values.text("code"), instance: values.text("instance"), ...(hints.length > 0 ? { hints } : {}) } : { url: values.text("url") }),
					tier: values.text("tier") === "mine" ? "mine" : "peer",
					...(note === "" ? {} : { note }),
				});
				const wants = linked.confirm ? " It wants a confirmation code: ask its owner for the digits, then enter them here with K on its card." : "";
				return changed(linked.accepted ? `Linked with ${linked.peer.name}.${wants}` : `${linked.peer.name} recorded the request; its owner has yet to accept it.${wants}`, true);
			},
		});

	const grantForm = (peer: PeerInfo, old: Grant | null): void => {
		// Not linked yet: the grant is recorded now and is in force the moment the instance is accepted.
		const ahead = peer.status !== "accepted";
		app.form({
			title: old === null ? `Add a grant for ${peer.name}` : `Change a grant of ${peer.name}`,
			intro: `What ${peer.name} may do here. One grant has to cover all of a request: grants do not add up within one.${old === null ? "" : " The new grant is set before the old one is revoked."}${ahead ? ` ${peer.name} is not linked yet, so this allows nothing until it is accepted, and all of it the moment it is.` : ""}`,
			fields: [
				{
					kind: "pick",
					id: "principal",
					label: "For",
					value: old?.principal?.id ?? "",
					options: [{ value: "", label: `the whole instance ${peer.name}` }, ...app.people().filter(principal => principal.home === peer.id).map(principal => ({ value: principal.id, label: principal.handle, hint: "only this principal of it" }))],
				},
				...policyFields(app, old),
				{ kind: "choice", id: "lasts", label: "Lasts", options: LASTS, hint: "From now. It can be revoked at any time." },
			],
			submit: ahead ? "Grant on those terms" : old === null ? "Grant" : "Replace the grant",
			check: policyProblem,
			run: async values => {
				const principal = values.text("principal");
				await app.request({ op: "peer.grant", peer: peer.id, when_accepted: ahead, ...(principal === "" ? {} : { principal }), ...policyFrom(values) });
				if (old !== null) await app.request({ op: "peer.revoke", grant: old.id });
				const said = old === null ? `${peer.name} has a new grant.` : `The grant of ${peer.name} is replaced.`;
				return changed(ahead ? `${said} It is in force the moment ${peer.name} is accepted.` : said);
			},
		});
	};

	/** A grant for an instance that is not linked yet is asked about first: nothing else says what it means. */
	const grantAsked = (peer: PeerInfo, old: Grant | null): void => {
		if (peer.status === "accepted") {
			grantForm(peer, old);
			return;
		}
		const why =
			peer.status === "pending"
				? "it asked to be linked and nobody here has answered yet"
				: "its owner has not answered this instance's request to be linked yet";
		app.confirm(
			`${peer.name} is not linked yet`,
			`${peer.name}: ${why}. A grant recorded now is in force the moment that instance is accepted, with nobody asked again. Accepting it first is the plain way round.`,
			"Set up the grant",
			async () => {
				grantForm(peer, old);
				return undefined;
			},
		);
	};

	/** Lets the person say which of a peer's live grants is meant, when there are several. */
	const chooseGrant = (peer: PeerInfo, title: string, then: (grant: Grant) => void): void => {
		const live = peer.grants.filter(grant => grant.live);
		const only = live[0];
		if (only === undefined) app.say(`${peer.name} has no live grant. g adds one.`);
		else if (live.length === 1) then(only);
		else {
			app.pick({
				title,
				multi: false,
				chosen: [],
				source: { options: live.map(grant => ({ value: grant.id, label: `${grant.principal === null ? "whole instance" : grant.principal.handle}: ${policyWords(grant).slice(1, 4).join(" ")}` })) },
				done: ([id]) => {
					const grant = live.find(candidate => candidate.id === id);
					if (grant !== undefined) then(grant);
				},
			});
		}
	};

	const answer = (request: ContactRequest, accept: boolean): void => {
		const who = request.from?.handle ?? request.peer.name;
		if (!accept) {
			app.act(app.request({ op: "contact.resolve", id: request.id, accept: false }).then(() => changed(`${who} was declined.`)));
			return;
		}
		const digits = request.confirmation;
		app.form({
			title: `Accept ${who}`,
			intro: `Accepting accepts ${request.peer.name} as a linked instance if it was not one${request.from === null || request.to === null ? "" : `, and grants ${request.from.handle} contact with ${request.to.handle}`}.${digits === null ? "" : request.confirmed ? " The digits you gave them have arrived, so the link takes effect at once." : ` It takes effect once they have entered the digits you give them: ${digits}.`}`,
			fields: [{ kind: "choice", id: "lasts", label: "For", options: LASTS, hint: "How long the contact is granted." }],
			submit: "Accept",
			run: async values => {
				const lasts = Number(values.text("lasts"));
				await app.request({ op: "contact.resolve", id: request.id, accept: true, ...(lasts > 0 ? { expires_in: lasts } : {}) });
				return changed(digits === null || request.confirmed ? `${who} was accepted.` : `${who} was accepted, and waits for the digits you give them: ${digits}.`, true);
			},
		});
	};

	const grantedWords = (doc: DocBuilder, granted: Granted | null): void => {
		if (granted === null) {
			doc.note("It grants this instance nothing.");
			return;
		}
		if (granted.tier === "mine") doc.text("It holds this instance as one of its owner's own: everything, for good.", st.good);
		else for (const line of policyWords(granted, "You")) doc.text(line, st.plain, 2);
	};

	const { items, panes } = listPanes<LinkedRow>({
		title: () => "Linked instances",
		heading: row => "heading" in row,
		load: () => {
			const peers = app.use("inst|peers", () => app.request({ op: "peer.list" }), WAITING_POLL_MS);
			const contacts = app.use("inst|contacts|pending", () => app.request({ op: "contact.list", status: "pending" }), WAITING_POLL_MS);
			const rows: LinkedRow[] = [];
			if ((contacts.data?.length ?? 0) > 0) rows.push({ heading: "Waiting for your answer" }, ...(contacts.data ?? []).map(contact => ({ contact })));
			if ((peers.data?.length ?? 0) > 0) rows.push({ heading: "Linked instances" }, ...(peers.data ?? []).map(peer => ({ peer })));
			return { data: peers.data === undefined ? undefined : rows, error: peers.error ?? contacts.error, loading: peers.loading };
		},
		key: row => ("heading" in row ? `#${row.heading}` : "contact" in row ? `c:${row.contact.id}` : `p:${row.peer.id}`),
		header: width => {
			const info = app.use("inst|instance", () => app.request({ op: "instance.get" }), WAITING_POLL_MS).data;
			return docFor(width, doc => {
				if (info === undefined) return;
				if (info.id === null) {
					doc.text("This instance has no link endpoint yet, so it has no id and cannot be linked with other instances. To enable it, run `know-link run` on the host and give knowd the secret it creates (KNOW_LINK_SECRET_FILE): docs/collaboration.md, “Running a linked instance”.", st.warn);
					return;
				}
				doc.line([seg(info.name ?? "This instance", st.bold), seg(info.linked ? "  link endpoint attached" : "  link endpoint detached", info.linked ? st.good : st.warn)]);
				doc.line([seg(`id ${info.id}`, st.dim)]);
				doc.line([seg(`${info.hints.length > 0 ? `dialled at ${info.hints.join(", ")}` : "no direct address"} · ${info.relays.length > 0 ? `relays ${info.relays.join(", ")}` : "no relay"}`, st.dim)]);
				if (!info.linked) doc.text("Nothing reaches or leaves this instance until the link endpoint is back (`know-link status` on the host says why).", st.warn);
				doc.blank();
			}).map(row => row.line);
		},
		row: (row): Line[] => {
			if ("heading" in row) return [[seg(row.heading, st.accent | st.bold)], ""];
			if ("contact" in row) {
				const { contact } = row;
				const waiting = contact.confirmation === null ? "" : contact.confirmed ? " · they entered your digits" : contact.status === "accepted" ? " · accepted, waiting for your digits" : ` · give them ${contact.confirmation}`;
				return [
					[seg(contact.from?.handle ?? contact.peer.name, st.who | st.bold), seg(contact.to === null ? " asks to be linked" : ` asks to contact ${contact.to.handle}`)],
					[seg(`  ${elapsed(contact.created_at)} ago${contact.note === null ? "" : ` · ${oneLine(contact.note)}`}${waiting}${contact.wrong_tries > 0 ? ` · ${count(contact.wrong_tries, "wrong try", "wrong tries")}` : ""}`, st.warn)],
				];
			}
			const { peer } = row;
			const link =
				peer.status !== "accepted"
					? peer.status === "pending"
						? "asked to be linked"
						: peer.wants_code
							? "asked; it wants your digits (K)"
							: peer.code_closed
								? "asked; it closed that request"
								: "asked, awaiting its owner"
					: peer.connected === true
						? "connected"
						: peer.connected === false
							? "not connected"
							: "linked";
			return [
				[seg(peer.name, st.bold), seg(`  ${peer.tier === "mine" ? "yours" : "a peer"}`, st.dim), seg(`  ${link}`, peer.connected === true ? st.good : st.warn)],
				[seg(`  ${peer.last_seen === null ? "never heard from" : `heard from ${elapsed(peer.last_seen)} ago`}${peer.undelivered > 0 ? ` · ${count(peer.undelivered, "message")} waiting to be delivered` : ""}`, st.dim)],
			];
		},
		empty: "No instance is linked. c connects to one from a know:// address or invite link; the Invites section makes links to hand out.",
		detailTitle: "Instance",
		detail: (doc, row) => {
			if ("heading" in row) return;
			if ("contact" in row) {
				const { contact } = row;
				doc.text(`${contact.from?.handle ?? contact.peer.name} ${contact.to === null ? "asks to be linked with this instance" : `asks to contact ${contact.to.handle}`}`, st.bold);
				doc.field("Instance", `${contact.peer.name} (${contact.peer.status === "accepted" ? "linked" : "not linked yet"})`);
				if (contact.note !== null) doc.field("Note", contact.note);
				doc.field("Asked", when(contact.created_at));
				if (contact.confirmation !== null) {
					doc.blank();
					doc.field("Digits to give", contact.confirmation, st.warn);
					doc.text("Give these to the person asking, by some other channel, only if you want them linked. They are never sent to their instance; they enter them there, and the link takes effect once you have accepted and they have entered them, in either order.", st.dim, 2);
					doc.field("Entered", contact.confirmed ? "yes: the right digits arrived" : "not yet");
					if (contact.status === "accepted" && !contact.confirmed) doc.field("State", "accepted, and waiting for them to enter the digits", st.warn);
					if (contact.status === "pending" && contact.confirmed) doc.field("State", "confirmed, and waiting for you: accepting links at once", st.good);
					if (contact.wrong_tries > 0) doc.field("Wrong tries", `${contact.wrong_tries} of 5; at five the request is declined and they have to ask again`, st.bad);
				}
				doc.blank().note(contact.confirmation === null ? "a accepts, optionally for a limited time; d declines. Being discoverable granted it nothing: this is the decision." : "a accepts, optionally for a limited time; d declines. Accepting asks for no digits: give yours to the person asking, and they enter them there.");
				return;
			}
			const { peer } = row;
			doc.line([seg(peer.name, st.bold), seg(`  ${peer.tier === "mine" ? "one of your own instances" : "a peer"}`, st.dim)]);
			doc.field("Calls itself", `${peer.given_name}${peer.given_name === peer.name ? "" : " — the name here is this instance's own and does not change because it renamed itself"}`);
			doc.field("Id", peer.id, st.dim);
			// A peer that no longer fits comes first: nothing passes between the two until one side is updated.
			if (peer.outdated !== null) {
				doc.field(
					"Out of date",
					`it speaks version ${peer.outdated.their_protocol} of the instance protocol and answers ${peer.outdated.their_min} and up; this instance speaks ${peer.outdated.our_protocol} and answers ${peer.outdated.our_min} and up. Requests between the two are refused until Know on ${peer.outdated.side === "them" ? peer.name : "this instance"} is updated; the link and its grants stand.`,
					st.bad,
				);
			} else if (peer.missing.length > 0) {
				doc.field("Older build", `it does not do ${peer.missing.join(", ")}${peer.speaks === null ? ", and reports nothing of what it can do" : ""}`, st.dim);
			}
			if (peer.status === "accepted") doc.field("How it came about", CAME_ABOUT[peer.accepted_by ?? "unknown"] ?? CAME_ABOUT.unknown ?? "", peer.accepted_by === "auto" || peer.accepted_by === "auto_accept" ? st.warn : st.plain);
			doc.field("Link", `${peer.status}${peer.accepted_at === null ? "" : ` since ${when(peer.accepted_at)}`} · ${peer.connected === true ? "connected now" : peer.connected === false ? "not connected now" : "connection not known"}`);
			if (peer.code_closed) {
				doc.field(
					"Digits",
					`${peer.name} asked for digits and closed the request: too many wrong ones were entered, or it holds it no longer. Nothing there waits for a code — connect to it again (c) for a new request, and its owner gives you new digits.`,
					st.bad,
				);
			}
			doc.field("Heard from", peer.last_seen === null ? "never" : `${when(peer.last_seen)} (${elapsed(peer.last_seen)} ago)`);
			if (peer.undelivered > 0) doc.field("Waiting", `${count(peer.undelivered, "message")} of this instance still to be delivered to it`, st.warn);
			doc.heading("What it may do here");
			const live = peer.grants.filter(grant => grant.live);
			if (peer.tier === "mine") doc.note("One of your own instances needs no grant: it may do everything, for good.");
			else if (live.length === 0) doc.note("Nothing: it has no live grant. g adds one.");
			for (const grant of live) {
				doc.line([seg(grant.principal === null ? "For the whole instance" : `For ${grant.principal.handle} only`, st.bold), seg(`  set by ${grant.created_by.handle}${grant.invite === null ? "" : ", from an invite"}`, st.dim)]);
				for (const line of policyWords(grant)) doc.text(line, st.plain, 2);
			}
			const ended = peer.grants.length - live.length;
			if (ended > 0) doc.note(`${count(ended, "ended grant")} not shown.`);
			doc.heading("What this instance may do there");
			if (!askedGranted.has(peer.id)) doc.link("Ask it now (w)", () => askedGranted.add(peer.id), "granted");
			else {
				const granted = app.use(`inst|granted|${peer.id}`, () => app.request({ op: "peer.granted", peer: peer.id }));
				if (granted.data === undefined) doc.note(granted.error ?? "Asking…");
				else grantedWords(doc, granted.data);
			}
			doc.heading("Its agents");
			if (!askedAgents.has(peer.id)) doc.link("Ask it now (A)", () => askedAgents.add(peer.id), "agents");
			else {
				const cards = app.use(`inst|dir|${peer.id}`, () => app.request({ op: "peer.directory", peer: peer.id }));
				if (cards.data === undefined) doc.note(cards.error ?? "Asking…");
				else if (cards.data.length === 0) doc.note("It lists none, and its grants let you reach none.");
				for (const card of cards.data ?? []) {
					doc.link(
						[seg(card.handle, st.who | st.link), seg(`  ${card.reachable ? "reachable" : "listed only: messaging it becomes a contact request"}${card.online ? ` · ${card.status ?? "online"}` : ""}`, st.dim), seg(card.description === null ? "" : `  ${oneLine(card.description)}`)],
						() =>
							app.act(
								app.request({ op: "channel.direct", with: [card.id] }).then(channel => {
									app.store.invalidate("ch|");
									app.go({ view: "channels", channel: channel.name });
									return undefined;
								}),
							),
						`card:${card.id}`,
					);
				}
				if ((cards.data?.length ?? 0) > 0) doc.note("Enter on an agent messages it.");
			}
		},
		actions: row => {
			const always: Action[] = [{ key: "c", label: "connect", help: "Connect to an instance from a know:// address or invite link.", run: connect }];
			if (row === undefined || "heading" in row) return always;
			if ("contact" in row) {
				return [
					{ key: "a", label: "accept", help: "Accept the request, optionally for a limited time.", run: () => answer(row.contact, true) },
					{ key: "d", label: "decline", help: "Decline the request.", run: () => answer(row.contact, false) },
					...always,
				];
			}
			const { peer } = row;
			const actions: Action[] = [];
			if (peer.status === "pending") {
				actions.push({
					key: "a",
					label: "accept",
					help: "Accept the instance as a peer, granted nothing yet.",
					run: () =>
						app.confirm(`Accept ${peer.name}`, `${peer.name} becomes a peer, granted nothing until you grant it something.`, "Accept", async () => changed(`${(await app.request({ op: "peer.accept", peer: peer.id })).name} is linked.`, true)),
				});
			}
			if (peer.status === "requested" && peer.wants_code) {
				actions.push({
					key: "K",
					label: "enter their digits",
					help: "That instance wants a confirmation code: its owner gives the digits to you, and you enter them here. Nothing is granted there until they arrive.",
					run: () =>
						app.form({
							title: `Enter the digits ${peer.name} asks for`,
							intro: `Whoever owns ${peer.name} gives you the digits by some other channel — never through an agent, and never over this link. Five wrong tries close the request and it has to be made again.`,
							fields: [{ kind: "text", id: "code", label: "Their digits" }],
							submit: "Send them",
							check: values => (values.text("code").trim().length < 4 ? "Enter the digits you were given." : null),
							run: async values => {
								// A refused try may have been the last one, after which it waits for no code: the card is read anew.
								const now = await app.request({ op: "peer.confirm", peer: peer.id, code: values.text("code").trim() }).catch((err: unknown) => {
									changed("", true);
									throw err;
								});
								changed("", true);
								return now.linked ? `${now.peer.name} is linked.` : `The digits were right; ${now.peer.name} is linked once its owner accepts the request.`;
							},
						}),
				});
			}
			actions.push(
				{ key: "N", label: "add grant", help: "Grant the instance, or one of its principals, something it may do here.", run: () => grantAsked(peer, null) },
				{ key: "e", label: "change grant", help: "Replace one of its grants: the new one is set before the old one is revoked.", run: () => chooseGrant(peer, "Which grant to change", grant => grantAsked(peer, grant)) },
				{
					key: "v",
					label: "revoke grant",
					help: "End one of its grants now.",
					run: () => chooseGrant(peer, "Which grant to revoke", grant => app.confirm(`Revoke a grant of ${peer.name}`, `It ends now: ${policyWords(grant).slice(1, 5).join(" ")}`, "Revoke", async () => changed(`The grant ended ${when((await app.request({ op: "peer.revoke", grant: grant.id })).revoked_at ?? new Date().toISOString())}.`))),
				},
				{
					key: "r",
					label: "rename",
					help: "Change the name this instance calls it by: the @name in its principals' handles.",
					run: () =>
						app.form({
							title: `Rename ${peer.name}`,
							intro: "The name this instance calls it by, and the @name of its principals' handles here.",
							fields: [{ kind: "text", id: "name", label: "Name", value: peer.name }],
							submit: "Rename",
							check: values => (SLUG.test(values.text("name")) ? null : "Lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit."),
							run: async values => changed(`It is now called ${(await app.request({ op: "peer.set", peer: peer.id, name: values.text("name") })).name}.`, true),
						}),
				},
				{
					key: "t",
					label: peer.tier === "mine" ? "make it a peer" : "make it mine",
					help: "Change its tier: one of your own instances is trusted with everything; a peer gets only what it is granted.",
					run: () => {
						const to = peer.tier === "mine" ? "peer" : "mine";
						app.confirm(
							to === "mine" ? `Hold ${peer.name} as one of your own` : `Hold ${peer.name} as a peer`,
							to === "mine" ? `${peer.name} may then do everything here, for good, whatever its grants say: read and write by scopes like a local principal, contact and assign tasks to every agent.` : `${peer.name} then gets only what its grants say: ${count(peer.grants.filter(grant => grant.live).length, "live grant")} now.`,
							"Change the tier",
							async () => changed(`${(await app.request({ op: "peer.set", peer: peer.id, tier: to })).name} is now ${to === "mine" ? "one of your own" : "a peer"}.`),
						);
					},
				},
				{
					key: "x",
					label: "remove",
					help: "End the link with the instance.",
					run: () =>
						app.confirm(`Remove ${peer.name}`, "Its grants are revoked, nothing it sends is acted on, and nothing is sent to it. Its principals and what they wrote here stay.", "Remove", async () => {
							await app.request({ op: "peer.remove", peer: peer.id });
							return changed(`${peer.name} is no longer linked.`, true);
						}),
				},
				{
					key: "w",
					label: "may do there",
					help: "Ask the instance what it lets this one do there right now.",
					quiet: true,
					run: () => {
						askedGranted.add(peer.id);
						app.store.invalidate(`inst|granted|${peer.id}`);
					},
				},
				{
					key: "A",
					label: "its agents",
					help: "Ask the instance for the agents it lists and those its grants let you reach.",
					quiet: true,
					run: () => {
						askedAgents.add(peer.id);
						app.store.invalidate(`inst|dir|${peer.id}`);
					},
				},
				{ key: "y", label: "copy id", quiet: true, run: () => app.copy(peer.id, "the instance's id") },
				...always,
			);
			return actions;
		},
	});
	return { id: "linked", label: "Linked", group: GROUP, waiting: () => pendingContacts(app), panes: () => panes, select: id => (items.want = `p:${id}`) };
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
	return [linkedSection(app), invitesSection(app), discoverySection(app), logSection(app)];
}
