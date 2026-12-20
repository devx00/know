/**
 * From answers to a plan: the list of everything `know setup` would write and run, decided
 * without touching anything, so that it can be shown, confirmed and tested before it is applied.
 */
import { basename, join } from "node:path";
import type { Policy, RequestInput } from "@know/protocol";
import { STARTER_TYPES } from "../starter.ts";
import { AnswerError, type AnswerKey, type Answers, type AutoGrant, DISCOVERY_METHODS } from "./answers.ts";
import { CURRENT_SWITCHES, defaultReach, expandHome, type LinkSwitches, PLUGIN, type Reach, type Service, type ServiceId, type ServiceManager, type State } from "./state.ts";

/** A key held for writing to a file and for nothing else: it prints and serializes as a placeholder. */
export class Secret {
	readonly #value: string;

	constructor(value: string) {
		this.#value = value;
	}

	/** The key itself. Only the step that writes the key file asks. */
	reveal(): string {
		return this.#value;
	}

	toString(): string {
		return "(hidden)";
	}

	toJSON(): string {
		return "(hidden)";
	}
}

export interface Secrets {
	/** The key of the inference service, typed in or taken from the environment. */
	inferenceKey?: Secret;
}

export type Step =
	/** One key of the global configuration file. */
	| { kind: "config"; key: string; value: string | number | boolean }
	| { kind: "write"; path: string; content: string; mode: number; what: string }
	| { kind: "secret"; path: string; secret: Secret; what: string }
	| { kind: "remove"; path: string; what: string }
	| {
		kind: "run";
		argv: string[];
		cwd?: string;
		what: string;
		/** Recreates containers of the compose stack: asked about by itself, and done last. */
		stack?: boolean;
		/** Tried again this many times, a second apart: launchd refuses a job it is still unloading. */
		retries?: number;
		/** A file that must be there first, waited for briefly. */
		needs?: string;
	}
	| { kind: "knowd"; request: "discovery-default"; listed: boolean }
	| { kind: "knowd"; request: "starter-types"; names: string[] }
	/** What this instance can be found by, and what each way of being found shows. */
	| { kind: "knowd"; request: "discovery"; change: DiscoveryChange; what: string }
	/** How a request to be linked that carries no invite is taken. */
	| { kind: "knowd"; request: "pairing"; change: PairingChange; what: string }
	/** Something the wizard does not do, said so the person can. */
	| { kind: "manual"; what: string };

export type Action = Step & { section: string };

const COMPOSE_OVERLAY = "compose.link.yaml";

function quote(word: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/** A command as it would be typed. */
export function commandLine(argv: readonly string[]): string {
	return argv.map(quote).join(" ");
}

/** A path inside double quotes of a `sh -c` command, under `$HOME` when it is in the home directory: the form the plists in this repository use. */
function shellPath(path: string, home: string): string {
	const escaped = (text: string): string => text.replace(/[\\"$`]/g, "\\$&");
	return path.startsWith(`${home}/`) ? `"$HOME/${escaped(path.slice(home.length + 1))}"` : `"${escaped(path)}"`;
}

/**
 * One word of the command line of a systemd unit, taken by systemd as it is written here: `%`
 * would start a specifier and `$` a variable, and a word with anything else unusual is quoted.
 */
function unitWord(word: string): string {
	const escaped = word.replaceAll("%", "%%").replaceAll("$", "$$$$");
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(escaped) ? escaped : `"${escaped.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * The program of a unit's command line, under `%h` (the home directory) when it is in it, as
 * `$HOME` is in a plist. systemd expands no variable in the program, so a `$` in it stays single.
 */
function unitPath(path: string, home: string): string {
	const inside = path.startsWith(`${home}/`);
	const rest = (inside ? path.slice(home.length + 1) : path).replaceAll("%", "%%");
	const word = /^[A-Za-z0-9_@%+=:,./-]+$/.test(rest) ? rest : `"${rest.replace(/[\\"]/g, "\\$&")}"`;
	if (!inside) return word;
	return word.startsWith('"') ? `"%h/${word.slice(1)}` : `%h/${word}`;
}

/** The flags of `know-link run` that give `reach`, for a build with those switches. */
export function linkFlags(reach: Reach, switches: LinkSwitches): string[] {
	const custom = reach.relays === "none" || reach.relays === "public" ? [] : ["--relay", reach.relays.join(",")];
	const relays =
		switches.relays === "opt-in"
			? [...(reach.relays === "public" ? ["--public-relays"] : custom), ...(reach.lookup ? ["--lookup"] : [])]
			: [...(reach.relays === "none" ? ["--no-relay"] : custom), ...(reach.lookup ? [] : ["--no-lookup"])];
	const mdns = switches.mdns === "opt-in" ? (reach.localDiscovery ? ["--local-discovery"] : []) : switches.mdns === "opt-out" && !reach.localDiscovery ? ["--no-local-discovery"] : [];
	return [...mdns, ...relays, ...(reach.portMapping ? ["--port-mapping"] : [])];
}

