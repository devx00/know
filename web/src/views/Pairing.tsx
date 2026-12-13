/**
 * How this instance takes requests to be linked, and linking by a short code:
 * `#/config/pairing[?instance=<id>]`. Being found is Discovery; this is who is let in.
 */
import type { PairingSettings, RequestInput } from "@know/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { placeHref, usePlace } from "../route.ts";
import { Problem, QueryNote, useNow } from "../ui.tsx";
import { GrantedSummary, NO_POLICY, PolicyFields, PolicySummary, policyDraft, policyProblem, policyRequest } from "./instances/grant.tsx";
import "./instances/instances.css";
import { Confirmed, CopyButton, shortId } from "./instances/parts.tsx";
import { useFound, useInstancesChanged, usePairingSettings } from "./instances/queries.ts";

type ConfigureRequest = Extract<RequestInput, { op: "pairing.configure" }>;
type Requests = PairingSettings["requests"];

/** A pairing code is valid for ten minutes at most. */
const CODE_VALID_S = 600;
const CODE = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;
const INSTANCE_ID = /^[0-9a-f]{64}$/;
const CLOCK_MS = 60_000;
const REQUESTS: readonly { id: Requests; label: string; what: string }[] = [
	{ id: "invite", label: "Only with an invite or a pairing code", what: "A request that carries neither is refused. Nobody is let in whom you did not hand something to." },
	{ id: "ask", label: "Ask me", what: "A request without an invite waits under Instances until a person here accepts or declines it." },
	{
		id: "auto",
		label: "Accept automatically (a risk)",
		what: "A request is accepted at once, with the grant set below, without anyone looking. Whoever finds this instance is let in.",
	},
];

export function Pairing() {
	const settings = usePairingSettings();
	return (
		<section className="stream">
			<div className="instances-part">
				<section>
					<h3>Requests to be linked</h3>
					<p className="hint">
						Another instance becomes linked with this one by an invite you handed out, by a pairing code, or by asking. This
						decides what happens when one asks without either. Being linked grants nothing by itself: what a linked instance may
						do is its grants, under <a href={placeHref("config", ["instances"])}>Instances</a>.
					</p>
					<QueryNote query={settings} />
					{/* Keyed by what is stored, so the grant fields start from it again once a change is saved. */}
					{settings.data && <Settings key={JSON.stringify(settings.data.auto_grant)} settings={settings.data} />}
				</section>
				<CreateCode />
				<RedeemCode />
			</div>
		</section>
	);
}

