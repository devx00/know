/**
 * What a person can decide in `know setup`, as one table: the questions of the wizard, the flags
 * of the unattended form and the keys of an answers file are the same names with the same checks.
 * An answer that is absent means "leave it as it is".
 */
import { checkValue, coerce, isRecord, type NotifyBackend, resolveKey, specText } from "@know/config";
import type { DiscoveryMethod, DiscoveryMethodSettings, PairingSettings } from "@know/protocol";
import type { Reach } from "./state.ts";

export interface Answers {
	user?: string;
	daemon_start?: boolean;
	link_install?: boolean;
	link_relays?: Reach["relays"];
	link_lookup?: boolean;
	link_port_mapping?: boolean;
	link_local_discovery?: boolean;
	link_attach?: boolean;
	stack_restart?: boolean;
	instance_name?: string;
	discovery_default?: "hidden" | "listed";
	discovery_url?: boolean;
	discovery_url_shows?: Shows;
	discovery_linked?: boolean;
	discovery_linked_shows?: Shows;
	discovery_mdns?: boolean;
	discovery_mdns_shows?: Shows;
	discovery_hub?: boolean;
	discovery_hub_shows?: Shows;
	discovery_browse_mdns?: boolean;
	discovery_serves_hub?: boolean;
	pairing_requests?: PairingSettings["requests"];
	pairing_confirm?: boolean;
	pairing_auto_grant?: AutoGrant;
	notify_backend?: NotifyBackend;
	notify_command?: string;
	handoff_command?: string;
	curation?: boolean;
	curation_min_notes?: number;
	curation_max_wait?: string;
	inference_provider?: "omp" | "openai";
	inference_command?: string;
	inference_url?: string;
	inference_model?: string;
	inference_key_file?: string;
	suggestions?: boolean;
	suggestions_min_similarity?: number;
	starter_types?: boolean;
	extension?: "link" | "remove";
	tern_plugin?: "link" | "unlink";
	link_service?: ServiceChoice;
	curator_service?: ServiceChoice;
	notify_service?: ServiceChoice;
	handoff_service?: ServiceChoice;
}

export type ServiceChoice = "install" | "remove";

/** What one way of being found shows of this instance: {@link DiscoveryMethodSettings}, without `on`. */
export type Shows = Omit<DiscoveryMethodSettings, "on">;

/**
 * What an instance accepted without anyone being asked is granted (`pairing_requests: auto`).
 * `nothing`: a peer that may do nothing until a grant says otherwise, which is the safest of them.
 * `cleared`: no automatic grant at all, which `auto` cannot be turned on without.
 */
export const AUTO_GRANTS = ["cleared", "nothing", "contact", "contact-and-tasks"] as const;
export type AutoGrant = (typeof AUTO_GRANTS)[number];

export type AnswerKey = keyof Answers;

type AnswerSpec =
	/** `on` or `off` (also `true`, `false`, `yes`, `no`). */
	| { kind: "toggle" }
	| { kind: "choice"; values: readonly string[] }
	/** Checked as the configuration key of that name, which is also where it is written. */
	| { kind: "config"; key: string }
	| { kind: "text"; what: string; check(value: string): string | null }
	/** `none`, `public`, or relay URLs separated by commas. */
	| { kind: "relays" }
	/** What a way of being found shows: `nothing`, or `instance`, `people` and `agents:none|listed|all` separated by commas. */
	| { kind: "shows" };

export interface AnswerDef {
	key: AnswerKey;
	/** The section (see `sections.ts`) that asks it. */
	section: string;
	spec: AnswerSpec;
	description: string;
}

const toggle: AnswerSpec = { kind: "toggle" };
const config = (key: string): AnswerSpec => ({ kind: "config", key });
const choice = (...values: string[]): AnswerSpec => ({ kind: "choice", values });