/** The switches `know-link` will have once the plan has run: a build from the checkout has the current ones. */
export function switchesAfter(state: State, answers: Answers): LinkSwitches {
	return answers.link_install === true ? CURRENT_SWITCHES : (state.link.switches ?? CURRENT_SWITCHES);
}

/** The reach the answers ask for, on top of what is on now. */
export function wantedReach(state: State, answers: Answers): Reach {
	const now = state.link.reach ?? defaultReach(switchesAfter(state, answers));
	const relays = answers.link_relays ?? now.relays;
	return {
		relays,
		// Lookup publishes the relay: without one there is nothing to publish, so it goes when the relays go.
		lookup: relays === "none" && answers.link_lookup === undefined ? false : (answers.link_lookup ?? now.lookup),
		portMapping: answers.link_port_mapping ?? now.portMapping,
		localDiscovery: answers.link_local_discovery ?? now.localDiscovery,
	};
}

/** Why a build with those switches cannot give `reach`; null when it can. */
function unsupported(reach: Reach, switches: LinkSwitches): string | null {
	if (reach.portMapping && !switches.portMapping) return "has no port mapping";
	if (!reach.localDiscovery && switches.mdns === "always") return "always announces itself on the local network (mDNS)";
	return null;
}

function xml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** A launchd plist for a job of the logged-in user that runs `command` through `sh` from login until logout. */
export function plist(label: string, about: string, command: string, throttle: number): string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!--
	${about}
	Written by \`know setup\`: run \`know setup services\` to change or remove it, \`know setup --check\` to see its state.
-->
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/sh</string>
		<string>-c</string>
		<string>${xml(command)}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>${throttle}</integer>
</dict>
</plist>
`;
}

/**
 * A systemd user unit that runs `command` from login until logout and is started again
 * `restart` seconds after it stops. `desktop`: it belongs to the graphical session, started with
 * it and stopped with it, because what it does needs a desktop to show it on. `outlived`: what
 * `command` starts goes on when the unit stops or is restarted; systemd otherwise ends every
 * process a unit started with it, detached or not.
 */
export function unit(description: string, about: string, command: string, restart: number, desktop: boolean, outlived = false): string {
	const target = desktop ? "graphical-session.target" : "default.target";
	return `# ${about}
# Written by \`know setup\`: run \`know setup services\` to change or remove it, \`know setup --check\` to see its state.
[Unit]
Description=${description}
${desktop ? `PartOf=${target}\nAfter=${target}\n` : ""}
[Service]
ExecStart=${command}
Restart=always
RestartSec=${restart}
${outlived ? "KillMode=process\n" : ""}
[Install]
WantedBy=${target}
`;
}

/** What a login service's file says of itself: what it runs, and where its output can be read. */
function serviceAbout(manager: ServiceManager, typed: string, label: string, log: string): string {
	return `Runs \`${typed}\` for the logged-in user, from login until logout. Log: ${manager === "launchd" ? `~/Library/Logs/${log}` : `journalctl --user -u ${label}`}`;
}

/** The command the link's login service runs. Under launchd its errors go to a log file; under systemd everything it prints goes to the journal. */
export function linkServiceCommand(manager: ServiceManager, binary: string, home: string, reach: Reach, switches: LinkSwitches): string {
	const flags = linkFlags(reach, switches);
	if (manager === "systemd") return [unitPath(binary, home), "run", ...flags.map(unitWord)].join(" ");
	return `exec ${[shellPath(binary, home), "run", ...flags.map(quote)].join(" ")} 2>>"$HOME/Library/Logs/know-link.log"`;
}

/**
 * The login services that run a command of `know`: what each is called, the words after `know`,
 * where its output goes under launchd, whether it needs the desktop (a notification is shown
 * on it, a hand-off opens a terminal there), and whether what it starts outlives it (a session
 * started for a hand-off is not ended by a restart of the watcher).
 */
export const KNOW_SERVICES = {
	curator: { what: "curator", words: ["curate", "--watch"], log: "know-curate.log", throttle: 30, desktop: false, outlived: false },
	notify: { what: "notifier", words: ["notify"], log: "know-notify.log", throttle: 30, desktop: true, outlived: false },
	handoff: { what: "hand-off watcher", words: ["handoff", "--watch"], log: "know-handoff.log", throttle: 30, desktop: true, outlived: true },
} as const;
export type KnowService = keyof typeof KNOW_SERVICES;

export function knowServiceCommand(manager: ServiceManager, know: string, home: string, id: KnowService): string {
	const { words, log } = KNOW_SERVICES[id];
	if (manager === "systemd") return [unitPath(know, home), ...words].join(" ");
	return `exec ${shellPath(know, home)} ${words.join(" ")} >>"$HOME/Library/Logs/${log}" 2>&1`;
}

