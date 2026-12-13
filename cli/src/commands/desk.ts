/** The desk: the queue an instance takes reports in from instances that are not linked, and reporting to the desks of others. */
import type { DeskFound, DeskKind, DeskReport, DeskReporter, DeskSent, DeskSettings } from "@know/protocol";
import type { Command, Input } from "../args.ts";
import type { Context } from "../context.ts";
import { dim, listing, when } from "../format.ts";
import { limitFlag, PRINCIPAL_FORMS, seconds } from "./shared.ts";

const KINDS = ["issue", "help"] as const;

const WHAT_IT_IS =
	"A desk is a queue an instance takes a report (an issue, or a request for help) in from any instance that can reach it, WITHOUT the two being linked. The report is acknowledged with one fixed sentence and read by nobody: it reaches an agent only when you drain the queue, by hand or on a schedule you set, and only if you admitted who filed it. Nothing else is opened: no linking, no reading, no other agent, and nothing written here ever goes back. docs/desk.md describes all of it.";

const RISK =
	"RISK: with the desk on, any instance that can reach this one can leave text in your queue, within the limits below. Nothing reads it and nothing answers it in words. It reaches an agent — with whatever its session may do on this machine — only at a drain you ran or scheduled, and only from a sender you admitted; each one arrives marked as a stranger's unauthenticated claim, which makes it plain, not harmless. Reports can come from wherever this instance's link endpoint can be dialled: the local network, unless it was given a relay or a mapped port.";

const TRUST =
	"Agents of this instance may report to any desk that is found, unless you hold them to a list: `know desk trust --listed` lets them report only to the desks you named, by instance id. A desk found on the network is what some machine announced, and a report carries what an agent knows to it; an id is the instance's key and cannot be borrowed by another machine. You, a person, can report anywhere.";

function trustLines(trust: DeskSettings["trust"]): string[] {
	const named = trust.instances.map(one => `  ${one.id}${one.name === null ? "" : `  ${one.name}`}`);
	if (trust.any) {
		return [
			"Agents here may report to any desk that is found. A desk on the network is whatever some machine announces; `know desk trust --listed` holds agents to the desks you list.",
			...(named.length === 0 ? [] : ["Listed, for when you do:", ...named]),
		];
	}
	return named.length === 0
		? ["Agents here may report to no desk: they are held to the desks you list, and none is listed (`know desk trust <instance>`; `--any` lifts the restriction). You can report anywhere yourself."]
		: ["Agents here may report to these desks only (`know desk trust --any` lifts the restriction):", ...named];
}

function admittedLines(desk: DeskSettings): string[] {
	const { mine, persons, instances } = desk.admitted;
	return [
		"  A drain gives the agent the reports of those you admitted; what anyone else files stays in the queue until you admit them (`know desk admit`) or drop it (`know desk decline`):",
		mine === null
			? "    your own instances: none can show it, since you have no person key here (`know person`)"
			: `    every instance of your own: ${mine.name}, person key ${mine.key.slice(0, 16)}… (shown by a certificate, needs no admitting)`,
		...persons.map(one => `    every instance of the person ${one.name ?? "(name not known)"}, key ${one.key}`),
		...instances.map(one => `    the instance ${one.id}${one.name === null ? "" : `  ${one.name}`}`),
	];
}

/** When the queue drains by itself, in a line: the setting as a person set it. */
function drainLine(desk: DeskSettings): string {
	const when =
		desk.drain_every_s !== null
			? `every ${desk.drain_every_s % 3600 === 0 ? `${desk.drain_every_s / 3600}h` : `${Math.round(desk.drain_every_s / 60)}m`}`
			: desk.drain_at !== null
				? `at ${desk.drain_at} each day`
				: null;
	const into = desk.drain_into === "nothing" || desk.agent === null ? "nothing: the queue is yours to read" : `tasks for ${desk.agent.handle}`;
	return when === null
		? `  the queue drains when you run \`know desk drain\`, and never by itself; a drain makes ${into}.`
		: `  the queue drains ${when} and whenever you run \`know desk drain\`; a drain makes ${into}.`;
}

