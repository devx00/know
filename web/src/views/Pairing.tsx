/**
 * How this instance takes requests to be linked, and linking by a short code:
 * `#/config/pairing[?instance=<id>]`. Being found is Discovery; this is who is let in.
 */
import type { PairingSettings } from "@know/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useKnowd } from "../knowd.tsx";
import type { PlannedInput } from "../planned.ts";
import { placeHref, usePlace } from "../route.ts";
import { Problem, QueryNote, useNow } from "../ui.tsx";
import { GrantedSummary, NO_POLICY, PolicyFields, PolicySummary, policyDraft, policyProblem, policyRequest } from "./instances/grant.tsx";
import "./instances/instances.css";
import { Confirmed, CopyButton, shortId, Unanswered } from "./instances/parts.tsx";
import { useFound, useInstancesChanged, usePairingSettings } from "./instances/queries.ts";

type ConfigureRequest = Extract<PlannedInput, { op: "pairing.configure" }>;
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
	const answered = settings.data !== undefined;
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
					{settings.error ? <Unanswered what="the pairing settings" error={settings.error} /> : <QueryNote query={settings} />}
					{/* Keyed by what is stored, so the grant fields start from it again once a change is saved. */}
					{settings.data && <Settings key={JSON.stringify(settings.data.auto_grant)} settings={settings.data} />}
				</section>
				<CreateCode enabled={answered} />
				<RedeemCode enabled={answered} />
			</div>
		</section>
	);
}

function Settings({ settings }: { settings: PairingSettings }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState(settings.auto_grant === null ? NO_POLICY : policyDraft(settings.auto_grant));
	const configure = useMutation({
		mutationFn: (change: Omit<ConfigureRequest, "op">) => connection.planned({ op: "pairing.configure", ...change }),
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
										<Confirmed
											label="Accept automatically"
											consequence="Every instance that asks is linked at once, with no person looking. Anyone who can find or reach this instance gets in. Only for an instance that holds nothing you would not publish."
											confirm="Take the risk: accept automatically"
											destructive
											pending={busy}
											onConfirm={() => configure.mutate({ requests: "auto" })}
										/>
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
				Require the confirmation code to accept a request
			</label>
			<p className="hint">
				Both instances show the same six digits, worked out from their two ids. With this on, whoever accepts a request here
				has to type the digits the requester reads to them, by phone or in person. It proves the request comes from the
				instance you think it does, not from one that only uses its name.
			</p>
			{auto && (
				<>
					<h4 className="instances-direction">What an automatically accepted instance is granted</h4>
					{settings.auto_grant === null ? <p className="note">Nothing: it is linked and can do nothing here.</p> : <PolicySummary policy={settings.auto_grant} />}
					<details>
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
				</>
			)}
			<Problem error={configure.error} />
		</>
	);
}

/** A short code for someone to type in on their instance, in place of a long invite link. */
function CreateCode({ enabled }: { enabled: boolean }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const create = useMutation({
		mutationFn: async () => {
			const answer = await connection.planned({ op: "invite.create", short: true, tier: "peer", uses: 1, valid_for: CODE_VALID_S });
			if (typeof answer.invite.code === "string") return { code: answer.invite.code, until: answer.invite.valid_until };
			// A knowd without pairing codes made an ordinary invite, whose link nobody asked for.
			await connection.request({ op: "invite.revoke", id: answer.invite.id });
			throw new Error("This knowd does not make pairing codes yet. Create an invite link under Instances, Invites instead.");
		},
		onSettled: () => changed(),
	});
	return (
		<section>
			<h3>Pairing code</h3>
			<p className="hint">
				A code of eight characters that links one other instance with this one, for ten minutes. Read it out or type it into
				a chat with the person you mean; they enter it under Pairing on their instance. It links their instance and grants it
				nothing: give it a grant under Instances once it is linked.
			</p>
			<div className="actions">
				<button type="button" disabled={!enabled || create.isPending} onClick={() => create.mutate()}>
					Create a pairing code
				</button>
				{!enabled && <span className="hint">Not available: knowd does not answer for pairing.</span>}
			</div>
			{create.data && (
				<div className="instances-result" role="status">
					<p className="pairing-code mono">{create.data.code}</p>
					<p className="hint">
						Shown only this once. It can be used once, within ten minutes. A few wrong guesses end it, and you make a new one.
					</p>
					<div className="actions">
						<CopyButton text={create.data.code} label="Copy code" />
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
function RedeemCode({ enabled }: { enabled: boolean }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const { params } = usePlace();
	const now = useNow(CLOCK_MS);
	const found = useFound(enabled).data ?? [];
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
		mutationFn: () => connection.planned({ op: "peer.connect", code: typed, instance: target }),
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
					if (enabled && problem === null && !connect.isPending) connect.mutate();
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
					<button type="submit" disabled={!enabled || problem !== null || connect.isPending}>
						Pair
					</button>
					{!enabled && <span className="hint">Not available: knowd does not answer for pairing.</span>}
					{enabled && problem !== null && (code !== "" || instance !== "") && <span className="problem">{problem}</span>}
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
					{typeof answer.confirmation === "string" && (
						<>
							<p className="pairing-code mono">{answer.confirmation}</p>
							<p className="hint">
								The confirmation code. If the other person is asked for it, read them these digits by phone or in person; their
								screen shows the same ones.
							</p>
						</>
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
