/**
 * The sections of `know setup`, in the order they are gone through. One entry is everything a
 * section is: what it is about, how to report its state (`check`), what to ask (`ask`), and, by
 * its id in `plan.ts`, what its answers turn into. A feature that needs setting up is added here.
 */
import { join } from "node:path";
import { STARTER_TYPES } from "../starter.ts";
import { AnswerError, type AnswerKey, type Answers, type ServiceChoice, setAnswer } from "./answers.ts";
import { commandLine, KNOW_SERVICES, linkFlags, missingStarterTypes, SERVICE_ANSWER, Secret, type Secrets, switchesAfter, wantedReach } from "./plan.ts";
import { isCurrent, type LinkSwitches, type Reach, SERVICE_IDS, type Service, type ServiceId, type State } from "./state.ts";
import type { Ui } from "./ui.ts";

/**
 * `ok`: set up and working. `off`: a feature that is not in use, which is a choice. `info`: a
 * fact. `warn`: works, but not as it should for long. `problem`: does not work; `--check` fails on it.
 */
export type Level = "ok" | "off" | "info" | "warn" | "problem";

export interface Finding {
	level: Level;
	text: string;
	/** What to do about it. */
	fix?: string;
}

export interface Section {
	id: string;
	title: string;
	/** The choice, in one or two plain sentences. */
	about: string;
	check(state: State): Finding[];
	/** Asks the person and records what they decided. A section that only reports has none. */
	ask?(state: State, ui: Ui, answers: Answers, secrets: Secrets): Promise<void>;
}

const ok = (text: string): Finding => ({ level: "ok", text });
const off = (text: string, fix?: string): Finding => ({ level: "off", text, fix });
const info = (text: string): Finding => ({ level: "info", text });
const warn = (text: string, fix?: string): Finding => ({ level: "warn", text, fix });
const problem = (text: string, fix?: string): Finding => ({ level: "problem", text, fix });

/** Asks for one answer as text, re-asking until it is a value the answer takes. */
async function askText(ui: Ui, answers: Answers, key: AnswerKey, question: string, now: string | null): Promise<void> {
	const scratch: Answers = {};
	const typed = await ui.text(question, now, value => {
		try {
			setAnswer(scratch, key, value);
			return null;
		} catch (err) {
			if (err instanceof AnswerError) return err.message;
			throw err;
		}
	});
	if (typed !== undefined && typed !== now) Object.assign(answers, scratch);
}

/** Asks yes or no with what is on now as the default; the answer when it differs, else undefined. */
async function askToggle(ui: Ui, question: string, now: boolean): Promise<boolean | undefined> {
	const wanted = await ui.yes(question, now);
	return wanted === now ? undefined : wanted;
}

function reachLines(reach: Reach): Finding[] {
	return [
		reach.localDiscovery
			? ok("local network (mDNS): on (`--local-discovery`). The instance's id and local addresses are announced to the network the machine is on: anyone there can see that a Know instance is there, and peers find it without being given an address.")
			: off("local network (mDNS): not turned on for the endpoint. It announces nothing and looks for nobody there unless knowd asks it to: a peer on the same network needs an address to find this instance."),
		reach.relays === "none"
			? off("relays: none. The endpoint connects to no server on the internet: only peers that can route to this machine's addresses reach it.")
			: ok(`relays: ${reach.relays === "public" ? "the public relays of number 0 (n0.computer)" : reach.relays.join(", ")}. Whoever has this instance's id and its relay can dial it from anywhere; the relay's operator sees which instances talk, not what they say.`),
		reach.lookup ? ok("lookup by id: on. The relay this instance is at is published under its id (dns.iroh.link): whoever has the id can find it and see that it is up.") : off("lookup by id: off. An address must carry where to dial."),
		reach.portMapping ? ok("port mapping: on. The router is asked to forward a UDP port from the internet to this machine.") : off("port mapping: off. Nothing is asked of the router."),
	];
}

