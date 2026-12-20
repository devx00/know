/**
 * Discovery and pairing: how other instances may find this one, what it has found, and how it
 * takes requests to be linked. Discovery is not access: being found grants nothing, and what a
 * finder may do is decided by pairing and by grants (see `instances.ts`).
 */
import type { DiscoveryMethod, DiscoverySettings, Found, PairingSettings, RequestInput } from "@know/protocol";
import { count, elapsed, when } from "../../format.ts";
import type { App } from "../app.ts";
import type { Res } from "../store.ts";
import { type Line, oneLine } from "../term/text.ts";
import { type Action, seg, st } from "../ui.ts";
import { policyFields, policyFrom, policyProblem, policyWords } from "./instances.ts";
import { listPanes, type Section } from "./section.ts";

const GROUP = "Instances";
/** Nothing here is pushed, so what is on screen is asked for again this often. */
const REFRESH_MS = 15_000;
/** How long a pairing code made here is good for, in seconds. */
const CODE_VALID_S = 600;
const CODE = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;
const INSTANCE_ID = /^[0-9a-f]{64}$/;
/** The ways a request to be linked from a stranger is taken, from the most careful on. */
const TAKEN = ["invite", "ask", "auto"] as const;

const METHODS: readonly { method: DiscoveryMethod; label: string; about: string }[] = [
	{ method: "url", label: "By address", about: "Whoever has this instance's know:// address can ask it. An address grants nothing." },
	{ method: "linked", label: "To linked instances", about: "What the instances already linked with this one are shown of it." },
	{ method: "mdns", label: "On the local network", about: "Announced over mDNS/Bonjour, so anyone on the same network sees that this instance is here. Off unless turned on." },
	{ method: "hub", label: "Through a hub", about: "Published to the instances that serve as a directory for this one. Off unless turned on." },
];

type MethodRow =
	| { kind: "method"; method: DiscoveryMethod; label: string; about: string }
	| { kind: "browse" }
	| { kind: "hub-serve" }
	| { kind: "hub"; peer: { id: string; name: string }; publish: boolean; query: boolean }
	| { kind: "add-hub" };