/** What one login service is, for writing its file. */
interface ServiceSpec {
	/** What it is called in what the person is told: "link endpoint", "curator". */
	what: string;
	command: string;
	about: string;
	throttle: number;
	desktop: boolean;
	outlived: boolean;
}

/**
 * Installs a login service, or replaces the one that is there. Nothing when it already runs
 * that command, unless `restart`: the program behind the command is being replaced.
 */
function installService(state: State, manager: ServiceManager, service: Service, spec: ServiceSpec, restart = false): Step[] {
	const { what, command, about, throttle, desktop, outlived } = spec;
	// launchd keeps a loaded job running; systemd leaves a unit that was stopped stopped until the next login.
	const kept = manager === "launchd" || service.pid !== null || service.restarting;
	if (service.loaded && service.command === command && !restart && kept) return [];
	const write: Step[] =
		service.command === command
			? []
			: [
				{
					kind: "write",
					path: service.file,
					content: manager === "launchd" ? plist(service.label, about, command, throttle) : unit(`Know ${what}`, about, command, throttle, desktop, outlived),
					mode: 0o644,
					what: `the login service: ${command}`,
				},
			];
	if (manager === "systemd") {
		const name = `${service.label}.service`;
		return [
			...write,
			...(write.length === 0 ? [] : [{ kind: "run" as const, argv: ["systemctl", "--user", "daemon-reload"], what: "have systemd read the unit as it is now" }]),
			...(service.loaded ? [] : [{ kind: "run" as const, argv: ["systemctl", "--user", "enable", name], what: `start the ${what} at every login${desktop ? " to the desktop" : ""}` }]),
			{ kind: "run", argv: ["systemctl", "--user", "restart", name], what: service.pid === null ? `start the ${what} now` : `restart the ${what}` },
		];
	}
	const domain = `gui/${state.uid}`;
	const steps: Step[] = [];
	if (service.loaded) steps.push({ kind: "run", argv: ["launchctl", "bootout", `${domain}/${service.label}`], what: `stop the ${what} that is running` });
	steps.push(...write);
	steps.push({ kind: "run", argv: ["launchctl", "bootstrap", domain, service.file], what: `start the ${what} now and at every login`, retries: 5 });
	return steps;
}

function removeService(state: State, service: Service, what: string): Step[] {
	const steps: Step[] = [];
	// Deleting the file alone would leave whatever runs it running, and whatever starts it pointing at nothing.
	if (state.manager === null) return service.content === null ? [] : [{ kind: "manual", what: `${NO_MANAGER}: stop the ${what} from your own service manager, then delete ${service.file}.` }];
	if (state.manager === "systemd") {
		const name = `${service.label}.service`;
		// Disabled first: systemd finds what enabling linked from the unit file, which goes next.
		if (service.loaded || service.pid !== null) steps.push({ kind: "run", argv: ["systemctl", "--user", "disable", "--now", name], what: `stop the ${what}, and no longer start it at login` });
		if (service.content !== null) {
			steps.push({ kind: "remove", path: service.file, what: `the login service of the ${what}` });
			steps.push({ kind: "run", argv: ["systemctl", "--user", "daemon-reload"], what: "have systemd forget the unit" });
		}
		return steps;
	}
	if (service.loaded) steps.push({ kind: "run", argv: ["launchctl", "bootout", `gui/${state.uid}/${service.label}`], what: `stop the ${what}` });
	if (service.content !== null) steps.push({ kind: "remove", path: service.file, what: `the login service of the ${what}` });
	return steps;
}

/** Said when nothing here keeps a login service: the person is given the command to start from their own service manager. */
export const NO_MANAGER = "Login services are set up with launchd on macOS and with the systemd user manager on Linux, and neither is here";

function linkBinaryAfter(state: State, answers: Answers): string | null {
	return state.link.binary ?? (answers.link_install === true ? join(state.home, ".cargo", "bin", "know-link") : null);
}

/** The answer that decides about each login service. */
export const SERVICE_ANSWER = { link: "link_service", curator: "curator_service", notify: "notify_service", handoff: "handoff_service" } as const satisfies Record<ServiceId, AnswerKey>;

/** The link's login service, running the reach the answers ask for with the build the plan leaves installed. */
function linkService(state: State, answers: Answers): Step[] {
	const binary = linkBinaryAfter(state, answers);
	const flags = linkFlags(wantedReach(state, answers), switchesAfter(state, answers));
	const { manager } = state;
	if (manager === null) return [{ kind: "manual", what: `${NO_MANAGER}. Start it from your own service manager: \`${commandLine(["know-link", "run", ...flags])}\`.` }];
	if (binary === null) return [{ kind: "manual", what: "`know-link` is not installed, so there is nothing for a login service to run: install it first (`know setup link`)." }];
	const command = linkServiceCommand(manager, binary, state.home, wantedReach(state, answers), switchesAfter(state, answers));
	const about = serviceAbout(manager, "know-link run", state.services.link.label, "know-link.log");
	return installService(state, manager, state.services.link, { what: "link endpoint", command, about, throttle: 10, desktop: false, outlived: false }, answers.link_install === true);
}