/** How a build with those switches differs from the checkout's, which turns every way of being found or reached on by name. */
function olderBuild(switches: LinkSwitches): string[] {
	return [
		...(switches.relays === "opt-out" ? ["uses the public relays and lookup by id unless told `--no-relay --no-lookup`"] : []),
		...(switches.mdns === "opt-out" ? ["announces itself on the local network (mDNS) unless told `--no-local-discovery`"] : []),
		...(switches.mdns === "always" ? ["always announces itself on the local network (mDNS)"] : []),
		...(switches.portMapping ? [] : ["has no port mapping"]),
	];
}

function serviceFindings(service: Service, what: string, state: State): Finding[] {
	if (state.platform !== "darwin") return [info(`${what}: login services are set up for macOS (launchd) only; on this system use your own service manager.`)];
	if (service.content === null && !service.loaded) return [off(`${what}: no login service (${service.plist} is not there).`)];
	const runs = service.command === null ? "" : `\n  runs: ${service.command}`;
	if (service.content === null) return [warn(`${what}: launchd has ${service.label} loaded, but its file ${service.plist} is gone: it will not come back at the next login.${runs}`, "`know setup services` installs it again.")];
	if (!service.loaded) return [problem(`${what}: ${service.plist} is installed but launchd has not loaded it.${runs}`, `launchctl bootstrap gui/${state.uid} ${service.plist}`)];
	if (service.pid === null) return [problem(`${what}: loaded, but not running right now: launchd starts it again, and its log says why it stopped.${runs}`)];
	return [ok(`${what}: login service ${service.label}, running (pid ${service.pid}).${runs}`)];
}

const IDENTITY: Section = {
	id: "identity",
	title: "Who you are",
	about: "Know needs one name for you. The `know` command and the web UI act as that person, and every agent you start says it works for them, so others can tell what you wrote from what an agent wrote.",
	check: state => [
		state.config.user.name === null
			? problem(`\`user.name\` is not set in ${state.configFile}: nothing connects to knowd without it.`, "`know setup identity`, or `know config set --global user.name <name>`.")
			: ok(`You are user/${state.config.user.name}.`),
		...state.problems.map(found => warn(`${found.source}: ${found.key === null ? "" : `\`${found.key}\`: `}${found.message} (ignored)`)),
	],
	ask: async (state, ui, answers) => {
		await askText(ui, answers, "user", "Your name (lowercase letters, digits, `.`, `_` or `-`)", state.config.user.name);
	},
};

const DAEMON: Section = {
	id: "daemon",
	title: "knowd",
	about: "knowd is the daemon that holds the knowledge base. It runs with Postgres and Ollama as a compose stack, and everything else connects to it.",
	check: state => {
		if (state.daemon.down !== null) {
			const start = state.repo === null ? "`docker compose up -d` in your checkout of Know" : `\`docker compose up -d\` in ${state.repo}`;
			return [problem(`knowd does not answer at ${state.daemon.url}: ${state.daemon.down}.`, `${start}. The container runtime has to be up first (\`colima start\`; \`brew services start colima\` starts it at login).`)];
		}
		return [
			ok(`knowd answers at ${state.daemon.url}.`),
			...(state.daemon.compose === null ? [] : [info(`compose services running${state.repo === null ? "" : ` (${state.repo})`}: ${state.daemon.compose.join(", ") || "none"}.`)]),
		];
	},
	ask: async (state, ui, answers) => {
		if (state.daemon.down === null) {
			ui.say("knowd is up: nothing to decide here.");
			return;
		}
		if (state.repo === null) {
			ui.say("No checkout of Know was found to start it from. Start it yourself (`docker compose up -d` in the checkout), or run `know setup --repo <dir>`.");
			return;
		}
		if (await ui.yes(`Start it when the changes are applied? This runs \`docker compose up -d\` in ${state.repo}.`, false)) answers.daemon_start = true;
	},
};

function attachFinding(state: State): Finding {
	if (state.knowd?.instance.linked === true) return ok(`knowd has taken the endpoint${state.attach.on ? " (.env names compose.link.yaml)" : ""}.`);
	if (state.attach.on) {
		return state.knowd === null
			? info(".env names compose.link.yaml, so knowd is set to take the endpoint; whether it has could not be asked.")
			: problem(".env names compose.link.yaml, but knowd says no endpoint is attached.", "Is `know-link run` up (`know-link status`)? Was the stack recreated after .env changed (`docker compose up -d`)?");
	}
	return off("knowd is not set to take the endpoint: compose.link.yaml is not named in the checkout's .env.", "`know setup link`.");
}