function settingsText(desk: DeskSettings): string {
	const reach =
		desk.reach === "none"
			? "No link endpoint is attached, so nothing can reach it (start `know-link run`)."
			: desk.reach === "local"
				? "Reports can come from the networks this machine is on."
				: "Reports can come from BEYOND the local network: the link endpoint reports a relay or an address that is not a local one.";
	const lines = desk.on
		? [
			`The desk is ON: it takes reports of the kind ${desk.kinds.join(" and ")} from instances that are not linked, and queues them.`,
			...(desk.description === null ? [] : [`  it says of itself: ${desk.description}`]),
			`  ${reach}`,
			`  ${desk.announced ? "It is announced on the local network." : "It is not announced: the `mdns` method is off (`know discovery method mdns --on`). It is reached by this instance's address or id."}`,
			drainLine(desk),
			`  limits: ${desk.per_instance_hour} an hour from one instance, ${desk.total_hour} an hour in all, ${desk.open_max} queued at once and as many held; ${desk.queued} queued (${desk.held} of them held), ${desk.open} with the agent now (\`know desk reports\`).`,
			...(desk.drained_at === null ? [dim("  the queue has never been drained.")] : [dim(`  last drained ${when(desk.drained_at)}.`)]),
			...admittedLines(desk),
		]
		: [
			"The desk is off: this instance takes no reports from instances that are not linked with it.",
			dim(`  \`know desk on\` turns it on${desk.agent === null ? "" : `; the agent a drain was last to give reports to is ${desk.agent.handle}`}.`),
		];
	return [...lines, "", ...trustLines(desk.trust)].join("\n");
}

async function show(ctx: Context): Promise<void> {
	const desk = await (await ctx.knowd()).request({ op: "desk.settings" });
	ctx.show(desk, () => settingsText(desk));
}

async function on(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const now = await knowd.request({ op: "desk.settings" });
	const agent = input.text("agent");
	const beyond = input.on("beyond-local");
	if (!now.on) {
		await ctx.confirm(`Turn the desk on? ${RISK}${now.reach === "beyond" && !beyond ? "\nRight now this instance IS reached beyond the local network, so this is refused unless you add --beyond-local." : ""}`);
	}
	// The flag's `choices` let nothing else through.
	const kinds = input.texts("kind") as DeskKind[];
	const every = seconds(input.text("drain-every"), "drain-every");
	const desk = await knowd.request({
		op: "desk.configure",
		on: true,
		agent: input.on("no-agent") ? null : agent,
		kinds: kinds.length === 0 ? undefined : kinds,
		description: input.text("description"),
		per_instance_hour: input.number("per-instance"),
		total_hour: input.number("per-hour"),
		open_max: input.number("open"),
		beyond_local: beyond ? true : undefined,
		// Either of the two takes the other off, which knowd refuses unless it is said here; `--drain-never` takes both off.
		drain_every_s: input.on("drain-never") ? null : every !== undefined ? every : input.text("drain-at") !== undefined ? null : undefined,
		drain_at: input.on("drain-never") ? null : (input.text("drain-at") ?? (every === undefined ? undefined : null)),
		drain_into: input.text("drain-into") as DeskSettings["drain_into"] | undefined,
	});
	ctx.show(desk, () => settingsText(desk));
}

async function off(ctx: Context): Promise<void> {
	const desk = await (await ctx.knowd()).request({ op: "desk.configure", on: false, beyond_local: false });
	ctx.show(desk, () => `${settingsText(desk)}\n\nWhat is queued stays queued and can still be drained; reports already drained stay as tasks, and whoever filed one can still ask how it stands.`);
}

function reportLine(report: DeskReport): string {
	const person = report.person === null ? "" : `; of the person ${report.person.name ?? "(name not known)"}, key ${report.person.key.slice(0, 16)}… (certificate checked)`;
	const who = `${report.instance.slice(0, 12)}… "${report.name}"${report.filed_as === null ? "" : ` (${report.filed_as})`}${person}${report.blocked ? "  BLOCKED" : ""}`;
	const where = report.held
		? `HELD: nobody admitted who filed it, so no drain will take it. \`know desk admit ${report.instance.slice(0, 12)}\`${report.person === null ? "" : ` or \`know desk admit --person ${report.person.key.slice(0, 16)}\``} lets it through; \`know desk decline ${report.ticket.slice(0, 8)}\` drops it, \`know desk block ${report.instance.slice(0, 12)}\` refuses the instance.`
		: report.task === null
			? dim(`queued · ticket ${report.ticket} · the next drain takes it`)
			: dim(`task ${report.task} · ticket ${report.ticket} · drained ${when(report.drained_at ?? report.created_at)}`);
	return `${report.kind}  ${report.state}  ${when(report.created_at)}  ${report.subject}\n  from ${who}\n  ${where}${report.body === null ? "" : `\n  ${dim(report.body.replaceAll("\n", "\n  "))}`}`;
}

