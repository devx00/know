/** What arrived for the person and waits for them: `#/inbox[?state=all]`. One item per conversation in which someone wrote to them. */
import { type Handoff, type InboxItem, isKnowdPrincipal, noticeTitle, type RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AddressField, useResolved } from "../address.tsx";
import { Prose } from "../boundary.tsx";
import { useHandles, usePrincipals } from "../data.ts";
import { count } from "../format.ts";
import { nameProblem, SLUG_MAX } from "../identity.ts";
import { useConnectionState, useKnowd } from "../knowd.tsx";
import { channelHref, placeHref, usePlace } from "../route.ts";
import { Avatar, homeName, Problem, principalRole, QueryNote, Time } from "../ui.tsx";
import "./inbox/inbox.css";
import { useHandoffs, useInbox, useInboxChanged } from "./inbox/queries.ts";
import { type BlockTerms, BlockTermsFields, DAY_BLOCK, termsRequest } from "./inbox/terms.tsx";

type DismissRequest = Extract<RequestInput, { op: "inbox.dismiss" }>;
type HandRequest = Extract<RequestInput, { op: "inbox.hand" }>;
type BlockWhat = NonNullable<DismissRequest["block"]>["what"];
type Act = "respond" | "hand" | "block";

const BODY_MAX = 8000;
const PROMPT_MAX = 4000;
const CWD_MAX = 1000;
const STATE_LABELS: Record<InboxItem["state"], string> = {
	new: "waits for you",
	answered: "answered",
	dismissed: "set aside",
	handed: "handed to an agent",
};
/** The class that colours each state like the other statuses of the page. */
const STATE_CLASSES: Record<InboxItem["state"], string> = { new: "pending", answered: "granted", dismissed: "", handed: "granted" };

export function Inbox() {
	const { params } = usePlace();
	const all = params.get("state") === "all";
	const inbox = useInbox(all ? "all" : "open");
	const items = inbox.data ?? [];
	const handoffs = useHandoffs(items.some(item => item.handoff !== null));
	return (
		<section className="stream inbox">
			<div className="toolbar">
				<nav className="segmented" aria-label="Which items">
					<a href={placeHref("inbox")} aria-current={all ? undefined : "true"}>
						Waiting
					</a>
					<a href={placeHref("inbox", [], { state: "all" })} aria-current={all ? "true" : undefined}>
						All
					</a>
				</nav>
			</div>
			<p className="hint">
				When someone writes to you directly, the conversation waits here until you answer it, set it aside or hand it to an
				agent. A message sent to you as a person arrives on every instance of yours; what you do with it on one is done on
				all of them.
			</p>
			<QueryNote query={inbox} empty={items.length === 0 && (all ? "Nothing has arrived for you yet." : "Nothing waits for you.")} />
			<ul className={inbox.isPlaceholderData ? "cards stale" : "cards"}>
				{items.map(item => (
					<li key={item.id}>
						<ItemCard item={item} handoff={handoffs.data?.find(known => known.id === item.handoff)} />
					</li>
				))}
			</ul>
		</section>
	);
}

function ItemCard({ item, handoff }: { item: InboxItem; handoff: Handoff | undefined }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const handles = useHandles();
	const me = useConnectionState().principal?.id;
	const [act, setAct] = useState<Act | null>(null);
	const dismiss = useMutation({
		mutationFn: () => connection.request({ op: "inbox.dismiss", id: item.id }),
		onSuccess: changed,
	});
	const { from, last } = item;
	// A notice is this instance speaking: nothing reads an answer to it, there is no sender to
	// block, and handing it on would ask an agent to answer knowd.
	const notice = isKnowdPrincipal(from);
	const waiting = item.state === "new";
	const toggle = (next: Act) => setAct(current => (current === next ? null : next));
	return (
		<article className="card inbox-item">
			<div className="byline">
				<Avatar principal={from} />
				<span className={notice ? "who" : "who mono"}>{notice ? noticeTitle(last.body) : from.handle}</span>
				<span>{principalRole(from, handles)}</span>
				{item.for.id !== me && (
					<span>
						to <span className="who mono">{item.for.handle}</span>
					</span>
				)}
				<span>{count(item.messages, "message")}</span>
				<Time at={item.updated_at} />
				<span className={`status ${STATE_CLASSES[item.state]}`}>{STATE_LABELS[item.state]}</span>
			</div>
			<div className="inbox-last">
				{last.created_by.id !== from.id && <span className="who">{last.created_by.handle}: </span>}
				{last.body !== "" ? (
					<Prose text={last.body} />
				) : last.entry !== null ? (
					"Shared a knowledge entry."
				) : (
					"An empty message."
				)}
			</div>
			{item.state === "handed" && <Handed item={item} handoff={handoff} />}
			<div className="actions">
				{waiting && (
					<>
						{!notice && (
							<button type="button" className="primary" aria-expanded={act === "respond"} onClick={() => toggle("respond")}>
								Respond
							</button>
						)}
						{!notice && (
							<button type="button" aria-expanded={act === "hand"} onClick={() => toggle("hand")}>
								Hand to an agent
							</button>
						)}
						<button
							type="button"
							disabled={dismiss.isPending}
							onClick={() => dismiss.mutate()}
							title={
								notice
									? "Sets the notice aside: it stops waiting for you. What it says happened stands."
									: "Sets it aside without answering. The sender is not told. A later message from them opens a new item."
							}
						>
							Dismiss
						</button>
						{!notice && (
							<button type="button" className="quiet" aria-expanded={act === "block"} onClick={() => toggle("block")}>
								Block the sender
							</button>
						)}
					</>
				)}
				<a href={channelHref(item.channel)}>Open the conversation</a>
			</div>
			<Problem error={dismiss.error} />
			{waiting && act === "respond" && <RespondForm item={item} onDone={() => setAct(null)} />}
			{waiting && act === "hand" && <HandForm item={item} onDone={() => setAct(null)} />}
			{waiting && act === "block" && <BlockForm item={item} onDone={() => setAct(null)} />}
		</article>
	);
}