const LINK: Section = {
	id: "link",
	title: "Link endpoint",
	about: "`know-link` is a small program on this machine that connects this instance to other instances (yours on another machine, or a colleague's). Without it everything works, but alone. With nothing turned on it announces nothing and contacts no server: a peer reaches it at an address it was given. Each way of being found or reached beyond that is a choice of its own.",
	check: state => {
		const { link } = state;
		if (link.binary === null || link.switches === null) return [off("`know-link` is not installed: this instance cannot be linked with others.", "`know setup link` builds it from the checkout (needs Rust).")];
		const findings: Finding[] = [ok(`\`know-link\`${link.version === null ? "" : ` ${link.version}`} is installed at ${link.binary}.`)];
		if (!isCurrent(link.switches)) {
			findings.push(warn(`It is an older build than the checkout's source, which turns every way of being found or reached on by name: this one ${olderBuild(link.switches).join(", ")}.`, "`know setup link` reinstalls it from the checkout."));
		}
		findings.push(link.running === null ? off("The endpoint is not running.", "`know-link run`, or its login service (`know setup services`).") : ok(`The endpoint is running (pid ${link.running.pid}) as ${link.running.name}; knowd: ${link.running.knowd}.`));
		if (link.reach !== null) findings.push(...reachLines(link.reach));
		const lan = link.running?.lan ?? null;
		if (lan !== null && lan.unavailable !== null) findings.push(warn(`local network (mDNS): asked for, and not done: ${lan.unavailable}.`));
		else if (lan !== null && lan.mdns !== "off") {
			const does = lan.mdns === "announce" ? "announces itself on the local network and looks for others there" : "looks for other instances on the local network and announces nothing of itself";
			findings.push(info(`right now it ${does}${lan.knowd && link.reach?.localDiscovery !== true ? ", because knowd asked it to" : ""}: ${lan.seen} seen.`));
		}
		if (link.running !== null && link.running.relays.length > 0) findings.push(info(`connected to the relay ${link.running.relays.join(", ")}.`));
		findings.push(attachFinding(state));
		return findings;
	},
	ask: async (state, ui, answers) => {
		const { link } = state;
		if (link.switches === null || !isCurrent(link.switches)) {
			ui.say(link.switches === null ? "`know-link` is not installed." : "The installed `know-link` is older than the checkout's.");
			if (state.repo === null) ui.say("No checkout of Know was found to build it from (`know setup --repo <dir>`).");
			else if (link.cargo === null) ui.say("Building it needs Rust (`cargo`), which is not on PATH: https://rustup.rs");
			else if (await ui.yes(`Build and install it from ${state.repo}? This runs \`cargo install\` and takes a few minutes.`, false)) answers.link_install = true;
			if (link.switches === null && answers.link_install !== true) return;
		}
		const now = wantedReach(state, answers);
		const switches = switchesAfter(state, answers);
		if (switches.mdns === "always") ui.say("The installed `know-link` always announces itself on the local network (mDNS); the newer one asks.");
		else {
			answers.link_local_discovery = await askToggle(
				ui,
				"Local network: have the endpoint announce this instance's id and local addresses by mDNS, and look for peers there? Anyone on the same network can then see that a Know instance is here, and peers there find it without being given an address. Without it, the endpoint does there only what knowd asks of it.",
				now.localDiscovery,
			);
		}
		const relays = await ui.pick<"none" | "public" | "custom">(
			"Relays: servers the endpoint stays connected to, through which it can be dialled from outside your network.",
			[
				{ value: "none", label: "none: no server on the internet is contacted. Only peers that can route to this machine reach it." },
				{ value: "public", label: "public: the relays of number 0 (n0.computer). Whoever has your instance's id and relay can dial it from anywhere; the operator sees which instances talk, not what they say." },
				{ value: "custom", label: "your own: relay URLs you name. The same, with an operator you choose." },
			],
			now.relays === "none" || now.relays === "public" ? now.relays : "custom",
		);
		if (relays === "custom") await askText(ui, answers, "link_relays", "Relay URLs, separated by commas", Array.isArray(now.relays) ? now.relays.join(",") : null);
		else if (relays !== undefined && relays !== now.relays) answers.link_relays = relays;
		if ((answers.link_relays ?? now.relays) !== "none") {
			answers.link_lookup = await askToggle(ui, "Lookup by id: publish the relay this instance is at under its id (at dns.iroh.link, run by number 0) and find others the same way? Whoever has the id can then find the instance and see that it is up.", now.lookup);
		}
		if (!switches.portMapping) ui.say("The installed `know-link` has no port mapping; the newer one does.");
		else answers.link_port_mapping = await askToggle(ui, "Port mapping: ask your router (UPnP, PCP, NAT-PMP) to forward a UDP port from the internet to this machine? That makes it directly reachable from outside.", now.portMapping);
		const attach = await askToggle(ui, "Have knowd take the endpoint? This names compose.link.yaml in the checkout's .env, which mounts the endpoint's secret into knowd. Without it the endpoint runs but knowd does not use it.", state.attach.on);
		if (attach !== undefined) {
			answers.link_attach = attach;
			ui.say("That takes effect when the compose stack is recreated: knowd is down for a few seconds and every connected agent reconnects.");
			if (await ui.yes("Recreate the stack (`docker compose up -d`) when the changes are applied? If not, the command is left to you.", false)) answers.stack_restart = true;
		}
	},
};

