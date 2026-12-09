/** `know setup`: the configuration wizard, its unattended form, and the check of what is set up. */
import { type Command, type FlagDef, type Input, UsageError } from "../args.ts";
import type { Context } from "../context.ts";
import { bold, dim } from "../format.ts";
import { ANSWERS, AnswerError, type Answers, answersOfFile, flagName, readAnswers, valueText } from "../setup/answers.ts";
import { apply, describe, doable, type Outcome, stampOf } from "../setup/apply.ts";
import { type Host, systemHost } from "../setup/host.ts";
import { type Action, buildPlan, Secret, type Secrets } from "../setup/plan.ts";
import { type Finding, type Level, SECTIONS, type Section } from "../setup/sections.ts";
import { probe, type State } from "../setup/state.ts";
import { Cancelled, terminalUi, type Ui } from "../setup/ui.ts";

const MARK: Record<Level, string> = { ok: "ok  ", off: "off ", info: "    ", warn: "warn", problem: "FAIL" };

function findingText(finding: Finding): string {
	const [first = "", ...more] = finding.text.split("\n");
	return [`  ${MARK[finding.level]}  ${first}`, ...more.map(line => `        ${line}`), ...(finding.fix === undefined ? [] : [dim(`        -> ${finding.fix}`)])].join("\n");
}

function sectionsNamed(name: string | undefined): readonly Section[] {
	if (name === undefined) return SECTIONS;
	const section = SECTIONS.find(candidate => candidate.id === name);
	if (section === undefined) throw new UsageError(`\`know setup\` has no section \`${name}\`. The sections: ${SECTIONS.map(candidate => candidate.id).join(", ")}.`);
	return [section];
}

/** The state of every section, changing nothing. Fails (exit code 1) when a section has a problem. */
export function check(ctx: Pick<Context, "show">, state: State, sections: readonly Section[]): void {
	const report = sections.map(section => ({ id: section.id, title: section.title, findings: section.check(state) }));
	const count = (level: Level): number => report.flatMap(section => section.findings).filter(finding => finding.level === level).length;
	const problems = count("problem");
	ctx.show({ sections: report, problems, warnings: count("warn") }, () =>
		[
			...report.map(section => `${bold(section.title)} ${dim(`(${section.id})`)}\n${section.findings.map(findingText).join("\n")}`),
			problems === 0 ? `Nothing is broken${count("warn") === 0 ? "" : `; ${count("warn")} warning(s)`}. \`off\` marks what is not in use, which is a choice.` : `${problems} problem(s). \`know setup <section>\` goes through one section.`,
		].join("\n\n"),
	);
	if (problems > 0) process.exitCode = 1;
}