function discoverySection(app: App): Section {
	const read = (): Res<DiscoverySettings> => app.use("settings|discovery", () => app.request({ op: "discovery.settings" }), REFRESH_MS);
	const change = (req: Extract<RequestInput, { op: "discovery.configure" }>, said = "Saved."): void => {
		app.act(
			app.request(req).then(() => {
				app.store.invalidate("settings|discovery");
				return said;
			}),
		);
	};
	const setHub = (peer: string, publish: boolean, query: boolean, said: string): void => {
		app.act(
			app.request({ op: "hub.set", peer, publish, query }).then(() => {
				app.store.invalidate("settings|discovery");
				return said;
			}),
		);
	};
	const { items, panes } = listPanes<MethodRow>({
		title: () => "How others find this instance",
		load: () => {
			const settings = read();
			const rows: MethodRow[] = METHODS.map(one => ({ kind: "method", ...one }));
			rows.push({ kind: "browse" }, { kind: "hub-serve" });
			for (const hub of settings.data?.hubs ?? []) rows.push({ kind: "hub", peer: hub.peer, publish: hub.publish, query: hub.query });
			const linked = app.peers().filter(peer => peer.status === "accepted");
			if (settings.data !== undefined && settings.data.hubs.length < linked.length) rows.push({ kind: "add-hub" });
			return { data: settings.data === undefined ? undefined : rows, error: settings.error, loading: settings.loading };
		},
		key: row => (row.kind === "hub" ? `hub:${row.peer.id}` : row.kind === "method" ? row.method : row.kind),
		header: () => [[seg("Discovery is not access: being found grants nothing. What a finder may do is decided by pairing and grants.", st.dim)]],
		row: (row): Line[] => {
			const settings = read().data;
			switch (row.kind) {
				case "browse":
					return [
						[seg("Look for instances on the local network", st.bold), seg(settings?.browse_mdns === true ? "  on" : "  off", settings?.browse_mdns === true ? st.good : st.dim)],
						[seg("  this instance can look without being found itself", st.dim)],
					];
				case "hub-serve":
					return [
						[seg("Be a directory for the instances linked here", st.bold), seg(settings?.serves_hub === true ? "  on" : "  off", settings?.serves_hub === true ? st.good : st.dim)],
						[seg("  they publish their cards here and ask this instance when they look", st.dim)],
					];
				case "hub":
					return [
						[seg(`Hub: ${row.peer.name}`, st.bold), seg(`  ${row.publish ? "publishes here" : "does not publish"} · ${row.query ? "asked when looking" : "not asked"}`, st.dim)],
						[seg("  p and Q change it; x stops using it as a hub", st.dim)],
					];
				case "add-hub":
					return [[seg("Use a linked instance as a hub", st.bold)], [seg("  n chooses one: this instance publishes its cards there and asks it when it looks", st.dim)]];
				default: {
					const method = settings?.methods[row.method];
					const shows = method === undefined ? "" : `${method.instance ? "the instance" : "nothing of the instance"}${method.people ? ", people" : ""} · agents: ${method.agents}`;
					return [[seg(row.label, st.bold), seg(method?.on === true ? "  on" : "  off", method?.on === true ? st.good : st.dim)], [seg(`  ${shows}`, st.dim)]];
				}
			}
		},
		empty: "",
		detailTitle: "Discovery",
		detail: (doc, row) => {
			const settings = read().data;
			if (row.kind === "method") {
				const method = settings?.methods[row.method];
				doc.line([seg(row.label, st.bold), seg(method?.on === true ? "  on" : "  off", method?.on === true ? st.good : st.dim)]);
				doc.text(row.about);
				if (method !== undefined) {
					doc.field("Shows the instance", method.instance ? "yes" : "no");
					doc.field("Shows people", method.people ? "yes" : "no");
					doc.field("Shows agents", method.agents === "all" ? "every agent" : method.agents === "listed" ? "those listed under Discoverable" : "none");
				}
				doc.blank().note("t turns the method on or off; e sets what it shows. Being found grants nothing: whoever finds this instance still has to be paired and granted.");
				return;
			}
			if (row.kind === "hub") {
				doc.text(`Hub: ${row.peer.name}`, st.bold);
				doc.text("A linked instance that keeps a directory: this one publishes its cards there, and asks it when looking for others.");
				doc.field("Publishes here", row.publish ? "yes" : "no");
				doc.field("Asked when looking", row.query ? "yes" : "no");
				doc.field("Id", row.peer.id, st.dim);
				doc.blank().note("p publishes or stops publishing, Q asks it or stops asking, x removes it as a hub.");
				return;
			}
			if (row.kind === "add-hub") {
				doc.text("Use a linked instance as a hub", st.bold);
				doc.text("A hub keeps a directory for the instances that use it: they publish what they show, and ask it when they look for others. Only an instance already linked with this one can be a hub of it.");
				doc.blank().note("n chooses one.");
				return;
			}
			doc.text(row.kind === "browse" ? "Looking on the local network" : "Being a directory", st.bold);
			doc.text(
				row.kind === "browse"
					? "Whether this instance listens for the announcements of others on the same network. It can look without announcing itself; announcing is the `mdns` method above."
					: "Whether the instances linked with this one may publish their cards here and ask this one when they look for others.",
			);
			doc.blank().note("t turns it on or off.");
		},
		actions: row => {
			const settings = read().data;
			if (settings === undefined || row === undefined) return [];
			const hubs: Action[] = [
				{
					key: "n",
					label: "add a hub",
					help: "Use a linked instance as a directory for this one.",
					run: () =>
						app.pick({
							title: "Use as a hub",
							multi: false,
							chosen: [],
							source: { options: () => app.peers().filter(peer => peer.status === "accepted" && !settings.hubs.some(hub => hub.peer.id === peer.id)).map(peer => ({ value: peer.id, label: peer.name })) },
							done: ([peer]) => {
								if (peer !== undefined) setHub(peer, true, true, "It is a hub of this instance now.");
							},
						}),
				},
			];
			switch (row.kind) {
				case "browse":
					return [{ key: "t", label: "on / off", help: "Look for instances on the local network, or stop.", run: () => change({ op: "discovery.configure", browse_mdns: !settings.browse_mdns }, settings.browse_mdns ? "This instance no longer looks on the local network." : "This instance looks on the local network now.") }];
				case "hub-serve":
					return [{ key: "t", label: "on / off", help: "Be a directory for the instances linked here, or stop.", run: () => change({ op: "discovery.configure", serves_hub: !settings.serves_hub }, settings.serves_hub ? "This instance is no longer a directory." : "This instance is a directory for the instances linked with it now.") }];
				case "hub":
					return [
						{ key: "p", label: row.publish ? "stop publishing" : "publish here", help: "Whether this instance publishes what it shows to that hub.", run: () => setHub(row.peer.id, !row.publish, row.query, "Saved.") },
						{ key: "Q", label: row.query ? "stop asking" : "ask it", help: "Whether that hub is asked when this instance looks for others.", run: () => setHub(row.peer.id, row.publish, !row.query, "Saved.") },
						{ key: "x", label: "not a hub", help: "Stop using that instance as a hub; it stays linked.", run: () => setHub(row.peer.id, false, false, `${row.peer.name} is no longer a hub of this instance.`) },
						...hubs,
					];
				case "add-hub":
					return hubs;
				default: {
					const method = settings.methods[row.method];
					return [
						{ key: "t", label: "on / off", help: "Turn the method on or off.", run: () => change({ op: "discovery.configure", method: row.method, on: !method.on }, method.on ? `${row.label}: off.` : `${row.label}: on.`) },
						{
							key: "e",
							label: "what it shows",
							help: "What is shown by this method: the instance, the people of it, and which agents.",
							run: () =>
								app.form({
									title: `What ${row.label.toLowerCase()} shows`,
									intro: row.about,
									fields: [
										{ kind: "toggle", id: "instance", label: "The instance", value: method.instance },
										{ kind: "toggle", id: "people", label: "Its people", value: method.people },
										{ kind: "choice", id: "agents", label: "Its agents", value: method.agents, options: [{ value: "none", label: "none" }, { value: "listed", label: "those listed under Discoverable" }, { value: "all", label: "every agent" }] },
									],
									submit: "Save",
									run: async values => {
										const agents = values.text("agents");
										await app.request({ op: "discovery.configure", method: row.method, instance: values.on("instance"), people: values.on("people"), agents: agents === "all" || agents === "listed" ? agents : "none" });
										app.store.invalidate("settings|discovery");
										return "Saved.";
									},
								}),
						},
						...hubs,
					];
				}
			}
		},
	});
	return { id: "discovery-methods", label: "How it is found", group: GROUP, panes: () => panes, select: id => (items.want = id) };
}