const INSTANCE: Section = {
	id: "instance",
	title: "This instance's name",
	about: "The name other instances see this one called, in their list of peers and in addresses. It is a label: what identifies the instance is its key.",
	check: state => {
		const name = state.link.name ?? state.knowd?.instance.name ?? null;
		const id = state.link.running?.id ?? state.knowd?.instance.id ?? null;
		if (name === null) return [off("No name yet: the instance gets one (the machine's) when `know-link` first runs.")];
		return [ok(`This instance is called ${name}.`), ...(id === null ? [] : [info(`id: ${id}`)])];
	},
	ask: async (state, ui, answers) => {
		await askText(ui, answers, "instance_name", "Name of this instance", state.link.name ?? state.knowd?.instance.name ?? null);
	},
};

const DISCOVERY: Section = {
	id: "discovery",
	title: "Discovery",
	about: "What linked instances may see of your agents and people. Being listed lets a peer see that an agent exists, what it is for and whether it is busy, and ask to contact it; it grants nothing, and you still answer each request.",
	check: state => {
		const findings: Finding[] = [];
		if (state.knowd === null) findings.push(info(`The default for your agents could not be read: ${state.knowdWhy}.`));
		else {
			findings.push(
				state.knowd.listedDefault
					? ok("Your agents and people are listed to linked instances unless hidden one by one (`know discovery`).")
					: off("Your agents and people are hidden from linked instances unless published one by one (`know discovery publish`)."),
				info(`${state.knowd.listed} of ${state.knowd.principals} agents and people are listed right now.`),
			);
		}
		findings.push(
			info("by address: always. A `know://` address (`know instance url`) can be handed out; it grants nothing."),
			info("by a linked instance: what is listed above, to instances you have linked with."),
			info(`on the local network (mDNS) and by id: properties of the link endpoint${state.link.reach === null ? "" : ` (mDNS ${state.link.reach.localDiscovery ? "on" : "off"}, lookup by id ${state.link.reach.lookup ? "on" : "off"})`}; set them in the link section.`),
			info("through a hub's directory: not available yet."),
		);
		return findings;
	},
	ask: async (state, ui, answers) => {
		const now = state.knowd === null ? null : state.knowd.listedDefault ? "listed" : "hidden";
		const chosen = await ui.pick<"hidden" | "listed">(
			"The default for agents and people with no setting of their own:",
			[
				{ value: "hidden", label: "hidden: a linked instance sees only what you publish, one principal at a time." },
				{ value: "listed", label: "listed: every agent you start shows up for linked instances, with its description and state." },
			],
			now,
		);
		if (chosen !== undefined && chosen !== now) answers.discovery_default = chosen;
	},
};

