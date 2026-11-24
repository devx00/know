/**
 * The starter types: a small general set to record with from the first day, so that a project
 * does not begin by designing schemas. Notes (`decision`, `finding`, `how-to`) are separate
 * entries each time; things that persist (`component`, `fact`) are keyed, so that what is learned
 * about one later updates its entry instead of adding a second one. The notes point at the
 * entries they are about with a reference to an entry of any type: usually components, which is
 * what lets a reader go from a service to everything known about it (`know links <id> --in`),
 * but equally another note or any other entry.
 */
import type { RequestInput } from "@know/protocol";

export type StarterType = Omit<Extract<RequestInput, { op: "type.define" }>, "op">;

/** `about`: the reference every note type has to the entries it concerns, of whatever type. */
function about(what: string): Record<string, unknown> {
	return {
		type: "array",
		items: { type: "string", "x-know-ref": "*" },
		description: `Ids of the entries ${what}: components, or entries of any other type. Look each up (or record it) first; leave this out when none applies.`,
	};
}

const NOTES = { type: "string", description: "Anything worth knowing that fits none of the other fields." };

/** In the order they must be defined: a type is defined after the types it refers to. */
export const STARTER_TYPES: readonly StarterType[] = [
	{
		name: "component",
		description:
			"A part of a system that persists and changes: a service, library, application, database, job, piece of infrastructure or external system. One entry per component, identified by its name: when something about it changes, update its entry. Decisions, findings, how-tos and facts usually refer to it with `about`, which can also hold entries of other types.",
		key: ["name"],
		schema: {
			type: "object",
			additionalProperties: false,
			required: ["name", "kind", "purpose"],
			properties: {
				name: {
					type: "string",
					minLength: 1,
					maxLength: 120,
					description: "The name people and code call it by, e.g. `accounts-api`. It identifies the component: recording the same name again is an update.",
				},
				kind: {
					type: "string",
					enum: ["service", "library", "application", "database", "job", "infrastructure", "external", "other"],
					description: "What sort of thing it is. `external`: run by someone else (a vendor API, another team's system).",
				},
				purpose: { type: "string", minLength: 1, description: "What it is for, in a sentence or two: what would be missing without it." },
				repository: { type: "string", description: "Where its source is: a repository URL, and the path within it when it shares one." },
				location: { type: "string", description: "Where it runs or is reached: a URL, a host, a cluster and namespace, a package registry." },
				owner: { type: "string", description: "Who is responsible for it: a team or a person." },
				status: {
					type: "string",
					enum: ["planned", "active", "deprecated"],
					description: "`deprecated`: still there, not to be built on. Retire the entry once the component is gone.",
				},
				depends_on: {
					type: "array",
					items: { type: "string", "x-know-ref": "component" },
					description: "Ids of the `component` entries it needs in order to work.",
				},
				notes: NOTES,
			},
		},
	},
	{
		name: "decision",
		description:
			"A choice made between alternatives, and why: architecture, conventions, tools, what is in and out of scope. Record it when the choice is made, so that nobody reopens it without knowing the reasons. When a later decision replaces it, record the new one with `supersedes` and retire this one.",
		schema: {
			type: "object",
			additionalProperties: false,
			required: ["decision", "context"],
			properties: {
				decision: { type: "string", minLength: 1, description: "What was decided, stated as the rule now in force: \"Invoices are numbered per customer, not globally.\"" },
				context: { type: "string", minLength: 1, description: "The situation that forced a choice: the problem, the constraints, what mattered most." },
				alternatives: {
					type: "array",
					description: "What else was considered. An alternative without its reason for losing tells the next reader nothing.",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["option", "rejected_because"],
						properties: {
							option: { type: "string", minLength: 1, description: "The alternative, in a phrase." },
							rejected_because: { type: "string", minLength: 1, description: "Why it was not chosen." },
						},
					},
				},
				consequences: { type: "string", description: "What follows from it: what becomes easier, what becomes harder, what must now be done." },
				status: {
					type: "string",
					enum: ["proposed", "accepted"],
					description: "`proposed` while it still awaits someone's agreement; otherwise `accepted`, which is assumed when left out.",
				},
				decided_by: { type: "string", description: "Who decided: a person, a team, or the principal id of an agent." },
				decided_on: { type: "string", format: "date", description: "The day it was decided, as YYYY-MM-DD." },
				supersedes: { type: "string", "x-know-ref": "decision", description: "Id of the `decision` this one replaces." },
				about: about("the decision applies to"),
				notes: NOTES,
			},
		},
	},
	{
		name: "finding",
		description:
			"Something learned by looking: the cause of a bug, how a system really behaves, a gotcha, a measurement, a risk. Record what was observed and how, so that someone else can see it again; an interpretation without evidence is not a finding. Others can then `assess` it.",
		schema: {
			type: "object",
			additionalProperties: false,
			required: ["observation", "evidence"],
			properties: {
				kind: { type: "string", enum: ["bug", "behaviour", "gotcha", "measurement", "risk"], description: "What sort of finding it is." },
				observation: { type: "string", minLength: 1, description: "What was observed, as a fact: what happens, where, under which conditions." },
				evidence: {
					type: "string",
					minLength: 1,
					description: "How it was observed, precisely enough to repeat: the command and its output, the file and line, the log excerpt, the measurement and how it was taken.",
				},
				cause: { type: "string", description: "Why it happens, if that is known. Say so when it is a hypothesis." },
				implication: { type: "string", description: "What to do, or to avoid, because of it." },
				observed_in: { type: "string", description: "The version, commit or environment it was observed in." },
				observed_on: { type: "string", format: "date", description: "The day it was observed, as YYYY-MM-DD." },
				about: about("the finding concerns"),
				notes: NOTES,
			},
		},
	},
	{
		name: "how-to",
		description:
			"A procedure that was carried out and worked: how to deploy, release, reproduce, set up, recover. Record it after doing it, with the exact commands, so that the next agent follows it instead of working it out again. Update it when a step changes.",
		schema: {
			type: "object",
			additionalProperties: false,
			required: ["goal", "steps"],
			properties: {
				goal: { type: "string", minLength: 1, description: "What following it achieves: \"A new version of accounts-api is running in production.\"" },
				prerequisites: { type: "array", items: { type: "string" }, description: "What must be true or at hand before starting: access, tools, state." },
				steps: {
					type: "array",
					minItems: 1,
					description: "In the order they are done.",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["do"],
						properties: {
							do: { type: "string", minLength: 1, description: "What to do in this step." },
							command: { type: "string", description: "The exact command, when the step is one." },
							expect: { type: "string", description: "What shows that the step worked, before going on." },
						},
					},
				},
				verify: { type: "string", description: "How to tell at the end that the goal is reached." },
				pitfalls: { type: "array", items: { type: "string" }, description: "What goes wrong, and what to do then." },
				last_done_on: { type: "string", format: "date", description: "The last day it was carried out and worked as written, as YYYY-MM-DD." },
				about: about("the procedure operates on"),
				notes: NOTES,
			},
		},
	},
	{
		name: "fact",
		description:
			"A piece of reference information that is looked up rather than worked out: an address, a limit, a version in use, a contact, a naming rule, where something is kept. One entry per subject: when the fact changes, update its entry, so that the old value is not found beside the new one. Never a secret itself; only where the secret is kept.",
		key: ["subject"],
		schema: {
			type: "object",
			additionalProperties: false,
			required: ["subject", "statement", "source"],
			properties: {
				subject: {
					type: "string",
					minLength: 1,
					maxLength: 200,
					description:
						"Exactly what the fact is about, specific enough to have one answer: `staging database address`, not `staging`. It identifies the fact: search for the subject before recording, and update the entry that has it.",
				},
				statement: { type: "string", minLength: 1, description: "The fact, in a sentence that is complete without the subject or the title." },
				value: { type: "string", description: "The exact value, when the fact is one: the address, the number with its unit, the version, the name. Verbatim, for copying." },
				source: { type: "string", minLength: 1, description: "Where it is stated or how to check it: a file and line, a URL, a command, the person who said it." },
				as_of: { type: "string", format: "date", description: "The day it was last known to be true, as YYYY-MM-DD." },
				about: about("the fact is about"),
				notes: NOTES,
			},
		},
	},
];