/** What `COMPOSE_FILE` in `.env` has to be for knowd to take the link endpoint or not, keeping every other line. */
export function envWith(env: string | null, files: readonly string[], attach: boolean): string {
	const base = files.length === 0 ? ["compose.yaml"] : files.filter(file => file !== COMPOSE_OVERLAY);
	const wanted = attach ? [...base, COMPOSE_OVERLAY] : base;
	const kept = (env ?? "").split("\n").filter(line => !line.startsWith("COMPOSE_FILE="));
	while (kept.at(-1) === "") kept.pop();
	// Plain `compose.yaml` is what compose reads without the variable.
	const line = wanted.length === 1 && wanted[0] === "compose.yaml" ? [] : [`COMPOSE_FILE=${wanted.join(":")}`];
	return [...kept, ...line, ""].join("\n");
}

function identity(state: State, answers: Answers): Step[] {
	return answers.user === undefined || answers.user === state.config.user.name ? [] : [{ kind: "config", key: "user.name", value: answers.user }];
}

function daemon(state: State, answers: Answers): Step[] {
	if (answers.daemon_start !== true || state.daemon.down === null) return [];
	if (state.repo === null) return [{ kind: "manual", what: "knowd does not answer, and no checkout of Know was found to start it from: run `docker compose up -d` in yours, or name it with --repo." }];
	const runtime = state.platform === "darwin" ? "`colima start`" : "`sudo systemctl enable --now docker`, for Docker Engine";
	return [{ kind: "run", argv: ["docker", "compose", "up", "-d"], cwd: state.repo, what: `start Postgres, Ollama and knowd (the container runtime must be up: ${runtime})` }];
}

function link(state: State, answers: Answers): Step[] {
	const steps: Step[] = [];
	if (answers.link_install === true) {
		if (state.repo === null || state.link.cargo === null) {
			const why = state.repo === null ? "no checkout of Know was found (name it with --repo)" : "`cargo` is not on PATH (install Rust from https://rustup.rs)";
			return [{ kind: "manual", what: `\`know-link\` is built from source, and ${why}. Then: \`cargo install --path link --locked\` in the checkout, and \`know setup link\` again.` }];
		}
		steps.push({ kind: "run", argv: [state.link.cargo, "install", "--path", join(state.repo, "link"), "--locked"], what: "build `know-link` and install it to ~/.cargo/bin (a few minutes the first time)" });
	}
	const reach = wantedReach(state, answers);
	const switches = switchesAfter(state, answers);
	const asked = answers.link_relays !== undefined || answers.link_lookup !== undefined || answers.link_port_mapping !== undefined || answers.link_local_discovery !== undefined;
	if (asked) {
		if (reach.lookup && reach.relays === "none") throw new AnswerError("`link_lookup` needs a relay (`link_relays: public` or relay URLs): what is published under an instance's id is the relay it is reached through.");
		const lacks = unsupported(reach, switches);
		if (lacks !== null) throw new AnswerError(`The installed \`know-link\`${state.link.version === null ? "" : ` (${state.link.version})`} ${lacks}. Reinstall it from the checkout first: answer \`link_install: on\`.`);
	}
	// With `link_service` answered, the services section writes the service, with this reach.
	if (answers.link_service === undefined && (asked || answers.link_install === true)) {
		const installed = state.services.link.content !== null && state.manager !== null;
		const changed = state.link.reach === null || JSON.stringify(reach) !== JSON.stringify(state.link.reach);
		if (installed) steps.push(...linkService(state, answers));
		else if (changed || state.link.running !== null) {
			const how = `\`${commandLine(["know-link", "run", ...linkFlags(reach, switches)])}\``;
			steps.push({ kind: "manual", what: `No login service runs the link endpoint, so its reach is whatever it is started with: ${state.link.running === null ? "start" : "stop the one that runs and start"} it with ${how}, or install the service (\`know setup services\`).` });
		}
	}
	if (answers.link_attach !== undefined && answers.link_attach !== state.attach.on) steps.push(...attach(state, answers, answers.link_attach));
	return steps;
}

