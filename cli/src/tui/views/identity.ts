/**
 * The Config sections about who you are across instances and who is refused at the door: the
 * person key with the instances it certifies, and the blocks. Discovery and pairing settings are
 * in `settings.ts`.
 */
import type { Block, PersonInfo, PersonInstance, PersonStatus } from "@know/protocol";
import { count, elapsed, when } from "../../format.ts";
import { type App, WAITING_POLL_MS } from "../app.ts";
import type { Line } from "../term/text.ts";
import { type Action, type DocBuilder, seg, st } from "../ui.ts";
import { listPanes, type Section } from "./section.ts";

const FOR: readonly { value: string; label: string }[] = [
	{ value: "3600", label: "an hour" },
	{ value: "86400", label: "a day" },
	{ value: "604800", label: "a week" },
	{ value: "2592000", label: "30 days" },
	{ value: "", label: "until it is lifted" },
];

type IdentityRow = { kind: "key"; status: PersonStatus } | { kind: "offer"; at: number; status: PersonStatus } | { kind: "instance"; instance: PersonInstance };

function personStatus(app: App) {
	return app.use("person|status", () => app.request({ op: "person.status" }), WAITING_POLL_MS);
}

/** How many of the caller's own things wait: certificates other instances offered this one to adopt. */
export function pendingIdentity(app: App): number {
	return personStatus(app).data?.offers.length ?? 0;
}

function instanceWords(instance: PersonInstance): string {
	if (instance.revoked !== null) return `revoked ${when(instance.revoked)}: it is no longer yours`;
	const ends = instance.expires === null ? "does not end" : `ends ${when(instance.expires)}`;
	return `${instance.here ? "this instance" : instance.linked ? "linked: what is sent to you is delivered there" : "not linked with this one"} · certified ${when(instance.issued)}, ${ends}`;
}

