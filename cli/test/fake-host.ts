/**
 * A machine for `know setup` to work on that is not this one: a home directory and a checkout
 * under one root, and stand-ins for the programs the wizard starts (launchctl or systemctl,
 * cargo, know-link, omp, docker) that record what they were asked and remember its effect, so
 * that a second run finds what the first one left. Files are real, and only under the root.
 */
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DiscoveryMethodSettings, DiscoverySettings, PairingSettings, Policy, Principal, RequestInput, Results } from "@know/protocol";
import type { Host, Knowd, Ran } from "../src/setup/host.ts";
import { STARTER_TYPES } from "../src/starter.ts";

/** `know-link run --help` of the three builds there have been, as far as the wizard reads it: the flags. */
export const LINK_HELP = {
	current: "Options:\n      --home <DIR>\n      --knowd <URL>\n      --local-discovery\n      --public-relays\n      --relay <URL>\n      --lookup\n      --port-mapping\n      --bind <ADDR>\n",
	announcing: "Options:\n      --home <DIR>\n      --knowd <URL>\n      --public-relays\n      --relay <URL>\n      --lookup\n      --port-mapping\n      --no-local-discovery\n      --bind <ADDR>\n",
	oldest: "Options:\n      --home <DIR>\n      --knowd <URL>\n      --relay <URL>\n      --no-relay\n      --no-lookup\n      --bind <ADDR>\n",
} as const;

/** What the stand-in programs remember. */
export interface Machine {
	/** macOS, where launchd keeps the login services, or Linux, where the systemd user manager does. */
	platform: "darwin" | "linux";
	/** Linux: whether the systemd user manager answers `systemctl --user`. */
	systemd: boolean;
	/** `run --help` of the installed `know-link`; null when it is not installed. */
	linkHelp: string | null;
	linkName: string;
	/** The login services that are running, by label, with their process ids: loaded launchd jobs, active systemd units. */
	loaded: Record<string, number>;
	/** The systemd units that are enabled, by label. */
	enabled: string[];
	/** The directory the Know plugin of omp is linked from; null when there is none. */
	plugin: string | null;
	composeUp: boolean;
	/** Whether cargo and omp are on PATH. */
	cargo: boolean;
	omp: boolean;
	/** Where terminal-notifier is: nowhere, where Homebrew puts it, or only somewhere your shell has on PATH. */
	terminalNotifier: "none" | "homebrew" | "elsewhere";
	/** Whether Tern's `tern` is on PATH. */
	tern: boolean;
	/** Which of the commands that came later the `know` on PATH has. */
	knowCommands: string[];
	/** What knowd asked the endpoint to do on the local network, whatever it was started with. */
	knowdMdns: "off" | "listen" | "announce";
}

export const FRESH: Machine = {
	platform: "darwin",
	systemd: true,
	linkHelp: null,
	linkName: "sandbox.local",
	loaded: {},
	enabled: [],
	plugin: null,
	composeUp: true,
	cargo: true,
	omp: true,
	terminalNotifier: "none",
	tern: false,
	knowCommands: ["notify", "handoff"],
	knowdMdns: "off",
};

export interface Recorded {
	argv: string[];
	cwd?: string;
}

export interface FakeOptions {
	/** Everything the fake machine has is under this directory. */
	root: string;
	/** What the machine starts as when the root holds none yet. */
	machine?: Partial<Machine>;
	env?: Record<string, string | undefined>;
	/** knowd: a real one, or `memoryKnowd`. */
	knowd: Host["knowd"];
	unhealthy: Host["unhealthy"];
	now?: Date;
}

export interface Fake {
	host: Host;
	/** The commands that would have changed the machine, in order. */
	commands: Recorded[];
	machine(): Machine;
	home: string;
	repo: string;
}

const UID = 501;

function refused(code: number, stderr: string): Ran {
	return { code, stdout: "", stderr };
}

const DONE: Ran = { code: 0, stdout: "", stderr: "" };