/** The ways of being found, in the order the wizard asks about them, each with what it is. */
export const DISCOVERY_METHODS: readonly { method: DiscoveryMethod; title: string; what: string; about: string }[] = [
	{ method: "url", title: "By address", what: "by an address of it that someone was given", about: "A `know://` address (`know instance url`) names this instance and can be handed out; it grants nothing. Turning this off leaves whoever opens one with nothing to see." },
	{ method: "linked", title: "By a linked instance", what: "by the instances it is already linked with", about: "A peer can list what this instance shows and ask to contact an agent of yours, which you still answer." },
	{ method: "mdns", title: "On the local network", what: "on the local network (mDNS)", about: "knowd has the link endpoint announce this instance to the network the machine is on. Anyone on that network can then see it and what it shows. Off unless you turn it on." },
	{ method: "hub", title: "Through a hub", what: "through a hub's directory", about: "An instance you made a hub keeps a directory; this instance publishes its cards there, and others can find it without being on your network. Off unless you turn it on." },
];

export const ANSWERS: readonly AnswerDef[] = [
	{ key: "user", section: "identity", spec: config("user.name"), description: "Who you are: the person `user/<name>`." },
	{ key: "daemon_start", section: "daemon", spec: toggle, description: "Start the compose stack (`docker compose up -d`) when knowd does not answer." },
	{ key: "link_install", section: "link", spec: toggle, description: "Build and install `know-link` from this checkout (`cargo install`)." },
	{ key: "link_relays", section: "link", spec: { kind: "relays" }, description: "Relays the link endpoint stays connected to: `none` (local network only), `public`, or relay URLs separated by commas." },
	{ key: "link_lookup", section: "link", spec: toggle, description: "Publish the relay this instance is at under its id, and find others the same way. Needs a relay." },
	{ key: "link_port_mapping", section: "link", spec: toggle, description: "Ask the router to forward a port from the internet to this machine." },
	{ key: "link_local_discovery", section: "link", spec: toggle, description: "Announce this instance on the local network and look for peers there (mDNS)." },
	{ key: "link_attach", section: "link", spec: toggle, description: "Have knowd take the link endpoint: `compose.link.yaml` named in the checkout's `.env`." },
	{ key: "stack_restart", section: "link", spec: toggle, description: "Allow `docker compose up -d` to recreate knowd when attaching changes. Without it that step is left to you." },
	{ key: "instance_name", section: "instance", spec: { kind: "text", what: "name", check: value => (value.trim() !== "" && value.length <= 80 ? null : "a name of 1 to 80 characters") }, description: "What other instances see this one called." },
	{ key: "discovery_default", section: "discovery", spec: choice("hidden", "listed"), description: "Whether your agents and people are listed to linked instances unless set otherwise." },
	...DISCOVERY_METHODS.flatMap(({ method, what }): AnswerDef[] => [
		{ key: `discovery_${method}`, section: "discovery", spec: toggle, description: `Whether this instance can be found ${what}.` },
		{ key: `discovery_${method}_shows`, section: "discovery", spec: { kind: "shows" }, description: `What is shown to who finds this instance ${what}: \`nothing\`, or \`instance\`, \`people\` and \`agents:none|listed|all\` separated by commas.` },
	]),
	{ key: "discovery_browse_mdns", section: "discovery", spec: toggle, description: "Whether this instance looks for others on the local network. It can look without being found." },
	{ key: "discovery_serves_hub", section: "discovery", spec: toggle, description: "Whether this instance is a directory for the instances linked with it." },
	{ key: "pairing_requests", section: "pairing", spec: choice("invite", "ask", "auto"), description: "How a request to be linked that carries no invite is taken: `invite` (turned away), `ask` (waits for you), `auto` (accepted at once, a risk)." },
	{ key: "pairing_confirm", section: "pairing", spec: toggle, description: "Whether a request to be linked has to be confirmed with six digits that you alone are shown and give the person asking by another channel." },
	{ key: "pairing_auto_grant", section: "pairing", spec: choice(...AUTO_GRANTS), description: "What an instance accepted by `pairing_requests: auto` is granted: `nothing`, `contact`, `contact-and-tasks`, or `cleared` for no automatic grant at all." },
	{ key: "notify_backend", section: "notifications", spec: config("notify.backend"), description: "How `know notify` shows what arrived for you: `auto`, `terminal-notifier`, `osascript`, `busctl`, `command` or `none`." },
	{ key: "notify_command", section: "notifications", spec: config("notify.command"), description: "A command of your own that is run for each notification, through `sh -c`." },
	{ key: "handoff_command", section: "notifications", spec: config("handoff.command"), description: "What starts an agent session for a message handed to a new session; the brief is appended as one argument." },
	{ key: "curation", section: "curation", spec: config("curation.enabled"), description: "Whether `know curate --watch` turns pending notes into knowledge." },
	{ key: "curation_min_notes", section: "curation", spec: config("curation.min_notes"), description: "How many notes must wait before a pass starts." },
	{ key: "curation_max_wait", section: "curation", spec: config("curation.max_wait"), description: "How long one note may wait before a pass starts anyway, e.g. 6h." },
	{ key: "inference_provider", section: "inference", spec: config("inference.provider"), description: "What does the thinking for curation: `omp` (the harness on this machine) or `openai` (a compatible service)." },
	{ key: "inference_command", section: "inference", spec: config("inference.command"), description: "The omp harness, by path. Found for you when not given." },
	{ key: "inference_url", section: "inference", spec: config("inference.url"), description: "Base URL of the OpenAI-compatible service." },
	{ key: "inference_model", section: "inference", spec: config("inference.model"), description: "The model the service is asked for." },
	{ key: "inference_key_file", section: "inference", spec: config("inference.key_file"), description: "The file that holds the service's key. Unattended, the key is taken from the variable `inference.key_env` names and written there with mode 0600." },
	{ key: "suggestions", section: "suggestions", spec: config("suggest.enabled"), description: "Whether agents are shown matching entries when you send a prompt." },
	{ key: "suggestions_min_similarity", section: "suggestions", spec: config("suggest.min_similarity"), description: "How close an entry has to be to be suggested, 0 to 1." },
	{ key: "starter_types", section: "types", spec: toggle, description: "Define the starter types knowd lacks." },
	{ key: "extension", section: "extension", spec: choice("link", "remove"), description: "Link the omp extension of this checkout as a plugin, or remove it." },
	{ key: "tern_plugin", section: "tern", spec: choice("link", "unlink"), description: "Link this checkout's Know commands into Tern's palette, or unlink them." },
	{ key: "link_service", section: "services", spec: choice("install", "remove"), description: "The login service that runs `know-link run`." },
	{ key: "curator_service", section: "services", spec: choice("install", "remove"), description: "The login service that runs `know curate --watch`." },
	{ key: "notify_service", section: "services", spec: choice("install", "remove"), description: "The login service that runs `know notify`." },
	{ key: "handoff_service", section: "services", spec: choice("install", "remove"), description: "The login service that runs `know handoff --watch`." },
];

