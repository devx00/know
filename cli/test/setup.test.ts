/**
 * `know setup` against the fake machine of `fake-host.ts`: what the wizard would write and run
 * for given answers, that applying it does exactly that, and that a key never shows.
 *
 *   bun test cli/test/setup.test.ts
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "@know/config";
import { parseInput } from "../src/args.ts";
import { check, runSetup, SETUP } from "../src/commands/setup.ts";
import type { Context } from "../src/context.ts";
import { AnswerError, type Answers, answersOfFile, readAnswers } from "../src/setup/answers.ts";
import { apply, describe as describePlan, stampOf } from "../src/setup/apply.ts";
import type { Host } from "../src/setup/host.ts";
import { type Action, buildPlan, linkFlags, linkServiceCommand, plist, Secret, type Secrets, unit } from "../src/setup/plan.ts";
import { SECTIONS } from "../src/setup/sections.ts";
import { CURRENT_SWITCHES, defaultReach, probe, type Reach, reachOfService, switchesOf } from "../src/setup/state.ts";
import { lineUi } from "../src/setup/ui.ts";
import { type Fake, fakeHost, type KnowdMemory, knowdMemory, LINK_HELP, type Machine, memoryKnowd, STARTER_NAMES } from "./fake-host.ts";

const NOW = new Date("2026-12-09T10:00:00Z");
const STAMP = stampOf(NOW);
const ALL = SECTIONS.map(section => section.id);
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	process.exitCode = 0;
});

interface Sandbox extends Fake {
	root: string;
	knowd: KnowdMemory;
}

/** A fake machine in a new temporary directory, with `files` (paths under its home, or under `checkout/`) already there. */
function sandbox(machine: Partial<Machine> = {}, files: Record<string, string> = {}): Sandbox {
	const root = mkdtempSync(join(tmpdir(), "know-setup-"));
	roots.push(root);
	const knowd = knowdMemory();
	const fake = fakeHost({ root, machine, knowd: memoryKnowd(knowd), unhealthy: async () => null, now: NOW });
	for (const [path, content] of Object.entries(files)) {
		const full = path.startsWith("checkout/") ? join(root, path) : join(fake.home, path);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
	return { ...fake, root, knowd };
}

/** One line per step, with the machine's own directories abbreviated. */
function brief(box: Sandbox, actions: readonly Action[]): string[] {
	const short = (text: string): string => text.replaceAll(box.repo, "<repo>").replaceAll(box.home, "<home>").replaceAll(box.root, "<root>");
	return actions.map(action => {
		switch (action.kind) {
			case "config":
				return short(`${action.section}: config ${action.key}=${action.value}`);
			case "write":
			case "secret":
			case "remove":
				return short(`${action.section}: ${action.kind} ${action.path}`);
			case "run":
				return short(`${action.section}: run ${action.argv.join(" ")}${action.stack === true ? " [stack]" : ""}`);
			case "knowd":
				switch (action.request) {
					case "discovery-default":
						return `${action.section}: knowd discovery-default listed=${action.listed}`;
					case "starter-types":
						return `${action.section}: knowd starter-types ${action.names.join(",")}`;
					case "discovery":
					case "pairing":
						return `${action.section}: knowd ${action.request} ${JSON.stringify(action.change)}`;
				}
				break;
			case "manual":
				return `${action.section}: manual`;
		}
	});
}

function ran(box: Sandbox): string[] {
	return box.commands.map(command => command.argv.join(" ").replaceAll(box.repo, "<repo>").replaceAll(box.home, "<home>").replaceAll(box.root, "<root>"));
}

function written(box: Sandbox, actions: readonly Action[], path: string): string {
	const action = actions.find(candidate => candidate.kind === "write" && candidate.path === join(box.home, path));
	if (action?.kind !== "write") throw new Error(`the plan writes no ${path}`);
	return action.content;
}

function configOf(box: Sandbox) {
	return loadConfig({ cwd: "/", env: box.host.env }).config;
}

const LINK_PLIST = "Library/LaunchAgents/dev.know.link.plist";
const CURATE_PLIST = "Library/LaunchAgents/dev.know.curate.plist";
const RUNS = (command: string): string => `<string>${command.replaceAll("&", "&amp;").replaceAll(">", "&gt;")}</string>`;

describe("the plan for a set of answers", () => {
	test("a new machine: everything on, found on the local network only", async () => {
		const box = sandbox();
		const state = await probe(box.host);
		expect(state.config.user.name).toBeNull();
		expect(state.link.binary).toBeNull();
		const answers: Answers = {
			user: "sam",
			link_install: true,
			link_local_discovery: true,
			link_attach: true,
			stack_restart: true,
			instance_name: "sams-mac",
			discovery_default: "listed",
			notify_backend: "osascript",
			curation_min_notes: 3,
			curation_max_wait: "2h",
			inference_provider: "omp",
			suggestions_min_similarity: 0.8,
			starter_types: true,
			extension: "link",
			link_service: "install",
			curator_service: "install",
			notify_service: "install",
			handoff_service: "install",
		};
		const actions = buildPlan(state, answers, {}, ALL);
		expect(brief(box, actions)).toEqual([
			"identity: config user.name=sam",
			"link: run <root>/bin/cargo install --path <repo>/link --locked",
			"link: write <repo>/.env",
			"instance: run <home>/.cargo/bin/know-link name sams-mac",
			"discovery: knowd discovery-default listed=true",
			"notifications: config notify.backend=osascript",
			"curation: config curation.min_notes=3",
			"curation: config curation.max_wait=2h",
			"inference: config inference.command=<root>/bin/omp",
			"suggestions: config suggest.min_similarity=0.8",
			`types: knowd starter-types ${STARTER_NAMES.join(",")}`,
			"extension: run <root>/bin/omp plugin link <repo>/extension",
			"services: write <home>/Library/LaunchAgents/dev.know.link.plist",
			"services: run launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.link.plist",
			"services: write <home>/Library/LaunchAgents/dev.know.curate.plist",
			"services: run launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.curate.plist",
			"services: write <home>/Library/LaunchAgents/dev.know.notify.plist",
			"services: run launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.notify.plist",
			"services: config handoff.command=<root>/bin/omp",
			"services: write <home>/Library/LaunchAgents/dev.know.handoff.plist",
			"services: run launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.handoff.plist",
			// The restart of the stack comes last, whatever section asked for it.
			"link: run docker compose up -d [stack]",
		]);
		expect(written(box, actions, LINK_PLIST)).toContain(RUNS('exec "$HOME/.cargo/bin/know-link" run --local-discovery 2>>"$HOME/Library/Logs/know-link.log"'));
		expect(written(box, actions, CURATE_PLIST)).toContain(RUNS('exec "$HOME/.local/bin/know" curate --watch >>"$HOME/Library/Logs/know-curate.log" 2>&1'));
		expect(written(box, actions, "Library/LaunchAgents/dev.know.notify.plist")).toContain(RUNS('exec "$HOME/.local/bin/know" notify >>"$HOME/Library/Logs/know-notify.log" 2>&1'));
		expect(written(box, actions, "Library/LaunchAgents/dev.know.handoff.plist")).toContain(RUNS('exec "$HOME/.local/bin/know" handoff --watch >>"$HOME/Library/Logs/know-handoff.log" 2>&1'));
		const env = actions.find(action => action.kind === "write" && action.path === join(box.repo, ".env"));
		expect(env?.kind === "write" && env.content).toBe("COMPOSE_FILE=compose.yaml:compose.link.yaml\n");
		const text = describePlan(box.host, state, actions, STAMP);
		expect(text).toContain("THIS RESTARTS THE COMPOSE STACK.");
		expect(text).toContain(`run docker compose up -d  (in ${box.repo})`);
		// Nothing is there to copy first on a new machine.
		expect(text).not.toContain("Copied first");

		// Building the plan touched nothing.
		expect(box.commands).toEqual([]);
		expect(existsSync(join(box.home, ".know", "config.yaml"))).toBe(false);

		const said: string[] = [];
		const outcomes = await apply(box.host, state, actions, STAMP, line => said.push(line));
		expect(outcomes.filter(outcome => outcome.failure !== null)).toEqual([]);
		expect(ran(box)).toEqual([
			"<root>/bin/cargo install --path <repo>/link --locked",
			"<home>/.cargo/bin/know-link name sams-mac",
			"<root>/bin/omp plugin link <repo>/extension",
			"launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.link.plist",
			"launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.curate.plist",
			"launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.notify.plist",
			"launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.handoff.plist",
			"docker compose up -d",
		]);
		expect(box.commands.at(-1)?.cwd).toBe(box.repo);
		const config = configOf(box);
		expect(config.user.name).toBe("sam");
		expect(config.curation).toMatchObject({ enabled: true, min_notes: 3, max_wait: "2h" });
		expect(config.inference).toMatchObject({ provider: "omp", command: join(box.root, "bin", "omp") });
		expect(config.suggest.min_similarity).toBe(0.8);
		expect(config.notify.backend).toBe("osascript");
		expect(config.handoff.command).toBe(join(box.root, "bin", "omp"));
		// knowd was asked as the person the same run named.
		expect(box.knowd.users).toEqual(["sam"]);
		expect(box.knowd.listedDefault).toBe(true);
		expect(box.knowd.types).toEqual(STARTER_NAMES);
		expect(box.machine()).toMatchObject({ linkName: "sams-mac", plugin: join(box.repo, "extension"), linkHelp: LINK_HELP.current });
		expect(Object.keys(box.machine().loaded)).toEqual(["dev.know.link", "dev.know.curate", "dev.know.notify", "dev.know.handoff"]);

		// Run again with the same answers (but for the two that ask for an action each time): nothing is left to do.
		box.knowd.linked = true;
		const after = await probe(box.host);
		expect(after.link.reach).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: true });
		const { link_install: _install, stack_restart: _restart, ...settled } = answers;
		expect(brief(box, buildPlan(after, settled, {}, ALL))).toEqual([]);
		expect(SECTIONS.flatMap(section => section.check(after)).filter(finding => finding.level === "problem" || finding.level === "warn")).toEqual([]);
	});

	test("an OpenAI-compatible service and an endpoint reachable from outside, with no login service", async () => {
		const key = "sk-test-NEVER-SHOWN-0123456789";
		const box = sandbox(
			{ linkHelp: LINK_HELP.current },
			{ ".know/config.yaml": "user:\n  name: sam\n", ".know/link/knowd.secret": "stand-in\n" },
		);
		const state = await probe(box.host);
		expect(state.config.user.name).toBe("sam");
		const answers: Answers = {
			link_relays: "public",
			link_lookup: true,
			link_port_mapping: true,
			link_attach: true,
			inference_provider: "openai",
			inference_url: "https://inference.example/v1",
			inference_model: "gpt-x",
			inference_key_file: "~/.know/inference.key",
			suggestions: false,
		};
		const secrets: Secrets = { inferenceKey: new Secret(key) };
		const actions = buildPlan(state, answers, secrets, ALL);
		expect(brief(box, actions)).toEqual([
			// Nothing keeps the endpoint running, so its flags are handed to the person.
			"link: manual",
			"link: write <repo>/.env",
			// The stack is not restarted unless that was asked for by itself.
			"link: manual",
			"inference: config inference.provider=openai",
			"inference: config inference.url=https://inference.example/v1",
			"inference: config inference.model=gpt-x",
			"inference: config inference.key_file=~/.know/inference.key",
			"inference: secret <home>/.know/inference.key",
			"suggestions: config suggest.enabled=false",
		]);
		const manual = actions.flatMap(action => (action.kind === "manual" ? [action.what] : []));
		expect(manual[0]).toContain("`know-link run --public-relays --lookup --port-mapping`");
		expect(manual[1]).toContain("The stack was not restarted");

		const text = describePlan(box.host, state, actions, STAMP);
		expect(text).not.toContain(key);
		expect(JSON.stringify(actions)).not.toContain(key);
		expect(`${secrets.inferenceKey}`).toBe("(hidden)");
		expect(text).toContain(`${join(box.home, ".know", "config.yaml")} -> ${join(box.home, ".know", "backups", `setup-${STAMP}`, "config.yaml")}`);

		const said: string[] = [];
		const outcomes = await apply(box.host, state, actions, STAMP, line => said.push(line));
		expect(outcomes.every(outcome => outcome.failure === null)).toBe(true);
		expect(said.join("\n")).not.toContain(key);
		// No program was started: the stack and the endpoint are left alone.
		expect(box.commands).toEqual([]);
		const keyFile = join(box.home, ".know", "inference.key");
		expect(readFileSync(keyFile, "utf8")).toBe(`${key}\n`);
		expect(statSync(keyFile).mode & 0o777).toBe(0o600);
		const configText = readFileSync(join(box.home, ".know", "config.yaml"), "utf8");
		expect(configText).not.toContain(key);
		expect(configOf(box).inference).toMatchObject({ provider: "openai", url: "https://inference.example/v1", model: "gpt-x", key_file: "~/.know/inference.key" });
		expect(configOf(box).suggest.enabled).toBe(false);
		// The configuration as it was is kept.
		expect(readFileSync(join(box.home, ".know", "backups", `setup-${STAMP}`, "config.yaml"), "utf8")).toBe("user:\n  name: sam\n");
		expect(readFileSync(join(box.repo, ".env"), "utf8")).toBe("COMPOSE_FILE=compose.yaml:compose.link.yaml\n");

		const after = await probe(box.host);
		expect(after.key).toMatchObject({ path: keyFile, mode: 0o600 });
		expect(SECTIONS.find(section => section.id === "inference")?.check(after).map(finding => finding.level)).toEqual(["ok", "ok"]);
	});

	test("a machine set up long ago: a newer know-link, less reach, services and plugin removed", async () => {
		const oldLink = plist("dev.know.link", "old", 'exec "$HOME/.cargo/bin/know-link" run 2>>"$HOME/Library/Logs/know-link.log"', 10);
		const oldCurate = plist("dev.know.curate", "old", 'exec "$HOME/.local/bin/know" curate --watch >>"$HOME/Library/Logs/know-curate.log" 2>&1', 30);
		const box = sandbox(
			{ linkHelp: LINK_HELP.oldest, loaded: { "dev.know.link": 3001, "dev.know.curate": 3002 }, plugin: "/somewhere/else/extension" },
			{
				".know/config.yaml": "user:\n  name: sam\n",
				".know/link/knowd.secret": "stand-in\n",
				[LINK_PLIST]: oldLink,
				[CURATE_PLIST]: oldCurate,
				"checkout/.env": "FOO=bar\nCOMPOSE_FILE=compose.yaml:compose.link.yaml\n",
			},
		);
		const state = await probe(box.host);
		// The oldest build is on the public relays and announces itself unless told not to.
		expect(state.link.reach).toEqual({ relays: "public", lookup: true, portMapping: false, localDiscovery: true });
		expect(state.attach.on).toBe(true);
		expect(SECTIONS.find(section => section.id === "link")?.check(state).find(finding => finding.level === "warn")?.text).toContain("uses the public relays and lookup by id unless told");

		const answers: Answers = { link_install: true, link_relays: "none", link_attach: false, discovery_default: "hidden", curation: false, extension: "remove", curator_service: "remove" };
		const actions = buildPlan(state, answers, {}, ALL);
		expect(brief(box, actions)).toEqual([
			"link: run <root>/bin/cargo install --path <repo>/link --locked",
			"link: run launchctl bootout gui/501/dev.know.link",
			"link: write <home>/Library/LaunchAgents/dev.know.link.plist",
			"link: run launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.link.plist",
			"link: write <repo>/.env",
			"link: manual",
			// `hidden` is what knowd has already: no step.
			"curation: config curation.enabled=false",
			"extension: run <root>/bin/omp plugin uninstall @know/extension",
			"services: run launchctl bootout gui/501/dev.know.curate",
			"services: remove <home>/Library/LaunchAgents/dev.know.curate.plist",
		]);
		// The new build says by name what the old one did unasked: what was not answered stays as it was.
		expect(written(box, actions, LINK_PLIST)).toContain(RUNS('exec "$HOME/.cargo/bin/know-link" run --local-discovery 2>>"$HOME/Library/Logs/know-link.log"'));
		const text = describePlan(box.host, state, actions, STAMP);
		expect(text).toContain("(replaces the one there)");
		expect(text).not.toContain("THIS RESTARTS THE COMPOSE STACK.");

		const outcomes = await apply(box.host, state, actions, STAMP, () => {});
		expect(outcomes.every(outcome => outcome.failure === null)).toBe(true);
		expect(ran(box)).toEqual([
			"<root>/bin/cargo install --path <repo>/link --locked",
			"launchctl bootout gui/501/dev.know.link",
			"launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.link.plist",
			"<root>/bin/omp plugin uninstall @know/extension",
			"launchctl bootout gui/501/dev.know.curate",
		]);
		const backups = join(box.home, ".know", "backups", `setup-${STAMP}`);
		expect(readFileSync(join(backups, "dev.know.link.plist"), "utf8")).toBe(oldLink);
		expect(readFileSync(join(backups, "dev.know.curate.plist"), "utf8")).toBe(oldCurate);
		expect(readFileSync(join(backups, ".env"), "utf8")).toBe("FOO=bar\nCOMPOSE_FILE=compose.yaml:compose.link.yaml\n");
		expect(readFileSync(join(backups, "config.yaml"), "utf8")).toBe("user:\n  name: sam\n");
		expect(readFileSync(join(box.repo, ".env"), "utf8")).toBe("FOO=bar\n");
		expect(existsSync(join(box.home, CURATE_PLIST))).toBe(false);
		expect(box.machine()).toMatchObject({ plugin: null, linkHelp: LINK_HELP.current });
		expect(Object.keys(box.machine().loaded)).toEqual(["dev.know.link"]);
		expect(configOf(box).curation.enabled).toBe(false);
		expect((await probe(box.host)).link.reach).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: true });
	});
});