function identitySection(app: App): Section {
	const changed = (said: string): string => {
		app.store.invalidate("person|");
		// A person key changes who the instances' principals are to each other.
		app.store.invalidate("inst|");
		return said;
	};
	const create = (): void =>
		app.confirm(
			"Become one person across your instances",
			"A key pair is made: the secret stays on this instance, and this instance is certified as yours. Carry a certificate to each of your other instances (Certify, then Adopt there), and from then on you are one person on all of them: a message to you reaches every one, and what you read on one is read on all.",
			"Make the key",
			async () => changed(`You are now ${(await app.request({ op: "person.create" })).name} on every instance that adopts your certificate.`),
		);
	const certify = (status: PersonStatus): void =>
		app.form({
			title: "Certify another instance as yours",
			intro: "Signs a certificate for that instance's id. It is handed over here to carry by hand, and sent over the link when the instance is linked; it takes effect when you adopt it there. Only certify an instance you control: it will be treated as you.",
			fields: [
				{ kind: "text", id: "instance", label: "Instance", hint: "A linked instance's name or id, or the full id of one that is not linked." },
				{ kind: "choice", id: "for", label: "Holds", options: FOR.map(one => (one.value === "" ? { value: "", label: "until revoked" } : one)), hint: "How long the certificate holds." },
			],
			submit: "Certify",
			check: values => (values.text("instance") === "" ? "Name the instance." : null),
			run: async values => {
				const seconds = Number(values.text("for"));
				const made = await app.request({ op: "person.certify", instance: values.text("instance"), ...(seconds > 0 ? { expires_in: seconds } : {}) });
				changed("");
				app.read("The certificate", doc => {
					doc.text(`For ${values.text("instance")}, signed by your person key${made.sent ? ", and sent to it over the link" : ""}.`);
					doc.blank().text(made.certificate, st.bold);
					doc.blank().link("Copy it to the clipboard", () => app.copy(made.certificate, "the certificate"), "copy");
					doc.blank().note(`Adopt it on that instance: there, under Config › Identity, Adopt${made.sent ? " (it is offered there already)" : " with this text"}. ${status.person === null ? "" : `Your key is ${status.person.key.slice(0, 16)}….`}`);
				});
				return undefined;
			},
		});
	const adopt = (certificate: string | null): void =>
		app.form({
			title: "Adopt a certificate",
			intro: "Makes you, on this instance, the person the certificate names. It has to be for this instance and signed by that person's key.",
			fields: certificate === null ? [{ kind: "area", id: "certificate", label: "Certificate", hint: "As `person.certify` handed it over on the instance that holds the key." }] : [],
			submit: "Adopt it",
			run: async values => {
				const text = certificate ?? values.text("certificate").trim();
				const person = await app.request({ op: "person.adopt", ...(text === "" ? {} : { certificate: text }) });
				return changed(`This instance is now one of ${person.name}'s: ${count(person.instances.filter(one => one.revoked === null).length, "instance")} in all.`);
			},
		});
	const revoke = (instance: PersonInstance): void =>
		app.confirm(
			`Revoke ${instance.name ?? instance.instance.slice(0, 10)}`,
			"For an instance that was lost or given away. From where this arrives on, that instance is no longer yours: not trusted, not sent your messages, not believed when it speaks as you. It cannot be undone; certify it anew to bring it back.",
			"Revoke it",
			async () => changed(`${instance.name ?? "The instance"} is no longer yours.`),
		);
	const secret = (): void =>
		app.confirm(
			"Show your secret key",
			"Whoever has this text is you, on any instance it is imported into. It is shown once here; keep it somewhere safe.",
			"Show it",
			async () => {
				const { secret: key } = await app.request({ op: "person.export" });
				app.read("Your secret key", doc => {
					doc.text("Whoever has this is you. Keep it somewhere safe; it is not shown again by itself.", st.warn);
					doc.blank().text(key, st.bold);
					doc.blank().link("Copy it to the clipboard", () => app.copy(key, "your secret key"), "copy");
				});
				return undefined;
			},
		);
	const importKey = (): void =>
		app.form({
			title: "Hold your key on this instance",
			intro: "Makes this instance hold your secret key, and certifies this instance with it. Then this instance can certify and revoke your others.",
			fields: [{ kind: "area", id: "secret", label: "Secret key", hint: "As it was handed over by Export on the instance that holds it." }],
			submit: "Import",
			check: values => (values.text("secret").trim().length < 40 ? "Paste the whole secret key." : null),
			run: async values => changed(`This instance holds ${(await app.request({ op: "person.import", secret: values.text("secret").trim() })).name}'s key.`),
		});

	const { items, panes } = listPanes<IdentityRow>({
		title: () => "You across instances",
		load: () => {
			const status = personStatus(app);
			if (status.data === undefined) return { data: undefined, error: status.error, loading: status.loading };
			const rows: IdentityRow[] = [{ kind: "key", status: status.data }];
			status.data.offers.forEach((_offer, at) => rows.push({ kind: "offer", at, status: status.data as PersonStatus }));
			for (const instance of status.data.person?.instances ?? []) rows.push({ kind: "instance", instance });
			return { data: rows, error: status.error, loading: status.loading };
		},
		key: row => (row.kind === "key" ? "#key" : row.kind === "offer" ? `offer:${row.at}` : `instance:${row.instance.instance}`),
		row: (row): Line[] => {
			if (row.kind === "key") {
				const person = row.status.person;
				return [
					[seg(person === null ? "You have no person key" : `You are ${person.name}, on ${count(person.instances.filter(one => one.revoked === null).length, "instance")}`, st.bold), seg(person?.holds_key === true ? "  this instance holds the key" : "", st.dim)],
					[seg(person === null ? "  n makes one: then you are one person wherever your instances are" : `  key ${person.key.slice(0, 24)}…`, st.dim)],
				];
			}
			if (row.kind === "offer") {
				const offer = row.status.offers[row.at];
				return [
					[seg("A certificate was offered to this instance", st.warn | st.bold)],
					[seg(`  from ${offer?.from.name ?? "an instance"}, for ${offer?.person.name ?? "you"} · ${offer === undefined ? "" : elapsed(offer.at)} ago · a adopts it`, st.dim)],
				];
			}
			const { instance } = row;
			return [
				[seg(instance.name ?? instance.instance.slice(0, 16), st.bold), seg(instance.here ? "  this instance" : instance.linked ? "  linked" : "  not linked", instance.here ? st.good : st.dim), seg(instance.revoked === null ? "" : "  revoked", st.warn)],
				[seg(`  ${instanceWords(instance)}`, st.dim)],
			];
		},
		empty: "Loading…",
		detailTitle: "Identity",
		detail: (doc: DocBuilder, row) => {
			if (row.kind === "instance") {
				const { instance } = row;
				doc.text(instance.name ?? instance.instance, st.bold);
				doc.field("Id", instance.instance, st.dim);
				doc.field("Certified", when(instance.issued));
				doc.field("Holds", instance.expires === null ? "until revoked" : `until ${when(instance.expires)}`);
				doc.field("Here", instance.here ? "this very instance" : instance.linked ? "a linked instance: what is sent to you is delivered there" : "not linked with this one, so nothing is delivered there from here");
				if (instance.principal !== null) doc.field("You there", instance.principal.handle);
				if (instance.revoked !== null) doc.text(`Revoked ${when(instance.revoked)}: it counts for nothing.`, st.warn);
				else doc.blank().note("x revokes it, for an instance that was lost or given away.");
				return;
			}
			if (row.kind === "offer") {
				const offer = row.status.offers[row.at];
				if (offer === undefined) return;
				doc.text("A certificate waits to be adopted", st.bold);
				doc.field("From", `${offer.from.name} (${offer.from.id.slice(0, 16)}…)`);
				doc.field("For", `${offer.person.name}, key ${offer.person.key.slice(0, 24)}…`);
				doc.field("Offered", when(offer.at));
				doc.blank().text("Adopting it makes you, on this instance, that person: your messages, upvotes and assessments here stay yours, and from then on this instance is one of theirs.", st.plain);
				doc.blank().note("a adopts it. Adopt only a certificate you asked for: whoever holds that key is then you.");
				return;
			}
			const person = row.status.person;
			if (person === null) {
				doc.text("You are a person of this instance only", st.bold);
				doc.text("Your messages, upvotes and tasks are this instance's. With a person key you are one person across the instances you own: a message to you reaches every one of them, what you read on one is read on all, and other instances can tell that it is you.");
				doc.blank().note("n makes a key. i takes one you already have from another instance (its Export).");
				return;
			}
			doc.text(`You are ${person.name}`, st.bold);
			doc.field("Person id", person.id, st.dim);
			doc.field("Key", person.key, st.dim);
			doc.field("Secret", person.holds_key ? "this instance holds it: it can certify and revoke your instances" : "held elsewhere: certify and revoke from the instance that has it (or i imports it here)");
			doc.heading(`Your instances (${person.instances.length})`);
			for (const instance of person.instances) doc.field(instance.name ?? instance.instance.slice(0, 12), instanceWords(instance));
			doc.blank().note("c certifies another instance as yours; the certificate is carried there and adopted. e shows your secret key.");
		},
		actions: row => {
			const status = personStatus(app).data;
			const actions: Action[] = [];
			if (status === undefined) return actions;
			if (status.person === null) {
				actions.push({ key: "n", label: "make a key", help: "Make a person key: then you are one person across your instances.", run: create });
			} else {
				actions.push({ key: "c", label: "certify an instance", help: "Certify another instance as yours, and hand the certificate over.", run: () => certify(status) });
				if (status.person.holds_key) actions.push({ key: "e", label: "export the key", help: "Show your secret key, to keep safe or carry to another instance.", run: secret });
				if (row?.kind === "instance" && !row.instance.here && row.instance.revoked === null) {
					actions.push({ key: "x", label: "revoke", help: "Revoke an instance of yours that was lost or given away.", run: () => revoke(row.instance) });
				}
			}
			if (status.offers.length > 0 || status.person === null) {
				actions.push({ key: "a", label: "adopt", help: "Adopt a certificate offered to this instance, or one you paste.", run: () => adopt(row?.kind === "offer" ? (status.offers[row.at]?.certificate ?? null) : (status.offers[0]?.certificate ?? null)) });
			}
			if (status.person === null || !status.person.holds_key) actions.push({ key: "i", label: "import the key", help: "Make this instance hold your secret key.", run: importKey });
			return actions;
		},
	});
	return { id: "identity", label: "You", group: "Who you are", waiting: () => pendingIdentity(app), panes: () => panes, select: id => (items.want = id) };
}

