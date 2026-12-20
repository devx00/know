/** What `know setup` finds on the machine before it asks anything. Reading it changes nothing. */
import { join } from "node:path";
import { type Config, type ConfigProblem, isRecord, loadConfig } from "@know/config";
import type { DiscoverySettings, InstanceInfo, PairingSettings } from "@know/protocol";
import type { Host } from "./host.ts";

/** How far the link endpoint can be found and reached; each part is a flag of `know-link run`. */
export interface Reach {
	relays: "none" | "public" | string[];
	lookup: boolean;
	portMapping: boolean;
	localDiscovery: boolean;
}

/**
 * Which switches a build of `know-link run` has. The endpoint's defaults were tightened over
 * time, and the build on a machine may be any of them.
 */
export interface LinkSwitches {
	/** Relays and lookup by id: turned on by name (`--public-relays`, `--lookup`), or on unless turned off (`--no-relay`, `--no-lookup`). */
	relays: "opt-in" | "opt-out";
	/** mDNS: on with `--local-discovery`, on unless `--no-local-discovery`, or on with no switch at all. */
	mdns: "opt-in" | "opt-out" | "always";
	portMapping: boolean;
	/** Every flag `know-link run --help` names. */
	flags: string[];
}

/** The build of the checkout's source: nothing is on unless turned on by name. */
export const CURRENT_SWITCHES: LinkSwitches = {
	relays: "opt-in",
	mdns: "opt-in",
	portMapping: true,
	flags: ["--public-relays", "--relay", "--lookup", "--port-mapping", "--local-discovery"],
};

export function isCurrent(switches: LinkSwitches): boolean {
	return switches.relays === "opt-in" && switches.mdns === "opt-in" && switches.portMapping;
}