function attach(state: State, answers: Answers, on: boolean): Step[] {
	if (state.repo === null) return [{ kind: "manual", what: "Attaching knowd to the link endpoint is a setting of the compose stack, and no checkout of Know was found: name it with --repo." }];
	const secret = join(state.home, ".know", "link", "knowd.secret");
	const starts = answers.link_service === "install" || state.services.link.loaded || state.link.running !== null;
	if (on && !state.link.secret && !starts) {
		return [{ kind: "manual", what: `knowd can take the link endpoint only once \`know-link run\` has run: it makes ${secret}, which the stack mounts. Start it (or install its login service), then run \`know setup link\` again.` }];
	}
	const steps: Step[] = [
		{
			kind: "write",
			path: join(state.repo, ".env"),
			content: envWith(state.attach.env, state.attach.files, on),
			mode: 0o644,
			what: on ? `name ${COMPOSE_OVERLAY}, which gives knowd the endpoint's secret (${secret}, read-only)` : `stop naming ${COMPOSE_OVERLAY}`,
		},
	];
	const recreate = ["docker", "compose", "up", "-d"];
	if (answers.stack_restart === true) {
		steps.push({ kind: "run", argv: recreate, cwd: state.repo, stack: true, what: "recreate knowd with the new setting: it is down for a few seconds and every agent reconnects", ...(on ? { needs: secret } : {}) });
	} else {
		steps.push({ kind: "manual", what: `The stack was not restarted. knowd ${on ? "takes" : "lets go of"} the link endpoint once you run \`${commandLine(recreate)}\` in ${state.repo}.` });
	}
	return steps;
}

function instance(state: State, answers: Answers): Step[] {
	const name = answers.instance_name;
	if (name === undefined || name === (state.link.name ?? state.knowd?.instance.name)) return [];
	const binary = linkBinaryAfter(state, answers);
	if (binary === null) return [{ kind: "manual", what: "The instance's name is kept by `know-link`, which is not installed: install it (`know setup link`), then `know-link name <name>`." }];
	return [{ kind: "run", argv: [binary, "name", name], what: "name this instance; a running endpoint tells knowd, which gives the name to peers" }];
}

export type DiscoveryChange = Omit<Extract<RequestInput, { op: "discovery.configure" }>, "op">;
export type PairingChange = Omit<Extract<RequestInput, { op: "pairing.configure" }>, "op">;

/** The answer that stands for a policy an automatically accepted instance is granted. */
export function autoGrantOf(policy: Policy | null): AutoGrant {
	if (policy === null) return "cleared";
	if (policy.contact && policy.tasks) return "contact-and-tasks";
	return policy.contact ? "contact" : "nothing";
}

function autoGrantChange(grant: AutoGrant): PairingChange["auto_grant"] {
	if (grant === "cleared") return null;
	// Everything the person did not ask for stays off: a peer granted nothing until a grant says otherwise.
	return { contact: grant !== "nothing", tasks: grant === "contact-and-tasks" };
}

/** Why what knowd keeps cannot be changed now, or null when it can (blind: it is up, and was not asked). */
function unreachable(state: State, what: string, section: string): Step | null {
	if (state.knowd !== null || state.daemon.down === null) return null;
	return { kind: "manual", what: `${what} is kept by knowd, which could not be asked: ${state.knowdWhy ?? "it did not answer"}. Run \`know setup ${section}\` again once it is up.` };
}

function discovery(state: State, answers: Answers): Step[] {
	const now = state.knowd;
	const asked =
		answers.discovery_default !== undefined ||
		answers.discovery_browse_mdns !== undefined ||
		answers.discovery_serves_hub !== undefined ||
		DISCOVERY_METHODS.some(({ method }) => answers[`discovery_${method}`] !== undefined || answers[`discovery_${method}_shows`] !== undefined);
	if (!asked) return [];
	const stopped = unreachable(state, "What this instance can be found by", "discovery");
	if (stopped !== null) return [stopped];
	const steps: Step[] = [];
	if (answers.discovery_default !== undefined) {
		const listed = answers.discovery_default === "listed";
		// Without knowd's answer nothing can be compared: what was asked for is sent as it stands.
		if (listed !== now?.listedDefault) steps.push({ kind: "knowd", request: "discovery-default", listed });
	}
	for (const { method, what } of DISCOVERY_METHODS) {
		const on = answers[`discovery_${method}`];
		const shows = answers[`discovery_${method}_shows`];
		const settings = now?.discovery.methods[method];
		const change: DiscoveryChange = { method };
		if (on !== undefined && on !== settings?.on) change.on = on;
		if (shows !== undefined) {
			if (shows.instance !== settings?.instance) change.instance = shows.instance;
			if (shows.people !== settings?.people) change.people = shows.people;
			if (shows.agents !== settings?.agents) change.agents = shows.agents;
		}
		// `method` alone changes nothing, and knowd refuses it.
		if (Object.keys(change).length === 1) continue;
		const told = [
			...(change.on === undefined ? [] : [change.on ? "can be found" : "cannot be found"]),
			...(shows === undefined || change.instance === undefined ? [] : [change.instance ? "shows its own card" : "does not show its own card"]),
			...(shows === undefined || change.people === undefined ? [] : [change.people ? "shows its people" : "does not show its people"]),
			...(change.agents === undefined ? [] : [change.agents === "none" ? "shows no agents" : change.agents === "all" ? "shows every agent" : "shows the agents you list"]),
		];
		steps.push({ kind: "knowd", request: "discovery", change, what: `${what}, this instance ${told.join(", ")}` });
	}
	const own: DiscoveryChange = {};
	if (answers.discovery_browse_mdns !== undefined && answers.discovery_browse_mdns !== now?.discovery.browse_mdns) own.browse_mdns = answers.discovery_browse_mdns;
	if (answers.discovery_serves_hub !== undefined && answers.discovery_serves_hub !== now?.discovery.serves_hub) own.serves_hub = answers.discovery_serves_hub;
	if (Object.keys(own).length > 0) {
		const told = [
			...(own.browse_mdns === undefined ? [] : [own.browse_mdns ? "looks for other instances on the local network" : "stops looking for instances on the local network"]),
			...(own.serves_hub === undefined ? [] : [own.serves_hub ? "is a directory for the instances linked with it" : "stops being a directory for the instances linked with it"]),
		];
		steps.push({ kind: "knowd", request: "discovery", change: own, what: `this instance ${told.join(", and ")}` });
	}
	return steps;
}

