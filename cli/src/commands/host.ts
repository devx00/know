/**
 * What runs on a person's machine beside knowd, which can neither show a notification nor start a
 * program there: `know notify` tells the person what arrived, `know handoff --watch` starts the
 * agent sessions they handed inbox items to. Both stay up and reconnect; a login service keeps
 * them running (`know setup services`: launchd on macOS, the systemd user manager on Linux).
 */
import { closeSync, mkdirSync, openSync, realpathSync, statSync, writeSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { globalDir, type NotifyBackend, requireUser } from "@know/config";
import { asksPerson, type Handoff, isKnowdPrincipal, type Notification, type PrincipalInfo } from "@know/protocol";
import { type Command, type Input, UsageError } from "../args.ts";
import { Client, type ServiceClient, Unreachable } from "../client.ts";
import type { Context } from "../context.ts";
import { bold, count, dim, indent, listing, oneLine, when } from "../format.ts";
import { choice } from "./shared.ts";

const BACKENDS = ["auto", "terminal-notifier", "osascript", "busctl", "command", "none"] as const satisfies readonly NotifyBackend[];
type Means = "command" | "terminal-notifier" | "osascript" | "busctl";

const RECONNECT_MS = 10_000;
/** A notifier that has not returned by then is left behind: the next notification must not wait for it. */
const DELIVER_TIMEOUT_MS = 20_000;
/** More than this many waiting when the watcher starts are told of as one. */
const SUMMARISE_ABOVE = 3;
const SESSION_WAIT_S = 60;

function errorLine(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
}

function stamp(): string {
	return when(new Date().toISOString());
}

/**
 * Stays connected to knowd as the person for as long as the process lives: `attach` is run on
 * every new connection, and a lost or refused connection is tried again. Only a wrong
 * configuration ends it, since trying again would not help. `service` says what this one is, so
 * that the directory shows it and a sender is told whether writing here reaches anybody.
 */
async function stayConnected(ctx: Context, service: ServiceClient, attach: (knowd: Client) => Promise<void>): Promise<never> {
	const user = requireUser(ctx.loaded);
	for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
	for (;;) {
		let knowd: Client | null = null;
		try {
			knowd = await Client.connect({ url: ctx.config.daemon.url, user, cwd: ctx.cwd, service });
			await attach(knowd);
			ctx.note(`${stamp()} connection to knowd lost: ${errorLine(await knowd.ended)}`);
		} catch (err) {
			if (!(err instanceof Unreachable)) throw err;
			ctx.note(`${stamp()} ${errorLine(err)}`);
		} finally {
			knowd?.close();
		}
		ctx.note(`${stamp()} trying again in ${RECONNECT_MS / 1000}s`);
		await Bun.sleep(RECONNECT_MS);
	}
}

/** What a notifier is given: the text to show, and the whole notification for a command of the person's own. */
interface Telling {
	id: string;
	kind: string;
	from: string | null;
	title: string;
	body: string;
	whole: unknown;
}

/** What the person can do about it from a terminal: a notification of the system itself offers no actions. */
function nextStep(notification: Notification): string {
	if (notification.kind === "message" && notification.item !== null) {
		// A notice of this instance reads no answer, so the step offered is not one that writes back.
		const id = notification.item.id.slice(0, 8);
		return isKnowdPrincipal(notification.item.from) ? `know inbox dismiss ${id} · know inbox` : `know inbox respond ${id} <text> · know inbox`;
	}
	if (notification.kind === "code") {
		// The digits are the other instance's owner's to give; the action says which peer they are for.
		const confirm = notification.actions.find(action => action.id === "confirm");
		const peer = confirm?.params.peer;
		return `know peers confirm ${typeof peer === "string" ? peer : "<instance>"} <digits>`;
	}
	return notification.kind === "request" ? "know contacts" : notification.kind === "proposal" ? "know proposals" : "know inbox";
}

function telling(notification: Notification): Telling {
	return {
		id: notification.id,
		kind: notification.kind,
		from: notification.from?.handle ?? null,
		title: notification.title,
		body: `${notification.body}\n${nextStep(notification)}`,
		whole: notification,
	};
}

/** Where a login service's PATH does not reach: a service has neither your shell's PATH nor Homebrew's. */
const ALSO_IN = ["/opt/homebrew/bin", "/usr/local/bin"];

/** The program to run for a name: the one on PATH, else the one in a place PATH may be missing. */
function programPath(name: string): string | null {
	const onPath = Bun.which(name);
	if (onPath !== null) return onPath;
	for (const dir of ALSO_IN) {
		const path = join(dir, name);
		try {
			if (statSync(path).isFile()) return path;
		} catch {
			// Not there; try the next place.
		}
	}
	return null;
}

/** One way of telling the person, with the program it runs: `command` runs the person's own through `sh`. */
interface Teller {
	means: Means;
	program: string;
}

function tellerLabel(teller: Teller, command: string | null): string {
	return teller.means === "command" ? `your command (\`${command}\`)` : `${teller.means} (${teller.program})`;
}

/** The ways to try, in order, for the configured backend. Empty for `none`. */
function meansFor(backend: NotifyBackend, command: string | null): Teller[] {
	if (backend === "none") return [];
	if (backend === "command") {
		if (command === null) throw new UsageError("`notify.backend` is `command`, and no command is set: know config set --global notify.command '<command>' (or --command).");
		return [{ means: "command", program: "sh" }];
	}
	if (backend !== "auto") {
		const program = programPath(backend);
		if (program === null) {
			throw new UsageError(`\`notify.backend\` is \`${backend}\`, which is not installed, not on PATH and not in ${ALSO_IN.join(" or ")}. \`auto\` uses what there is.`);
		}
		return [{ means: backend, program }];
	}
	const means: Teller[] = command === null ? [] : [{ means: "command", program: "sh" }];
	for (const name of ["terminal-notifier", "osascript", "busctl"] as const) {
		const program = programPath(name);
		if (program !== null) means.push({ means: name, program });
	}
	if (means.length === 0) {
		throw new UsageError(
			`There is nothing to notify with on this machine: none of \`terminal-notifier\`, \`osascript\` and \`busctl\` is on PATH or in ${ALSO_IN.join(" or ")}, and \`notify.command\` is not set. Set one (know config set --global notify.command '<command>'), or \`notify.backend none\` to say that none is wanted.`,
		);
	}
	return means;
}

/** Whether the desktop's notification server reads markup in a body (`body-markup`): asked once per process, and again while it cannot be asked. */
let bodyMarkup: boolean | undefined;

/** Shows `told` by the freedesktop.org notification service of the desktop, over D-Bus with systemd's busctl. */
async function desktopNotify(busctl: string, told: Telling): Promise<void> {
	const service = ["org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications"];
	if (bodyMarkup === undefined) {
		const asked = Bun.spawn([busctl, "--user", "--", "call", ...service, "GetCapabilities"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: DELIVER_TIMEOUT_MS });
		const [capabilities, code] = await Promise.all([new Response(asked.stdout).text(), asked.exited]);
		if (code === 0) bodyMarkup = capabilities.includes('"body-markup"');
	}
	// Escaped unless the server is known to read no markup: one that does would read `<` and `&` in a message as markup.
	const body = bodyMarkup === false ? told.body : told.body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	// `Notify(app_name, replaces_id, app_icon, summary, body, actions, hints, expire_timeout)`. busctl takes each string
	// argument as it is; after `--`, one that starts with `-` is not an option.
	await run([busctl, "--user", "--", "call", ...service, "Notify", "susssasa{sv}i", "Know", "0", "", told.title, body, "0", "0", "-1"], {});
}

async function run(argv: string[], options: { env?: Record<string, string>; stdin?: string }): Promise<void> {
	const child = Bun.spawn(argv, {
		env: { ...process.env, ...options.env },
		stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
		stdout: "ignore",
		stderr: "pipe",
	});
	const timer = setTimeout(() => child.kill(), DELIVER_TIMEOUT_MS);
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	clearTimeout(timer);
	if (code !== 0) throw new Error(`\`${argv[0]}\` ${child.signalCode === null ? `exited with code ${code}` : `did not finish within ${DELIVER_TIMEOUT_MS / 1000}s`}${stderr.trim() === "" ? "" : `: ${oneLine(stderr.trim(), 200)}`}`);
}

function deliverBy(teller: Teller, told: Telling, command: string | null, open: string): Promise<void> {
	switch (teller.means) {
		case "command":
			return run([teller.program, "-c", command ?? ""], {
				env: { KNOW_NOTIFY_ID: told.id, KNOW_NOTIFY_KIND: told.kind, KNOW_NOTIFY_FROM: told.from ?? "", KNOW_NOTIFY_TITLE: told.title, KNOW_NOTIFY_BODY: told.body },
				stdin: JSON.stringify(told.whole),
			});
		case "terminal-notifier":
			// `-group`: a later notification about the same thing replaces the earlier one. A click opens the web UI.
			return run([teller.program, "-title", "Know", "-subtitle", told.title, "-message", told.body, "-group", `know-${told.id}`, "-open", open], {});
		case "osascript":
			// The texts are arguments, not part of the script, so nothing in a message is run as AppleScript.
			return run([teller.program, "-e", "on run argv", "-e", 'display notification (item 2 of argv) with title "Know" subtitle (item 1 of argv)', "-e", "end run", told.title, told.body], {});
		case "busctl":
			return desktopNotify(teller.program, told);
	}
}

/** Tells the person by the first of `means` that works. Returns it and what the ones before it failed with; null when none did. */
async function deliver(means: readonly Teller[], told: Telling, command: string | null, open: string): Promise<{ by: Teller | null; failures: string[] }> {
	const failures: string[] = [];
	for (const candidate of means) {
		try {
			await deliverBy(candidate, told, command, open);
			return { by: candidate, failures };
		} catch (err) {
			failures.push(`${candidate.means}: ${errorLine(err)}`);
		}
	}
	return { by: null, failures };
}

function webUrl(ctx: Context): string {
	const daemon = new URL(ctx.config.daemon.url);
	return `${daemon.protocol === "wss:" ? "https:" : "http:"}//${daemon.host}/`;
}

async function notify(ctx: Context, input: Input): Promise<void> {
	const backend = choice(BACKENDS, input.text("backend")) ?? ctx.config.notify.backend;
	const command = input.text("command") ?? ctx.config.notify.command;
	const open = webUrl(ctx);

	if (input.on("waiting")) {
		const knowd = await ctx.knowd();
		// A notification is an interruption, so only what asks the person is delivered at all; what is
		// only shown to them is in `know inbox` and in the web UI, where they come to it themselves.
		const waiting = (await knowd.request({ op: "notify.watch" })).filter(asksPerson);
		ctx.show(waiting, () =>
			listing(
				waiting.map(notification => `${bold(notification.title)}  ${notification.kind} · ${when(notification.at)}\n${indent(notification.body, "  ")}\n  ${dim(nextStep(notification))}`),
				"Nothing waits that you would be told of.",
				"\n",
			),
		);
		return;
	}

	const means = meansFor(backend, command);
	if (input.on("test")) {
		const sample: Telling = {
			id: "test",
			kind: "message",
			from: "user/example",
			title: "Test notification",
			body: "This is how Know tells you that something arrived for you.",
			whole: { id: "test", kind: "message", title: "Test notification", body: "This is how Know tells you that something arrived for you.", test: true },
		};
		const result = await deliver(means, sample, command, open);
		ctx.show({ backend, tried: means, delivered_by: result.by, failures: result.failures }, () =>
			[
				means.length === 0
					? "`notify.backend` is `none`: nothing is shown. What arrives still waits in `know inbox`."
					: result.by === null
						? "The test notification could NOT be delivered."
						: `Delivered the test notification by ${tellerLabel(result.by, command)}.${
								result.by.means === "command"
									? ""
									: result.by.means === "busctl"
										? " If nothing appeared, check whether the desktop is set not to disturb."
										: " If nothing appeared, allow notifications for it in System Settings > Notifications."
							}`,
				...result.failures.map(failure => `  failed: ${failure}`),
			].join("\n"),
		);
		if (means.length > 0 && result.by === null) process.exitCode = 1;
		return;
	}

	/**
	 * Whether this process is the one on the machine that shows `notification`: it is if it creates
	 * the claim file, which the Know extension of an omp session claims the same way before it shows
	 * one. So a notification is shown once per machine, and not again after a restart. A directory
	 * that cannot be written decides nothing, and the notification is shown rather than lost.
	 */
	const claim = (notification: Notification): boolean => {
		const time = Date.parse(notification.at);
		const safe = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, "_");
		const dir = join(globalDir(), "run", "notified");
		try {
			mkdirSync(dir, { recursive: true });
			const file = openSync(join(dir, `${safe(notification.id)}.${Number.isNaN(time) ? safe(notification.at) : time}`), "wx");
			writeSync(file, `${process.pid} know notify\n`);
			closeSync(file);
			return true;
		} catch (err) {
			if (typeof err === "object" && err !== null && "code" in err && err.code === "EEXIST") return false;
			ctx.note(`${stamp()} ${dir} cannot be written (${errorLine(err)}), so this notification may be shown more than once on this machine`);
			return true;
		}
	};
	/**
	 * What this run showed, by id: the text of it. A later notification with the same id replaces
	 * the earlier, but knowd sends one again whenever the thing it tells of changes at all — the
	 * person's own answer included — so one that says exactly what was already shown is left alone.
	 */
	const told = new Map<string, string>();
	/** Whether `notification` is this process's to show; false for one shown before, here or by another presenter. */
	const mine = (notification: Notification): boolean => {
		if (!asksPerson(notification)) return false;
		const text = `${notification.title}\n${notification.body}`;
		if (told.get(notification.id) === text) return false;
		told.set(notification.id, text);
		// With nothing to show it by, it is left for a presenter that has.
		return means.length > 0 && claim(notification);
	};
	const show = async (notification: Notification): Promise<void> => {
		const result = await deliver(means, telling(notification), command, open);
		const what = `${notification.kind}${notification.from === null ? "" : ` from ${notification.from.handle}`}: ${oneLine(notification.title, 100)}`;
		for (const failure of result.failures) ctx.note(`${stamp()} ${failure}`);
		ctx.print(`${stamp()} ${what} · ${result.by === null ? "NOT DELIVERED" : `told by ${result.by.means}`}`);
	};
	// One at a time and in order, so that a slow notifier delays the next instead of overlapping it.
	let last: Promise<void> = Promise.resolve();
	const queue = (notification: Notification): void => {
		last = last.then(() => show(notification)).catch((err: unknown) => ctx.note(`${stamp()} ${errorLine(err)}`));
	};

	await stayConnected(ctx, { does: "shows what arrives on this machine", reads: true }, async knowd => {
		knowd.onNotify(notification => {
			if (mine(notification)) queue(notification);
		});
		const all = (await knowd.request({ op: "notify.watch" })).filter(asksPerson);
		const waiting = all.filter(mine);
		ctx.print(
			`${stamp()} watching for ${knowd.hello.principal.handle} at ${knowd.url} · ${means.length === 0 ? "showing nothing (notify.backend none)" : `telling by ${means.map(teller => tellerLabel(teller, command)).join(", then ")}`} · ${count(all.length, "thing")} waiting, ${waiting.length} not shown on this machine before`,
		);
		if (waiting.length <= SUMMARISE_ABOVE) {
			for (const notification of waiting) queue(notification);
			return;
		}
		const summary: Telling = {
			id: "waiting",
			kind: "summary",
			from: null,
			title: `${waiting.length} things wait for you`,
			body: `${waiting
				.slice(0, 3)
				.map(notification => oneLine(notification.title, 60))
				.join("; ")}; …\nknow inbox · know contacts · know proposals`,
			whole: { id: "waiting", kind: "summary", waiting },
		};
		last = last.then(async () => {
			const result = await deliver(means, summary, command, open);
			ctx.print(`${stamp()} ${summary.title} · ${result.by === null ? "not delivered" : `told by ${result.by.means}`}`);
		});
	});
}