/** Where a handed item went, and for a new session what became of starting it. */
function Handed({ item, handoff }: { item: InboxItem; handoff: Handoff | undefined }) {
	return (
		<p className="hint">
			{item.handed_to !== null ? (
				<>
					Handed to <span className="who mono">{item.handed_to.handle}</span>.
				</>
			) : handoff === undefined || handoff.status === "pending" ? (
				"Handed to a new session, which no host has started yet. A component on your machine that starts sessions has to be running for that."
			) : handoff.status === "claimed" ? (
				`Handed to a new session, which ${handoff.host ?? "a host"} is starting.`
			) : handoff.status === "failed" ? (
				<span className="problem">The new session could not be started: {handoff.error ?? "no reason was given"}.</span>
			) : (
				"Handed to a new session, which was started."
			)}
			{item.prompt !== null && <> Your instruction: {item.prompt}</>}
		</p>
	);
}

function RespondForm({ item, onDone }: { item: InboxItem; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [body, setBody] = useState("");
	const text = body.trim();
	const respond = useMutation({
		mutationFn: () => connection.request({ op: "inbox.respond", id: item.id, body: text }),
		onSuccess: () => {
			changed();
			onDone();
		},
	});
	return (
		<form
			className="inbox-form"
			onSubmit={event => {
				event.preventDefault();
				if (text !== "" && !respond.isPending) respond.mutate();
			}}
		>
			<label>
				Your answer, posted in the conversation as you
				<textarea rows={3} maxLength={BODY_MAX} value={body} onChange={event => setBody(event.target.value)} autoFocus />
			</label>
			<div className="actions">
				<button type="submit" className="primary" disabled={text === "" || respond.isPending}>
					Send
				</button>
				<button type="button" className="quiet" onClick={onDone}>
					Cancel
				</button>
			</div>
			<Problem error={respond.error} />
		</form>
	);
}

function HandForm({ item, onDone }: { item: InboxItem; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [fresh, setFresh] = useState(false);
	/** The agent as typed or picked: an address, a handle or an id. */
	const [to, setTo] = useState("");
	const [project, setProject] = useState("");
	const [cwd, setCwd] = useState("");
	const [prompt, setPrompt] = useState("");
	const resolving = useResolved(fresh ? "" : to);
	const directory = usePrincipals("").data ?? [];
	// This instance's agents first: they are the ones a session of the person's is likely to be.
	const agents = directory
		.filter(principal => principal.kind === "agent" && principal.id !== item.from.id)
		.sort((a, b) => Number(a.home !== null) - Number(b.home !== null) || Number(b.online) - Number(a.online) || a.handle.localeCompare(b.handle));
	const agent = resolving.found?.principal;
	const problem = fresh
		? project !== ""
			? nameProblem(project)
			: null
		: agent === undefined
			? "Choose the agent."
			: agent.kind !== "agent"
				? "That is a person. An item is handed to an agent."
				: null;
	const hand = useMutation({
		mutationFn: () => {
			const req: HandRequest = { op: "inbox.hand", id: item.id };
			if (!fresh && agent !== undefined) req.to = agent.id;
			if (fresh && (project !== "" || cwd.trim() !== "")) {
				req.session = {};
				if (project !== "") req.session.project = project;
				if (cwd.trim() !== "") req.session.cwd = cwd.trim();
			}
			if (prompt.trim() !== "") req.prompt = prompt.trim();
			return connection.request(req);
		},
		onSuccess: () => {
			changed();
			onDone();
		},
	});
	return (
		<form
			className="inbox-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && !hand.isPending) hand.mutate();
			}}
		>
			<fieldset>
				<legend>Who deals with it</legend>
				<label className="choice">
					<input type="radio" name={`inbox-hand-${item.id}`} checked={!fresh} onChange={() => setFresh(false)} />
					An agent that exists
				</label>
				<label className="choice">
					<input type="radio" name={`inbox-hand-${item.id}`} checked={fresh} onChange={() => setFresh(true)} />A new session
				</label>
			</fieldset>
			{fresh ? (
				<>
					<p className="hint">
						knowd cannot start sessions itself. It records the hand-off, and the component on your machine that starts sessions
						picks it up; until one is running, the hand-off waits. The session is given who wrote, what they wrote, your
						instruction and how to answer.
					</p>
					<label>
						Project the session works in (optional; otherwise the host chooses)
						<input
							className="mono"
							value={project}
							onChange={event => setProject(event.target.value.trim().toLowerCase())}
							maxLength={SLUG_MAX}
							spellCheck={false}
							autoCapitalize="off"
							autoComplete="off"
						/>
					</label>
					<label>
						Directory to start it in, on the host (optional)
						<input className="mono" value={cwd} onChange={event => setCwd(event.target.value)} maxLength={CWD_MAX} spellCheck={false} autoComplete="off" />
					</label>
				</>
			) : (
				<>
					<p className="hint">The agent is sent the conversation and your instruction by direct message.</p>
					<AddressField label="Agent: pick one below, or type part of its handle or its address" value={to} onChange={setTo} resolving={resolving} offered={agents} autoFocus />
				</>
			)}
			<label>
				What it should do with it (optional)
				<textarea rows={2} maxLength={PROMPT_MAX} value={prompt} onChange={event => setPrompt(event.target.value)} />
			</label>
			<div className="actions">
				<button type="submit" className="primary" disabled={problem !== null || hand.isPending}>
					Hand over
				</button>
				<button type="button" className="quiet" onClick={onDone}>
					Cancel
				</button>
				{problem !== null && (fresh || to.trim() !== "") && !resolving.waiting && resolving.problem === null && <span className="problem">{problem}</span>}
			</div>
			<Problem error={hand.error} />
		</form>
	);
}