describe("discovery and pairing", () => {
	test("only what differs from knowd is sent, and `--check` reads it back", async () => {
		const box = sandbox({}, { ".know/config.yaml": "user:\n  name: sam\n" });
		const state = await probe(box.host);
		expect(state.knowd?.discovery.methods).toMatchObject({ url: { on: true }, linked: { on: true }, mdns: { on: false }, hub: { on: false } });
		expect(state.knowd?.pairing).toEqual({ requests: "ask", confirm: false, auto_grant: null });
		const answers: Answers = {
			// `url` is on already and shows this much: nothing to do for it.
			discovery_url: true,
			discovery_url_shows: { instance: true, people: false, agents: "listed" },
			discovery_mdns: true,
			discovery_mdns_shows: { instance: true, people: true, agents: "all" },
			discovery_browse_mdns: true,
			discovery_default: "listed",
			pairing_confirm: true,
		};
		const actions = buildPlan(state, answers, {}, ALL);
		expect(brief(box, actions)).toEqual([
			"discovery: knowd discovery-default listed=true",
			`discovery: knowd discovery ${JSON.stringify({ method: "mdns", on: true, people: true, agents: "all" })}`,
			`discovery: knowd discovery ${JSON.stringify({ browse_mdns: true })}`,
			`pairing: knowd pairing ${JSON.stringify({ confirm: true })}`,
		]);
		expect(describePlan(box.host, state, actions, STAMP)).toContain("ask knowd that on the local network (mDNS), this instance can be found, shows its people, shows every agent");
		const outcomes = await apply(box.host, state, actions, STAMP, () => {});
		expect(outcomes.filter(outcome => outcome.failure !== null)).toEqual([]);
		expect(box.knowd.discovery.methods.mdns).toEqual({ on: true, instance: true, people: true, agents: "all" });
		expect(box.knowd.discovery.browse_mdns).toBe(true);
		expect(box.knowd.pairing.confirm).toBe(true);
		const after = await probe(box.host);
		expect(buildPlan(after, answers, {}, ALL)).toEqual([]);
		const lines = SECTIONS.find(section => section.id === "discovery")?.check(after).map(finding => `${finding.level} ${finding.text}`) ?? [];
		expect(lines).toContain("ok on the local network (mDNS): on, showing this instance's own card, its people, every agent (`instance,people,agents:all`).");
		expect(lines).toContain("off through a hub's directory: off. Whoever looks that way finds nothing of this instance.");
		// The endpoint is not running, so nothing announces it there.
		expect(lines.some(line => line.startsWith("warn The local network is on"))).toBe(true);
	});

	test("accepting whoever asks has to say what they get, and is reported as a problem", async () => {
		const box = sandbox({}, { ".know/config.yaml": "user:\n  name: sam\n" });
		const state = await probe(box.host);
		expect(() => buildPlan(state, { pairing_requests: "auto" }, {}, ALL)).toThrow("has to say what they get");
		const actions = buildPlan(state, { pairing_requests: "auto", pairing_auto_grant: "contact" }, {}, ALL);
		expect(brief(box, actions)).toEqual([`pairing: knowd pairing ${JSON.stringify({ requests: "auto", auto_grant: { contact: true, tasks: false } })}`]);
		await apply(box.host, state, actions, STAMP, () => {});
		expect(box.knowd.pairing).toMatchObject({ requests: "auto", auto_grant: { contact: true, tasks: false, read: [], write: [] } });
		const after = await probe(box.host);
		const findings = SECTIONS.find(section => section.id === "pairing")?.check(after) ?? [];
		expect(findings[0]?.level).toBe("problem");
		expect(findings[0]?.text).toContain("ANY instance that asks to be linked is accepted at once");
		const back = buildPlan(after, { pairing_requests: "ask", pairing_auto_grant: "cleared" }, {}, ALL);
		expect(brief(box, back)).toEqual([`pairing: knowd pairing ${JSON.stringify({ requests: "ask", auto_grant: null })}`]);
		await apply(box.host, after, back, STAMP, () => {});
		expect(box.knowd.pairing).toEqual({ requests: "ask", confirm: false, auto_grant: null });
	});

	test("with knowd up but no `user.name` yet, the answers are sent as they stand", async () => {
		const box = sandbox();
		const state = await probe(box.host);
		expect(state.knowd).toBeNull();
		const actions = buildPlan(state, { user: "sam", discovery_mdns: true, pairing_requests: "invite" }, {}, ALL);
		expect(brief(box, actions)).toEqual([
			"identity: config user.name=sam",
			`discovery: knowd discovery ${JSON.stringify({ method: "mdns", on: true })}`,
			`pairing: knowd pairing ${JSON.stringify({ requests: "invite" })}`,
		]);
		await apply(box.host, state, actions, STAMP, () => {});
		expect(box.knowd.discovery.methods.mdns.on).toBe(true);
		expect(box.knowd.pairing.requests).toBe("invite");
	});

	test("knowd down: the section says so instead of planning", async () => {
		const box = sandbox();
		const down: Host = { ...box.host, unhealthy: async () => "connection refused" };
		const state = await probe(down);
		const actions = buildPlan(state, { discovery_mdns: true, pairing_confirm: true }, {}, ALL);
		expect(actions.map(action => action.kind)).toEqual(["manual", "manual"]);
		expect(actions[0]?.kind === "manual" && actions[0].what).toContain("could not be asked: knowd is not reachable");
	});
});