/** The answers of the unattended form: the file first, then the flags over it. */
async function givenAnswers(input: Input): Promise<Answers> {
	const file = input.text("answers");
	let fromFile: Answers = {};
	if (file !== undefined) {
		const source = Bun.file(file);
		if (!(await source.exists())) throw new UsageError(`--answers: ${file} is not there.`);
		try {
			fromFile = answersOfFile(Bun.YAML.parse(await source.text()), file);
		} catch (err) {
			if (err instanceof AnswerError) throw err;
			throw new UsageError(`--answers: ${file} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	const flags = ANSWERS.flatMap(def => {
		const value = input.text(flagName(def.key));
		return value === undefined ? [] : [[def.key, value] as const];
	});
	return { ...fromFile, ...readAnswers(flags, "The command line") };
}

/**
 * Goes through the sections, asking. The state is read again after `identity` when a name was
 * given and knowd could not be asked without one, so that the sections after it see knowd.
 */
async function interview(host: Host, ui: Ui, first: State, sections: readonly Section[], answers: Answers, secrets: Secrets): Promise<State> {
	ui.say("This goes through what Know can be set up to do on this machine. Every question shows what is set now; Enter keeps it.\nNothing is changed until you have seen the list of changes at the end and agreed to it.");
	let state = first;
	for (const [index, section] of sections.entries()) {
		ui.say(`\n${bold(`── ${index + 1}/${sections.length}  ${section.title} `)}${dim(`(${section.id})`)}\n${section.about}\n`);
		ui.say(section.check(state).map(findingText).join("\n"));
		if (section.ask !== undefined) {
			ui.say("");
			await section.ask(state, ui, answers, secrets);
		}
		if (section.id === "identity" && answers.user !== undefined && state.knowd === null && state.daemon.down === null) state = await probe(host, answers.user);
	}
	return state;
}

/** The plan for `answers`; a wrong combination of them is the caller's to fix, said as the usage error it is. */
function planOf(state: State, answers: Answers, secrets: Secrets, sections: readonly Section[]): Action[] {
	try {
		return buildPlan(
			state,
			answers,
			secrets,
			sections.map(section => section.id),
		);
	} catch (err) {
		if (err instanceof AnswerError) throw new UsageError(`${err.message} Nothing was changed.`);
		throw err;
	}
}

export async function runSetup(ctx: Context, input: Input, host: Host, makeUi: () => { ui: Ui; close(): void } = terminalUi): Promise<void> {
	const sections = sectionsNamed(input.optionalArg("section"));
	const unattended = input.on("yes");
	const dry = input.on("dry-run");
	if (input.on("check")) {
		check(ctx, await probe(host), sections);
		return;
	}
	let answers: Answers;
	try {
		answers = await givenAnswers(input);
	} catch (err) {
		if (err instanceof AnswerError) throw new UsageError(err.message);
		throw err;
	}
	const only = sections.length === 1 ? sections[0] : undefined;
	const stray = only === undefined ? undefined : ANSWERS.find(def => def.section !== only.id && answers[def.key] !== undefined);
	if (only !== undefined && stray !== undefined) {
		throw new UsageError(`\`${stray.key}\` is an answer of the section \`${stray.section}\`, and only \`${only.id}\` was asked for. Run \`know setup\` without a section to apply answers to several.`);
	}
	if (!unattended && !ctx.interactive) {
		throw new UsageError("`know setup` asks questions, and this is not a terminal. `know setup --check` reports what is set up; `know setup --yes` with answers (flags, or --answers <file>) applies them without asking.");
	}
	// A name given here is who knowd is asked as, so that a first run can read and set what knowd keeps.
	const first = await probe(host);
	const state = unattended && answers.user !== undefined && first.knowd === null && first.daemon.down === null ? await probe(host, answers.user) : first;
	const secrets: Secrets = {};
	const stamp = stampOf(host.now());
	if (unattended) {
		const key = (host.env[state.config.inference.key_env] ?? "").trim();
		// The key comes from the environment and goes to the file the answers name: never through a flag, where the process list shows it.
		if (key !== "" && answers.inference_key_file !== undefined) secrets.inferenceKey = new Secret(key);
		const actions = planOf(state, answers, secrets, sections);
		ctx.note(actions.length === 0 ? "Everything asked for is so already: nothing to change." : describe(host, state, actions, stamp));
		if (dry || doable(actions).length === 0) {
			if (ctx.json) ctx.print(JSON.stringify({ actions, applied: false }, null, 2));
			return;
		}
		ctx.note("");
		const outcomes = await apply(host, state, actions, stamp, ctx.note);
		finish(ctx, actions, outcomes);
		return;
	}
	const { ui, close } = makeUi();
	try {
		const asked = await interview(host, ui, state, sections, answers, secrets);
		const actions = planOf(asked, answers, secrets, sections);
		ui.say(`\n${bold("── What will be done")}\n`);
		if (actions.length === 0) {
			ui.say("Nothing: everything stays as it is.");
			return;
		}
		ui.say(describe(host, asked, actions, stamp));
		if (doable(actions).length === 0) return;
		if (dry) {
			ui.say("\n--dry-run: nothing was changed.");
			return;
		}
		ui.say("");
		if (!(await ui.yes(`Apply ${doable(actions).length === 1 ? "this change" : `these ${doable(actions).length} changes`}?`, false))) {
			ui.say("Nothing was changed.");
			return;
		}
		const outcomes = await apply(host, asked, actions, stamp, ui.say);
		finish(ctx, actions, outcomes);
	} catch (err) {
		if (err instanceof Cancelled) {
			ui.say("\nCancelled: nothing was changed.");
			process.exitCode = 1;
			return;
		}
		throw err;
	} finally {
		close();
	}
}

function finish(ctx: Context, actions: readonly Action[], outcomes: readonly Outcome[]): void {
	const failed = outcomes.filter(outcome => outcome.failure !== null);
	if (ctx.json) ctx.print(JSON.stringify({ actions, applied: true, failed: failed.map(outcome => ({ action: outcome.action, failure: outcome.failure })) }, null, 2));
	if (failed.length > 0) throw new Error(`${failed.length} of ${outcomes.length} steps failed; the others were done. \`know setup --check\` shows where things stand.`);
	ctx.note(`\nDone. \`know setup --check\` shows where things stand.`);
}

const ANSWER_FLAGS: readonly FlagDef[] = ANSWERS.map(def => ({ name: flagName(def.key), kind: "string", value: valueText(def.spec), description: def.description }));

export const SETUP: readonly Command[] = [
	{
		path: ["setup"],
		summary: "Set up Know on this machine, or check what is set up: a wizard that asks, shows what it would change, and changes it once you agree.",
		details: [
			`The sections, in order: ${SECTIONS.map(section => `\`${section.id}\` (${section.title.toLowerCase()})`).join(", ")}. Each shows what is set now and explains the choice; Enter keeps what is there. It can be run again at any time.`,
			"Nothing is changed before the list of changes at the end is agreed to: every file written (a copy of the old one is kept in `~/.know/backups/setup-<time>/`) and every command run. The compose stack is restarted only when you say so, in a question of its own.",
			"`--check` changes nothing and exits with 1 when something is broken. `--yes` asks nothing: the answers are the flags below, or the same names in a YAML file (`--answers`, with `_` for `-`), and whatever has no answer is left as it is. `--dry-run` shows the changes and stops.",
			"A key for the inference service is typed into the wizard without being shown, or, unattended, taken from the environment variable `inference.key_env` names; it is written to the key file (mode 0600) and nowhere else.",
			"docs/setup.md describes each section.",
		].join("\n\n"),
		args: [{ name: "section", description: "Go through, check or apply only this section.", optional: true }],
		flags: [
			{ name: "check", kind: "boolean", description: "Report the state of every section and change nothing." },
			{ name: "dry-run", kind: "boolean", description: "Show what would be written and run, and stop." },
			{ name: "answers", kind: "string", value: "file", description: "A YAML file of answers, for --yes." },
			{ name: "repo", kind: "string", value: "dir", description: "The checkout of Know (compose.yaml, link/, extension/). Found from where `know` was built when not given." },
			...ANSWER_FLAGS,
		],
		run: (ctx, input) => runSetup(ctx, input, systemHost({ cwd: ctx.cwd, repo: input.text("repo") })),
	},
];