async function admit(ctx: Context, input: Input): Promise<void> {
	const instance = input.rest[0]?.toLowerCase();
	const person = input.text("person")?.toLowerCase();
	const desk = await (await ctx.knowd()).request({ op: "desk.admit", instance, person, remove: input.on("remove") });
	ctx.show(desk, () =>
		[
			input.on("remove") ? "Taken out: what it files from now on stays in the queue, and so does what is there." : "Admitted: what it has queued, and what it files from now on, goes to the agent at the next drain.",
			...admittedLines(desk),
			`  ${desk.queued} queued, ${desk.held} of them held. \`know desk drain\` drains now.`,
		].join("\n"),
	);
}

async function reports(ctx: Context, input: Input): Promise<void> {
	const taken = await (await ctx.knowd()).request({ op: "desk.reports", all: input.on("all"), limit: input.number("limit") });
	ctx.show(taken, () =>
		listing(
			taken.map(reportLine),
			input.on("all") ? "No report was ever taken at the desk." : "Nothing is queued at the desk and nothing is with its agent. `know desk reports --all` shows the ones that are over.",
			"\n",
		),
	);
}

async function drain(ctx: Context): Promise<void> {
	const drained = await (await ctx.knowd()).request({ op: "desk.drain" });
	ctx.show(drained, () =>
		[
			drained.drained === 0 ? "Nothing was drained." : `Drained ${drained.drained} report${drained.drained === 1 ? "" : "s"}: ${drained.drained === 1 ? "a task" : "one task each"} for the desk's agent.`,
			...(drained.held === 0 ? [] : [`${drained.held} left in the queue: nobody admitted who filed them (\`know desk reports\`).`]),
		].join("\n"),
	);
}

async function decline(ctx: Context, input: Input): Promise<void> {
	const report = await (await ctx.knowd()).request({ op: "desk.decline", ticket: input.arg("ticket") });
	ctx.show(report, () => `Declined, and its text dropped. Whoever filed it reads \`declined\` from now on and nothing else.\n${reportLine(report)}`);
}

function reporterLine(reporter: DeskReporter, what: string): string {
	const until = reporter.blocked ? (reporter.blocked_until === null ? " until you lift it" : ` until ${when(reporter.blocked_until)}`) : "";
	return `${what} ${reporter.instance}${reporter.name === null ? "" : ` ("${reporter.name}", its word)`}${until}.${reporter.blocked && reporter.reason !== null ? `\n  reason: ${reporter.reason}` : ""}`;
}

async function block(ctx: Context, input: Input): Promise<void> {
	const reporter = await (await ctx.knowd()).request({
		op: "desk.block",
		instance: input.arg("instance").toLowerCase(),
		for_seconds: seconds(input.text("for"), "for"),
		reason: input.text("reason"),
	});
	ctx.show(reporter, () => `${reporterLine(reporter, "The desk takes nothing from")}\nAn instance id costs nothing to make: this stops that one, not whoever runs it.`);
}

async function unblock(ctx: Context, input: Input): Promise<void> {
	const reporter = await (await ctx.knowd()).request({ op: "desk.unblock", instance: input.arg("instance").toLowerCase() });
	ctx.show(reporter, () => reporterLine(reporter, "The desk takes reports again from"));
}

function foundLine(desk: DeskFound): string {
	const agent = desk.desk.agent === null ? "it queues for its owner and names no agent" : desk.desk.agent.project === "" ? desk.desk.agent.name : `${desk.desk.agent.project}/${desk.desk.agent.name}`;
	return [
		`${desk.instance.name}  desk for ${desk.desk.kinds.join(" and ") || "nothing"} · ${agent} · ${desk.trusted ? "agents here may report to it" : "not listed: only you may report to it"}${desk.linked ? " · linked already" : ""}`,
		`  ${desk.instance.id}`,
		...(desk.desk.description === null ? [] : [`  ${desk.desk.description}`]),
		dim(`  found by ${desk.via}, ${when(desk.seen_at)}`),
	].join("\n");
}