describe("answers", () => {
	test("combinations that cannot be are refused before anything is planned", async () => {
		const box = sandbox({ linkHelp: LINK_HELP.oldest }, { ".know/config.yaml": "user:\n  name: sam\n" });
		const state = await probe(box.host);
		const plan = (answers: Answers): Action[] => buildPlan(state, answers, {}, ALL);
		expect(() => plan({ link_relays: "none", link_lookup: true })).toThrow("`link_lookup` needs a relay");
		expect(() => plan({ link_port_mapping: true })).toThrow("has no port mapping");
		expect(() => plan({ link_local_discovery: false })).toThrow("always announces itself");
		// With the build of the checkout installed by the same plan, both can be had.
		expect(() => plan({ link_install: true, link_port_mapping: true, link_local_discovery: false })).not.toThrow();
		expect(() => plan({ inference_provider: "openai" })).toThrow("needs `inference_url` and `inference_model`");
		expect(() => plan({ notify_backend: "command" })).toThrow("needs `notify_command`");
		expect(box.commands).toEqual([]);
	});

	test("flags and an answers file are read by the same table", () => {
		expect(readAnswers([["link-relays", "https://relay.example,https://relay2.example"], ["curation", "off"], ["curation-min-notes", "7"], ["suggestions-min-similarity", "0.65"]], "The command line")).toEqual({
			link_relays: ["https://relay.example", "https://relay2.example"],
			curation: false,
			curation_min_notes: 7,
			suggestions_min_similarity: 0.65,
		});
		const file = Bun.YAML.parse("user: sam\nlink_relays: public\nlink_lookup: true\ncuration_min_notes: 4\ncurator_service: install\nextension: null\n");
		expect(answersOfFile(file, "answers.yaml")).toEqual({ user: "sam", link_relays: "public", link_lookup: true, curation_min_notes: 4, curator_service: "install" });
		expect(() => readAnswers([["user", "Sam Smith"]], "The command line")).toThrow(AnswerError);
		expect(() => readAnswers([["link-relays", "ftp://x"]], "The command line")).toThrow("`none`, `public`, or http(s) relay URLs");
		expect(() => readAnswers([["curation_min_notes", "many"]], "answers.yaml")).toThrow(AnswerError);
		expect(() => readAnswers([["inference_key", "sk-123"]], "answers.yaml")).toThrow("is no answer of `know setup`");
		expect(() => answersOfFile(["user"], "answers.yaml")).toThrow("must hold a mapping");
	});
});