function pairing(state: State, answers: Answers): Step[] {
	const asked = answers.pairing_requests !== undefined || answers.pairing_confirm !== undefined || answers.pairing_auto_grant !== undefined;
	if (!asked) return [];
	const now = state.knowd?.pairing ?? null;
	const stopped = unreachable(state, "How requests to be linked are taken", "pairing");
	if (stopped !== null) return [stopped];
	const requests = answers.pairing_requests ?? now?.requests;
	const held = now === null ? null : autoGrantOf(now.auto_grant);
	const grant = answers.pairing_auto_grant ?? held;
	if (requests === "auto" && grant !== "contact" && grant !== "contact-and-tasks" && grant !== "nothing") {
		throw new AnswerError(
			"`pairing_requests: auto` lets in whoever asks to be linked, without anyone being told, so it has to say what they get: give `pairing_auto_grant` as well (`nothing` is a peer granted nothing until a grant says otherwise, which is the safest of them).",
		);
	}
	const change: PairingChange = {};
	if (requests !== undefined && requests !== now?.requests) change.requests = requests;
	if (answers.pairing_confirm !== undefined && answers.pairing_confirm !== now?.confirm) change.confirm = answers.pairing_confirm;
	// knowd refuses `auto` unless a grant is stored, so it goes with the change even when it is the one that is there.
	if (grant !== null && (grant !== held || (change.requests === "auto" && now?.auto_grant == null))) change.auto_grant = autoGrantChange(grant);
	if (Object.keys(change).length === 0) return [];
	const told = [
		...(change.requests === undefined
			? []
			: [
				change.requests === "ask"
					? "a request to be linked that carries no invite waits for you"
					: change.requests === "invite"
						? "only an invite or a pairing code links an instance; a request without one is turned away"
						: "ANY instance that asks to be linked is accepted at once, without anyone being told",
			]),
		...(change.confirm === undefined
			? []
			: [change.confirm ? "each request carries six digits, which you give the person asking and they enter" : "a request is no longer confirmed with digits you hand over"]),
		...(change.auto_grant === undefined || grant === null
			? []
			: [grant === "cleared" ? "nothing is granted automatically" : `one accepted that way is granted ${grant === "nothing" ? "nothing" : grant.replaceAll("-", " ")}`]),
	];
	return [{ kind: "knowd", request: "pairing", change, what: told.join("; ") }];
}

function notifications(state: State, answers: Answers): Step[] {
	const { notify, handoff } = state.config;
	if (answers.notify_backend === "command" && (answers.notify_command ?? notify.command) === null) {
		throw new AnswerError("The backend `command` needs `notify_command`: the command to run for each notification.");
	}
	return configSteps([
		["notify.backend", answers.notify_backend, notify.backend],
		["notify.command", answers.notify_command, notify.command],
		["handoff.command", answers.handoff_command, handoff.command],
	]);
}

type Scalar = string | number | boolean;

/** A step for each key whose wanted value is given and is not what applies now. */
function configSteps(pairs: readonly (readonly [key: string, wanted: Scalar | null | undefined, now: Scalar | null])[]): Step[] {
	return pairs.flatMap(([key, wanted, now]) => (wanted === undefined || wanted === null || wanted === now ? [] : [{ kind: "config" as const, key, value: wanted }]));
}

function curation(state: State, answers: Answers): Step[] {
	const now = state.config.curation;
	return configSteps([
		["curation.enabled", answers.curation, now.enabled],
		["curation.min_notes", answers.curation_min_notes, now.min_notes],
		["curation.max_wait", answers.curation_max_wait, now.max_wait],
	]);
}

/** The harness by its path when the configuration would only have its bare name: a login service has no PATH to find it on. */
function harnessPath(state: State, answers: Answers): string | undefined {
	const provider = answers.inference_provider ?? state.config.inference.provider;
	const command = answers.inference_command ?? state.config.inference.command;
	return provider === "omp" && !command.includes("/") && state.omp.harness !== null ? state.omp.harness : undefined;
}

