/**
 * Being found and being asked: by which methods this instance, its people and its agents can be
 * discovered, what it found itself, the instances that serve it as a directory (hubs), and how it
 * takes requests to be linked. Discovery is never access: whoever finds something still has to
 * pair with the instance and be granted something.
 */
import { type DiscoveryMethod, type DiscoveryMethodSettings, type DiscoverySettings, type Found, type HubInfo, type PairingSettings, type Policy, principalHandle } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import { allowances, bold, count, dim, listing, when } from "../format.ts";
import { policyFlags, policyOf } from "./linking.ts";
import { choice, INSTANCE_FORMS, onOff, PRINCIPAL_FORMS, seeing } from "./shared.ts";

const METHODS = ["url", "linked", "mdns", "hub"] as const satisfies readonly DiscoveryMethod[];
const AGENTS = ["none", "listed", "all"] as const;
const REQUESTS = ["invite", "ask", "auto"] as const;

const NOT_ACCESS = "Being found grants nothing: whoever finds this instance sees a card, and still has to be linked (`know pairing` says how requests are taken) and granted something (`know grants`).";
const AUTO_RISK =
	"RISK: with `auto`, any instance that finds this one is linked without anyone being asked, and gets what the automatic grant says. Whoever can reach this instance, by its address, on the local network or through a hub, is let in. Leave it off unless every such instance is one you would accept anyway.";

const METHOD_WHAT: Record<DiscoveryMethod, string> = {
	url: "by an address someone was given (`know instance url`); an address can always be opened, this says what it then shows",
	linked: "by the instances this one is linked with (`know peers agents` there)",
	mdns: "by anyone on the same local network, without knowing an address",
	hub: "through an instance that acts as a directory (`know hub`)",
};

function methodLine(method: DiscoveryMethod, settings: DiscoveryMethodSettings): string {
	if (!settings.on) return `${bold(method.padEnd(6))}  ${bold("off")}  ${dim(METHOD_WHAT[method])}`;
	const shown = [settings.instance ? "the instance" : null, settings.people ? "its people" : null, settings.agents === "all" ? "every agent" : settings.agents === "listed" ? "the agents you published (`know discovery`)" : null].filter(
		part => part !== null,
	);
	return `${bold(method.padEnd(6))}  on   shows ${shown.length === 0 ? "nothing" : shown.join(", ")}\n        ${dim(METHOD_WHAT[method])}`;
}

function hubLine(hub: HubInfo): string {
	const uses = [hub.publish ? `publishes this instance's cards there${hub.published_at === null ? " (not yet done)" : `, last ${when(hub.published_at)}`}` : null, hub.query ? "is asked when this instance looks for others" : null].filter(
		part => part !== null,
	);
	return `${bold(hub.peer.name)}  ${uses.length === 0 ? "not used" : uses.join(" · ")}`;
}

function settingsText(settings: DiscoverySettings): string {
	return [
		"How this instance can be found, and what each way shows:",
		METHODS.map(method => methodLine(method, settings.methods[method])).join("\n"),
		`Looking for others on the local network: ${bold(settings.browse_mdns ? "on" : "off")} ${dim("(`know discovery browse`; an instance can look without being found)")}`,
		settings.hubs.length === 0 ? "No hub is used." : `Hubs:\n${settings.hubs.map(hub => `  ${hubLine(hub)}`).join("\n")}`,
		dim(NOT_ACCESS),
	].join("\n\n");
}

async function methods(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const settings = await knowd.request({ op: "discovery.settings" });
	ctx.show(settings, () => settingsText(settings));
}

async function method(ctx: Context, input: Input): Promise<void> {
	const which = choice(METHODS, input.arg("method"));
	if (which === undefined) throw new UsageError(`<method> is one of ${METHODS.join(", ")}; \`know discovery methods\` says what each is.`);
	if (input.on("on") && input.on("off")) throw new UsageError("--on and --off: give one.");
	const change = {
		on: input.on("on") ? true : input.on("off") ? false : undefined,
		instance: onOff(input.text("instance"), "--instance"),
		people: onOff(input.text("people"), "--people"),
		agents: choice(AGENTS, input.text("agents")),
	};
	if (Object.values(change).every(value => value === undefined)) throw new UsageError("Say what to change: --on or --off, --instance, --people or --agents. `know discovery methods` shows the settings.");
	if (change.on === true && (which === "mdns" || which === "hub")) {
		await ctx.confirm(
			which === "mdns"
				? "Announce this instance on the local network? Everyone on the same network, trusted or not (a café, an office), can then read its name and its owner's name and ask it for its card."
				: "Publish this instance's cards to its hubs? Every instance linked with a hub can then find it there.",
		);
	}
	const knowd = await ctx.knowd();
	const settings = await knowd.request({ op: "discovery.configure", method: which, ...change });
	ctx.show(settings, () => settingsText(settings));
}