export function fakeHost(options: FakeOptions): Fake {
	const root = resolve(options.root);
	const home = join(root, "home");
	const repo = join(root, "checkout");
	const memory = join(root, "machine.json");
	const log = join(root, "commands.log");
	const bin = join(root, "bin");
	const linkBinary = join(home, ".cargo", "bin", "know-link");
	const pluginPath = join(home, ".omp", "plugins", "node_modules", "@know", "extension");
	const inside = (path: string): string => {
		const full = resolve(path);
		if (full !== root && !full.startsWith(`${root}/`)) throw new Error(`the fake machine was asked to touch ${full}, which is outside ${root}`);
		return full;
	};
	const put = (path: string, content: string): void => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
	};
	if (!existsSync(memory)) {
		put(memory, JSON.stringify({ ...FRESH, ...options.machine }, null, 2));
		// What makes a directory a checkout of Know, as far as the wizard looks.
		put(join(repo, "compose.yaml"), "# stand-in\nservices: {}\n");
		put(join(repo, "compose.link.yaml"), "# stand-in\nservices: {}\n");
		put(join(repo, "link", "Cargo.toml"), "# stand-in\n");
		put(join(repo, "extension", "package.json"), "{}\n");
		put(join(home, ".local", "bin", "know"), "stand-in\n");
		if (options.machine?.linkHelp != null) put(linkBinary, "stand-in\n");
	}
	// Trusted: this file wrote it.
	const read = (): Machine => JSON.parse(readFileSync(memory, "utf8")) as Machine;
	const change = (edit: (machine: Machine) => void): void => {
		const machine = read();
		edit(machine);
		writeFileSync(memory, JSON.stringify(machine, null, 2));
	};
	const programs = (): Record<string, string> => {
		const machine = read();
		return {
			know: join(home, ".local", "bin", "know"),
			docker: join(bin, "docker"),
			...(machine.platform === "darwin" ? { launchctl: "/bin/launchctl", osascript: "/usr/bin/osascript" } : { systemctl: "/usr/bin/systemctl", busctl: "/usr/bin/busctl" }),
			...(machine.terminalNotifier === "none"
				? {}
				: { "terminal-notifier": machine.terminalNotifier === "homebrew" ? "/opt/homebrew/bin/terminal-notifier" : join(home, "bin", "terminal-notifier") }),
			...(machine.cargo ? { cargo: join(bin, "cargo") } : {}),
			...(machine.omp ? { omp: join(bin, "omp") } : {}),
			...(machine.tern ? { tern: join(bin, "tern") } : {}),
			...(machine.linkHelp === null ? {} : { "know-link": linkBinary }),
		};
	};
	const is = (program: string | undefined, name: string): boolean => program !== undefined && basename(program) === name;
	const unitFile = (label: string): string => join(home, ".config", "systemd", "user", `${label}.service`);
	const linkCommand = (): string => {
		const plist = join(home, "Library", "LaunchAgents", "dev.know.link.plist");
		const unit = unitFile("dev.know.link");
		if (existsSync(plist)) return readFileSync(plist, "utf8").replace(/<!--[\s\S]*?-->/g, "");
		return existsSync(unit) ? readFileSync(unit, "utf8").replace(/^#.*$/gm, "") : "";
	};
	/** The label of `<label>.service`, as systemctl is given a unit. */
	const unitLabel = (name: string | undefined): string => basename(name ?? "", ".service");
	const linkStatus = (machine: Machine): Ran => {
		const pid = machine.loaded["dev.know.link"];
		if (pid === undefined) return refused(1, "know-link: no endpoint is running");
		const command = linkCommand();
		const relay = command.includes("--public-relays") ? { use: "public" } : /--relay (\S+)/.test(command) ? { use: "custom", urls: (/--relay (\S+)/.exec(command)?.[1] ?? "").split(",") } : { use: "off" };
		const flag = command.includes("--local-discovery");
		// The current build reports what it was started with (`flag`) apart from what it does; the one before it, one word.
		const local =
			machine.linkHelp === LINK_HELP.current
				? { mdns: flag ? "announce" : machine.knowdMdns, flag, knowd: machine.knowdMdns === "off" ? null : machine.knowdMdns, data: null, unavailable: null, seen: 0 }
				: command.includes("--no-local-discovery")
					? "off"
					: "on";
		const status = {
			pid,
			id: "d0".repeat(32),
			name: machine.linkName,
			exposure: { relay, lookup: command.includes("--lookup"), port_mapping: command.includes("--port-mapping"), local_discovery: local },
			relays: [],
			hints: ["192.168.1.20:7576"],
			peers: [],
			knowd: { url: "ws://127.0.0.1:7575/link", state: "connecting" },
		};
		// The oldest build reported no `exposure`.
		return { code: 0, stdout: JSON.stringify(machine.linkHelp === LINK_HELP.oldest ? { ...status, exposure: undefined } : status), stderr: "" };
	};
	const look = (argv: readonly string[]): Ran | null => {
		const machine = read();
		const [program, ...args] = argv;
		if (is(program, "launchctl") && args[0] === "print") {
			const pid = machine.loaded[basename(args[1] ?? "")];
			return pid === undefined ? refused(113, "Could not find service") : { code: 0, stdout: `\tstate = running\n\tpid = ${pid}\n`, stderr: "" };
		}
		if (is(program, "systemctl") && args[0] === "--user" && args[1] === "show") {
			if (!machine.systemd) return refused(1, "Failed to connect to bus: No medium found");
			// As the manager lists it: the directory `systemctl set-property` writes to comes before the one units are installed in.
			if (args[2] === "--property=UnitPath") return { code: 0, stdout: `${join(home, ".config", "systemd", "user.control")} /run/user/${UID}/systemd/transient ${join(home, ".config", "systemd", "user")} /etc/systemd/user /usr/lib/systemd/user\n`, stderr: "" };
			const label = unitLabel(args[2]);
			const pid = machine.loaded[label];
			const fileState = machine.enabled.includes(label) ? "enabled" : existsSync(unitFile(label)) ? "disabled" : "";
			return { code: 0, stdout: `MainPID=${pid ?? 0}\nActiveState=${pid === undefined ? "inactive" : "active"}\nUnitFileState=${fileState}\n`, stderr: "" };
		}
		if (is(program, "know") && args[1] === "--help") return machine.knowCommands.includes(args[0] ?? "") ? DONE : refused(1, `know: There is no command \`${args[0]}\`.`);
		if (is(program, "know-link") && machine.linkHelp !== null) {
			if (args[0] === "--version") return { code: 0, stdout: "know-link 0.1.0\n", stderr: "" };
			if (args[0] === "run" && args[1] === "--help") return { code: 0, stdout: machine.linkHelp, stderr: "" };
			if (args[0] === "status") return linkStatus(machine);
			if (args[0] === "name") return { code: 0, stdout: `${machine.linkName}\n`, stderr: "" };
		}
		if (is(program, "omp") && args.join(" ") === "plugin list --json") {
			const npm = machine.plugin === null ? [] : [{ name: "@know/extension", path: pluginPath, enabled: true }];
			return { code: 0, stdout: JSON.stringify({ npm, marketplace: [] }), stderr: "" };
		}
		if (is(program, "readlink")) return machine.plugin === null ? refused(1, "") : { code: 0, stdout: `${machine.plugin}\n`, stderr: "" };
		if (is(program, "docker") && args.slice(0, 2).join(" ") === "compose ps") return { code: 0, stdout: machine.composeUp ? "db\nknowd\nollama\n" : "", stderr: "" };
		return null;
	};
	const commands: Recorded[] = [];
	const run = (argv: readonly string[], cwd?: string): Ran => {
		commands.push({ argv: [...argv], ...(cwd === undefined ? {} : { cwd }) });
		appendFileSync(log, `${JSON.stringify({ argv, cwd })}\n`);
		const machine = read();
		const [program, ...args] = argv;
		if (is(program, "cargo") && args[0] === "install") {
			put(linkBinary, "stand-in\n");
			change(next => {
				next.linkHelp = LINK_HELP.current;
			});
			return DONE;
		}
		if (is(program, "launchctl") && args[0] === "bootstrap") {
			const plist = args[2] ?? "";
			const label = basename(plist, ".plist");
			if (!existsSync(plist) || machine.loaded[label] !== undefined) return refused(5, "Bootstrap failed: 5: Input/output error");
			change(next => {
				next.loaded[label] = 4000 + Object.keys(next.loaded).length;
			});
			// The endpoint makes its state directory, and in it the secret knowd is given, when it first runs.
			if (label === "dev.know.link") put(join(home, ".know", "link", "knowd.secret"), "stand-in\n");
			return DONE;
		}
		if (is(program, "launchctl") && args[0] === "bootout") {
			const label = basename(args[1] ?? "");
			if (machine.loaded[label] === undefined) return refused(3, "Boot-out failed: 3: No such process");
			change(next => {
				delete next.loaded[label];
			});
			return DONE;
		}
		if (is(program, "systemctl") && args[0] === "--user") {
			if (!machine.systemd) return refused(1, "Failed to connect to bus: No medium found");
			const [verb, ...rest] = args.slice(1);
			const label = unitLabel(rest.at(-1));
			if (verb === "daemon-reload") return DONE;
			if (verb === "disable" && rest[0] === "--now") {
				change(next => {
					next.enabled = next.enabled.filter(name => name !== label);
					delete next.loaded[label];
				});
				return DONE;
			}
			if (!existsSync(unitFile(label))) return refused(5, `Unit ${label}.service not found.`);
			if (verb === "enable") {
				change(next => {
					if (!next.enabled.includes(label)) next.enabled.push(label);
				});
				return DONE;
			}
			if (verb === "stop") {
				change(next => {
					delete next.loaded[label];
				});
				return DONE;
			}
			if (verb === "restart") {
				change(next => {
					next.loaded[label] = 4000 + Object.keys(next.loaded).length;
				});
				// The endpoint makes its state directory, and in it the secret knowd is given, when it first runs.
				if (label === "dev.know.link") put(join(home, ".know", "link", "knowd.secret"), "stand-in\n");
				return DONE;
			}
		}
		if (is(program, "know-link") && args[0] === "name" && args[1] !== undefined) {
			const name = args[1];
			change(next => {
				next.linkName = name;
			});
			return { code: 0, stdout: `${name}\n`, stderr: "" };
		}
		if (is(program, "omp") && args[0] === "plugin" && (args[1] === "link" || args[1] === "uninstall")) {
			change(next => {
				next.plugin = args[1] === "link" ? (args[2] ?? null) : null;
			});
			return DONE;
		}
		if (is(program, "docker") && args.join(" ") === "compose up -d") {
			change(next => {
				next.composeUp = true;
			});
			return DONE;
		}
		return refused(127, `the fake machine has no program for: ${argv.join(" ")}`);
	};
	const host: Host = {
		platform: read().platform,
		home,
		knowHome: join(home, ".know"),
		uid: UID,
		repo,
		env: { ...options.env, KNOW_HOME: join(home, ".know") },
		which: name => programs()[name] ?? null,
		look: async argv => look(argv),
		run: async (argv, cwd) => run(argv, cwd),
		read: path => {
			try {
				return statSync(inside(path)).isFile() ? readFileSync(path, "utf8") : null;
			} catch {
				return null;
			}
		},
		mode: path => {
			if (Object.values(programs()).includes(path)) return 0o755;
			// Only the machine's own files are there: nothing of this one is looked at.
			if (resolve(path) !== root && !resolve(path).startsWith(`${root}/`)) return null;
			try {
				return statSync(path).mode & 0o777;
			} catch {
				return null;
			}
		},
		write: (path, content, mode) => {
			put(inside(path), content);
			chmodSync(path, mode);
		},
		copy: (from, to) => {
			mkdirSync(dirname(inside(to)), { recursive: true });
			copyFileSync(inside(from), to);
		},
		remove: path => rmSync(inside(path), { force: true }),
		unhealthy: options.unhealthy,
		knowd: options.knowd,
		now: () => options.now ?? new Date(),
		sleep: async () => {},
	};
	return { host, commands, machine: read, home, repo };
}