const PAIRING: Section = {
	id: "pairing",
	title: "Pairing",
	about: "How another instance becomes a peer of this one. Being found is not being paired: a peer is an instance you accepted.",
	check: () => [
		info("with an invite: `know invite` makes an address that carries a key; whoever opens it with `know connect` is linked with what the invite grants."),
		info("by request: an address without a key makes a request, which waits until you answer it (`know contacts`). Nothing is accepted automatically, and there is no setting that would."),
	],
};

/** What shows a notification with the backend that is set, and whether that is there. */
function notifierFinding(state: State): Finding {
	const { backend, command } = state.config.notify;
	const { terminalNotifier, osascript } = state.notifiers;
	const fix = "`know setup notifications`.";
	switch (backend) {
		case "none":
			return off("Nothing is shown when something arrives for you (`notify.backend` is `none`); it waits in your inbox.");
		case "command":
			return command === null ? problem("`notify.backend` is `command`, and no `notify.command` is set.", fix) : ok(`A notification runs your command: ${command}`);
		case "terminal-notifier":
			return terminalNotifier === null ? problem("`notify.backend` is `terminal-notifier`, which is not installed (`brew install terminal-notifier`).", fix) : ok(`A notification is shown by terminal-notifier (${terminalNotifier}).`);
		case "osascript":
			return osascript === null ? problem("`notify.backend` is `osascript`, which this system does not have.", fix) : ok("A notification is shown by macOS itself (`osascript`).");
		case "auto":
			if (command !== null) return ok(`A notification runs your command: ${command}`);
			if (terminalNotifier !== null) return ok(`A notification is shown by terminal-notifier (${terminalNotifier}), which was found on PATH.`);
			if (osascript !== null) return ok("A notification is shown by macOS itself (`osascript`); terminal-notifier is not installed.");
			return warn("Nothing here can show a notification: neither terminal-notifier nor `osascript` is on this system, and no `notify.command` is set.", fix);
	}
}

const NOTIFICATIONS: Section = {
	id: "notifications",
	title: "Notifications and hand-off",
	about: "How you learn that something arrived for you (a message, a request), and what starts an agent session when you hand a message to a new one. Both are done by programs on this machine that have to be running: `know notify` and `know handoff --watch` (see the login services).",
	check: state => {
		const findings = [notifierFinding(state), info(`A message handed to a new session starts it with: ${state.config.handoff.command} "<brief>"`)];
		const lacks = state.know === null ? ["`know notify`", "`know handoff`"] : [...(state.know.notify ? [] : ["`know notify`"]), ...(state.know.handoff ? [] : ["`know handoff`"])];
		if (lacks.length > 0) {
			const which = state.know === null ? "There is no `know` on PATH" : `The \`know\` on PATH (${state.know.path}) is a build without ${lacks.join(" and ")}`;
			findings.push(off(`${which}: until there is, what is set here has no effect.`, 'Build the current `know` (docs/cli.md, "Building it").'));
		}
		return findings;
	},
	ask: async (state, ui, answers) => {
		const { notify, handoff } = state.config;
		const { terminalNotifier, osascript } = state.notifiers;
		const chosen = await ui.pick<typeof notify.backend>(
			"How a notification is shown:",
			[
				{ value: "auto", label: `auto: your own command when one is set, else terminal-notifier when it is installed (${terminalNotifier === null ? "not here" : "it is"}), else macOS's own notification.` },
				{ value: "terminal-notifier", label: "terminal-notifier: that program only; a failure is reported instead of trying another way." },
				{ value: "osascript", label: `osascript: macOS's own \`display notification\`${osascript === null ? " (not on this system)" : ""}.` },
				{ value: "command", label: "command: a command of your own, run for each notification." },
				{ value: "none", label: "none: nothing is shown. What arrives still waits in your inbox." },
			],
			notify.backend,
		);
		if (chosen !== undefined && chosen !== notify.backend) answers.notify_backend = chosen;
		const backend = chosen ?? notify.backend;
		if (backend === "command" || (backend === "auto" && notify.command !== null)) {
			await askText(ui, answers, "notify_command", "Your command (run through `sh -c`; it gets KNOW_NOTIFY_TITLE and KNOW_NOTIFY_BODY in its environment, and the notification as JSON on standard input)", notify.command);
		}
		await askText(ui, answers, "handoff_command", "The command that starts an agent session for a handed-off message (the brief is appended as one argument)", handoff.command);
	},
};