function inference(state: State, answers: Answers, secrets: Secrets): Step[] {
	const now = state.config.inference;
	const provider = answers.inference_provider ?? now.provider;
	const given =
		answers.inference_provider !== undefined ||
		answers.inference_command !== undefined ||
		answers.inference_url !== undefined ||
		answers.inference_model !== undefined ||
		answers.inference_key_file !== undefined ||
		secrets.inferenceKey !== undefined;
	if (!given) return [];
	if (provider === "omp") {
		return configSteps([
			["inference.provider", answers.inference_provider, now.provider],
			["inference.command", answers.inference_command ?? (answers.inference_provider === "omp" ? harnessPath(state, answers) : undefined), now.command],
		]);
	}
	const missing = [(answers.inference_url ?? now.url) === null ? "`inference_url`" : null, (answers.inference_model ?? now.model) === null ? "`inference_model`" : null].filter(item => item !== null);
	if (missing.length > 0) throw new AnswerError(`The provider \`openai\` needs ${missing.join(" and ")}: the service's base URL (e.g. https://api.openai.com/v1) and the model to ask for.`);
	// A key that was given needs a file to go to: the one named, else the one configured, else one beside the configuration.
	const keyFile = answers.inference_key_file ?? now.key_file ?? (secrets.inferenceKey === undefined ? null : join(state.knowHome, "inference.key"));
	const steps = configSteps([
		["inference.provider", answers.inference_provider, now.provider],
		["inference.url", answers.inference_url, now.url],
		["inference.model", answers.inference_model, now.model],
		["inference.key_file", keyFile, now.key_file],
	]);
	if (secrets.inferenceKey !== undefined && keyFile !== null) {
		steps.push({ kind: "secret", path: expandHome(keyFile, state.home), secret: secrets.inferenceKey, what: "the service's key, readable by you only (mode 0600)" });
	} else if (!state.key.inEnv && (keyFile === null || state.key.path !== expandHome(keyFile, state.home) || state.key.mode === null)) {
		const where = keyFile === null ? "a file only you can read, named by `inference.key_file`" : expandHome(keyFile, state.home);
		steps.push({ kind: "manual", what: `No key was given, so the service is called without one. If it needs one: \`know setup inference\` and type it, or put it in ${where} (\`chmod 600\`), or in the variable ${now.key_env}.` });
	}
	return steps;
}

function suggestions(state: State, answers: Answers): Step[] {
	const now = state.config.suggest;
	return configSteps([
		["suggest.enabled", answers.suggestions, now.enabled],
		["suggest.min_similarity", answers.suggestions_min_similarity, now.min_similarity],
	]);
}

/** The starter types knowd lacks; all of them when knowd could not be asked. */
export function missingStarterTypes(state: State): string[] {
	const names = STARTER_TYPES.map(type => type.name);
	return state.knowd === null ? names : names.filter(name => !state.knowd?.types.includes(name));
}

function types(state: State, answers: Answers): Step[] {
	const names = missingStarterTypes(state);
	return answers.starter_types === true && names.length > 0 ? [{ kind: "knowd", request: "starter-types", names }] : [];
}

function extension(state: State, answers: Answers): Step[] {
	if (answers.extension === undefined) return [];
	const { harness, plugin } = state.omp;
	if (harness === null) return [{ kind: "manual", what: "The omp harness was not found, so its plugins cannot be changed from here. With omp installed: `omp plugin link <checkout>/extension`." }];
	if (answers.extension === "remove") return plugin === null ? [] : [{ kind: "run", argv: [harness, "plugin", "uninstall", PLUGIN], what: "omp sessions no longer load the Know extension" }];
	if (state.repo === null) return [{ kind: "manual", what: "No checkout of Know was found to link the extension from: name it with --repo, or `omp plugin link <checkout>/extension`." }];
	const source = join(state.repo, "extension");
	if (plugin !== null && plugin.target === source) return [];
	return [{ kind: "run", argv: [harness, "plugin", "link", source], what: "every omp session started from now on loads the Know extension and connects to knowd" }];
}

function tern(state: State, answers: Answers): Step[] {
	const choice = answers.tern_plugin;
	if (choice === undefined) return [];
	const plugin = state.ternPlugin;
	if (state.tern === null || plugin === null) throw new AnswerError("`tern_plugin` needs a Tern with plugin support on PATH.");
	if (plugin.copied) throw new AnswerError("Tern has a copy of the Know plugin. Setup only manages links. To switch, review the copy and remove it with `tern plugin remove know` first.");
	if (choice === "unlink") {
		return plugin.target === null ? [] : [{ kind: "run", argv: [state.tern, "plugin", "unlink", "know"], what: "remove the palette shortcuts; `know tern` still works" }];
	}
	if (plugin.source === null) throw new AnswerError("No Know checkout with the Tern plugin was found. Name one with --repo.");
	if (!plugin.runnable) throw new AnswerError("Put a build of `know` with `know tern` on PATH for the palette to run.");
	if (plugin.target === plugin.source && plugin.ready) return [];
	return [{ kind: "run", argv: [state.tern, "plugin", "link", plugin.source], what: "open Know or one of its pages in a new tab from Tern's command palette" }];
}