function handoffBlock(handoff: Handoff): string {
	const state =
		handoff.status === "pending"
			? bold("waits for a machine that runs `know handoff --watch`")
			: handoff.status === "claimed"
				? `taken by ${handoff.host ?? "a host"}, starting`
				: handoff.status === "started"
					? `started${handoff.session === null ? "" : ` as ${handoff.session.handle}`}${handoff.host === null ? "" : ` on ${handoff.host}`}`
					: `${bold("FAILED")}${handoff.host === null ? "" : ` on ${handoff.host}`}: ${handoff.error ?? "no reason given"}`;
	const where = [handoff.project === null ? null : `project ${handoff.project}`, handoff.cwd === null ? null : handoff.cwd].filter(part => part !== null);
	const lines = [`${bold(`from ${handoff.from.handle}`)}  ${state}`, `  ${dim(`${handoff.id} · ${when(handoff.created_at)} · inbox item ${handoff.item.slice(0, 8)}${where.length === 0 ? "" : ` · ${where.join(" · ")}`}`)}`];
	if (handoff.prompt !== null) lines.push(`  your instruction: ${oneLine(handoff.prompt, 160)}`);
	return lines.join("\n");
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** Every connected session of an agent of `owner` on this instance, by a key that a later session does not share. */
function sessionsOf(principals: readonly PrincipalInfo[], owner: string): Map<string, { principal: PrincipalInfo; cwd: string | null }> {
	const sessions = new Map<string, { principal: PrincipalInfo; cwd: string | null }>();
	for (const principal of principals) {
		if (principal.kind !== "agent" || principal.home !== null || principal.owner !== owner) continue;
		for (const session of principal.sessions) sessions.set(`${principal.id}\0${session.connected_at}`, { principal, cwd: session.cwd });
	}
	return sessions;
}

interface Starter {
	command: string;
	host: string;
	waitSeconds: number;
}

/**
 * Takes one hand-off and starts its session: the command with the brief as its one argument, in
 * the hand-off's directory. It counts as started when an agent session of the person that was not
 * there before connects to knowd from that directory; that session's principal is what is reported.
 */
async function startSession(ctx: Context, knowd: Client, pending: Handoff, starter: Starter): Promise<void> {
	let handoff: Handoff;
	try {
		handoff = await knowd.request({ op: "handoff.claim", id: pending.id, host: starter.host });
	} catch (err) {
		if (err instanceof Unreachable) throw err;
		// Another machine of the person's took it first, or it was withdrawn.
		ctx.print(`${stamp()} hand-off ${pending.id.slice(0, 8)} not taken: ${errorLine(err)}`);
		return;
	}
	const label = `hand-off ${handoff.id.slice(0, 8)} (from ${handoff.from.handle})`;
	const failed = async (why: string): Promise<void> => {
		await knowd.request({ op: "handoff.report", id: handoff.id, failed: why.slice(0, 1000) });
		ctx.print(`${stamp()} ${label} FAILED: ${why}`);
	};
	const cwd = handoff.cwd ?? homedir();
	if (!isDirectory(cwd)) {
		await failed(`the directory ${cwd} does not exist on ${starter.host}`);
		return;
	}
	const me = knowd.hello.principal.id;
	const before = sessionsOf(await knowd.request({ op: "principal.list" }), me);
	let exit: number | null = null;
	try {
		const child = Bun.spawn(["sh", "-c", `${starter.command} "$1"`, "know-handoff", handoff.brief], {
			cwd,
			env: {
				...process.env,
				KNOW_HANDOFF_ID: handoff.id,
				KNOW_HANDOFF_BRIEF: handoff.brief,
				KNOW_HANDOFF_CWD: cwd,
				KNOW_HANDOFF_PROJECT: handoff.project ?? "",
				// The Know extension of the session reads its project from here.
				...(handoff.project === null ? {} : { KNOW_PROJECT: handoff.project }),
			},
			stdin: "ignore",
			stdout: "inherit",
			stderr: "inherit",
		});
		// The session outlives this process: a restart of the watcher must not end it.
		child.unref();
		void child.exited.then(code => {
			exit = code;
		});
	} catch (err) {
		await failed(`\`${starter.command}\` could not be started: ${errorLine(err)}`);
		return;
	}
	ctx.print(`${stamp()} ${label}: started \`${starter.command}\` in ${cwd}; waiting for its session to connect to knowd`);
	// The session reports the directory as the system resolves it (`/private/tmp` for `/tmp`).
	const places = new Set([cwd, realpathSync(cwd)]);
	const deadline = Date.now() + starter.waitSeconds * 1000;
	while (Date.now() < deadline) {
		await Bun.sleep(1000);
		if (exit !== null && exit !== 0) {
			await failed(`\`${starter.command}\` exited with code ${exit as number}`);
			return;
		}
		for (const [key, session] of sessionsOf(await knowd.request({ op: "principal.list" }), me)) {
			if (before.has(key) || session.cwd === null || !places.has(session.cwd)) continue;
			if (handoff.project !== null && session.principal.project !== handoff.project) continue;
			await knowd.request({ op: "handoff.report", id: handoff.id, started: session.principal.id });
			ctx.print(`${stamp()} ${label}: session started as ${session.principal.handle}`);
			return;
		}
	}
	await failed(
		`\`${starter.command}\` ${exit === null ? "is running" : "ran"}, but no agent session of yours connected to knowd from ${cwd} within ${starter.waitSeconds}s. The session needs the Know extension, and a terminal if the harness is interactive (see \`handoff.command\`).`,
	);
}

async function handoff(ctx: Context, input: Input): Promise<void> {
	if (!input.on("watch")) {
		for (const flag of ["command", "host", "wait"]) {
			if (input.text(flag) !== undefined || input.number(flag) !== undefined) throw new UsageError(`--${flag} says how --watch starts sessions: give it with --watch.`);
		}
		const knowd = await ctx.knowd();
		const handoffs = await knowd.request({ op: "handoff.list", status: input.on("all") ? "all" : "pending" });
		ctx.show(handoffs, () =>
			listing(handoffs.map(handoffBlock), input.on("all") ? "Nothing was ever handed to a new session." : "No hand-off waits to be started. `know inbox hand <id>` hands an item to a new session.", "\n"),
		);
		return;
	}
	if (input.on("all")) throw new UsageError("--all lists; --watch starts sessions: give one of them.");
	const starter: Starter = {
		command: input.text("command") ?? ctx.config.handoff.command,
		host: input.text("host") ?? hostname(),
		waitSeconds: input.number("wait") ?? SESSION_WAIT_S,
	};
	if (starter.waitSeconds < 5 || starter.waitSeconds > 600) throw new UsageError("--wait takes 5 to 600 seconds.");
	// Each hand-off is taken at most once per run, and one at a time: a session that appears is then the one just started.
	const seen = new Set<string>();
	await stayConnected(ctx, { does: "starts a session for each hand-off", reads: false, instead: "`know handoff` lists what waits" }, async knowd => {
		let last: Promise<void> = Promise.resolve();
		const queue = (pending: Handoff): void => {
			if (pending.status !== "pending" || seen.has(pending.id)) return;
			seen.add(pending.id);
			last = last.then(() => startSession(ctx, knowd, pending, starter)).catch((err: unknown) => ctx.note(`${stamp()} hand-off ${pending.id.slice(0, 8)}: ${errorLine(err)}`));
		};
		knowd.onHandoff(queue);
		const waiting = await knowd.request({ op: "handoff.watch" });
		ctx.print(`${stamp()} starting sessions for ${knowd.hello.principal.handle} at ${knowd.url} as host ${starter.host}, with \`${starter.command} "<brief>"\` · ${count(waiting.length, "hand-off")} waiting`);
		for (const pending of waiting) queue(pending);
	});
}

export const HOST: readonly Command[] = [
	{
		path: ["notify"],
		summary: "Stay up and tell you, by a system notification or a command of yours, whenever something arrives for you.",
		details: [
			"Runs until stopped. It watches knowd as you and tells you of each message that opens or adds to an inbox item, each request from another instance that waits for your answer, and each proposed write that waits for you. When it starts it tells you of what waits already (as one notification when there is much).",
			"How it tells you is `notify.backend` (know config set --global notify.backend <backend>):\n  auto               `notify.command` when it is set, else terminal-notifier when it is installed, else osascript, else busctl; when one fails the next is tried\n  terminal-notifier  Notification Center, through the program of that name (brew install terminal-notifier); a click opens the web UI\n  osascript          macOS's own `display notification`; nothing to install\n  busctl             the desktop's own notifications on Linux (freedesktop.org, over D-Bus), sent with systemd's busctl; nothing to install\n  command            `notify.command`, run through `sh -c` with KNOW_NOTIFY_TITLE, KNOW_NOTIFY_BODY, KNOW_NOTIFY_KIND, KNOW_NOTIFY_FROM, KNOW_NOTIFY_ID and the whole notification as JSON on standard input (its `actions` say which request each choice sends)\n  none               nothing is shown",
			"A system notification only tells: you act with `know inbox`, `know contacts` and `know proposals`, the web UI, or the TUI. In an omp session the Know extension tells you there by itself.",
			"`know setup services` runs this from login to logout, as a launchd agent on macOS or a systemd user unit on Linux. One line is printed per notification, with how it was delivered.",
		].join("\n\n"),
		flags: [
			{ name: "test", kind: "boolean", description: "Deliver one sample notification the configured way, say how it went, and stop. Needs no knowd." },
			{ name: "waiting", kind: "boolean", description: "Print what you would be told of now and stop; nothing is delivered." },
			{ name: "backend", kind: "string", choices: BACKENDS, description: "This backend instead of `notify.backend`, for this run." },
			{ name: "command", kind: "string", value: "command", description: "This command instead of `notify.command`, for this run." },
		],
		run: notify,
	},
	{
		path: ["handoff"],
		summary: "List the inbox items handed to a new agent session; with --watch, stay up and start those sessions on this machine.",
		details: [
			"`know inbox hand <id>` without --to (and the same choice in the web UI or a notification) asks for a new agent session. knowd cannot start one; a machine of yours that runs `know handoff --watch` does.",
			"With --watch this runs until stopped. It takes each hand-off (of several machines watching, one gets it) and starts `handoff.command` (by default `omp`) with the brief as its one argument, in the directory the hand-off names, else your home directory. The brief says who wrote, what they wrote, your instruction, and how to answer. The session is reported as started when it connects to knowd, which it does through the Know extension; when the command fails or no session appears within --wait, the hand-off is reported as failed with the reason, and `know handoff --all` shows it.",
			"The session runs as you, with everything your harness lets an agent do on this machine, on a message someone else wrote. Hand over only what you would paste into an agent yourself.",
			"The command gets KNOW_HANDOFF_ID, KNOW_HANDOFF_BRIEF, KNOW_HANDOFF_CWD and KNOW_HANDOFF_PROJECT (and KNOW_PROJECT when the hand-off names a project). An interactive harness needs a terminal, which a background service has none of: point `handoff.command` at something that opens one (`know setup notifications` offers a Tern tab when Tern is installed). `know setup services` runs the watcher from login to logout, as a launchd agent on macOS or a systemd user unit on Linux.",
		].join("\n\n"),
		flags: [
			{ name: "watch", kind: "boolean", description: "Stay up and start a session for each hand-off." },
			{ name: "all", kind: "boolean", description: "Listing: started and failed hand-offs too." },
			{ name: "command", kind: "string", value: "command", description: "With --watch: this command instead of `handoff.command`, for this run." },
			{ name: "host", kind: "string", value: "name", description: "With --watch: what this machine is called in `know handoff`; its host name when not given." },
			{ name: "wait", kind: "integer", value: "seconds", description: `With --watch: how long a started session has to connect to knowd, 5 to 600; ${SESSION_WAIT_S} when not given.` },
		],
		run: handoff,
	},
];