async function browse(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const settings = await knowd.request({ op: "discovery.configure", browse_mdns: onOff(input.arg("setting"), "<setting>") });
	ctx.show(settings, () => settingsText(settings));
}

function foundBlock(found: Found): string {
	const card = found.instance;
	const via = found.via === "hub" ? "through a hub" : found.via === "mdns" ? "on the local network" : found.via === "linked" ? "through a linked instance" : "by its address";
	const takes =
		card.pairing.requests === "invite"
			? "takes only invites and pairing codes"
			: card.pairing.requests === "auto"
				? "accepts requests by itself"
				: `a request waits for its owner${card.pairing.confirm ? ", who then gives the person asking digits to enter" : ""}`;
	const lines = [
		`${bold(card.name)}  found ${via}, ${when(found.seen_at)} · ${found.linked ? "linked with this instance already" : takes}`,
		`  ${dim(card.id)}`,
		`  ${card.owner === null ? "says nothing of whose it is" : `says it is @${card.owner.name}'s, with a certificate of the person key ${card.owner.key.slice(0, 16)}…`}`,
	];
	if (card.description !== null) lines.push(`  ${card.description}`);
	for (const person of found.people) lines.push(`  person  ${bold(`@${person.name}`)}${person.description === null ? "" : `  ${person.description}`}`);
	for (const agent of found.agents) {
		const handle = principalHandle({ kind: "agent", project: agent.project, name: agent.name });
		const state = agent.online ? `online${agent.status === null ? "" : `, ${agent.status}`}` : "offline";
		lines.push(
			`  agent   ${bold(handle)}${agent.owner === null ? "" : ` of @${agent.owner}`}  ${state}${agent.auto_accept ? " · accepts contact by itself" : ""}${agent.description === null ? "" : `\n          ${agent.description}`}`,
		);
	}
	return lines.join("\n");
}

const FOUND_NOTE =
	"Nothing here is proven until the instance is dialled: a name on the local network or in a hub is what somebody announced. To link with one: `know connect --code <code> --instance <id>` with a pairing code its owner gave you, or its address (`know connect <url>`). Finding it gave you no access to it.";

async function found(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const all = await knowd.request({ op: "discovery.found", via: choice(METHODS, input.text("via")), text: input.optionalArg("filter") });
	ctx.show(all, () =>
		[listing(all.map(foundBlock), "Nothing was found. Looking on the local network is `know discovery browse on`; a hub is asked once one is set (`know hub set <peer> --query`).", "\n"), ...(all.length > 0 ? [dim(FOUND_NOTE)] : [])].join("\n\n"),
	);
}

async function look(ctx: Context, input: Input): Promise<void> {
	const instance = input.arg("instance").toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(instance)) throw new UsageError("<instance> is an instance's full id: 64 hex characters, as `know discovery found` or `know instance` on it shows.");
	const knowd = await ctx.knowd();
	const card = await knowd.request({ op: "discovery.look", instance, hints: input.texts("hint") });
	ctx.show(card, () => `${foundBlock(card)}\n\n${dim("This is what the instance itself answered. It grants nothing: `know connect` asks to be linked.")}`);
}

async function autoAccept(ctx: Context, input: Input): Promise<void> {
	const principal = input.arg("principal");
	const on = onOff(input.arg("setting"), "<setting>") ?? false;
	if (on) {
		await ctx.confirm(
			`RISK: let ${principal} be contacted without anyone being asked? Any agent or person of any instance that finds it can then start a conversation with it, and what they write goes straight into its sessions.`,
		);
	}
	const knowd = await ctx.knowd();
	const result = await seeing(knowd, [principal], async () => {
		// `listed` is said in full by this op, so what the principal is listed as now is read and kept.
		const resolved = await knowd.request({ op: "address.resolve", address: principal });
		const listed = (await knowd.request({ op: "discovery.list" })).cards.find(card => card.principal.id === resolved.principal.id)?.listed ?? null;
		return knowd.request({ op: "discovery.set", principal, listed, auto_accept: on });
	});
	ctx.show(result, () =>
		on
			? `Requests to contact ${principal} are now accepted without a person. This is a risk for as long as it is on: \`know discovery auto-accept ${principal} off\` ends it, and \`know block\` refuses a sender.`
			: `Requests to contact ${principal} wait for a person again (\`know contacts\`).`,
	);
}