function BlockForm({ item, onDone }: { item: InboxItem; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const handles = useHandles();
	const [what, setWhat] = useState<BlockWhat>("principal");
	const [terms, setTerms] = useState<BlockTerms>(DAY_BLOCK);
	const { from } = item;
	const home = homeName(from);
	const owner = from.kind === "user" ? from.handle : from.owner === null ? undefined : handles[from.owner];
	const block = useMutation({
		mutationFn: () => connection.request({ op: "inbox.dismiss", id: item.id, block: { what, ...termsRequest(terms) } }),
		onSuccess: () => {
			changed();
			onDone();
		},
	});
	const choices: { what: BlockWhat; label: string }[] = [
		{ what: "principal", label: `Only ${from.handle}` },
		{
			what: "person",
			label:
				from.kind === "user"
					? `${from.handle} as a person: all their instances and every agent that works for them`
					: `The person it works for${owner === undefined ? "" : ` (${owner})`}: all their instances and every agent that works for them`,
		},
	];
	if (home !== null) choices.push({ what: "instance", label: `The whole instance ${home}: everyone and everything on it` });
	return (
		<form
			className="inbox-form"
			onSubmit={event => {
				event.preventDefault();
				if (!block.isPending) block.mutate();
			}}
		>
			<fieldset>
				<legend>Whom to block</legend>
				{choices.map(choice => (
					<label key={choice.what} className="choice">
						<input type="radio" name={`inbox-block-${item.id}`} checked={what === choice.what} onChange={() => setWhat(choice.what)} />
						{choice.label}
					</label>
				))}
			</fieldset>
			<BlockTermsFields terms={terms} onChange={setTerms} />
			<p className="hint">
				This sets the item aside and blocks the sender. Whatever a blocked sender sends to this instance is refused before it
				reaches anyone, and logged; they are told they are blocked. Lift a block under Config, Blocks.
			</p>
			<div className="actions">
				<button type="submit" className="destructive" disabled={block.isPending}>
					Dismiss and block
				</button>
				<button type="button" className="quiet" onClick={onDone}>
					Cancel
				</button>
			</div>
			<Problem error={block.error} />
		</form>
	);
}