/** What `memoryKnowd` holds: the part of knowd the wizard reads and changes. */
export interface KnowdMemory {
	listedDefault: boolean;
	types: string[];
	linked: boolean;
	/** As the daemon's migration leaves them: `url` and `linked` on, the rest off. */
	discovery: DiscoverySettings;
	pairing: PairingSettings;
	/** Who connected, in order. */
	users: string[];
	/**
	 * Whether `instance.get` reports `owner` and `people` at all. False is a daemon from before an
	 * instance had an owner, which sends neither field.
	 */
	reportsOwner: boolean;
	requests: RequestInput[];
}

function method(on: boolean, people = false): DiscoveryMethodSettings {
	return { on, instance: true, people, agents: "listed" };
}

export function knowdMemory(): KnowdMemory {
	return {
		listedDefault: false,
		types: [],
		linked: false,
		discovery: { methods: { url: method(true), linked: method(true, true), mdns: method(false), hub: method(false) }, browse_mdns: false, hubs: [], serves_hub: false },
		pairing: { requests: "ask", confirm: false, auto_grant: null },
		users: [],
		reportsOwner: true,
		requests: [],
	};
}

const NO_POLICY: Policy = { contact: false, agents: "all", read: [], write: [], write_mode: "proposed", tasks: false, claim: [], expires: null };