async function hubs(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const settings = await knowd.request({ op: "discovery.settings" });
	ctx.show({ hubs: settings.hubs, serves_hub: settings.serves_hub, method: settings.methods.hub }, () =>
		[
			listing(settings.hubs.map(hubLine), "No instance serves this one as a hub. `know hub set <peer> --publish --query` makes a linked instance one.", "\n"),
			`This instance ${bold(settings.serves_hub ? "is" : "is not")} itself a directory for the instances linked with it${settings.serves_hub ? ": they can publish their cards here and find each other through it." : " (`know hub serve on`)."}`,
			...(settings.hubs.some(hub => hub.publish) && !settings.methods.hub.on ? ["Nothing is published yet: the method is off. `know discovery method hub --on` turns it on and says what is shown."] : []),
			dim("A hub is a directory, nothing more: it lists what instances publish and passes on requests to be introduced. It grants nothing and sees no conversations."),
		].join("\n\n"),
	);
}

async function hubSet(ctx: Context, input: Input): Promise<void> {
	const peer = input.arg("peer");
	const publish = input.on("publish");
	const query = input.on("query");
	if (!publish && !query) throw new UsageError("Say what the hub is for: --publish (list this instance there), --query (ask it when looking for others), or both. `know hub remove` stops using one.");
	const knowd = await ctx.knowd();
	const all = await knowd.request({ op: "hub.set", peer, publish, query });
	ctx.show(all, () => `${listing(all.map(hubLine), "No hub is used.", "\n")}${publish ? `\n\n${dim("What is published there is what `know discovery method hub` shows; nothing while that method is off.")}` : ""}`);
}

async function hubRemove(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const all = await knowd.request({ op: "hub.set", peer: input.arg("peer"), publish: false, query: false });
	ctx.show(all, () => `No longer used as a hub; the instance stays linked.\n${listing(all.map(hubLine), "No hub is used now.", "\n")}`);
}

async function hubServe(ctx: Context, input: Input): Promise<void> {
	const on = onOff(input.arg("setting"), "<setting>") ?? false;
	if (on) await ctx.confirm("Make this instance a directory? Every instance linked with it can then publish its cards here and find the others that did.");
	const knowd = await ctx.knowd();
	const settings = await knowd.request({ op: "discovery.configure", serves_hub: on });
	ctx.show(settings, () => `This instance ${settings.serves_hub ? "is now a directory for the instances linked with it" : "is no directory any more: what was published here is dropped"}.`);
}

async function hubIntroduce(ctx: Context, input: Input): Promise<void> {
	const hub = input.arg("hub");
	const instance = input.arg("instance").toLowerCase();
	const knowd = await ctx.knowd();
	const result = await knowd.request({ op: "hub.introduce", hub, instance, note: input.text("note") });
	ctx.show(result, () =>
		result.asked
			? `Asked ${hub} to introduce this instance. The other instance gets a request to be linked, with this instance's card${input.text("note") === undefined ? "" : " and your note"}; its owner decides.${result.confirm === true ? " It asks for digits: its owner gives them to you, and `know peers` shows the command that enters them." : ""} \`know peers\` shows when it is linked.`
			: `${hub} could not pass the request on: the instance is not listed there any more, or cannot be reached.`,
	);
}

/** What an automatically accepted instance is granted, as knowd resolved it. */
function grantLines(grant: Policy | null): string[] {
	if (grant === null) return ["  it is granted nothing: linked, and able to do nothing here until you grant it something"];
	const may = allowances(grant);
	return may.length === 0 ? ["  it is granted nothing"] : may.map(line => `  it may ${line}`);
}

function pairingText(settings: PairingSettings): string {
	const how =
		settings.requests === "invite"
			? `${bold("invite")}: only an instance with an invite or a pairing code of yours is linked (\`know invite\`). A request without one is turned away.`
			: settings.requests === "ask"
				? `${bold("ask")}: a request without an invite waits for you (\`know contacts\`).`
				: `${bold("auto: REQUESTS ARE ACCEPTED WITHOUT ANYONE BEING ASKED")}\n${AUTO_RISK}\n${grantLines(settings.auto_grant).join("\n")}`;
	const confirm = settings.confirm
		? `${bold("Confirmation code: asked for")}. Each request to be linked carries six digits of its own, shown with it (\`know contacts\`). You give them to the person who asked, over a call or in person, if you want them linked; they enter them on their instance, and nothing here sends them. The link waits until they arrive.`
		: `${bold("Confirmation code: not asked for")}. Accepting a request is enough. \`know pairing set --confirm on\` adds the digits, so that only someone you spoke to gets in.`;
	return [`Requests to be linked with this instance: ${how}`, confirm, dim("An invite or pairing code links at once whatever this says: it is your word given ahead.")].join("\n\n");
}