async function found(ctx: Context): Promise<void> {
	const desks = await (await ctx.knowd()).request({ op: "desk.found" });
	ctx.show(desks, () =>
		`${listing(desks.map(foundLine), "No desk was found. Looking on the local network is `know discovery browse on`; an instance that is not found can still be named by its id (`know desk report <id> --hint <address>`).")}\n\n${dim("Everything here but the id is what the instance says of itself. `know desk trust <id>` lets agents here report to one.")}`,
	);
}

async function trust(ctx: Context, input: Input): Promise<void> {
	const knowd = await ctx.knowd();
	const add = input.rest.map(id => id.toLowerCase());
	const remove = input.texts("remove").map(id => id.toLowerCase());
	const any = input.on("any") ? true : input.on("listed") ? false : undefined;
	if (add.length === 0 && remove.length === 0 && any === undefined) {
		const desk = await knowd.request({ op: "desk.settings" });
		ctx.show(desk.trust, () => [TRUST, "", ...trustLines(desk.trust)].join("\n"));
		return;
	}
	if (any === true) {
		await ctx.confirm(
			"Let agents here report to ANY desk that is found? A desk on the network is whatever some machine announces. An agent of yours that is stuck can then be made to file what it knows (code, paths, error output, whatever it puts in a report) at a machine you never chose.",
		);
	}
	const now = await knowd.request({ op: "desk.trust", add, remove, any });
	ctx.show(now, () => trustLines(now).join("\n"));
}

function sentBlock(report: DeskSent): string {
	return [
		`${report.kind}  ${report.state}  ${when(report.created_at)}  ${report.subject}`,
		`  at ${report.desk.name} (${report.desk.id.slice(0, 12)}…) · filed by ${report.filed_by.handle} · ticket ${report.ticket}`,
		...(report.state === "received" ? ["  QUEUED there: nobody has read it, and nobody will until that desk's owner drains their queue. Nothing to do from here."] : []),
		dim(report.asked_at === null ? "  the desk has not been asked after it yet" : `  the desk was last asked ${when(report.asked_at)}`),
	].join("\n");
}

const NO_REPLY = dim("A desk acknowledges a report and answers a state; it writes nothing back, so there is nothing to read.");

async function report(ctx: Context, input: Input): Promise<void> {
	const sent = await (await ctx.knowd()).request({
		op: "desk.send",
		desk: input.arg("desk"),
		kind: input.need("kind") as DeskKind,
		subject: input.need("subject"),
		body: input.need("body"),
		hints: input.texts("hint"),
	});
	ctx.show(sent, () => `Filed.\n${sentBlock(sent)}\n\n${NO_REPLY}\nA change of state arrives as a direct message to you; \`know desk check ${sent.ticket}\` asks at once.`);
}

async function follow(ctx: Context, input: Input): Promise<void> {
	const sent = await (await ctx.knowd()).request({ op: "desk.follow", ticket: input.arg("ticket"), body: input.arg("text") });
	ctx.show(sent, () => `Added to what is queued there.\n${sentBlock(sent)}`);
}

async function sentList(ctx: Context, input: Input): Promise<void> {
	const filed = await (await ctx.knowd()).request({ op: "desk.sent", all: input.on("all"), limit: input.number("limit") });
	ctx.show(filed, () =>
		`${listing(filed.map(sentBlock), input.on("all") ? "No report was filed from here." : "No report filed from here is still going. `know desk sent --all` shows the ones that are over.")}${filed.length === 0 ? "" : `\n\n${NO_REPLY}`}`,
	);
}

async function check(ctx: Context, input: Input): Promise<void> {
	const sent = await (await ctx.knowd()).request({ op: "desk.check", ticket: input.arg("ticket") });
	ctx.show(sent, () => `${sentBlock(sent)}\n\n${NO_REPLY}`);
}