/** The person a name stands for here; the fake needs no more of a principal than its handle. */
function localPerson(name: string): Principal {
	return { id: `${name}-00000000-0000-4000-8000-000000000000`.slice(-36), handle: `user/${name}`, kind: "user", project: null, name, owner: null, home: null };
}

/** A knowd that answers the ops the wizard sends from `memory`, and refuses the rest. */
export function memoryKnowd(memory: KnowdMemory): Host["knowd"] {
	const answer = (req: RequestInput): unknown => {
		memory.requests.push(req);
		switch (req.op) {
			case "instance.get": {
				// As knowd does it: the first session settles who the instance belongs to.
				const [first] = memory.users;
				const owner = first === undefined ? null : localPerson(first);
				const here = { id: memory.linked ? "d0".repeat(32) : null, name: memory.linked ? "sandbox.local" : null, linked: memory.linked, hints: [], relays: [] };
				return memory.reportsOwner ? { ...here, owner, people: owner === null ? [] : [owner] } : here;
			}
			case "discovery.list":
				return { listed_default: memory.listedDefault, cards: [] };
			case "discovery.set":
				if (req.principal === undefined) memory.listedDefault = req.listed === true;
				return { listed_default: memory.listedDefault, cards: [] };
			case "type.list":
				return memory.types.map(name => ({ name, version: 1 }));
			case "type.define":
				memory.types.push(req.name);
				return { name: req.name, version: 1, created: true };
			case "discovery.settings":
				return memory.discovery;
			case "discovery.configure": {
				const { discovery } = memory;
				if (req.method !== undefined) {
					const settings = discovery.methods[req.method];
					discovery.methods[req.method] = {
						on: req.on ?? settings.on,
						instance: req.instance ?? settings.instance,
						people: req.people ?? settings.people,
						agents: req.agents ?? settings.agents,
					};
				}
				discovery.browse_mdns = req.browse_mdns ?? discovery.browse_mdns;
				discovery.serves_hub = req.serves_hub ?? discovery.serves_hub;
				return discovery;
			}
			case "pairing.settings":
				return memory.pairing;
			case "pairing.configure": {
				const { pairing } = memory;
				pairing.requests = req.requests ?? pairing.requests;
				pairing.confirm = req.confirm ?? pairing.confirm;
				// As knowd does: the fields given over a policy that grants nothing.
				if (req.auto_grant !== undefined) pairing.auto_grant = req.auto_grant === null ? null : { ...NO_POLICY, contact: req.auto_grant.contact ?? false, tasks: req.auto_grant.tasks ?? false };
				if (pairing.requests === "auto" && pairing.auto_grant === null) throw new Error("`requests: \"auto\"` has to say what is granted: give `auto_grant` as well");
				return pairing;
			}
			default:
				throw new Error(`the fake knowd has no answer for ${req.op}`);
		}
	};
	return async (_url, user) => {
		memory.users.push(user);
		const client: Knowd = {
			// Each branch of `answer` returns the result of that op, as far as the wizard reads it.
			request: async <R extends RequestInput>(req: R) => answer(req) as Results[R["op"]],
			close: () => {},
		};
		return client;
	};
}

export const STARTER_NAMES = STARTER_TYPES.map(type => type.name);