const CURATION: Section = {
	id: "curation",
	title: "Curation",
	about: "Agents jot down notes as they work. Curation is a background pass that reads the pending notes and turns them into proper entries, merges them into existing ones, or discards them. It runs when `know curate --watch` is running (see the login services) and enough notes wait.",
	check: state => {
		const { curation } = state.config;
		if (!curation.enabled) return [off("Curation is off: notes wait until someone runs `know curate` or resolves them by hand.")];
		return [ok(`Curation is on: a pass starts when ${curation.min_notes} notes wait, or when one has waited ${curation.max_wait}; it acts as ${curation.agent}.`)];
	},
	ask: async (state, ui, answers) => {
		const { curation } = state.config;
		answers.curation = await askToggle(ui, "Turn pending notes into knowledge automatically?", curation.enabled);
		if (!(answers.curation ?? curation.enabled)) return;
		await askText(ui, answers, "curation_min_notes", "Start a pass when this many notes wait", String(curation.min_notes));
		await askText(ui, answers, "curation_max_wait", "Or when one note has waited this long (30m, 6h, 2d)", curation.max_wait);
	},
};

function keyFinding(state: State): Finding {
	const { inference } = state.config;
	if (state.key.inEnv) return ok(`key: in the environment variable ${inference.key_env}.`);
	if (state.key.path === null) return warn(`key: none. $${inference.key_env} is not set and there is no \`inference.key_file\`; the service is called without a key.`, "`know setup inference`.");
	if (state.key.mode === null) return problem(`key: \`inference.key_file\` names ${state.key.path}, which is not there.`, "`know setup inference` writes it.");
	if ((state.key.mode & 0o077) !== 0) return problem(`key: ${state.key.path} is readable by others (mode ${state.key.mode.toString(8)}).`, `chmod 600 ${state.key.path}`);
	return ok(`key: in ${state.key.path} (mode 600).`);
}

const INFERENCE: Section = {
	id: "inference",
	title: "Inference",
	about: "What does the thinking for curation. `omp` starts a headless session of the omp harness on this machine, with whatever model it is set up with. `openai` calls a service with an OpenAI-compatible API, which is sent the notes it works on.",
	check: state => {
		const { inference } = state.config;
		if (inference.provider === "omp") {
			const fix = "Install omp, or `know setup inference` to name it or choose another provider.";
			if (state.omp.command === null) return [problem(`provider omp: the harness \`${inference.command}\` is not ${inference.command.includes("/") ? "there" : "on PATH"}.`, fix)];
			if (inference.command.includes("/")) return [ok(`provider omp: the harness at ${state.omp.command}.`)];
			const service = state.services.curator.content !== null || state.services.curator.loaded;
			const text = `provider omp: the harness \`${inference.command}\`, found on PATH at ${state.omp.command}.`;
			return [service ? warn(`${text} The curator's login service has no PATH to find it on.`, "`know setup inference` names it by its path.") : ok(text)];
		}
		return [
			inference.url === null || inference.model === null
				? problem(`provider openai: ${inference.url === null ? "`inference.url`" : "`inference.model`"} is not set.`, "`know setup inference`.")
				: ok(`provider openai: ${inference.model} at ${inference.url}.`),
			keyFinding(state),
		];
	},
	ask: async (state, ui, answers, secrets) => {
		const { inference } = state.config;
		const chosen = await ui.pick<"omp" | "openai">(
			"Provider:",
			[
				{ value: "omp", label: `omp: the harness on this machine${state.omp.harness === null ? " (not found here)" : ` (found at ${state.omp.harness})`}. Notes go where its model is.` },
				{ value: "openai", label: "openai: a service with an OpenAI-compatible API (URL, model and key). Notes are sent to it." },
			],
			inference.provider,
		);
		if (chosen !== undefined && chosen !== inference.provider) answers.inference_provider = chosen;
		if ((chosen ?? inference.provider) === "omp") {
			const found = state.omp.harness;
			if (found !== null && inference.command !== found && (await ui.yes(`Name the harness by its path (${found})? A login service has no PATH to find \`${inference.command}\` on.`, !inference.command.includes("/")))) {
				answers.inference_command = found;
			}
			return;
		}
		await askText(ui, answers, "inference_url", "Base URL of the service (e.g. https://api.openai.com/v1)", inference.url);
		await askText(ui, answers, "inference_model", "Model", inference.model);
		const keyFile = inference.key_file ?? join(state.knowHome, "inference.key");
		await askText(ui, answers, "inference_key_file", "File to keep the key in (created for you only, mode 0600; the key is never written to the configuration)", keyFile);
		const key = (await ui.secret(`The key (not shown as you type; Enter leaves ${state.key.mode === null ? "it unset" : "the file as it is"})`)).trim();
		if (key !== "") secrets.inferenceKey = new Secret(key);
	},
};

