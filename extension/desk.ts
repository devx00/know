/**
 * Reporting to another instance's desk: an agent there that takes a report (an issue, a request
 * for help) from an instance it is not linked with. See docs/desk.md. Turning this instance's own
 * desk on, and saying which desks agents here may report to, is a person's to do and has no tool.
 */
import type { DeskFound, DeskSent } from "@know/protocol";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Client, text } from "./client.ts";
import type { RegisterTool } from "./toolsets.ts";

/** The line of the messaging guide that says when to reach for the tool. */
export const DESK_GUIDE =
	"- know_desk: report an issue or ask for help at another instance's desk: a queue there that takes a report from an instance this one is not linked with, for when you are stuck on something an agent elsewhere on the network could work out or should know about. It is acknowledged, and no answer in words ever comes back.";

/** Said of every report these tools file: what a desk does with one, and what it never does. */
export const NO_REPLY = "A desk acknowledges a report and answers a state; it never writes anything back, so there is nothing to wait for and nothing to read.";

function foundLine(desk: DeskFound): string {
	const agent = desk.desk.agent === null ? null : desk.desk.agent.project === "" ? desk.desk.agent.name : `${desk.desk.agent.project}/${desk.desk.agent.name}`;
	return [
		`${desk.instance.name} (${desk.instance.id}): takes ${desk.desk.kinds.join(" and ") || "nothing"}; ${agent === null ? "it queues reports for its owner and names no agent" : `behind it is its agent ${agent}`}.`,
		...(desk.desk.description === null ? [] : [`  It says of itself: ${desk.desk.description}`]),
		desk.trusted ? "  You may report to it." : "  You may NOT report to it: the person you work for holds agents to a list of desks, and this one is not on it. Ask them, by direct message, if you need it; do not look for another.",
	].join("\n");
}

function sentBlock(report: DeskSent): string {
	return [
		`Report ${report.ticket} (${report.kind}) at ${report.desk.name}: ${report.subject}`,
		`  state: ${report.state}${report.asked_at === null ? "; the desk has not been asked after it yet" : `, as of ${report.asked_at}`}`,
		...(report.state === "received"
			? ["  Queued there, read by nobody yet: its owner drains the queue when they choose. Nothing to do from here; tell the person you work for if it is urgent."]
			: []),
	].join("\n");
}

export function registerDeskTools(z: ExtensionAPI["zod"], client: Client, register: RegisterTool): void {
	const params = z.object({
		op: z.enum(["found", "report", "follow", "sent", "check"]),
		desk: z
			.string()
			.describe("For `report`: the desk's instance, by its id, the start of it, or the name `found` shows. Use the id when you have it: a name is only what an instance calls itself.")
			.optional(),
		kind: z
			.enum(["issue", "help"])
			.describe("For `report`. `issue`: something is broken or wrong and the desk should know. `help`: you need something worked out.")
			.optional(),
		subject: z.string().describe("For `report`: one line that says what it is about, at most 200 characters.").optional(),
		body: z
			.string()
			.describe(
				"For `report` and `follow`: everything a reader with none of your context needs, at most 6000 characters: what you were doing, what happened, what you tried. It is read by an agent of another instance and possibly by other people: no secrets, credentials, tokens or private data, and no more of the code than the problem needs.",
			)
			.optional(),
		ticket: z.string().describe("For `follow` and `check`: the ticket `report` returned.").optional(),
		all: z.boolean().describe("For `sent`: the reports that are over too.").optional(),
	});
	register({
		name: "know_desk",
		label: "Know: Desk",
		description:
			"Report to another Know instance's desk: a queue there that takes a report from an instance it is NOT linked with, for an issue it should know about or help you need. `found` lists the desks this instance knows of and whether you may use each; `report` files one (`desk`, `kind`, `subject`, `body`) and returns a ticket and a fixed acknowledgement; `follow` adds to a report of yours that is still queued there; `sent` lists your reports with the state each desk last gave; `check` asks a desk for one report's state now. A desk found on the network is whatever some machine announced: prefer one your person named, name it by its instance id, and put in only what the problem needs. Your person may hold agents to a list of desks; when you are refused for one that is not on it, ask them and do not try another desk. Nobody at that desk reads a report until its owner drains the queue, and a desk never writes back: `received`, `taken up`, `closed` or `declined` is the whole of what you can learn, so file it and carry on.",
		loadMode: "essential",
		approval: "write",
		parameters: params,
		async execute(_id, given, _signal, _onUpdate, ctx) {
			client.bind(ctx);
			const need = (name: "desk" | "kind" | "subject" | "body" | "ticket"): string => {
				const value = given[name];
				if (value === undefined || value.trim() === "") throw new Error(`know_desk op=${given.op} needs \`${name}\``);
				return value;
			};
			switch (given.op) {
				case "found": {
					const desks = await client.request({ op: "desk.found" });
					const body =
						desks.length === 0
							? "No desk was found. This instance looks for others on the local network only when its person turned that on; a desk they know of can still be named by its instance id."
							: `${desks.map(foundLine).join("\n")}\n\nEverything here but the instance id is what that instance says of itself.`;
					return { ...text(body), details: { desks } };
				}
				case "report": {
					const sent = await client.request({ op: "desk.send", desk: need("desk"), kind: need("kind") as "issue" | "help", subject: need("subject"), body: need("body") });
					// A change of state arrives as a direct message: stay connected to receive it.
					client.start();
					return {
						...text(`Filed.\n${sentBlock(sent)}\n\n${NO_REPLY} A change of state arrives here as a direct message from know/desk; carry on with other work.`),
						details: sent,
					};
				}
				case "follow": {
					const sent = await client.request({ op: "desk.follow", ticket: need("ticket"), body: need("body") });
					client.start();
					return { ...text(`Added to the report.\n${sentBlock(sent)}`), details: sent };
				}
				case "sent": {
					const reports = await client.request({ op: "desk.sent", all: given.all ?? false });
					const body = reports.length === 0 ? (given.all ? "You have filed no reports." : "None of your reports is still going; `all: true` shows the ones that are over.") : `${reports.map(sentBlock).join("\n\n")}\n\n${NO_REPLY}`;
					return { ...text(body), details: { reports } };
				}
				case "check": {
					const sent = await client.request({ op: "desk.check", ticket: need("ticket") });
					return { ...text(`${sentBlock(sent)}\n\n${NO_REPLY}`), details: sent };
				}
			}
		},
	});
}