/**
 * The `handoff.command` that opens each handed-off session in a new Tern tab. A tab is started by
 * Tern's own session daemon, so nothing of the watcher's environment reaches it: the directory and
 * the project the hand-off names are handed over by name, and both programs are named by path,
 * since a login service has no PATH of yours to find them on.
 */
export function ternHandoff(tern: string, harness: string): string {
	return `${quote(tern)} new tab --cwd "$KNOW_HANDOFF_CWD" --keep-open -- /usr/bin/env KNOW_PROJECT="$KNOW_PROJECT" ${quote(harness)}`;
}

/** What a service of `know` needs named by its path, because a login service has no PATH of yours to find it on. */
function byPath(state: State, answers: Answers, id: KnowService): Step[] {
	const { harness } = state.omp;
	if (id === "curator") {
		const provider = answers.inference_provider ?? state.config.inference.provider;
		const command = answers.inference_command ?? state.config.inference.command;
		const found = harnessPath(state, answers);
		// Unless the inference section of this same plan already names it.
		if (found !== undefined) return answers.inference_provider === "omp" ? [] : [{ kind: "config", key: "inference.command", value: found }];
		if (provider !== "omp" || command.includes("/")) return [];
		return [{ kind: "manual", what: `The curator's service has no PATH to find the omp harness \`${command}\` on, and it was not found here: once omp is installed, \`know config set --global inference.command <path>\`.` }];
	}
	if (id === "handoff" && (answers.handoff_command ?? state.config.handoff.command) === "omp") {
		if (harness !== null) return [{ kind: "config", key: "handoff.command", value: quote(harness) }];
		return [{ kind: "manual", what: "The hand-off watcher's service has no PATH to find `omp` on, and it was not found here: once it is installed, `know config set --global handoff.command <path>`." }];
	}
	return [];
}

function knowService(state: State, answers: Answers, id: KnowService): Step[] {
	const { what, words, throttle, log, desktop, outlived } = KNOW_SERVICES[id];
	const typed = `know ${words.join(" ")}`;
	const { manager } = state;
	if (manager === null) return [{ kind: "manual", what: `${NO_MANAGER}. Start the ${what} from your own service manager: \`${typed}\`.` }];
	if (state.know === null) return [{ kind: "manual", what: `\`know\` is not on PATH, so there is nothing for the ${what}'s login service to run: link \`dist/know\` into a directory on PATH (docs/cli.md, "Building it").` }];
	if (id !== "curator" && !state.know[id]) {
		return [{ kind: "manual", what: `The \`know\` at ${state.know.path} has no \`${typed}\`: build the current one (docs/cli.md, "Building it"), then \`know setup services\`.` }];
	}
	const service = state.services[id];
	const spec: ServiceSpec = { what, command: knowServiceCommand(manager, state.know.path, state.home, id), about: serviceAbout(manager, typed, service.label, log), throttle, desktop, outlived };
	return [...byPath(state, answers, id), ...installService(state, manager, service, spec)];
}

function services(state: State, answers: Answers): Step[] {
	const steps: Step[] = [];
	if (answers.link_service === "install") steps.push(...linkService(state, answers));
	if (answers.link_service === "remove") steps.push(...removeService(state, state.services.link, "link endpoint"));
	for (const id of ["curator", "notify", "handoff"] as const) {
		const wanted = answers[SERVICE_ANSWER[id]];
		if (wanted === "install") steps.push(...knowService(state, answers, id));
		if (wanted === "remove") steps.push(...removeService(state, state.services[id], KNOW_SERVICES[id].what));
	}
	return steps;
}

/** What each section makes of the answers, by the section's id. A section that only reports has none. */
export const PLANNERS: Readonly<Record<string, (state: State, answers: Answers, secrets: Secrets) => Step[]>> = {
	identity,
	daemon,
	link,
	instance,
	discovery,
	pairing,
	notifications,
	curation,
	inference,
	suggestions,
	types,
	extension,
	tern,
	services,
};

/**
 * Everything the answers ask for that is not so already, in the order it is done: section by
 * section, a restart of the stack last (the endpoint it attaches to is started before).
 */
export function buildPlan(state: State, answers: Answers, secrets: Secrets, sections: readonly string[]): Action[] {
	const actions = sections.flatMap(section => (PLANNERS[section]?.(state, answers, secrets) ?? []).map(step => ({ ...step, section })));
	const isStack = (action: Action): boolean => action.kind === "run" && action.stack === true;
	return [...actions.filter(action => !isStack(action)), ...actions.filter(isStack)];
}

/** Where the copy of a file goes before one run of the wizard changes it. */
export function backupPath(state: State, stamp: string, path: string): string {
	return join(state.knowHome, "backups", `setup-${stamp}`, basename(path));
}