async function pairing(ctx: Context): Promise<void> {
	const knowd = await ctx.knowd();
	const settings = await knowd.request({ op: "pairing.settings" });
	ctx.show(settings, () => pairingText(settings));
}

async function pairingSet(ctx: Context, input: Input): Promise<void> {
	const requests = choice(REQUESTS, input.text("requests"));
	const confirm = onOff(input.text("confirm"), "--confirm");
	const policy = policyOf(input);
	const granting = policy.agents !== undefined || policy.read !== undefined || policy.write !== undefined || policy.claim !== undefined;
	if (requests === undefined && confirm === undefined && !granting) throw new UsageError("Say what to change: --requests invite|ask|auto, --confirm on|off, or with `auto` what is granted (--agent, --read, --write, --claim).");
	if (granting && requests !== "auto") throw new UsageError("--agent, --read, --write, --tasks and --claim say what an automatically accepted instance is granted: give them with --requests auto.");
	if (requests === "auto") {
		await ctx.confirm(`${AUTO_RISK}\nTurn automatic acceptance on${granting ? ", with the grant given" : ", granting nothing (linked only)"}?`);
	}
	const knowd = await ctx.knowd();
	const settings = await knowd.request({
		op: "pairing.configure",
		requests,
		confirm,
		// Leaving `auto` drops what it granted; entering it sets the grant anew, and with no grant flags
		// that is an empty one: accepted and granted nothing, which knowd takes while a missing grant it refuses.
		auto_grant: requests === undefined ? undefined : requests !== "auto" ? null : granting ? { ...policy } : {},
	});
	ctx.show(settings, () => pairingText(settings));
}

const SETTING = { name: "setting", description: "`on` or `off`." } as const;