function foundSection(app: App): Section {
	let via: DiscoveryMethod | null = null;
	const connect = (found: Found): void =>
		app.form({
			title: `Ask ${found.instance.name} to be linked`,
			intro: `Its owner decides. ${found.instance.pairing.requests === "invite" ? "It takes requests only with an invite or a pairing code, so without one this is turned away." : found.instance.pairing.requests === "auto" ? "It accepts requests at once." : "It records the request for a person there."}${found.instance.pairing.confirm ? " It asks for a confirmation code: its owner gives you six digits by some other channel, and you enter them under Linked (K on its card)." : ""} Finding an instance is not enough to ask it: give the pairing code you were read out, or its know:// address.`,
			fields: [
				{ kind: "choice", id: "by", label: "By", options: [{ value: "code", label: "a pairing code (ABCD-EFGH)" }, { value: "url", label: "its know:// address or an invite link" }] },
				{ kind: "text", secret: true, id: "code", label: "Code", placeholder: "ABCD-EFGH", when: values => values.text("by") === "code" },
				{ kind: "text", secret: true, id: "url", label: "Address", placeholder: "know://…", when: values => values.text("by") === "url" },
				{ kind: "choice", id: "tier", label: "It is", options: [{ value: "peer", label: "someone else's instance" }, { value: "mine", label: "one of my own: trusted with everything, for good" }] },
				{ kind: "text", id: "note", label: "Note", hint: "Shown to its owner with the request." },
			],
			submit: "Ask",
			check: values => (values.text("by") === "code" ? (values.text("code").length < 8 ? "Write the pairing code, as ABCD-EFGH." : null) : values.text("url").length < 8 ? "Paste its know:// address or an invite link." : null),
			run: async values => {
				const note = values.text("note");
				const byCode = values.text("by") === "code";
				const linked = await app.request({
					op: "peer.connect",
					...(byCode ? { code: values.text("code"), instance: found.instance.id, hints: found.instance.hints } : { url: values.text("url") }),
					tier: values.text("tier") === "mine" ? "mine" : "peer",
					...(note === "" ? {} : { note }),
				});
				app.store.invalidate("inst|");
				app.store.invalidate("settings|found");
				const wants = linked.confirm ? " It wants a confirmation code: ask its owner for the digits, then enter them under Linked with K on its card." : "";
				return linked.accepted ? `Linked with ${linked.peer.name}.${wants}` : `${linked.peer.name} recorded the request; its owner has yet to accept it.${wants}`;
			},
		});
	const { items, panes } = listPanes<Found>({
		title: () => `Instances found${via === null ? "" : `: ${via}`}`,
		load: () => app.use(`settings|found|${via ?? "any"}`, () => app.request({ op: "discovery.found", ...(via === null ? {} : { via }) }), REFRESH_MS),
		key: found => found.instance.id,
		header: () => [[seg("What this instance has seen: on the local network, or through a hub. Nothing here is proven until the instance is dialled.", st.dim)]],
		row: found => [
			[seg(found.instance.name, st.bold), seg(`  via ${found.via}`, st.accent), seg(found.linked ? "  linked" : "", st.good)],
			[seg(`  ${found.instance.owner === null ? "no owner named" : `${found.instance.owner.name}'s`} · ${count(found.agents.length, "agent")} · takes requests: ${found.instance.pairing.requests}${found.instance.pairing.confirm ? " with a code" : ""} · seen ${elapsed(found.seen_at)} ago`, st.dim)],
		],
		empty: "Nothing found. Turn on looking on the local network, or use a hub, under “How it is found”; l asks one instance by id.",
		detailTitle: "Found",
		detail: (doc, found) => {
			doc.line([seg(found.instance.name, st.bold), seg(found.linked ? "  already linked" : "", st.good)]);
			doc.field("Found", `${found.via}${found.hub === null ? "" : ` (${app.peerName(found.hub)})`} · ${when(found.seen_at)}`);
			doc.field("Id", found.instance.id, st.dim);
			if (found.instance.description !== null) doc.field("Says", found.instance.description);
			doc.field("Owner", found.instance.owner === null ? "none named" : `${found.instance.owner.name} · key ${found.instance.owner.key.slice(0, 16)}… (the certificate it shows can be checked, and proves only that)`);
			doc.field("Takes requests", `${found.instance.pairing.requests}${found.instance.pairing.confirm ? ", with a confirmation code" : ""}`);
			doc.field("Dialled at", found.instance.hints.length > 0 ? found.instance.hints.join(", ") : "nothing given");
			if (found.instance.relays.length > 0) doc.field("Relays", found.instance.relays.join(", "));
			if (found.people.length > 0) doc.heading(`People it shows (${found.people.length})`);
			for (const person of found.people) doc.field(person.name, `${person.key === null ? "no person key" : `key ${person.key.slice(0, 16)}…`}${person.description === null ? "" : ` · ${oneLine(person.description)}`}`);
			if (found.agents.length > 0) doc.heading(`Agents it shows (${found.agents.length})`);
			for (const agent of found.agents) {
				doc.field(agent.name === "main" ? agent.project : `${agent.project}/${agent.name}`, `${agent.online ? (agent.status ?? "online") : "offline"}${agent.auto_accept ? " · takes contact without being asked" : ""}${agent.description === null ? "" : ` · ${oneLine(agent.description)}`}`);
			}
			doc.blank().note(found.linked ? "It is linked already: Linked says what it may do here." : "c asks it to be linked; r asks it again what it shows.");
		},
		actions: found => [
			{
				key: "l",
				label: "look up",
				help: "Ask an instance by id what it shows, now: for one you were given rather than found.",
				run: () =>
					app.form({
						title: "Look at an instance",
						intro: "Asks that instance what it shows to whoever comes by this method. It grants nothing and tells it only that someone asked.",
						fields: [
							{ kind: "text", id: "instance", label: "Instance id", hint: "64 hex characters." },
							{ kind: "text", id: "hints", label: "Where to dial it", hint: "Optional, separated by spaces: host:port." },
						],
						submit: "Look",
						check: values => (values.text("instance").length !== 64 ? "An instance id is 64 hex characters." : null),
						run: async values => {
							const hints = values.text("hints").split(/[\s,]+/).filter(part => part !== "");
							const seen = await app.request({ op: "discovery.look", instance: values.text("instance"), ...(hints.length > 0 ? { hints } : {}) });
							app.store.invalidate("settings|found");
							items.want = seen.instance.id;
							return `${seen.instance.name} answered: ${count(seen.agents.length, "agent")}, takes requests ${seen.instance.pairing.requests}.`;
						},
					}),
			},
			...(found === undefined
				? []
				: [
					{
						key: "r", label: "ask again", help: "Ask that instance what it shows right now.", run: () => app.act(app.request({ op: "discovery.look", instance: found.instance.id, hints: found.instance.hints }).then(() => {
							app.store.invalidate("settings|found");
							return "Asked.";
						}))
					},
					...(found.linked ? [] : [{ key: "c", label: "ask to be linked", help: "Ask that instance to link with this one; its owner decides.", run: () => connect(found) }]),
					// Through the hub that listed it: the hub carries the request, so neither side
					// has to be reachable by the other first. Only for one found that way.
					...(found.linked || found.hub === null
						? []
						: [
							{
								key: "i",
								label: "ask the hub to introduce",
								help: "The hub that listed this instance carries a request to it, so that its owner can accept without either side knowing where the other is.",
								run: () =>
									app.form({
										title: `Ask ${app.peerName(found.hub ?? "")} to introduce you`,
										intro: `The hub hands your card to ${found.instance.name}, whose owner then decides. Nothing is granted by it, and the hub learns nothing it did not already list.`,
										fields: [{ kind: "text", id: "note", label: "Note", hint: "Shown to its owner with the introduction." }],
										submit: "Ask",
										run: async values => {
											const note = values.text("note");
											await app.request({ op: "hub.introduce", hub: found.hub ?? "", instance: found.instance.id, ...(note === "" ? {} : { note }) });
											return `Asked ${app.peerName(found.hub ?? "")} to introduce you to ${found.instance.name}; its owner decides.`;
										},
									}),
							},
						]),
					{ key: "y", label: "copy id", quiet: true, run: () => app.copy(found.instance.id, "the instance's id") },
				]),
			{
				key: "t",
				label: via === null ? "one method" : "every method",
				help: "Show what was found by one method only, or by all of them.",
				run: () =>
					app.pick({
						title: "Found by",
						multi: false,
						chosen: [via ?? ""],
						source: { options: [{ value: "", label: "every method" }, ...METHODS.map(method => ({ value: method.method, label: method.label }))] },
						done: ([chosen]) => {
							via = chosen === undefined || chosen === "" ? null : METHODS.find(method => method.method === chosen)?.method ?? null;
						},
					}),
			},
		],
	});
	return { id: "found", label: "What it found", group: GROUP, panes: () => panes, select: id => (items.want = id) };
}

type PairingRow = { kind: "requests" } | { kind: "confirm" } | { kind: "grant" } | { kind: "code" } | { kind: "enter" };

function pairingSection(app: App): Section {
	const read = (): Res<PairingSettings> => app.use("settings|pairing", () => app.request({ op: "pairing.settings" }), REFRESH_MS);
	const words: Record<PairingSettings["requests"], string> = {
		invite: "only with an invite or a pairing code; a stranger is turned away and nothing is recorded",
		ask: "a request without one waits for you",
		auto: "accepted at once — a risk: anyone who finds this instance is let in",
	};
	const grantForm = (settings: PairingSettings): void =>
		app.form({
			title: "What an automatically accepted instance gets",
			intro: "With requests accepted at once, this is what the new instance may do here. It is never one of your own instances. Without a grant, requests cannot be accepted at once at all.",
			fields: [...policyFields(app, settings.auto_grant), { kind: "choice", id: "lasts", label: "Lasts", options: [{ value: "", label: "for good" }, { value: "3600", label: "1 hour" }, { value: "86400", label: "1 day" }, { value: "604800", label: "1 week" }, { value: "2592000", label: "30 days" }], hint: "From when the instance is let in." }],
			submit: "Save the grant",
			check: policyProblem,
			run: async values => {
				await app.request({ op: "pairing.configure", auto_grant: policyFrom(values) });
				app.store.invalidate("settings|pairing");
				return "Saved: that is what an instance let in without you is granted.";
			},
		});
	/** A short code for someone to type in on their instance, in place of a long invite link. */
	const createCode = (): void =>
		app.act(
			app.request({ op: "invite.create", short: true, tier: "peer", uses: 1, valid_for: CODE_VALID_S }).then(made => {
				app.store.invalidate("inst|");
				const { code, code_until: until } = made.invite;
				const link = made.code_url;
				if (code === null) return "knowd made an invite without a code: it is listed under Invites.";
				app.read("The pairing code: shown this once", doc => {
					doc.text(code, st.bold);
					doc.link("Copy the code to the clipboard", () => app.copy(code, "the pairing code"), "copy");
					doc.blank().text(`It can be used once${until === null ? "" : `, until ${when(until)}`}; a few wrong guesses end it. Whoever you give it to enters it under Pairing on their instance, with this instance's id.`);
					doc.field("This instance's id", app.use("inst|instance", () => app.request({ op: "instance.get" })).data?.id ?? "(not known yet)", st.dim);
					if (link !== undefined) {
						doc.blank().text("The same code as one link, for someone who can be sent one: it links at once, as an invite link does, and runs out with the code. An instance older than this one reads it as a plain address and asks to be linked.", st.dim);
						doc.text(link, st.bold);
						doc.link("Copy the link that carries the code", () => app.copy(link, "the link with the pairing code"), "copy-link");
					}
					doc.blank().note("It links their instance and grants it nothing: give it a grant once it is linked, on People.");
				});
				return undefined;
			}),
		);
	const found = (): readonly Found[] => app.use("settings|found|any", () => app.request({ op: "discovery.found" }), REFRESH_MS).data ?? [];
	/** Entering a code someone else made. A code names no instance, so the instance is chosen with it. */
	const redeem = (): void =>
		app.form({
			title: "Enter a pairing code",
			intro: "A code someone made on their instance, to link this one with it. A code names no instance, so the instance it is for is chosen with it.",
			fields: [
				{ kind: "text", secret: true, id: "code", label: "Code", placeholder: "ABCD-EFGH", hint: "The code you were given." },
				{
					kind: "pick",
					id: "found",
					label: "It is for",
					value: "",
					options: () => [{ value: "", label: "(not one of those found: its id is given below)" }, ...found().filter(one => !one.linked).map(one => ({ value: one.instance.id, label: `${one.instance.name} (${one.instance.id.slice(0, 10)})` }))],
					hint: "The instance the code is for, among those this one has found: its addresses go with it.",
				},
				{ kind: "text", id: "instance", label: "Instance id", when: values => values.text("found") === "", hint: "64 hex characters, as its owner reads it under Config, Invites." },
			],
			submit: "Pair",
			check: values =>
				!CODE.test(values.text("code").toUpperCase())
					? "A pairing code is eight letters and digits, shown as ABCD-EFGH."
					: values.text("found") === "" && !INSTANCE_ID.test(values.text("instance").toLowerCase())
						? "Say which instance the code is for: pick one that was found, or paste its id."
						: null,
			run: async values => {
				const picked = values.text("found");
				const instance = picked === "" ? values.text("instance").toLowerCase() : picked;
				// Where the instance was found here its addresses go with the code: it need not be dialable by its id alone.
				const linked = await app.request({ op: "peer.connect", code: values.text("code").toUpperCase(), instance, hints: found().find(one => one.instance.id === instance)?.instance.hints ?? [] });
				app.store.invalidate("inst|");
				app.store.invalidate("settings|found");
				const granted = linked.granted;
				const wants = linked.confirm ? "It also wants digits: ask its owner for the six digits by a way you know reaches them, and enter them on its card on People. Nothing is granted there until they have accepted and the digits have arrived." : "";
				if (!linked.accepted || granted === null) return `${linked.accepted ? `Linked with ${linked.peer.name}.` : `Asked ${linked.peer.name}: its owner has to accept before anything can be sent there.`} ${wants}`.trimEnd();
				app.read(`Linked with ${linked.peer.name}`, doc => {
					doc.text(`What ${linked.peer.name} grants this instance:`);
					for (const line of policyWords(granted, "This instance")) doc.text(line, st.plain, 2);
					if (wants !== "") doc.blank().text(wants, st.warn);
				});
				return undefined;
			},
		});
	const { items, panes } = listPanes<PairingRow>({
		title: () => "How it takes requests to be linked",
		load: () => {
			const settings = read();
			return { data: settings.data === undefined ? undefined : [{ kind: "requests" } as const, { kind: "confirm" } as const, { kind: "grant" } as const, { kind: "code" } as const, { kind: "enter" } as const], error: settings.error, loading: settings.loading };
		},
		key: row => row.kind,
		header: () => (read().data?.requests === "auto" ? [[seg("Requests are accepted at once: anyone who finds or reaches this instance is let in with the grant set here, without you being asked.", st.warn)]] : []),
		row: (row): Line[] => {
			const settings = read().data;
			if (row.kind === "requests") return [[seg("Requests from strangers", st.bold), seg(`  ${settings?.requests ?? ""}`, settings?.requests === "auto" ? st.bad : st.plain)], [seg(`  ${settings === undefined ? "" : words[settings.requests]}`, st.dim)]];
			if (row.kind === "confirm") return [[seg("Confirmation code", st.bold), seg(settings?.confirm === true ? "  required" : "  not required", settings?.confirm === true ? st.good : st.dim)], [seg("  the person asking must enter six digits that you give them by another channel", st.dim)]];
			if (row.kind === "code") return [[seg("Pairing code", st.bold)], [seg("  eight characters to read out in place of an invite link: good once, for ten minutes", st.dim)]];
			if (row.kind === "enter") return [[seg("Enter a pairing code", st.bold)], [seg("  a code someone made on their instance, and the instance it is for", st.dim)]];
			return [
				[seg("What an automatically accepted instance gets", st.bold), seg(settings?.auto_grant == null ? "  nothing" : "  a grant is set", settings?.auto_grant == null ? st.dim : st.warn)],
				[seg(settings?.auto_grant == null ? "  without one, requests cannot be accepted at once" : "  e changes it; it is never tier mine", st.dim)],
			];
		},
		empty: "",
		detailTitle: "Pairing",
		detail: (doc, row) => {
			const settings = read().data;
			if (row.kind === "requests") {
				doc.text("Requests from strangers", st.bold);
				for (const value of TAKEN) doc.field(value === settings?.requests ? `▸ ${value}` : value, words[value], value === "auto" ? st.warn : 0);
				doc.blank().note("t chooses one. `auto` is a security risk, is off unless it is turned on, and is offered only once the grant below is set.");
				return;
			}
			if (row.kind === "confirm") {
				doc.text("Confirmation code", st.bold);
				doc.text("Six digits this instance makes for each request to be linked that carries no invite and no pairing code. They are shown to you on the request, under Linked; you give them to the person asking by some other channel, and they enter them on their instance. They are never sent anywhere by Know, so whoever cannot reach you cannot be linked, and five wrong tries close the request.");
				doc.blank().note("t turns it on or off.");
				return;
			}
			if (row.kind === "code") {
				doc.text("Pairing code", st.bold);
				doc.text("A code of eight characters that links one other instance with this one, for ten minutes. Read it out or type it into a chat with the person you mean; they enter it under Pairing on their instance. It links their instance and grants it nothing: give it a grant once it is linked.");
				doc.blank().note("n creates one. It is shown once and can be used once.");
				return;
			}
			if (row.kind === "enter") {
				doc.text("Enter a pairing code", st.bold);
				doc.text("For a code someone made on their instance. A code names no instance, so the instance it is for goes with it: one this instance has found, or its id as its owner reads it. The answer says whether the instances are linked or the request waits, whether the other instance also wants digits its owner has to give you, and what the link grants this instance there.");
				doc.blank().note("c enters one.");
				return;
			}
			doc.text("What an automatically accepted instance gets", st.bold);
			const grant = settings?.auto_grant ?? null;
			if (grant === null) {
				doc.text("Nothing is granted, so requests cannot be accepted at once: the daemon refuses `auto` without this.");
				doc.blank().note("e sets it.");
				return;
			}
			doc.field("Contact", grant.contact ? "it may start conversations unprompted" : "no");
			doc.field("Reaches", grant.agents === "all" ? "every agent" : grant.agents.length === 0 ? "no agent" : grant.agents.map(agent => agent.handle).join(", "));
			doc.field("Reads", grant.read === "all" ? "everything" : grant.read.length === 0 ? "nothing" : grant.read.join(", "));
			doc.field("Writes", grant.write === "all" ? `everything, ${grant.write_mode}` : grant.write.length === 0 ? "nothing" : `${grant.write.join(", ")}, ${grant.write_mode}`);
			doc.field("Tasks", grant.tasks ? "it may assign tasks to the agents it reaches" : "no");
			doc.field("Claims", grant.claim === "all" ? "open tasks from everything" : grant.claim.length === 0 ? "nothing" : `open tasks from ${grant.claim.join(", ")}`);
			doc.field("Ends", grant.expires === null ? "it does not end" : when(grant.expires));
			doc.blank().note("e changes it.");
		},
		actions: row => {
			const settings = read().data;
			if (settings === undefined || row === undefined) return [];
			if (row.kind === "requests") {
				const take = (next: PairingSettings["requests"]): void => {
					const save = async (): Promise<string> => {
						await app.request({ op: "pairing.configure", requests: next });
						app.store.invalidate("settings|pairing");
						return `Requests: ${words[next]}.`;
					};
					if (next === "auto") app.confirm("Accept requests at once", "Anyone who finds this instance becomes linked with it without you being asked, with the grant below. This is a security risk and is why it is off by default.", "Turn it on", save);
					else app.act(save());
				};
				return [
					{
						key: "t",
						label: "how they are taken",
						help: "How requests to be linked from instances you have not invited are taken: only with an invite or a code, waiting for you, or accepted at once (a risk).",
						run: () =>
							app.pick({
								title: "Requests from strangers",
								multi: false,
								chosen: [settings.requests],
								// Accepting at once is offered only once something is granted: knowd refuses it otherwise.
								source: { options: TAKEN.filter(value => value !== "auto" || settings.auto_grant !== null || settings.requests === "auto").map(value => ({ value, label: `${value}: ${words[value]}` })) },
								done: ([chosen]) => {
									const next = TAKEN.find(value => value === chosen);
									if (next !== undefined && next !== settings.requests) take(next);
								},
							}),
					},
					{ key: "e", label: "its grant", help: "What an instance let in without you may do here.", quiet: true, run: () => grantForm(settings) },
				];
			}
			if (row.kind === "confirm") {
				return [
					{
						key: "t",
						label: "on / off",
						help: "Whether accepting a request needs the six-digit code both sides compare out of band.",
						run: () =>
							app.act(
								app.request({ op: "pairing.configure", confirm: !settings.confirm }).then(() => {
									app.store.invalidate("settings|pairing");
									return settings.confirm ? "A confirmation code is no longer asked for." : "From now on, whoever asks to be linked has to enter the digits you give them.";
								}),
							),
					},
				];
			}
			if (row.kind === "code") return [{ key: "n", label: "create a code", help: "Make a pairing code: shown once, usable once, good for ten minutes.", run: createCode }];
			if (row.kind === "enter") return [{ key: "c", label: "enter a code", help: "Link with the instance a pairing code is for.", run: redeem }];
			return [
				{ key: "e", label: "change the grant", help: "What an instance let in without you may do here.", run: () => grantForm(settings) },
				...(settings.auto_grant === null
					? []
					: [
						{
							key: "x",
							label: "grant nothing",
							help: "Take the grant away; requests can then not be accepted at once.",
							run: () =>
								app.act(
									app.request({ op: "pairing.configure", auto_grant: null }).then(() => {
										app.store.invalidate("settings|pairing");
										return "Nothing is granted to an instance let in without you.";
									}),
								),
						},
					]),
			];
		},
	});
	return { id: "pairing", label: "Pairing", group: GROUP, panes: () => panes, select: id => (items.want = id) };
}

/** How this instance is found, what it has found, and how it takes requests to be linked. */
export function settingsSections(app: App): Section[] {
	return [discoverySection(app), foundSection(app), pairingSection(app)];
}