function blocksSection(app: App): Section {
	let all = false;
	const create = (): void =>
		app.form({
			title: "Block a sender",
			intro: "What a blocked sender asks of this instance is refused at the door and logged; nothing reaches anyone here. Blocking a person covers the agents that work for them, and all their instances when they have a person key.",
			fields: [
				{ kind: "choice", id: "what", label: "Block", options: [{ value: "principal", label: "one principal" }, { value: "person", label: "a person and their agents" }, { value: "instance", label: "a whole instance" }] },
				{ kind: "pick", id: "who", label: "Who", options: app.principalChoices(), when: values => values.text("what") !== "instance" && values.text("address") === "", hint: "A principal here or of a linked instance." },
				{ kind: "text", id: "address", label: "Or address", when: values => values.text("what") !== "instance", hint: "A name knowd resolves: @pat, @pat:laptop, @pat:laptop/accounts, accounts/review." },
				{ kind: "pick", id: "instance", label: "Instance", options: app.peers().map(peer => ({ value: peer.id, label: peer.name })), when: values => values.text("what") === "instance" },
				{ kind: "choice", id: "for", label: "For", options: FOR },
				{ kind: "text", id: "reason", label: "Reason", hint: "Kept with the block; not told to the sender." },
			],
			submit: "Block",
			check: values =>
				values.text("what") === "instance"
					? values.text("instance") === ""
						? "Choose the instance."
						: null
					: values.text("who") === "" && values.text("address") === ""
						? "Choose who to block, or write an address."
						: null,
			run: async values => {
				const seconds = Number(values.text("for"));
				const reason = values.text("reason");
				const what = values.text("what");
				const who = values.text("address") === "" ? values.text("who") : values.text("address");
				const block = await app.request({
					op: "block.create",
					...(what === "instance" ? { instance: values.text("instance") } : what === "person" ? { person: who } : { principal: who }),
					...(seconds > 0 ? { for_seconds: seconds } : {}),
					...(reason === "" ? {} : { reason }),
				});
				app.store.invalidate("blocks|");
				return `Blocked ${block.principal?.handle ?? block.person?.name ?? block.instance?.name ?? "them"}${block.expires === null ? "" : ` until ${when(block.expires)}`}.`;
			},
		});
	// The person's name may be a stranger's own wording: quoted when nobody of that key is known here.
	const subject = (block: Block): string =>
		block.principal?.handle ??
		(block.person === null ? (block.instance?.name ?? "someone") : block.person.known === false ? JSON.stringify(block.person.name) : block.person.name);
	const { items, panes } = listPanes<Block>({
		title: () => (all ? "Blocks, past and present" : "Blocks in force"),
		load: () => app.use(`blocks|${all ? "all" : "live"}`, () => app.request({ op: "block.list", all })),
		key: block => block.id,
		header: () => [[seg("What a blocked sender asks of this instance is refused at the door and logged.", st.dim)]],
		row: block => [
			[seg(subject(block), st.bold), seg(`  ${block.what === "instance" ? "the whole instance" : block.what === "person" ? "the person and their agents" : "that principal"}`, st.dim), seg(block.active ? "" : block.lifted_at === null ? "  ended" : "  lifted", st.dim)],
			[seg(`  ${block.expires === null ? "until it is lifted" : `until ${when(block.expires)}`} · by ${block.created_by.handle}, ${elapsed(block.created_at)} ago${block.reason === null ? "" : ` · ${block.reason}`}`, block.active ? st.warn : st.dim)],
		],
		empty: "Nobody is blocked. n blocks a sender; an item of the inbox can be set aside with a block.",
		detailTitle: "Block",
		detail: (doc, block) => {
			doc.text(subject(block), st.bold);
			doc.field("Covers", block.what === "instance" ? "everything that instance asks of this one" : block.what === "person" ? "that person, the agents that work for them, and all their instances" : "that principal alone");
			if (block.person !== null) doc.field("Person", `${block.person.name} (${block.person.id.slice(0, 16)}…)`);
			if (block.instance !== null) doc.field("Instance", `${block.instance.name} (${block.instance.id.slice(0, 16)}…)`);
			doc.field("In force", block.active ? (block.expires === null ? "yes, until lifted" : `yes, until ${when(block.expires)}`) : block.lifted_at !== null ? `no: lifted ${when(block.lifted_at)}` : "no: it ended by itself");
			doc.field("Made", `by ${block.created_by.handle}, ${when(block.created_at)}`);
			if (block.reason !== null) doc.field("Reason", block.reason);
			doc.blank().note("A refused sender is told nothing beyond a refusal; every attempt is in the request log.");
		},
		actions: block => [
			{ key: "n", label: "block someone", help: "Block a principal, a person with their agents, or a whole instance.", run: create },
			...(block?.active === true
				? [
						{
							key: "v",
							label: "lift",
							help: "End the block now: what that sender asks is taken again.",
							run: () =>
								app.confirm(`Lift the block on ${subject(block)}`, "What they ask of this instance is taken again from now on.", "Lift it", async () => {
									await app.request({ op: "block.lift", id: block.id });
									app.store.invalidate("blocks|");
									return `${subject(block)} is no longer blocked.`;
								}),
						},
					]
				: []),
			{ key: "t", label: all ? "only in force" : "show all", help: "List the blocks that ended or were lifted too.", run: () => (all = !all) },
		],
	});
	return { id: "blocks", label: "Blocks", group: "Who you are", panes: () => panes, select: id => (items.want = id) };
}

/** The sections about the person: their key and instances, and who is refused. */
export function identitySections(app: App): Section[] {
	return [identitySection(app), blocksSection(app)];
}