const SUGGESTIONS: Section = {
	id: "suggestions",
	title: "Suggestions at prompt time",
	about: "When you send a prompt in an omp session, the extension can look up entries close to what you wrote and tell the agent they exist, so it reads what is known before it works it out again. Nothing is shown below the threshold.",
	check: state => {
		const { suggest } = state.config;
		return [suggest.enabled ? ok(`Suggestions are on: up to ${suggest.max} entries at least ${suggest.min_similarity} similar to the prompt.`) : off("Suggestions are off.")];
	},
	ask: async (state, ui, answers) => {
		const { suggest } = state.config;
		answers.suggestions = await askToggle(ui, "Suggest matching entries when you send a prompt?", suggest.enabled);
		if (answers.suggestions ?? suggest.enabled) await askText(ui, answers, "suggestions_min_similarity", "How similar an entry has to be, from 0 to 1 (higher: fewer, closer)", String(suggest.min_similarity));
	},
};

const STARTER_NAMES = STARTER_TYPES.map(type => type.name).join(", ");

const TYPES: Section = {
	id: "types",
	title: "Starter types",
	about: `Every entry has a type that says what fields it holds. The starter types (${STARTER_NAMES}) are a small general set to record with from the first day. A type of the same name that is already there is left as it is.`,
	check: state => {
		if (state.knowd === null) return [info(`Which types knowd has could not be read: ${state.knowdWhy}.`)];
		const missing = missingStarterTypes(state);
		return [missing.length === 0 ? ok(`knowd has all the starter types (${state.knowd.types.length} types in all).`) : off(`knowd lacks ${missing.join(", ")}.`, "`know setup types`, or `know types starter` in a project.")];
	},
	ask: async (state, ui, answers) => {
		const missing = missingStarterTypes(state);
		if (state.knowd !== null && missing.length === 0) {
			ui.say("They are all there: nothing to decide here.");
			return;
		}
		if (await ui.yes(`Define ${state.knowd === null ? "the ones knowd lacks" : missing.join(", ")}?`, false)) answers.starter_types = true;
	},
};

const EXTENSION: Section = {
	id: "extension",
	title: "omp extension",
	about: "The extension gives agents in omp sessions the Know tools and gives you the `/know` commands. Linked as a plugin, every omp session loads it; otherwise it is loaded for one run with `omp -e <checkout>/extension`.",
	check: state => {
		const { harness, plugin } = state.omp;
		if (harness === null) return [off("The omp harness was not found on this machine.")];
		if (plugin === null) return [off(`omp (${harness}) has no Know plugin: sessions load the extension only when started with \`-e\`.`, "`know setup extension`.")];
		const source = state.repo === null ? null : join(state.repo, "extension");
		const findings = [plugin.enabled ? ok(`omp loads the Know extension in every session: ${plugin.path}${plugin.target === null ? "" : ` -> ${plugin.target}`}.`) : warn(`The Know plugin is installed (${plugin.path}) but disabled.`, "`omp plugin enable @know/extension`.")];
		if (source !== null && plugin.target !== null && plugin.target !== source) findings.push(info(`It is linked from another checkout than this one (${source}).`));
		return findings;
	},
	ask: async (state, ui, answers) => {
		if (state.omp.harness === null) {
			ui.say("omp is not installed here: nothing to decide.");
			return;
		}
		const chosen = await ui.pick<"link" | "remove">(
			"The Know extension in omp:",
			[
				{ value: "link", label: `link: every omp session loads it${state.repo === null ? "" : ` from ${join(state.repo, "extension")}`}.` },
				{ value: "remove", label: "remove: sessions load it only when started with `-e`." },
			],
			state.omp.plugin === null ? "remove" : "link",
		);
		if (chosen !== undefined) answers.extension = chosen;
	},
};