/** The flag of an answer: `link_port_mapping` is `--link-port-mapping`. */
export function flagName(key: AnswerKey): string {
	return key.replaceAll("_", "-");
}

/** What help says an answer's value is. */
export function valueText(spec: AnswerSpec): string {
	switch (spec.kind) {
		case "toggle":
			return "on|off";
		case "choice":
			return spec.values.join("|");
		case "relays":
			return "none|public|url,...";
		case "shows":
			return "nothing|instance,people,agents:none|listed|all";
		case "text":
			return spec.what;
		case "config": {
			const address = resolveKey(spec.key);
			return address.spec.kind === "boolean" ? "on|off" : specText(address.spec).replaceAll(" | ", "|");
		}
	}
}

/** A wrong answer; the message names the answer and what it takes. */
export class AnswerError extends Error {
	override name = "AnswerError";
}

const ON = ["on", "true", "yes"];
const OFF = ["off", "false", "no"];

/** The checked value of one answer, from a flag's text or a value of an answers file. */
export function readAnswer(def: AnswerDef, raw: unknown): unknown {
	const fail = (expected: string): never => {
		throw new AnswerError(`\`${def.key}\`: expected ${expected}, got ${JSON.stringify(raw)}.`);
	};
	const { spec } = def;
	switch (spec.kind) {
		case "toggle": {
			if (typeof raw === "boolean") return raw;
			const word = typeof raw === "string" ? raw.toLowerCase() : "";
			return ON.includes(word) ? true : OFF.includes(word) ? false : fail("on or off");
		}
		case "choice":
			return typeof raw === "string" && spec.values.includes(raw) ? raw : fail(`one of ${spec.values.join(", ")}`);
		case "text": {
			const problem = typeof raw === "string" ? spec.check(raw) : spec.what;
			return problem === null ? raw : fail(problem);
		}
		case "relays": {
			const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",").map(item => item.trim()) : [];
			if (items.length === 1 && (items[0] === "none" || items[0] === "public")) return items[0];
			const urls = items.filter(item => typeof item === "string" && URL.canParse(item) && /^https?:$/.test(new URL(item).protocol));
			return urls.length > 0 && urls.length === items.length ? urls : fail("`none`, `public`, or http(s) relay URLs separated by commas");
		}
		case "shows": {
			const items = typeof raw === "string" ? raw.split(",").map(item => item.trim().toLowerCase()).filter(item => item !== "") : [];
			if (items.length === 0) return fail("`nothing`, or `instance`, `people` and `agents:none|listed|all` separated by commas");
			const shows: Shows = { instance: false, people: false, agents: "none" };
			for (const item of items) {
				const agents = item.startsWith("agents:") ? item.slice("agents:".length) : null;
				if (item === "nothing") continue;
				else if (item === "instance") shows.instance = true;
				else if (item === "people") shows.people = true;
				else if (agents === "none" || agents === "listed" || agents === "all") shows.agents = agents;
				else return fail(`\`${item}\` to be \`nothing\`, \`instance\`, \`people\` or \`agents:none|listed|all\``);
			}
			return shows;
		}
		case "config": {
			const address = resolveKey(spec.key);
			if (address.kind !== "value") throw new Error(`the answer ${def.key} names \`${spec.key}\`, which is not one value`);
			const word = typeof raw === "string" && address.spec.kind === "boolean" ? (ON.includes(raw) ? "true" : OFF.includes(raw) ? "false" : raw) : raw;
			const value = typeof word === "string" ? coerce(address.spec, [word]) : word;
			const problem = checkValue(address.spec, value);
			return problem === null ? value : fail(problem.replace(/^expected /, "").replace(/, got .*$/, ""));
		}
	}
}