describe("the link endpoint's switches", () => {
	const reaches: Reach[] = [
		{ relays: "none", lookup: false, portMapping: false, localDiscovery: false },
		{ relays: "none", lookup: false, portMapping: false, localDiscovery: true },
		{ relays: "public", lookup: true, portMapping: true, localDiscovery: true },
		{ relays: ["https://relay.example", "https://relay2.example"], lookup: false, portMapping: false, localDiscovery: false },
	];

	test("each build is told the same reach in its own flags", () => {
		const [current, announcing, oldest] = [switchesOf(LINK_HELP.current), switchesOf(LINK_HELP.announcing), switchesOf(LINK_HELP.oldest)];
		expect(current).toMatchObject({ relays: "opt-in", mdns: "opt-in", portMapping: true });
		expect(announcing).toMatchObject({ relays: "opt-in", mdns: "opt-out", portMapping: true });
		expect(oldest).toMatchObject({ relays: "opt-out", mdns: "always", portMapping: false });
		expect(defaultReach(current)).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: false });
		const quiet = reaches[0];
		if (quiet === undefined) throw new Error("no reach");
		expect(linkFlags(quiet, current)).toEqual([]);
		expect(linkFlags(quiet, announcing)).toEqual(["--no-local-discovery"]);
		expect(linkFlags({ ...quiet, localDiscovery: true }, oldest)).toEqual(["--no-relay", "--no-lookup"]);
		expect(linkFlags({ relays: "public", lookup: true, portMapping: true, localDiscovery: true }, current)).toEqual(["--local-discovery", "--public-relays", "--lookup", "--port-mapping"]);
	});

	test("a service's command reads back as the reach it was written for", () => {
		for (const switches of [CURRENT_SWITCHES, switchesOf(LINK_HELP.announcing)]) {
			for (const reach of reaches) {
				const launchd = plist("dev.know.link", "test", linkServiceCommand("launchd", "/home/sam/.cargo/bin/know-link", "/home/sam", reach, switches), 10);
				expect(reachOfService(launchd, switches)).toEqual(reach);
				const systemd = unit("Know link endpoint", "test", linkServiceCommand("systemd", "/home/sam/.cargo/bin/know-link", "/home/sam", reach, switches), 10, false);
				expect(reachOfService(systemd, switches)).toEqual(reach);
			}
		}
	});

	test("variables count, an example in a comment does not", () => {
		const shipped = `<!--\n<key>EnvironmentVariables</key>\n<dict><key>KNOW_LINK_PUBLIC_RELAYS</key><string>true</string></dict>\n-->\n${plist("dev.know.link", "test", 'exec "$HOME/.cargo/bin/know-link" run', 10)}`;
		expect(reachOfService(shipped, CURRENT_SWITCHES)).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: false });
		const set = shipped.replace("<key>RunAtLoad</key>", "<key>EnvironmentVariables</key><dict><key>KNOW_LINK_LOCAL_DISCOVERY</key><string>true</string><key>KNOW_LINK_LOOKUP</key><string>false</string></dict><key>RunAtLoad</key>");
		expect(reachOfService(set, CURRENT_SWITCHES)).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: true });
		const quiet = `# Environment=KNOW_LINK_PUBLIC_RELAYS=true\n${unit("Know link endpoint", "test", "%h/.cargo/bin/know-link run", 10, false)}`;
		expect(reachOfService(quiet, CURRENT_SWITCHES)).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: false });
		const told = quiet.replace("[Service]\n", '[Service]\nEnvironment=KNOW_LINK_LOCAL_DISCOVERY=true "KNOW_LINK_PUBLIC_RELAYS=1"\n');
		expect(reachOfService(told, CURRENT_SWITCHES)).toEqual({ relays: "public", lookup: false, portMapping: false, localDiscovery: true });
	});

	test("a unit's command line is written as systemd reads it, and read back as it was meant", () => {
		const reach: Reach = { relays: ["https://relay.example/a%2Fb", "https://relay.example/?x=1&y=$2"], lookup: true, portMapping: false, localDiscovery: false };
		const command = linkServiceCommand("systemd", "/home/sam/my $tools/know-link", "/home/sam", reach, CURRENT_SWITCHES);
		// `%` would start a specifier and `$` a variable in an argument; in the program systemd expands no variable.
		expect(command).toBe('"%h/my $tools/know-link" run --relay "https://relay.example/a%%2Fb,https://relay.example/?x=1&y=$$2" --lookup');
		const content = unit("Know link endpoint", "test", command, 10, false);
		expect(reachOfService(content, CURRENT_SWITCHES)).toEqual(reach);
	});

	test("the current build: `--local-discovery` is what was chosen, whatever knowd has the endpoint doing", async () => {
		const quiet = plist("dev.know.link", "test", 'exec "$HOME/.cargo/bin/know-link" run 2>>"$HOME/Library/Logs/know-link.log"', 10);
		const box = sandbox({ linkHelp: LINK_HELP.current, loaded: { "dev.know.link": 3001 }, knowdMdns: "announce" }, { ".know/config.yaml": "user:\n  name: sam\n", [LINK_PLIST]: quiet });
		const state = await probe(box.host);
		// The endpoint announces because knowd asked: that is not the reach it was started with.
		expect(state.link.reach).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: false });
		expect(state.link.running?.lan).toEqual({ mdns: "announce", knowd: true, unavailable: null, seen: 0 });
		const lines = SECTIONS.find(section => section.id === "link")?.check(state).map(finding => finding.text) ?? [];
		expect(lines.some(line => line.startsWith("local network (mDNS): not turned on for the endpoint"))).toBe(true);
		expect(lines.some(line => line.includes("announces itself on the local network and looks for others there, because knowd asked it to"))).toBe(true);
		// Nothing to change when asked for what is so already; turning it on names the flag, and no build of today is told `--no-local-discovery`.
		expect(buildPlan(state, { link_local_discovery: false }, {}, ALL)).toEqual([]);
		const on = buildPlan(state, { link_local_discovery: true }, {}, ALL);
		expect(written(box, on, LINK_PLIST)).toContain(RUNS('exec "$HOME/.cargo/bin/know-link" run --local-discovery 2>>"$HOME/Library/Logs/know-link.log"'));
		await apply(box.host, state, on, STAMP, () => {});
		const after = await probe(box.host);
		expect(after.link.reach?.localDiscovery).toBe(true);
		const off = buildPlan(after, { link_local_discovery: false }, {}, ALL);
		expect(written(box, off, LINK_PLIST)).toContain(RUNS('exec "$HOME/.cargo/bin/know-link" run 2>>"$HOME/Library/Logs/know-link.log"'));
		expect(JSON.stringify([on, off])).not.toContain("--no-local-discovery");
	});
});