export const FINDING: readonly Command[] = [
	{
		path: ["discovery", "methods"],
		summary: "Show by which methods this instance can be found, what each shows, and whether it looks for others itself.",
		details: `Four ways of being found, each with its own switch and its own say on what is shown: the instance, its people, and none, the published or all of its agents.\n  url     ${METHOD_WHAT.url}\n  linked  ${METHOD_WHAT.linked}\n  mdns    ${METHOD_WHAT.mdns}; off unless you turn it on\n  hub     ${METHOD_WHAT.hub}; off unless you turn it on\n\n${NOT_ACCESS}`,
		run: methods,
	},
	{
		path: ["discovery", "method"],
		summary: "Turn one way of being found on or off, or change what it shows.",
		details: `E.g. \`know discovery method mdns --on --people off --agents none\`: announce the instance on the local network, and show neither people nor agents to those who find it that way.\n\n${NOT_ACCESS}`,
		args: [{ name: "method", description: "`url`, `linked`, `mdns` or `hub`." }],
		flags: [
			{ name: "on", kind: "boolean", description: "This instance can be found this way." },
			{ name: "off", kind: "boolean", description: "It cannot. For `url`: an address still reaches the instance, which then shows nothing." },
			{ name: "instance", kind: "string", value: "on|off", description: "Whether the instance's own card is shown: its name, description, owner and how it takes requests." },
			{ name: "people", kind: "string", value: "on|off", description: "Whether its people are shown." },
			{ name: "agents", kind: "string", choices: AGENTS, description: "Which agents are shown: none, those you published (`know discovery publish`), or all." },
		],
		run: method,
	},
	{
		path: ["discovery", "browse"],
		summary: "Turn looking for other instances on the local network on or off. Looking does not make this one findable.",
		args: [SETTING],
		run: browse,
	},
	{
		path: ["discovery", "found"],
		summary: "List the instances this one found, on the local network and through hubs, with the people and agents each shows.",
		details: FOUND_NOTE,
		args: [{ name: "filter", description: "Only those whose name or description contains this.", optional: true, text: true }],
		flags: [{ name: "via", kind: "string", choices: METHODS, description: "Only those found this way." }],
		run: found,
	},
	{
		path: ["discovery", "look"],
		summary: "Ask one instance, by its id, what it shows: itself, its people and its agents.",
		details: "For an instance that was found, or one whose id you were told. Asking grants nothing and asks for nothing: the instance answers with what it shows to anyone who comes by that way, or refuses.",
		args: [{ name: "instance", description: "The instance's id: 64 hex characters." }],
		flags: [{ name: "hint", kind: "string", value: "address", many: true, description: "Where to dial it when it was not found here: an address it listens on, as its owner's `know instance` shows under `directly`." }],
		run: look,
	},
	{
		path: ["discovery", "auto-accept"],
		summary: "RISK: have requests to contact one agent accepted without a person, or stop that.",
		details:
			"Normally a principal of another instance that no grant lets reach an agent has to ask, and you answer (`know contacts`). With this on for an agent, such a request is accepted at once: anyone who finds the agent can write to it, and what they write goes into its sessions. Turn it on only for an agent that is built to take messages from strangers, and never for one that can change things you care about.",
		args: [{ name: "principal", description: `The agent: ${PRINCIPAL_FORMS}.` }, SETTING],
		run: autoAccept,
	},

	{
		path: ["hub"],
		summary: "Show the hubs of this instance: linked instances that act as its directory, and whether it is one itself.",
		details:
			"A hub is a linked instance that lists what other instances publish, so that instances which do not know each other's address can find each other and ask to be introduced. Publishing there is the discovery method `hub` (`know discovery method hub`), off unless you turn it on. A hub grants nothing.",
		run: hubs,
	},
	{
		path: ["hub", "set"],
		summary: "Make a linked instance a hub of this one, or change what it is used for.",
		args: [{ name: "peer", description: `The linked instance: ${INSTANCE_FORMS}.` }],
		flags: [
			{ name: "publish", kind: "boolean", description: "Publish this instance's cards there: what the method `hub` shows, once it is on." },
			{ name: "query", kind: "boolean", description: "Ask it when this instance looks for others (`know discovery found`)." },
		],
		run: hubSet,
	},
	{ path: ["hub", "remove"], summary: "Stop using a linked instance as a hub. It stays linked.", args: [{ name: "peer", description: `The linked instance: ${INSTANCE_FORMS}.` }], run: hubRemove },
	{
		path: ["hub", "serve"],
		summary: "Make this instance a directory for the instances linked with it, or stop.",
		args: [SETTING],
		run: hubServe,
	},
	{
		path: ["hub", "introduce"],
		summary: "Ask a hub to introduce this instance to one it lists: that instance gets a request to be linked.",
		details: "The other instance's owner decides, as with any request without an invite; the hub only passes it on, with this instance's card.",
		args: [
			{ name: "hub", description: `The hub: ${INSTANCE_FORMS}.` },
			{ name: "instance", description: "The id of the instance to be introduced to (64 hex characters), as `know discovery found --via hub` shows it." },
		],
		flags: [{ name: "note", kind: "text", value: "text", description: "What its owner is shown with the request; up to 500 characters." }],
		run: hubIntroduce,
	},

	{
		path: ["pairing"],
		summary: "Show how this instance takes requests to be linked: only with an invite, by asking you, or by itself; and whether a confirmation code is required.",
		details: `A request to be linked arrives when someone opens this instance's address without an invite, or is introduced by a hub.\n  invite  it is turned away: only invites and pairing codes link\n  ask     it waits for you (\`know contacts\`)\n  auto    it is accepted at once\n\n${AUTO_RISK}\n\nWith the confirmation code on, each such request gets six digits of its own, which only this instance holds. You hand them to the person who asked, by another channel; they enter them there (\`know peers confirm\`), and the link takes effect once both that and your acceptance have happened. Five wrong tries close the request.`,
		run: pairing,
	},
	{
		path: ["pairing", "set"],
		summary: "Change how requests to be linked are taken, and whether each one asks for a confirmation code.",
		details: `${AUTO_RISK}\n\nWith --requests auto the grant flags say what an automatically accepted instance may do; with none of them it is linked and granted nothing. It never becomes an instance of your own.`,
		flags: [
			{ name: "requests", kind: "string", choices: REQUESTS, description: "`invite`: only invites and pairing codes link. `ask`: a request waits for you. `auto`: a request is accepted at once (a risk)." },
			{ name: "confirm", kind: "string", value: "on|off", description: "Whether each request to be linked gets six digits that you give to the person asking, which they have to enter before the link takes effect." },
			...policyFlags("With --requests auto: how long what is granted lasts from the moment an instance is accepted (30m, 8h, 7d). Until revoked when not given."),
		],
		run: pairingSet,
	},
];