/** The switches of the build whose `run --help` says `help`. */
export function switchesOf(help: string): LinkSwitches {
	const flags = [...new Set([...help.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map(match => match[0]))];
	const has = (flag: string): boolean => flags.includes(flag);
	return {
		relays: has("--public-relays") ? "opt-in" : "opt-out",
		mdns: has("--local-discovery") ? "opt-in" : has("--no-local-discovery") ? "opt-out" : "always",
		portMapping: has("--port-mapping"),
		flags,
	};
}

/** What an endpoint of that build does when started without options. */
export function defaultReach(switches: LinkSwitches): Reach {
	const open = switches.relays === "opt-out";
	return { relays: open ? "public" : "none", lookup: open, portMapping: false, localDiscovery: switches.mdns !== "opt-in" };
}

/**
 * The programs meant to run from login until logout, each as a login service of that label: a
 * launchd job on macOS, a systemd user unit `<label>.service` on Linux.
 */
export const SERVICE_LABELS = { link: "dev.know.link", curator: "dev.know.curate", notify: "dev.know.notify", handoff: "dev.know.handoff" } as const;
export type ServiceId = keyof typeof SERVICE_LABELS;
export const SERVICE_IDS: readonly ServiceId[] = ["link", "curator", "notify", "handoff"];
export const PLUGIN = "@know/extension";

/** What keeps the login services of the logged-in user: launchd on macOS, the systemd user manager on Linux. */
export type ServiceManager = "launchd" | "systemd";

/** A login service of the logged-in user. */
export interface Service {
	label: string;
	/** Where its file is, installed or not: a launchd plist on macOS, a systemd unit elsewhere. */
	file: string;
	content: string | null;
	/** Whether the service manager starts it at login: loaded into launchd, enabled in systemd. */
	loaded: boolean;
	pid: number | null;
	/**
	 * systemd: not running, and about to be started again (`activating`, while `Restart=` waits).
	 * A unit that stopped otherwise stays stopped until the next login. launchd keeps a loaded job
	 * running by itself, so this is false there.
	 */
	restarting: boolean;
	/** The command the installed file runs. */
	command: string | null;
}

export interface State {
	platform: NodeJS.Platform;
	home: string;
	knowHome: string;
	uid: number;
	repo: string | null;
	/** What keeps login services here; null when nothing this wizard knows does. */
	manager: ServiceManager | null;
	/** What applies outside any project: defaults, the global file, the environment. */
	config: Config;
	configFile: string;
	problems: ConfigProblem[];
	daemon: {
		url: string;
		/** Why `/healthz` did not answer; null when knowd is up. */
		down: string | null;
		/** The compose services that are running; null when that could not be asked. */
		compose: string[] | null;
	};
	/**
	 * What knowd says about itself; null when it is down or there is no `user.name` to ask as, and
	 * `knowdWhy` says which. `listed`: how many of its `principals` linked instances may see.
	 */
	knowd: {
		instance: InstanceInfo;
		listedDefault: boolean;
		listed: number;
		principals: number;
		types: string[];
		discovery: DiscoverySettings;
		pairing: PairingSettings;
	} | null;
	knowdWhy: string | null;
	link: {
		binary: string | null;
		version: string | null;
		/** Null when `know-link` is not installed. */
		switches: LinkSwitches | null;
		/**
		 * The id and name of the running endpoint, and what it is attached to; null when none runs.
		 * `lan`: what it does on the local network right now, which the current build reports apart
		 * from what it was started with, because knowd can ask for it too; null from older builds.
		 */
		running: { id: string; name: string; pid: number; relays: string[]; knowd: string; lan: LanStatus | null } | null;
		name: string | null;
		/** Whether the endpoint has ever run: only then is there a secret for knowd to mount. */
		secret: boolean;
		/** Null when no endpoint runs and no service says how one would. */
		reach: Reach | null;
		cargo: string | null;
	};
	attach: {
		env: string | null;
		/** What `COMPOSE_FILE` in the checkout's `.env` names. */
		files: string[];
		on: boolean;
	};
	omp: {
		/** The omp harness, by PATH or one of the places it is installed to. */
		harness: string | null;
		/** The program `inference.command` names, when it is there: the path it gives, or where PATH has that name. */
		command: string | null;
		plugin: { path: string; target: string | null; enabled: boolean } | null;
	};
	key: { path: string | null; mode: number | null; inEnv: boolean };
	/** The `know` program a login service would start, and whether that build has the commands two of the services run. */
	know: { path: string; notify: boolean; handoff: boolean } | null;
	/**
	 * What a notification can be shown with, found as `know notify` finds it: a login service has
	 * no PATH of yours, so a program installed by Homebrew is looked for where Homebrew puts it.
	 */
	notifiers: { terminalNotifier: Notifier; osascript: Notifier; busctl: Notifier };
	/** The `tern` program, which can open a terminal for a session that a login service starts; null when it is not on PATH. */
	tern: string | null;
	/** Null when Tern is absent or cannot report its plugins directory. */
	ternPlugin: { source: string | null; target: string | null; copied: boolean; ready: boolean; runnable: boolean } | null;
	services: Record<ServiceId, Service>;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter(item => typeof item === "string") : []);

/** A path that starts with `~/`, as the configuration writes one, on this machine. */
export function expandHome(path: string, home: string): string {
	return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** The `http` address of knowd's health check, from the WebSocket URL clients are configured with. */
export function healthUrl(daemonUrl: string): string {
	const url = new URL(daemonUrl);
	return `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}/healthz`;
}

/** The values clap reads as "off" from the variable of a switch. */
const FALSEY = ["", "n", "no", "f", "false", "off", "0"];

/**
 * The words of a line of a systemd unit as systemd hands them on: quotes and backslash escapes
 * undone, `%%` and `$$` single again. Other specifiers (`%h`) are left as they are.
 */
function unitWords(line: string): string[] {
	const words: string[] = [];
	let word: string | null = null;
	let quote: string | null = null;
	for (let at = 0; at < line.length; at++) {
		const char = line.charAt(at);
		if (quote === null && /\s/.test(char)) {
			if (word !== null) words.push(word);
			word = null;
			continue;
		}
		word ??= "";
		if (char === "\\" && at + 1 < line.length) word += line.charAt(++at);
		else if (quote === null && (char === '"' || char === "'")) quote = char;
		else if (char === quote) quote = null;
		else if ((char === "%" || char === "$") && line.charAt(at + 1) === char) word += line.charAt(at++);
		else word += char;
	}
	if (word !== null) words.push(word);
	return words;
}

/**
 * What the file of a login service runs, and the variables it sets for it: a launchd plist or a
 * systemd unit. `command` is the command as the file writes it, which is what a rewrite compares;
 * `flags` is the same with a unit's quoting undone, which is what its flags are read from.
 * Comments do not count: the plist this repository ships explains itself with an example of the
 * variables, in a comment.
 */
function serviceParts(content: string): { command: string | null; flags: string; variable(name: string): string | undefined } {
	if (content.includes("<plist")) {
		const live = content.replace(/<!--[\s\S]*?-->/g, "");
		const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(live)?.[1];
		// The `sh -c` command of a plist written by Know: the last string of its `ProgramArguments`.
		const last = args === undefined ? undefined : [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].at(-1)?.[1];
		const command = last === undefined ? null : last.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
		return { command, flags: command ?? "", variable: name => new RegExp(`<key>${name}</key>\\s*<string>([^<]*)</string>`).exec(live)?.[1] };
	}
	const live = content
		.split("\n")
		.filter(line => !/^\s*[#;]/.test(line))
		.join("\n");
	const command = [...live.matchAll(/^ExecStart=(.*)$/gm)].at(-1)?.[1]?.trim() || null;
	// `Environment=` takes assignments separated by spaces, each quoted or not; the last one of a name wins.
	const assignments = [...live.matchAll(/^Environment=(.*)$/gm)].flatMap(match => unitWords(match[1] ?? ""));
	return {
		command,
		flags: command === null ? "" : unitWords(command).join(" "),
		variable: name => assignments.findLast(assignment => assignment.startsWith(`${name}=`))?.slice(name.length + 1),
	};
}

/** The reach the flags and `KNOW_LINK_*` variables of a link service's file ask for, from a build with those switches. */
export function reachOfService(content: string, switches: LinkSwitches): Reach {
	const { flags: command, variable } = serviceParts(content);
	const has = (flag: string, name: string): boolean => {
		const value = variable(name);
		return new RegExp(`(^|\\s)${flag}(\\s|$)`).test(command) || (value !== undefined && !FALSEY.includes(value.trim().toLowerCase()));
	};
	const custom = [...command.matchAll(/--relay[ =](\S+)/g)].flatMap(match => (match[1] ?? "").split(","));
	custom.push(...(variable("KNOW_LINK_RELAY") ?? "").split(",").filter(Boolean));
	const named = has("--public-relays", "KNOW_LINK_PUBLIC_RELAYS") || switches.relays === "opt-out";
	const relays = has("--no-relay", "KNOW_LINK_NO_RELAY") ? "none" : custom.length > 0 ? custom : named ? "public" : "none";
	return {
		relays,
		lookup: relays !== "none" && (switches.relays === "opt-in" ? has("--lookup", "KNOW_LINK_LOOKUP") : !has("--no-lookup", "KNOW_LINK_NO_LOOKUP")),
		portMapping: switches.portMapping && has("--port-mapping", "KNOW_LINK_PORT_MAPPING"),
		localDiscovery:
			switches.mdns === "opt-in" ? has("--local-discovery", "KNOW_LINK_LOCAL_DISCOVERY") : switches.mdns === "always" || !has("--no-local-discovery", "KNOW_LINK_NO_LOCAL_DISCOVERY"),
	};
}

/** The command the file of a login service runs: the `sh -c` command of a plist, the `ExecStart=` of a unit. Null for a file that is neither. */
export function serviceCommand(content: string): string | null {
	return serviceParts(content).command;
}

/**
 * What keeps login services here, and where it reads them from: launchd on macOS; on Linux the
 * systemd user manager, when it answers, from the directory of its own unit path that is in the
 * home directory. That follows the manager's environment rather than this shell's, which may name
 * another `XDG_CONFIG_HOME`.
 */
async function serviceManager(host: Host): Promise<{ manager: ServiceManager | null; dir: string }> {
	const fallback = host.platform === "darwin" ? join(host.home, "Library", "LaunchAgents") : join(host.home, ".config", "systemd", "user");
	if (host.platform === "darwin") return { manager: "launchd", dir: fallback };
	if (host.platform !== "linux") return { manager: null, dir: fallback };
	// A system without systemd, a container, or a login it does not manage has nothing that would keep a service running.
	const answered = await host.look(["systemctl", "--user", "show", "--property=UnitPath", "--value"]);
	if (answered === null || answered.code !== 0) return { manager: null, dir: fallback };
	const own = answered.stdout.split(/\s+/).find(dir => dir.startsWith(`${host.home}/`) && dir.endsWith("/systemd/user"));
	return { manager: "systemd", dir: own ?? fallback };
}

async function service(host: Host, manager: ServiceManager | null, dir: string, label: string): Promise<Service> {
	const file = join(dir, host.platform === "darwin" ? `${label}.plist` : `${label}.service`);
	const content = host.read(file);
	const command = content === null ? null : serviceCommand(content);
	if (manager === "launchd") {
		const printed = await host.look(["launchctl", "print", `gui/${host.uid}/${label}`]);
		const loaded = printed !== null && printed.code === 0;
		const pid = loaded ? /^\s*pid = (\d+)/m.exec(printed.stdout)?.[1] : undefined;
		return { label, file, content, loaded, pid: pid === undefined ? null : Number(pid), restarting: false, command };
	}
	if (manager === "systemd") {
		const shown = await host.look(["systemctl", "--user", "show", `${label}.service`, "--property=UnitFileState,ActiveState,MainPID"]);
		const value = (key: string): string | undefined => (shown === null || shown.code !== 0 ? undefined : new RegExp(`^${key}=(.*)$`, "m").exec(shown.stdout)?.[1]);
		const active = value("ActiveState");
		const pid = active === "active" ? Number(value("MainPID")) : 0;
		return { label, file, content, loaded: value("UnitFileState") === "enabled", pid: pid > 0 ? pid : null, restarting: active === "activating", command };
	}
	return { label, file, content, loaded: false, pid: null, restarting: false, command };
}

/** What a running endpoint does on the local network (mDNS), whoever asked for it. */
export interface LanStatus {
	mdns: "off" | "listen" | "announce";
	/** Whether knowd asked for it, beside or instead of `--local-discovery`. */
	knowd: boolean;
	/** Why it does less than was asked. */
	unavailable: string | null;
	/** How many other endpoints it sees there. */
	seen: number;
}

function lanOfStatus(status: Record<string, unknown>): LanStatus | null {
	const local = isRecord(status.exposure) ? status.exposure.local_discovery : null;
	if (!isRecord(local)) return null;
	return {
		mdns: local.mdns === "announce" || local.mdns === "listen" ? local.mdns : "off",
		knowd: local.knowd === "announce" || local.knowd === "listen",
		unavailable: typeof local.unavailable === "string" ? local.unavailable : null,
		seen: typeof local.seen === "number" ? local.seen : 0,
	};
}

/** The reach a running endpoint was started with, as it reports it (`exposure`, which the oldest builds do not have). */
function reachOfStatus(status: Record<string, unknown>): Reach | null {
	const exposure = status.exposure;
	if (!isRecord(exposure) || !isRecord(exposure.relay)) return null;
	const use = exposure.relay.use;
	const local = exposure.local_discovery;
	return {
		relays: use === "public" ? "public" : use === "custom" ? strings(exposure.relay.urls) : "none",
		lookup: exposure.lookup === true,
		portMapping: exposure.port_mapping === true,
		// The current build says in `flag` whether it was started with `--local-discovery`. The build before it reported one word, `unavailable` being asked for and refused by the network.
		localDiscovery: isRecord(local) ? local.flag === true : local !== "off",
	};
}

async function link(host: Host, installed: Service): Promise<State["link"]> {
	const binary = host.which("know-link") ?? (host.mode(join(host.home, ".cargo", "bin", "know-link")) === null ? null : join(host.home, ".cargo", "bin", "know-link"));
	const secret = host.mode(join(host.home, ".know", "link", "knowd.secret")) !== null;
	const cargo = host.which("cargo");
	if (binary === null) return { binary, version: null, switches: null, running: null, name: null, secret, reach: null, cargo };
	const version = (await host.look([binary, "--version"]))?.stdout.trim().replace(/^know-link\s+/, "") || null;
	const help = (await host.look([binary, "run", "--help"]))?.stdout ?? "";
	const switches = switchesOf(help);
	const reported = await host.look([binary, "status", "--json"]);
	const status = reported !== null && reported.code === 0 ? parseJson(reported.stdout) : null;
	let running: State["link"]["running"] = null;
	let reach = installed.content === null ? null : reachOfService(installed.content, switches);
	if (isRecord(status) && typeof status.id === "string") {
		const knowd = isRecord(status.knowd) ? `${String(status.knowd.url)} ${String(status.knowd.state)}` : "unknown";
		running = { id: status.id, name: String(status.name ?? ""), pid: Number(status.pid ?? 0), relays: strings(status.relays), knowd, lan: lanOfStatus(status) };
		reach = reachOfStatus(status) ?? reach;
	}
	// `know-link name` opens the state directory, and makes it when it is not there: only asked once the endpoint has run.
	const name = running?.name ?? (secret ? (await host.look([binary, "name"]))?.stdout.trim() || null : null);
	return { binary, version, switches, running, name, secret, reach, cargo };
}

function attach(host: Host): State["attach"] {
	const env = host.repo === null ? null : host.read(join(host.repo, ".env"));
	const value = env === null ? undefined : /^COMPOSE_FILE=(.*)$/m.exec(env)?.[1];
	const files = value === undefined ? [] : value.trim().split(":").filter(Boolean);
	return { env, files, on: files.includes("compose.link.yaml") };
}

async function omp(host: Host): Promise<Omit<State["omp"], "command">> {
	const places = [join(host.home, "Library", "Application Support", "Tern", "omp", "bin", "omp"), join(host.home, ".omp", "bin", "omp"), join(host.home, ".bun", "bin", "omp"), join(host.home, ".local", "bin", "omp")];
	const harness = host.which("omp") ?? places.find(place => host.mode(place) !== null) ?? null;
	if (harness === null) return { harness, plugin: null };
	const listed = await host.look([harness, "plugin", "list", "--json"]);
	const parsed = listed !== null && listed.code === 0 ? parseJson(listed.stdout) : null;
	const found = isRecord(parsed) && Array.isArray(parsed.npm) ? parsed.npm.filter(isRecord).find(plugin => plugin.name === PLUGIN) : undefined;
	if (found === undefined || typeof found.path !== "string") return { harness, plugin: null };
	const target = (await host.look(["readlink", found.path]))?.stdout.trim() || null;
	return { harness, plugin: { path: found.path, target, enabled: found.enabled !== false } };
}

async function ternPlugin(host: Host, tern: string, runnable: boolean): Promise<State["ternPlugin"]> {
	const result = await host.look([tern, "plugin", "dir", "--json"]);
	const location = result?.code === 0 ? parseJson(result.stdout) : null;
	if (!isRecord(location) || typeof location.dir !== "string") return null;
	// `plugin list` reports readiness but not whether the package is linked or copied.
	const target = host.read(join(location.dir, "know.path"))?.trim() ?? null;
	const copied = host.mode(join(location.dir, "know")) !== null;
	const source = host.repo === null ? null : join(host.repo, "tern");
	const available = source !== null && host.mode(join(source, "plugin.toml")) !== null && host.mode(join(source, "window.luau")) !== null;
	let ready = false;
	if (target !== null || copied) {
		const listed = await host.look([tern, "plugin", "list", "--json"]);
		const list = listed === null ? null : parseJson(listed.stdout);
		ready = isRecord(list) && Array.isArray(list.plugins) && list.plugins.some(p => isRecord(p) && p.id === "know" && p.status === "ready" && p.window === true);
	}
	return { source: available ? source : null, target, copied, ready, runnable };
}

async function knowd(host: Host, config: Config, down: string | null, user: string | null): Promise<Pick<State, "knowd" | "knowdWhy">> {
	if (down !== null) return { knowd: null, knowdWhy: "knowd is not reachable" };
	if (user === null) return { knowd: null, knowdWhy: "there is no `user.name` to ask knowd as" };
	try {
		const client = await host.knowd(config.daemon.url, user);
		try {
			const instance = await client.request({ op: "instance.get" });
			const cards = await client.request({ op: "discovery.list" });
			const types = await client.request({ op: "type.list" });
			return {
				knowd: {
					instance,
					listedDefault: cards.listed_default,
					listed: cards.cards.filter(card => card.listed ?? cards.listed_default).length,
					principals: cards.cards.length,
					types: types.map(type => type.name),
					discovery: await client.request({ op: "discovery.settings" }),
					pairing: await client.request({ op: "pairing.settings" }),
				},
				knowdWhy: null,
			};
		} finally {
			client.close();
		}
	} catch (err) {
		return { knowd: null, knowdWhy: err instanceof Error ? err.message : String(err) };
	}
}

/** Where a program that shows a notification is: as a login service finds it, and as your shell does. */
export interface Notifier {
	/** Null when a login service would not find it. */
	service: string | null;
	/** Where your shell finds it, when that is somewhere a login service does not look. */
	shell: string | null;
}

/**
 * What `know notify` looks through for the program that shows a notification: what launchd and
 * the systemd user manager give a job, and where Homebrew installs one. A login service has
 * neither your PATH nor your shell's, so what it uses is what is found here, not what your
 * terminal happens to have.
 */
export const NOTIFIER_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/homebrew/bin", "/usr/local/bin"];

function notifier(host: Host, name: string): Notifier {
	const service = NOTIFIER_PATH.map(dir => join(dir, name)).find(path => host.mode(path) !== null) ?? null;
	const shell = host.which(name);
	return { service, shell: shell === null || shell === service ? null : shell };
}

/**
 * What the machine looks like now. `asUser`: ask knowd as that person instead of the one the
 * configuration names, for a run that is about to set `user.name` to it.
 */
export async function probe(host: Host, asUser?: string): Promise<State> {
	// From the root, so that no project's configuration is read as the machine's.
	const loaded = loadConfig({ cwd: "/", env: host.env });
	const { config } = loaded;
	const down = await host.unhealthy(healthUrl(config.daemon.url));
	const ps = host.repo === null ? null : await host.look(["docker", "compose", "ps", "--services", "--status", "running"], host.repo);
	const { manager, dir } = await serviceManager(host);
	const linkService = await service(host, manager, dir, SERVICE_LABELS.link);
	const know = host.which("know");
	const tern = host.which("tern");
	const has = async (command: string): Promise<boolean> => know !== null && (await host.look([know, command, "--help"]))?.code === 0;
	const keyPath = config.inference.key_file === null ? null : expandHome(config.inference.key_file, host.home);
	return {
		platform: host.platform,
		home: host.home,
		knowHome: host.knowHome,
		uid: host.uid,
		repo: host.repo,
		manager,
		config,
		configFile: join(host.knowHome, "config.yaml"),
		problems: loaded.problems,
		daemon: { url: config.daemon.url, down, compose: ps !== null && ps.code === 0 ? ps.stdout.split("\n").filter(Boolean) : null },
		...(await knowd(host, config, down, asUser ?? config.user.name)),
		link: await link(host, linkService),
		attach: attach(host),
		omp: {
			...(await omp(host)),
			command: config.inference.command.includes("/")
				? host.mode(expandHome(config.inference.command, host.home)) === null
					? null
					: expandHome(config.inference.command, host.home)
				: host.which(config.inference.command),
		},
		key: { path: keyPath, mode: keyPath === null ? null : host.mode(keyPath), inEnv: (host.env[config.inference.key_env] ?? "").trim() !== "" },
		know: know === null ? null : { path: know, notify: await has("notify"), handoff: await has("handoff") },
		notifiers: {
			terminalNotifier: notifier(host, "terminal-notifier"),
			osascript: host.platform === "darwin" ? notifier(host, "osascript") : { service: null, shell: null },
			busctl: host.platform === "linux" ? notifier(host, "busctl") : { service: null, shell: null },
		},
		tern,
		ternPlugin: tern === null ? null : await ternPlugin(host, tern, await has("tern")),
		services: {
			link: linkService,
			curator: await service(host, manager, dir, SERVICE_LABELS.curator),
			notify: await service(host, manager, dir, SERVICE_LABELS.notify),
			handoff: await service(host, manager, dir, SERVICE_LABELS.handoff),
		},
	};
}