describe("on Linux", () => {
	const UNITS = ".config/systemd/user";
	const LINUX_SERVICES: Answers = { link_service: "install", curator_service: "install", notify_service: "install", handoff_service: "install" };

	test("the login services are systemd user units; the notifier and the hand-off watcher go with the desktop", async () => {
		const box = sandbox({ platform: "linux", linkHelp: LINK_HELP.current }, { ".know/config.yaml": "user:\n  name: sam\n" });
		const state = await probe(box.host);
		expect(state.manager).toBe("systemd");
		const actions = buildPlan(state, { ...LINUX_SERVICES, link_attach: true, stack_restart: true }, {}, ALL);
		const started = (label: string): string[] => [
			"services: run systemctl --user daemon-reload",
			`services: run systemctl --user enable ${label}.service`,
			`services: run systemctl --user restart ${label}.service`,
		];
		expect(brief(box, actions)).toEqual([
			"link: write <repo>/.env",
			`services: write <home>/${UNITS}/dev.know.link.service`,
			...started("dev.know.link"),
			// A login service has no PATH of yours: the harness is named by its path, as for launchd.
			"services: config inference.command=<root>/bin/omp",
			`services: write <home>/${UNITS}/dev.know.curate.service`,
			...started("dev.know.curate"),
			`services: write <home>/${UNITS}/dev.know.notify.service`,
			...started("dev.know.notify"),
			"services: config handoff.command=<root>/bin/omp",
			`services: write <home>/${UNITS}/dev.know.handoff.service`,
			...started("dev.know.handoff"),
			"link: run docker compose up -d [stack]",
		]);
		const link = written(box, actions, `${UNITS}/dev.know.link.service`);
		expect(link).toContain("\nExecStart=%h/.cargo/bin/know-link run\n");
		expect(link).toContain("\nRestart=always\nRestartSec=10\n");
		expect(link).toContain("\nWantedBy=default.target\n");
		expect(link).toContain("Log: journalctl --user -u dev.know.link");
		expect(written(box, actions, `${UNITS}/dev.know.curate.service`)).toContain("\nExecStart=%h/.local/bin/know curate --watch\n");
		const notify = written(box, actions, `${UNITS}/dev.know.notify.service`);
		expect(notify).toContain("\nExecStart=%h/.local/bin/know notify\n");
		// Started with the desktop and stopped with it: there is nothing to show a notification on, or open a terminal in, without one.
		expect(notify).toContain("\nPartOf=graphical-session.target\nAfter=graphical-session.target\n");
		expect(notify).toContain("\nWantedBy=graphical-session.target\n");
		const handoff = written(box, actions, `${UNITS}/dev.know.handoff.service`);
		expect(handoff).toContain("\nWantedBy=graphical-session.target\n");
		// A session the watcher started is not ended with it: systemd would end every process of the unit otherwise.
		expect(handoff).toContain("\nRestartSec=30\nKillMode=process\n\n[Install]\n");
		for (const other of [link, notify, written(box, actions, `${UNITS}/dev.know.curate.service`)]) expect(other).not.toContain("KillMode");
		const text = describePlan(box.host, state, actions, STAMP);
		expect(text).toContain("the login service: %h/.local/bin/know notify");
		expect(text).not.toContain("[Service]");

		const outcomes = await apply(box.host, state, actions, STAMP, () => {});
		expect(outcomes.filter(outcome => outcome.failure !== null)).toEqual([]);
		expect(ran(box).filter(command => command.startsWith("systemctl --user enable"))).toHaveLength(4);
		expect(ran(box).at(-1)).toBe("docker compose up -d");
		expect(box.machine().enabled).toEqual(["dev.know.link", "dev.know.curate", "dev.know.notify", "dev.know.handoff"]);
		expect(Object.keys(box.machine().loaded)).toEqual(["dev.know.link", "dev.know.curate", "dev.know.notify", "dev.know.handoff"]);
		expect(configOf(box).handoff.command).toBe(join(box.root, "bin", "omp"));

		const after = await probe(box.host);
		expect(after.link.reach).toEqual({ relays: "none", lookup: false, portMapping: false, localDiscovery: false });
		const services = SECTIONS.find(section => section.id === "services")?.check(after) ?? [];
		expect(services.map(finding => finding.level)).toEqual(["ok", "ok", "ok", "ok"]);
		expect(services[0]?.text).toContain("login service dev.know.link.service, running (pid ");
		// Asked again for what is so: nothing to do.
		expect(buildPlan(after, LINUX_SERVICES, {}, ALL)).toEqual([]);

		const removal = buildPlan(after, { curator_service: "remove" }, {}, ALL);
		expect(brief(box, removal)).toEqual([
			"services: run systemctl --user disable --now dev.know.curate.service",
			`services: remove <home>/${UNITS}/dev.know.curate.service`,
			"services: run systemctl --user daemon-reload",
		]);
		await apply(box.host, after, removal, STAMP, () => {});
		expect(box.machine().enabled).not.toContain("dev.know.curate");
		expect(existsSync(join(box.home, UNITS, "dev.know.curate.service"))).toBe(false);
		expect(SECTIONS.find(section => section.id === "services")?.check(await probe(box.host))[1]?.level).toBe("off");
	});

	test("a unit that is not enabled, or stopped, is a problem; installing again changes only what differs", async () => {
		const box = sandbox({ platform: "linux", linkHelp: LINK_HELP.current }, { ".know/config.yaml": "user:\n  name: sam\n" });
		const services = SECTIONS.find(section => section.id === "services");
		await apply(box.host, await probe(box.host), buildPlan(await probe(box.host), { link_service: "install", notify_service: "install" }, {}, ALL), STAMP, () => {});
		// As if the person had disabled the endpoint by hand.
		await box.host.run(["systemctl", "--user", "disable", "--now", "dev.know.link.service"]);
		const disabled = await probe(box.host);
		expect(services?.check(disabled)[0]).toMatchObject({ level: "problem", fix: "systemctl --user enable --now dev.know.link.service" });
		// The unit says what is wanted already: it is enabled and started, not rewritten.
		expect(brief(box, buildPlan(disabled, { link_service: "install" }, {}, ALL))).toEqual(["services: run systemctl --user enable dev.know.link.service", "services: run systemctl --user restart dev.know.link.service"]);
		await apply(box.host, disabled, buildPlan(disabled, { link_service: "install" }, {}, ALL), STAMP, () => {});

		// Stopped, and still enabled: unlike a launchd job, nothing starts it again before the session does.
		await box.host.run(["systemctl", "--user", "stop", "dev.know.notify.service"]);
		const stopped = await probe(box.host);
		const notifier = services?.check(stopped)[2];
		expect(notifier).toMatchObject({ level: "problem", fix: "systemctl --user start dev.know.notify.service" });
		expect(notifier?.text).toContain("when the graphical session next starts");
		expect(brief(box, buildPlan(stopped, { notify_service: "install" }, {}, ALL))).toEqual(["services: run systemctl --user restart dev.know.notify.service"]);

		// Another reach rewrites the endpoint's unit and restarts it; it stays enabled.
		const running = await probe(box.host);
		const wider = buildPlan(running, { link_service: "install", link_local_discovery: true }, {}, ALL);
		expect(brief(box, wider)).toEqual([`services: write <home>/${UNITS}/dev.know.link.service`, "services: run systemctl --user daemon-reload", "services: run systemctl --user restart dev.know.link.service"]);
		expect(written(box, wider, `${UNITS}/dev.know.link.service`)).toContain("\nExecStart=%h/.cargo/bin/know-link run --local-discovery\n");
		// A new build of the endpoint is restarted into, though its unit says the same.
		expect(brief(box, buildPlan(running, { link_install: true, link_service: "install" }, {}, ALL))).toEqual([
			"link: run <root>/bin/cargo install --path <repo>/link --locked",
			"services: run systemctl --user restart dev.know.link.service",
		]);
	});

	test("without a systemd user manager, the services are left to the person, with the command to start", async () => {
		const box = sandbox({ platform: "linux", systemd: false, linkHelp: LINK_HELP.current }, { ".know/config.yaml": "user:\n  name: sam\n", [`${UNITS}/dev.know.notify.service`]: "[Service]\nExecStart=%h/.local/bin/know notify\n" });
		const state = await probe(box.host);
		expect(state.manager).toBeNull();
		const actions = buildPlan(state, { link_service: "install", curator_service: "install", notify_service: "remove" }, {}, ALL);
		expect(brief(box, actions)).toEqual(["services: manual", "services: manual", "services: manual"]);
		const manual = actions.flatMap(action => (action.kind === "manual" ? [action.what] : []));
		expect(manual[0]).toContain("Start it from your own service manager: `know-link run`.");
		expect(manual[1]).toContain("`know curate --watch`");
		// Its file is not deleted from under whatever runs it.
		expect(manual[2]).toContain(`stop the notifier from your own service manager, then delete ${join(box.home, UNITS, "dev.know.notify.service")}`);
		const findings = SECTIONS.find(section => section.id === "services")?.check(state) ?? [];
		expect(findings.every(finding => finding.level === "info" && finding.text.includes("neither is here"))).toBe(true);
	});

	test("a notification is the desktop's, through busctl; macOS's own is not here to be chosen", async () => {
		const box = sandbox({ platform: "linux" }, { ".know/config.yaml": "user:\n  name: sam\n" });
		const notifications = SECTIONS.find(section => section.id === "notifications");
		const state = await probe(box.host);
		expect(notifications?.check(state)[0]).toEqual({ level: "ok", text: "A notification is shown by the desktop: freedesktop.org notifications over D-Bus, sent with /usr/bin/busctl." });
		await apply(box.host, state, buildPlan(state, { notify_backend: "osascript" }, {}, ALL), STAMP, () => {});
		expect(notifications?.check(await probe(box.host))[0]?.level).toBe("problem");
	});

	test("a hand-off can open a Tern tab, which is handed the directory and the project by name", async () => {
		const box = sandbox({ platform: "linux", tern: true }, { ".know/config.yaml": "user:\n  name: sam\n" });
		const tern = join(box.root, "bin", "tern");
		const omp = join(box.root, "bin", "omp");
		// The backend kept, a Tern tab chosen, the change agreed to.
		const shown = await wizard(box, ["notifications"], ["", "1", "y"]);
		expect(shown).toContain("in a new Tern tab");
		const command = configOf(box).handoff.command;
		expect(command).toBe(`${tern} new tab --cwd "$KNOW_HANDOFF_CWD" --keep-open -- /usr/bin/env KNOW_PROJECT="$KNOW_PROJECT" ${omp}`);
		// Run as `know handoff --watch` runs it, with a `tern` that says what it was given.
		mkdirSync(dirname(tern), { recursive: true });
		writeFileSync(tern, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
		const child = Bun.spawnSync(["sh", "-c", `${command} "$1"`, "know-handoff", "Answer sam, about the retries."], {
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", KNOW_HANDOFF_CWD: "/work/the api", KNOW_PROJECT: "api" },
		});
		expect(child.stdout.toString().split("\n").slice(0, -1)).toEqual(["new", "tab", "--cwd", "/work/the api", "--keep-open", "--", "/usr/bin/env", "KNOW_PROJECT=api", omp, "Answer sam, about the retries."]);
	});
});

/** What a command handler is given, with its output kept. */
function context(box: Sandbox, json = false): { ctx: Context; out: string[] } {
	const out: string[] = [];
	const loaded = loadConfig({ cwd: "/", env: box.host.env });
	const refuse = (): never => {
		throw new Error("the wizard does not ask through the context");
	};
	const ctx: Context = {
		loaded,
		config: loaded.config,
		cwd: "/",
		json,
		interactive: true,
		knowd: refuse,
		print: text => out.push(text),
		note: text => out.push(text),
		show: (raw, human) => out.push(json ? JSON.stringify(raw) : human()),
		confirm: refuse,
		ask: refuse,
		help: () => "",
	};
	return { ctx, out };
}

/** The wizard with a person who types `lines`, one per question; returns everything that was shown. */
async function wizard(box: Sandbox, words: readonly string[], lines: readonly string[]): Promise<string> {
	const command = SETUP[0];
	if (command === undefined) throw new Error("no setup command");
	const { ctx, out } = context(box);
	const left = [...lines];
	const ui = lineUi(
		text => out.push(text),
		async (prompt, hidden) => {
			const typed = left.shift();
			if (typed === undefined) throw new Error(`the wizard asked more than expected: ${prompt}`);
			out.push(`${prompt}${hidden ? "" : typed}`);
			return typed;
		},
	);
	await runSetup(ctx, await parseInput(command, words), box.host, () => ({ ui, close: () => {} }));
	expect(left).toEqual([]);
	return out.join("\n");
}

describe("the wizard", () => {
	// One line per question, in the order a new machine is asked.
	const typed = [
		"sam", // your name
		"y", // build and install know-link
		"", // mDNS: keep off
		"", // relays: keep none
		"", // port mapping: keep off
		"y", // have knowd take the endpoint
		"n", // recreate the stack
		"", // instance name
		"", // found by address: keep on
		"", // what it shows: keep as it is
		"", // found by a linked instance: keep on
		"", // what it shows: keep as it is
		"y", // found on the local network: on
		"3", // what it shows: and your people
		"", // found through a hub: keep off
		"y", // look for others on the local network
		"", // be a hub: keep off
		"2", // discovery default: listed
		"", // requests to be linked: keep `ask`
		"y", // ask for the confirmation digits
		"", // notification backend
		"", // hand-off command
		"", // curation on
		"3", // min notes
		"", // max wait
		"2", // provider: openai
		"https://inference.example/v1",
		"gpt-x",
		"", // key file: the one offered
		"sk-typed-NEVER-SHOWN", // the key, not echoed
		"", // suggestions on
		"", // similarity
		"y", // starter types
		"1", // extension: link
		"1", // link service: install
		"", // curator service
		"", // notifier service
		"", // hand-off service
	];

	test("asks, shows what it would do, and does nothing when the person says no", async () => {
		const box = sandbox();
		const shown = await wizard(box, [], [...typed, "n"]);
		expect(shown).toContain("── What will be done");
		expect(shown).toContain(`run ${join(box.root, "bin", "cargo")} install --path ${join(box.repo, "link")} --locked`);
		expect(shown).toContain("Left to you:");
		expect(shown).toContain("Nothing was changed.");
		expect(shown).not.toContain("sk-typed-NEVER-SHOWN");
		expect(box.commands).toEqual([]);
		expect(existsSync(join(box.home, ".know"))).toBe(false);
		expect(existsSync(join(box.repo, ".env"))).toBe(false);
		// Only reads: nothing was asked of knowd that changes it.
		expect(box.knowd.requests.every(request => ["instance.get", "discovery.list", "discovery.settings", "pairing.settings", "type.list"].includes(request.op))).toBe(true);
	});

	test("applies what was agreed to", async () => {
		const box = sandbox();
		const shown = await wizard(box, [], [...typed, "y"]);
		expect(shown).not.toContain("sk-typed-NEVER-SHOWN");
		expect(shown).not.toContain("FAILED");
		expect(ran(box)).toEqual([
			"<root>/bin/cargo install --path <repo>/link --locked",
			"<root>/bin/omp plugin link <repo>/extension",
			"launchctl bootstrap gui/501 <home>/Library/LaunchAgents/dev.know.link.plist",
		]);
		const config = configOf(box);
		expect(config.user.name).toBe("sam");
		expect(config.curation.min_notes).toBe(3);
		expect(config.inference).toMatchObject({ provider: "openai", url: "https://inference.example/v1", model: "gpt-x", key_file: join(box.home, ".know", "inference.key") });
		expect(readFileSync(join(box.home, ".know", "inference.key"), "utf8")).toBe("sk-typed-NEVER-SHOWN\n");
		expect(statSync(join(box.home, ".know", "inference.key")).mode & 0o777).toBe(0o600);
		expect(readFileSync(join(box.home, ".know", "config.yaml"), "utf8")).not.toContain("sk-typed");
		expect(box.knowd.listedDefault).toBe(true);
		expect(box.knowd.types).toEqual(STARTER_NAMES);
		expect(box.knowd.discovery.methods.mdns).toEqual({ on: true, instance: true, people: true, agents: "listed" });
		expect(box.knowd.discovery).toMatchObject({ browse_mdns: true, serves_hub: false });
		// Untouched: what was passed with Enter.
		expect(box.knowd.discovery.methods.hub).toEqual({ on: false, instance: true, people: false, agents: "listed" });
		expect(box.knowd.pairing).toEqual({ requests: "ask", confirm: true, auto_grant: null });
		// The person did not agree to a restart of the stack.
		expect(box.commands.some(command => command.argv[0] === "docker")).toBe(false);
	});

	test("one section asks only its own questions", async () => {
		const box = sandbox({}, { ".know/config.yaml": "user:\n  name: sam\n" });
		const shown = await wizard(box, ["suggestions"], ["n", "y"]);
		expect(shown).toContain("1/1  Suggestions at prompt time");
		expect(configOf(box).suggest.enabled).toBe(false);
		expect(box.commands).toEqual([]);
	});
});

describe("without a person", () => {
	test("--yes applies the answers given and says what it did; --dry-run only says", async () => {
		const command = SETUP[0];
		if (command === undefined) throw new Error("no setup command");
		const box = sandbox();
		const words = ["--yes", "--user", "sam", "--curation", "off", "--extension", "link", "--discovery-default", "listed"];
		const dry = context(box);
		await runSetup(dry.ctx, await parseInput(command, [...words, "--dry-run"]), box.host);
		expect(dry.out.join("\n")).toContain("set user.name = sam");
		expect(box.commands).toEqual([]);
		expect(existsSync(join(box.home, ".know", "config.yaml"))).toBe(false);

		const real = context(box);
		await runSetup(real.ctx, await parseInput(command, words), box.host);
		expect(real.out.join("\n")).toContain("done     1. set user.name = sam");
		expect(configOf(box)).toMatchObject({ user: { name: "sam" }, curation: { enabled: false } });
		expect(ran(box)).toEqual(["<root>/bin/omp plugin link <repo>/extension"]);
		expect(box.knowd.listedDefault).toBe(true);

		const again = context(box);
		await runSetup(again.ctx, await parseInput(command, words), box.host);
		expect(again.out.join("\n")).toContain("nothing to change");
		expect(box.commands.length).toBe(1);
	});

	test("the key comes from the environment, and an answer of another section is refused", async () => {
		const command = SETUP[0];
		if (command === undefined) throw new Error("no setup command");
		const box = sandbox({}, { ".know/config.yaml": "user:\n  name: sam\n" });
		box.host.env.KNOW_INFERENCE_KEY = "sk-env-NEVER-SHOWN";
		const { ctx, out } = context(box, true);
		const words = ["inference", "--yes", "--inference-provider", "openai", "--inference-url", "https://inference.example/v1", "--inference-model", "gpt-x", "--inference-key-file", join(box.home, "keys", "know.key")];
		await runSetup(ctx, await parseInput(command, words), box.host);
		expect(out.join("\n")).not.toContain("sk-env-NEVER-SHOWN");
		expect(readFileSync(join(box.home, "keys", "know.key"), "utf8")).toBe("sk-env-NEVER-SHOWN\n");
		expect(statSync(join(box.home, "keys", "know.key")).mode & 0o777).toBe(0o600);
		expect(readFileSync(join(box.home, ".know", "config.yaml"), "utf8")).not.toContain("sk-env");
		await expect(runSetup(ctx, await parseInput(command, ["inference", "--yes", "--user", "kim"]), box.host)).rejects.toThrow("`user` is an answer of the section `identity`");
	});
});

describe("--check", () => {
	test("reports a new machine without changing it, and fails on what is broken", async () => {
		const box = sandbox();
		const { ctx, out } = context(box);
		check(ctx, await probe(box.host), SECTIONS);
		const text = out.join("\n");
		expect(text).toContain("FAIL  `user.name` is not set");
		expect(text).toContain("off   `know-link` is not installed");
		expect(text).toContain("1 problem(s).");
		expect(process.exitCode).toBe(1);
		expect(box.commands).toEqual([]);
		expect(existsSync(join(box.home, ".know"))).toBe(false);
	});

	test("says when a service cannot start with the flags it passes", async () => {
		const stale = plist("dev.know.link", "old", 'exec "$HOME/.cargo/bin/know-link" run --no-relay --no-lookup 2>>"$HOME/Library/Logs/know-link.log"', 10);
		const box = sandbox({ linkHelp: LINK_HELP.current, loaded: { "dev.know.link": 3001 } }, { ".know/config.yaml": "user:\n  name: sam\n", [LINK_PLIST]: stale });
		const findings = SECTIONS.find(section => section.id === "services")?.check(await probe(box.host)) ?? [];
		expect(findings.find(finding => finding.level === "problem")?.text).toContain("passes `--no-relay`, `--no-lookup`, which the installed `know-link` does not have");
	});

	test("the notifier is reported as the login service would find it, not as your shell does", async () => {
		const notifications = SECTIONS.find(section => section.id === "notifications");
		const lines = async (where: Machine["terminalNotifier"]): Promise<string[]> => {
			const box = sandbox({ terminalNotifier: where }, { ".know/config.yaml": "user:\n  name: sam\n" });
			return (notifications?.check(await probe(box.host)) ?? []).map(finding => `${finding.level} ${finding.text}`);
		};
		// Where Homebrew puts it: that is what launchd starts, so it is what is reported.
		expect((await lines("homebrew"))[0]).toBe("ok A notification is shown by terminal-notifier (/opt/homebrew/bin/terminal-notifier).");
		// Only on your shell's PATH: a login service would not find it, and `--check` says which one it falls to.
		const shell = (await lines("elsewhere"))[0] ?? "";
		expect(shell).toContain("A notification is shown by macOS itself (/usr/bin/osascript)");
		expect(shell).toContain("which a login service would not find");
		expect((await lines("none"))[0]).toBe("ok A notification is shown by macOS itself (/usr/bin/osascript); terminal-notifier is not where `know notify` looks.");
	});

	test("the confirmation code is six digits you give the person asking", async () => {
		const box = sandbox({}, { ".know/config.yaml": "user:\n  name: sam\n" });
		const pairing = SECTIONS.find(section => section.id === "pairing");
		const off = pairing?.check(await probe(box.host)) ?? [];
		expect(off[1]?.level).toBe("off");
		expect(off[1]?.text).toContain("asks the other side for nothing");
		await apply(box.host, await probe(box.host), buildPlan(await probe(box.host), { pairing_confirm: true }, {}, ALL), STAMP, () => {});
		const on = pairing?.check(await probe(box.host)) ?? [];
		expect(on[1]?.text).toContain("six digits that only you are shown");
		expect(on[1]?.text).toContain("the digits you gave them by another channel");
		// Never the old meaning: nothing is compared, and nobody reads digits to you.
		expect(on.map(finding => finding.text).join(" ")).not.toContain("compare");
	});

	test("a daemon too old to report an owner is said to be, not read through", async () => {
		const box = sandbox({}, { ".know/config.yaml": "user:\n  name: sam\n" });
		// `instance.get` grew `owner` and `people` with the one-person rule; a daemon from before it
		// sends neither, and reading through the absent field threw where it was shown.
		box.knowd.reportsOwner = false;
		const identity = SECTIONS.find(section => section.id === "identity");
		const findings = identity?.check(await probe(box.host)) ?? [];
		const owner = findings.find(finding => finding.text.includes("Whose instance this is"));
		expect(owner?.level).toBe("info");
		expect(owner?.text).toContain("this instance's daemon is older and does not report an owner");
		expect(findings.map(finding => finding.text).join(" ")).not.toContain("no person of its own");
	});
});