async function askService(ui: Ui, service: Service, what: string, runs: string): Promise<ServiceChoice | undefined> {
	const there = service.content !== null || service.loaded;
	return await ui.pick<ServiceChoice>(
		`The ${what}:`,
		[
			{ value: "install", label: `install: ${runs}. It runs from login until logout and is started again whenever it stops.${there ? " (The one that is there is rewritten and restarted only if something changed.)" : ""}` },
			{ value: "remove", label: there ? "remove: stop it and delete its file." : "none: leave it not installed." },
		],
		there ? "install" : "remove",
	);
}

/** What each login service is called and runs, as the person is told. */
const SERVICE_TEXT: Record<ServiceId, { what: string; runs: string }> = {
	link: { what: "link endpoint", runs: "`know-link run`, with the reach chosen in the link section" },
	curator: { what: KNOW_SERVICES.curator.what, runs: "`know curate --watch`, which turns pending notes into knowledge" },
	notify: { what: KNOW_SERVICES.notify.what, runs: "`know notify`, which shows a notification when something arrives for you" },
	handoff: { what: KNOW_SERVICES.handoff.what, runs: "`know handoff --watch`, which starts the agent session for a message you hand to a new one" },
};

/** Whether the `know` on PATH has the command a service runs. The link's is another program. */
function runnable(state: State, id: ServiceId): boolean {
	return id === "link" || id === "curator" || (state.know !== null && state.know[id]);
}

const SERVICES: Section = {
	id: "services",
	title: "Login services",
	about: "Some programs are meant to run all the time: the link endpoint, the curator, the notifier and the hand-off watcher. A login service starts one when you log in and again whenever it stops. Without it, you start the program yourself when you want it.",
	check: state => {
		const findings = SERVICE_IDS.flatMap(id => {
			const service = state.services[id];
			if (!runnable(state, id) && service.content === null && !service.loaded) return [off(`${SERVICE_TEXT[id].what}: no login service, and the \`know\` on PATH has no command for one to run yet.`)];
			return serviceFindings(service, SERVICE_TEXT[id].what, state);
		});
		const { switches, reach } = state.link;
		const passed = [...(state.services.link.command ?? "").matchAll(/(?<=\s)--[a-z][a-z-]*/g)].map(match => match[0]);
		const unknown = switches === null ? [] : passed.filter(flag => !switches.flags.includes(flag));
		if (unknown.length > 0) {
			findings.push(problem(`The link's service passes ${unknown.map(flag => `\`${flag}\``).join(", ")}, which the installed \`know-link\` does not have: it will not start.`, "`know setup services` rewrites it."));
		}
		if (reach !== null && switches !== null && state.services.link.content === null && state.link.running !== null) {
			findings.push(info(`The endpoint was started by hand; as a service it would run \`${commandLine(["know-link", "run", ...linkFlags(reach, switches)])}\`.`));
		}
		return findings;
	},
	ask: async (state, ui, answers) => {
		if (state.platform !== "darwin") {
			ui.say("Login services are set up for macOS (launchd) only. On this system, start the programs from your own service manager.");
			return;
		}
		for (const id of SERVICE_IDS) {
			const service = state.services[id];
			const { what, runs } = SERVICE_TEXT[id];
			if (!runnable(state, id) && service.content === null && !service.loaded) {
				ui.say(`The ${what} is not offered: the \`know\` on PATH has no command for it to run yet.`);
				continue;
			}
			answers[SERVICE_ANSWER[id]] = await askService(ui, service, what, runs);
		}
	},
};

export const SECTIONS: readonly Section[] = [IDENTITY, DAEMON, LINK, INSTANCE, DISCOVERY, PAIRING, NOTIFICATIONS, CURATION, INFERENCE, SUGGESTIONS, TYPES, EXTENSION, SERVICES];