function Settings({ settings }: { settings: PairingSettings }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState(settings.auto_grant === null ? NO_POLICY : policyDraft(settings.auto_grant));
	const configure = useMutation({
		mutationFn: (change: Omit<ConfigureRequest, "op">) => connection.request({ op: "pairing.configure", ...change }),
		onSuccess: answer => queryClient.setQueryData(["instances", "pairing-settings"], answer),
	});
	const busy = configure.isPending;
	const auto = settings.requests === "auto";
	const grantProblem = policyProblem(draft);
	return (
		<>
			{auto && (
				<p className="instances-warning" role="alert">
					<strong>Requests are accepted automatically.</strong> Anyone who finds this instance, or is given its address, is
					linked without a person looking and gets the grant below. This is a security risk and is not recommended: use
					"Ask me", or hand out invites.
				</p>
			)}
			<ul className="cards">
				{REQUESTS.map(choice => (
					<li key={choice.id}>
						<article className={settings.requests === choice.id ? "card current" : "card"}>
							<div className="byline">
								<span className="who">{choice.label}</span>
								{settings.requests === choice.id && <span className={choice.id === "auto" ? "pill waiting" : "pill online"}>in force</span>}
							</div>
							<p className={choice.id === "auto" ? "problem" : "hint"}>{choice.what}</p>
							{settings.requests !== choice.id && (
								<div className="actions">
									{choice.id === "auto" ? (
										// knowd refuses `auto` with nothing granted: a stranger would be linked for nothing.
										settings.auto_grant === null ? (
											<span className="hint">Set below what an automatically accepted instance is granted first.</span>
										) : (
											<Confirmed
												label="Accept automatically"
												consequence="Every instance that asks is linked at once, with no person looking. Anyone who can find or reach this instance gets in. Only for an instance that holds nothing you would not publish."
												confirm="Take the risk: accept automatically"
												destructive
												pending={busy}
												onConfirm={() => configure.mutate({ requests: "auto" })}
											/>
										)
									) : (
										<button type="button" disabled={busy} onClick={() => configure.mutate({ requests: choice.id })}>
											Use this
										</button>
									)}
								</div>
							)}
						</article>
					</li>
				))}
			</ul>
			<label className="choice">
				<input type="checkbox" checked={settings.confirm} disabled={busy} onChange={event => configure.mutate({ confirm: event.target.checked })} />
				The person asking must enter the digits you give them
			</label>
			<p className="hint">
				With this on, a request to be linked that carries no invite and no pairing code comes with six digits, shown to you on
				the request. Give them to the person asking by a way you know reaches them, and only if you want them linked; they
				enter them on their own instance. The link takes effect once you have accepted and the digits have arrived, in either
				order, so that an instance using someone else's name gets nowhere. Five wrong tries close the request.
			</p>
			{/* Shown whether or not requests are accepted automatically: the grant has to be set before they can be. */}
			<h4 className="instances-direction">What an automatically accepted instance is granted</h4>
			{settings.auto_grant === null ? (
				<p className="note">Nothing yet, so requests cannot be accepted automatically.</p>
			) : (
				<PolicySummary policy={settings.auto_grant} />
			)}
			<details open={auto || settings.auto_grant === null}>
				<summary className="instances-fold">Change what is granted</summary>
				<div className="instances-form">
					<p className="instances-warning">This is given to everyone who asks, unseen. It can never make an instance one of your own.</p>
					<PolicyFields draft={draft} onChange={setDraft} starts="once the instance is accepted" />
					<div className="actions">
						<button type="button" disabled={grantProblem !== null || busy} onClick={() => configure.mutate({ auto_grant: policyRequest(draft) })}>
							Save the grant
						</button>
						<button type="button" className="quiet" disabled={busy || settings.auto_grant === null} onClick={() => configure.mutate({ auto_grant: null })}>
							Grant nothing
						</button>
						{grantProblem !== null && <span className="problem">{grantProblem}</span>}
					</div>
				</div>
			</details>
			<Problem error={configure.error} />
		</>
	);
}

/** A short code for someone to type in on their instance, in place of a long invite link. */
function CreateCode() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const now = useNow(CLOCK_MS);
	const create = useMutation({
		mutationFn: () => connection.request({ op: "invite.create", short: true, tier: "peer", uses: 1, valid_for: CODE_VALID_S }),
		onSettled: () => changed(),
	});
	const made = create.data?.invite;
	const codeUrl = create.data?.code_url;
	const left = made?.code_until == null ? null : Math.max(0, Math.floor((Date.parse(made.code_until) - now) / 60_000));
	return (
		<section>
			<h3>Pairing code</h3>
			<p className="hint">
				A code of eight characters that links one other instance with this one, for ten minutes. Read it out or type it into
				a chat with the person you mean; they enter it under Pairing on their instance. It links their instance and grants it
				nothing: give it a grant under Instances once it is linked.
			</p>
			<div className="actions">
				<button type="button" disabled={create.isPending} onClick={() => create.mutate()}>
					Create a pairing code
				</button>
			</div>
			{made?.code != null && (
				<div className="instances-result" role="status">
					<p className="pairing-code mono">{made.code}</p>
					<p className="hint">
						Shown only this once.{" "}
						{left === null ? "It can be used once." : left > 0 ? `It can be used once, for another ${count(left, "minute")}.` : "Its ten minutes are up: make a new one."}{" "}
						A few wrong guesses end it.
					</p>
					{codeUrl !== undefined && (
						<>
							<p className="hint">
								The same code as one link, for someone who can be sent one: it links at once, as an invite link does, and
								runs out with the code. An instance older than this one reads it as a plain address and asks to be linked.
							</p>
							<input
								className="instances-url"
								readOnly
								value={codeUrl}
								aria-label="The link that carries the pairing code"
								onFocus={event => event.target.select()}
							/>
						</>
					)}
					<div className="actions">
						<CopyButton text={made.code} label="Copy code" />
						{codeUrl !== undefined && <CopyButton text={codeUrl} label="Copy code link" />}
						<button type="button" className="quiet" onClick={() => create.reset()}>
							Dismiss
						</button>
					</div>
				</div>
			)}
			<Problem error={create.error} />
		</section>
	);
}