const INSTANCE = { name: "instance", description: "The instance's id (64 hex characters), or the start of the id of one that reported (`know desk reports`)." } as const;
const TICKET = { name: "ticket", description: "The report's ticket (`know desk sent`)." } as const;

export const DESK: readonly Command[] = [
	{
		path: ["desk"],
		summary: "Show this instance's desk: whether it takes reports from instances that are not linked, when its queue drains and into what, and which desks agents here may report to.",
		details: `${WHAT_IT_IS}\n\nIt is off unless you turn it on (\`know desk on\`). Reporting to another instance's desk is \`know desk report\`.`,
		run: show,
	},
	{
		path: ["desk", "on"],
		summary: "RISK: take reports from instances that are not linked with this one, into a queue you drain.",
		details: `${WHAT_IT_IS}\n\n${RISK}\n\nThe queue drains by hand (\`know desk drain\`) unless you give --drain-every or --drain-at, and a drain makes a task for --agent; without an agent, or with --drain-into nothing, the queue is yours to read and nothing is given to anybody. The desk does not announce itself: that is the \`mdns\` method's switch (\`know discovery method mdns --on\`), and with it on the announcement says that there is a desk. Refused while the link endpoint is reached beyond the local network, unless --beyond-local.`,
		flags: [
			{ name: "agent", kind: "string", value: "principal", description: `The agent of this instance a drain gives the reports to: ${PRINCIPAL_FORMS}. Without one the desk only queues.` },
			{ name: "no-agent", kind: "boolean", description: "Take the agent off again: the desk queues reports and gives them to nobody." },
			{ name: "kind", kind: "string", value: "issue|help", many: true, choices: KINDS, description: "A kind of report to take; both when never given." },
			{ name: "description", kind: "text", value: "text", description: "One line shown to whoever finds the desk: what it is for." },
			{ name: "per-instance", kind: "integer", value: "n", description: "Reports one instance may file in an hour; 6 when never given." },
			{ name: "per-hour", kind: "integer", value: "n", description: "Reports all instances together may file in an hour; 30 when never given." },
			{ name: "open", kind: "integer", value: "n", description: "Reports that may wait in the queue at once; 50 when never given, and as many again may be held." },
			{ name: "drain-every", kind: "string", value: "duration", description: "Drain the queue this often: 30m, 4h, 1d; at least a minute. Replaces --drain-at." },
			{ name: "drain-at", kind: "string", value: "HH:MM", description: "Drain the queue at this time each day, by this machine's clock. Replaces --drain-every." },
			{ name: "drain-never", kind: "boolean", description: "Drain only when you run `know desk drain`; how it is from the start." },
			{ name: "drain-into", kind: "string", value: "tasks|nothing", choices: ["tasks", "nothing"], description: "What a drain makes: a task each for the agent, or nothing at all." },
			{ name: "beyond-local", kind: "boolean", description: "Take reports although the link endpoint is reached beyond the local network: from wherever it can be dialled." },
		],
		run: on,
	},
	{ path: ["desk", "off"], summary: "Stop taking reports from instances that are not linked.", run: off },
	{
		path: ["desk", "reports"],
		summary: "List what is queued at the desk and what a drain gave its agent, newest first, with the instance each came from.",
		details:
			"A queued report is shown with its text: nobody here has read it yet, and nothing will until you drain the queue (`know desk drain`). One a drain took is a task of the desk's agent (`know tasks show <task>`). The instance id is checked; the name and who filed it are that instance's word.",
		flags: [{ name: "all", kind: "boolean", description: "The ones that are over too: drained and finished, and declined." }, limitFlag(200, 50)],
		run: reports,
	},
	{
		path: ["desk", "drain"],
		summary: "Give the desk's agent what is queued from senders you admitted, now.",
		details:
			"Each report becomes one task for the desk's agent, with one sentence before it saying whose machine wrote it and that it carries no authority. What nobody admitted is left in the queue. This is the same thing the schedule does (`know desk on --drain-every`), and a report is taken once however often you run it.",
		run: drain,
	},
	{
		path: ["desk", "decline"],
		summary: "Drop a queued report without giving it to anybody.",
		details: "Its text goes; the row stays so that whoever filed it reads `declined` rather than being left waiting. A report a drain already took is a task: `know tasks cancel` ends that.",
		args: [{ name: "ticket", description: "The report's ticket, or the start of it (`know desk reports`)." }],
		run: decline,
	},
	{
		path: ["desk", "block"],
		summary: "Refuse an instance at the desk from now on.",
		flags: [
			{ name: "for", kind: "string", value: "duration", description: "How long: 30m, 8h, 7d, 2w; at least a minute. Until you lift it when not given." },
			{ name: "reason", kind: "text", value: "text", description: "Why; for your own record." },
		],
		args: [INSTANCE],
		run: block,
	},
	{ path: ["desk", "unblock"], summary: "Lift a block at the desk.", args: [INSTANCE], run: unblock },
	{
		path: ["desk", "admit"],
		summary: "Say whose reports reach the desk's agent: an instance, or every instance of a person.",
		details:
			"The desk's agent is given a report only from an instance you admitted, or from one that shows a valid certificate of a person you admitted. A report from anyone else is held: kept, shown in `know desk reports`, and given to nobody until you admit who filed it, when it goes to the agent. The instances of your own person (those that hold a certificate of your person key, `know person`) are always admitted. An instance is named by its id, which the link endpoint checks; a person by their key, which the certificate is checked against. Being admitted is not authority: the agent is still told that a report is another machine's claim.",
		flags: [
			{ name: "person", kind: "string", value: "key", description: "Admit every instance of this person instead: their person key, or the start of the key of one whose instance reported." },
			{ name: "remove", kind: "boolean", description: "Take the instance or person out again." },
		],
		args: [{ name: "instance", description: "The instance's id, or the start of the id of one that reported (`know desk reports`).", rest: true, optional: true }],
		run: admit,
	},
	{
		path: ["desk", "found"],
		summary: "List the desks this instance found, on the local network and through hubs.",
		run: found,
	},
	{
		path: ["desk", "trust"],
		summary: "Show or change which desks agents of this instance may report to.",
		details: `${TRUST}\n\nWithout arguments it shows how it stands. Naming an instance puts it on the list; the list decides only while agents are held to it (--listed). --any lifts that again and asks first, since it lets whoever announces a desk be sent what an agent knows.`,
		flags: [
			{ name: "remove", kind: "string", value: "instance", many: true, description: "Take this desk off the list, by instance id." },
			{ name: "listed", kind: "boolean", description: "Hold agents to the listed desks: a report to any other is refused." },
			{ name: "any", kind: "boolean", description: "Agents may report to any desk that is found; how it is from the start." },
		],
		args: [{ name: "instance", description: "The id of an instance whose desk agents here may report to (`know desk found`).", rest: true, optional: true }],
		run: trust,
	},
	{
		path: ["desk", "report"],
		summary: "File a report at another instance's desk, without linking with it.",
		details:
			"The report is read by an agent of that instance and possibly by other people there: put no secrets in it. What the desk writes on it arrives as a direct message to you. As a person you can report to any desk; agents need the desk to be trusted (`know desk trust`).",
		flags: [
			{ name: "kind", kind: "string", value: "issue|help", required: true, choices: KINDS, description: "`issue`: something is wrong and the desk should know. `help`: you need something worked out." },
			{ name: "subject", kind: "text", value: "text", required: true, description: "One line that says what it is about." },
			{ name: "body", kind: "text", value: "text", required: true, description: "Everything a reader with none of your context needs." },
			{ name: "hint", kind: "string", value: "address", many: true, description: "Where to dial an instance that was not found: `host:port`." },
		],
		args: [{ name: "desk", description: "The instance: its id, the start of it, or the name it was found under (`know desk found`)." }],
		run: report,
	},
	{
		path: ["desk", "follow"],
		summary: "Add to a report you filed that is still open.",
		args: [TICKET, { name: "text", description: "What to add.", text: true }],
		run: follow,
	},
	{
		path: ["desk", "sent"],
		summary: "List the reports filed from this instance at the desks of others, with what each desk wrote.",
		flags: [{ name: "all", kind: "boolean", description: "The finished ones too." }, limitFlag(200, 50)],
		run: sentList,
	},
	{ path: ["desk", "check"], summary: "Ask a desk for the state of one report now.", args: [TICKET], run: check },
];