/** Checked answers from pairs of name and raw value; `source` says where they were written, for messages. */
export function readAnswers(pairs: Iterable<readonly [string, unknown]>, source: string): Answers {
	const answers: Record<string, unknown> = {};
	for (const [name, raw] of pairs) {
		const key = name.replaceAll("-", "_");
		const def = ANSWERS.find(candidate => candidate.key === key);
		if (def === undefined) throw new AnswerError(`${source} has \`${name}\`, which is no answer of \`know setup\`. The answers: ${ANSWERS.map(candidate => candidate.key).join(", ")}.`);
		if (raw === null || raw === undefined) continue;
		answers[def.key] = readAnswer(def, raw);
	}
	// Each value was checked against the table entry of its key, which is what `Answers` restates as a type.
	return answers as Answers;
}

/** The answers of a parsed YAML or JSON answers file. */
export function answersOfFile(parsed: unknown, path: string): Answers {
	if (!isRecord(parsed)) throw new AnswerError(`${path} must hold a mapping from answer to value, e.g. \`user: sam\`.`);
	return readAnswers(Object.entries(parsed), path);
}

/** Sets one answer from what a person typed; throws `AnswerError` when it is not a value the answer takes. */
export function setAnswer(answers: Answers, key: AnswerKey, raw: unknown): void {
	Object.assign(answers, readAnswers([[key, raw]], "The wizard"));
}

/** What a way of being found shows, as the answer of that name is written. */
export function showsText(shows: Shows): string {
	const parts = [...(shows.instance ? ["instance"] : []), ...(shows.people ? ["people"] : []), ...(shows.agents === "none" ? [] : [`agents:${shows.agents}`])];
	return parts.length === 0 ? "nothing" : parts.join(",");
}