/** Entering a code someone else made. A code names no instance, so the instance is chosen with it. */
function RedeemCode() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const { params } = usePlace();
	const now = useNow(CLOCK_MS);
	const found = useFound().data ?? [];
	const [code, setCode] = useState("");
	const [instance, setInstance] = useState(params.get("instance") ?? "");
	const typed = code.trim().toUpperCase();
	const target = instance.trim().toLowerCase();
	const known = found.find(one => one.instance.id === target);
	const problem = !CODE.test(typed)
		? "A pairing code is eight letters and digits, shown as ABCD-EFGH."
		: !INSTANCE_ID.test(target)
			? "Say which instance the code is for: pick one that was found, or paste its id."
			: null;
	const connect = useMutation({
		// A code names no instance: where one was found here, its addresses go with it, as a found
		// instance need not be dialable by its id alone.
		mutationFn: () => connection.request({ op: "peer.connect", code: typed, instance: target, hints: known?.instance.hints ?? [] }),
		onSuccess: () => {
			changed(true);
			setCode("");
		},
	});
	const answer = connect.data;
	return (
		<section>
			<h3>Enter a pairing code</h3>
			<form
				className="instances-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null && !connect.isPending) connect.mutate();
				}}
			>
				<label>
					The code you were given
					<input
						className="mono"
						value={code}
						onChange={event => setCode(event.target.value)}
						maxLength={9}
						placeholder="ABCD-EFGH"
						spellCheck={false}
						autoCapitalize="characters"
						autoComplete="off"
					/>
				</label>
				{found.length > 0 && (
					<label>
						The instance it is for, among those found
						<select value={known ? target : ""} onChange={event => setInstance(event.target.value)}>
							<option value="">Not one of these</option>
							{found
								.filter(one => !one.linked)
								.map(one => (
									<option key={one.instance.id} value={one.instance.id}>
										{one.instance.name} ({shortId(one.instance.id)})
									</option>
								))}
						</select>
					</label>
				)}
				{!known && (
					<label>
						The instance's id, as its owner reads it under Config, Instances
						<input className="mono" value={instance} onChange={event => setInstance(event.target.value)} maxLength={64} spellCheck={false} autoComplete="off" />
					</label>
				)}
				<div className="actions">
					<button type="submit" disabled={problem !== null || connect.isPending}>
						Pair
					</button>
					{problem !== null && (code !== "" || instance !== "") && <span className="problem">{problem}</span>}
				</div>
				<Problem error={connect.error} />
			</form>
			{answer && (
				<div className="instances-result" role="status">
					<p>
						{answer.accepted ? (
							<>
								Linked with <span className="who mono">{answer.peer.name}</span>.
							</>
						) : (
							<>
								Asked <span className="who mono">{answer.peer.name}</span>. Its owner has to accept before anything can be sent there.
							</>
						)}
					</p>
					{answer.confirm && (
						<p className="hint">
							It also wants digits: its owner has six digits for you. Ask them for the digits by a way you know reaches them, and
							enter them on its card under <a href={placeHref("config", ["instances"])}>Instances</a>. Nothing is granted there
							until they have accepted and the digits have arrived.
						</p>
					)}
					{answer.accepted && <GrantedSummary granted={answer.granted} now={now} />}
					<div className="actions">
						<button type="button" className="quiet" onClick={() => connect.reset()}>
							Dismiss
						</button>
					</div>
				</div>
			)}
		</section>
	);
}
