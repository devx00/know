/** Invites: links that carry access, for one of the person's own instances or for a colleague's. */
import type { InviteInfo, RequestInput, Tier } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { usePrincipals } from "../../data.ts";
import { fullTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { Problem, QueryNote, Time, useNow } from "../../ui.tsx";
import { Expiry, NO_POLICY, PolicyFields, PolicySummary, policyProblem, policyRequest } from "./grant.tsx";
import { Confirmed, CopyButton, durationWords } from "./parts.tsx";
import { useInstancesChanged, useInvites } from "./queries.ts";

type CreateRequest = Extract<RequestInput, { op: "invite.create" }>;

/** An invite just created, with the one copy of its URL. */
interface Created {
	id: string;
	url: string;
	/** The same invite with the pairing code in place of the token; only for a short invite. */
	codeUrl?: string;
	code?: string | null;
}

const HOUR = 3600;
const DAY = 86400;
/** How long an invite can be used, in seconds, besides "until revoked". */
const VALID_FOR: readonly number[] = [HOUR, DAY, 7 * DAY];
const USES_MAX = 1000;
const NOTE_MAX = 500;
const CLOCK_MS = 60_000;

export function Invites() {
	const invites = useInvites();
	const now = useNow(CLOCK_MS);
	/** Kept until dismissed: the daemon cannot show a URL again. */
	const [created, setCreated] = useState<readonly Created[]>([]);
	const list = invites.data ?? [];
	return (
		<div className="instances-part">
			<section>
				<h3>New invite</h3>
				<p className="hint">
					An invite is a link that links whoever opens it with this instance at once, with the access you choose here. Hand it
					over by a way only the right person reads.
				</p>
				<NewInvite onCreated={invite => setCreated(shown => [invite, ...shown])} />
				{created.map(invite => (
					<div key={invite.id} className="instances-result" role="status">
						<p>
							<strong>This link is shown only this once.</strong> The token in it is stored nowhere else, so copy it now. It
							stays here until you dismiss it or leave this page.
						</p>
						<input
							className="instances-url"
							readOnly
							value={invite.url}
							aria-label="The invite link"
							onFocus={event => event.target.select()}
						/>
						{invite.codeUrl !== undefined && (
							<>
								<p>
									<strong>Pairing code {invite.code}</strong>, short enough to read out. The link below carries the code
									rather than the token, so it runs out when the code does; an instance older than this one reads it as a
									plain address and asks to be linked without an invite.
								</p>
								<input
									className="instances-url"
									readOnly
									value={invite.codeUrl}
									aria-label="The link that carries the pairing code"
									onFocus={event => event.target.select()}
								/>
							</>
						)}
						<div className="actions">
							<CopyButton text={invite.url} label="Copy link" />
							{invite.codeUrl !== undefined && <CopyButton text={invite.codeUrl} label="Copy code link" />}
							<button type="button" className="quiet" onClick={() => setCreated(shown => shown.filter(other => other.id !== invite.id))}>
								Dismiss
							</button>
						</div>
					</div>
				))}
			</section>
			<section>
				<h3>Invites</h3>
				<QueryNote query={invites} empty={list.length === 0 && "No invite has been created yet."} />
				<ul className="cards">
					{list.map(invite => (
						<li key={invite.id}>
							<InviteCard invite={invite} now={now} />
						</li>
					))}
				</ul>
			</section>
		</div>
	);
}

function NewInvite({ onCreated }: { onCreated(invite: Created): void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	/** Whose instance the invite is for; null until chosen. */
	const [kind, setKind] = useState<Tier | null>(null);
	/** Seconds the link can be used, as the select has them; empty for until revoked. */
	const [validFor, setValidFor] = useState(String(DAY));
	const [note, setNote] = useState("");
	/** The id of the local agent the link hands over; empty for none. */
	const [handover, setHandover] = useState("");
	const [draft, setDraft] = useState({ ...NO_POLICY, contact: true });
	const [perPrincipal, setPerPrincipal] = useState(false);
	/** Whether the invite also gets a pairing code, short enough to read out, and a link carrying it. */
	const [withCode, setWithCode] = useState(false);
	const [uses, setUses] = useState("1");
	const agents = (usePrincipals("").data ?? [])
		.filter(principal => principal.home === null && principal.kind === "agent")
		.sort((a, b) => a.handle.localeCompare(b.handle));
	const times = Number(uses);
	const problem =
		kind !== "peer"
			? null
			: !Number.isInteger(times) || times < 1 || times > USES_MAX
				? `It can be used between 1 and ${USES_MAX} times.`
				: policyProblem(draft);
	const create = useMutation({
		mutationFn: () => {
			const req: CreateRequest =
				kind === "mine"
					? { op: "invite.create", tier: "mine", uses: 1, valid_for: Number(validFor) }
					: {
							op: "invite.create",
							tier: "peer",
							...policyRequest(draft),
							per_principal: perPrincipal,
							uses: times,
							valid_for: validFor === "" ? null : Number(validFor),
						};
			if (kind === "peer" && handover !== "") req.principal = handover;
			if (withCode) req.short = true;
			if (note.trim() !== "") req.note = note.trim();
			return connection.request(req);
		},
		onSuccess: ({ invite, url, code_url }) => {
			changed();
			onCreated({ id: invite.id, url, codeUrl: code_url, code: invite.code });
			setKind(null);
			setWithCode(false);
			setNote("");
		},
	});
	const choose = (next: Tier) => {
		setKind(next);
		// "Until revoked" is not offered for an instance that gets everything.
		if (next === "mine" && validFor === "") setValidFor(String(DAY));
	};
	const pick = (agent: string) => {
		setHandover(agent);
		// The grant reaches the agent handed over whatever the form says; ticking it shows that.
		if (agent !== "" && !draft.everyAgent && !draft.agents.includes(agent)) setDraft({ ...draft, agents: [...draft.agents, agent] });
	};
	return (
		<form
			className="instances-form"
			onSubmit={event => {
				event.preventDefault();
				if (kind !== null && problem === null) create.mutate();
			}}
		>
			<fieldset>
				<legend>Who the invite is for</legend>
				<label className="choice">
					<input type="radio" name="instances-invite-kind" checked={kind === "mine"} onChange={() => choose("mine")} />
					For one of my own instances
				</label>
				<label className="choice">
					<input type="radio" name="instances-invite-kind" checked={kind === "peer"} onChange={() => choose("peer")} />
					For a colleague
				</label>
			</fieldset>
			{kind === "mine" && (
				<p className="instances-warning">
					Whoever opens this link within the time below becomes an instance trusted with everything: it may reach every agent
					here, read and write every scope and assign tasks, for good. Hand it only to yourself. It can be used once.
				</p>
			)}
			{kind === "peer" && (
				<>
					<label>
						Agent to hand over (optional)
						<select value={handover} onChange={event => pick(event.target.value)}>
							<option value="">None: the link only links the two instances</option>
							{agents.map(agent => (
								<option key={agent.id} value={agent.id}>
									{agent.handle}
								</option>
							))}
						</select>
					</label>
					{handover !== "" && (
						<p className="hint">
							The link names this agent, and its grant always lets the other side reach and contact it, whatever is set below.
						</p>
					)}
					<PolicyFields draft={draft} onChange={setDraft} starts="from when the invite is used" />
					<label className="choice">
						<input type="checkbox" checked={perPrincipal} onChange={event => setPerPrincipal(event.target.checked)} />
						Only for whoever opens it, not for their whole instance
					</label>
					<label>
						How many times it can be used
						<input type="number" min={1} max={USES_MAX} step={1} value={uses} onChange={event => setUses(event.target.value)} />
					</label>
				</>
			)}
			{kind !== null && (
				<>
					<label>
						How long the link can be used
						<select value={validFor} onChange={event => setValidFor(event.target.value)}>
							{VALID_FOR.map(seconds => (
								<option key={seconds} value={String(seconds)}>
									{durationWords(seconds)}
								</option>
							))}
							{kind === "peer" && <option value="">Until revoked</option>}
						</select>
					</label>
					<label className="choice">
						<input type="checkbox" checked={withCode} onChange={event => setWithCode(event.target.checked)} />
						Also give it a pairing code, short enough to read out (good for ten minutes)
					</label>
					<label>
						Note: what it is for, shown in the list below (optional)
						<textarea rows={2} maxLength={NOTE_MAX} value={note} onChange={event => setNote(event.target.value)} />
					</label>
					<div className="actions">
						<button type="submit" disabled={problem !== null || create.isPending}>
							Create invite link
						</button>
						<button type="button" className="quiet" disabled={create.isPending} onClick={() => setKind(null)}>
							Cancel
						</button>
						{problem !== null && <span className="problem">{problem}</span>}
					</div>
				</>
			)}
			<Problem error={create.error} />
		</form>
	);
}

/** Why an invite can no longer be used. */
function spent(invite: InviteInfo, now: number): string {
	if (invite.revoked_at !== null) return "revoked";
	if (invite.used >= invite.uses) return "used up";
	if (invite.valid_until !== null && new Date(invite.valid_until).getTime() <= now) return "no longer valid";
	return "not usable";
}

function InviteCard({ invite, now }: { invite: InviteInfo; now: number }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "invite.revoke", id: invite.id }),
		onSuccess: () => changed(),
	});
	return (
		<article className="card">
			<div className="byline">
				<span className={invite.usable ? "pill online" : "pill offline"}>{invite.usable ? "usable" : spent(invite, now)}</span>
				<span className="who">{invite.tier === "mine" ? "For one of my own instances" : "For a colleague"}</span>
				{invite.principal !== null && (
					<span>
						hands over <span className="who mono">{invite.principal.handle}</span>
					</span>
				)}
				<span>
					used {invite.used} of {invite.uses}
				</span>
				{invite.valid_until !== null ? (
					<span>
						link valid until <time dateTime={invite.valid_until}>{fullTime(invite.valid_until)}</time>
					</span>
				) : (
					<span>link valid until revoked</span>
				)}
				{invite.revoked_at !== null && (
					<span>
						revoked <Time at={invite.revoked_at} />
					</span>
				)}
			</div>
			{invite.note !== null && <p className="prose">{invite.note}</p>}
			{invite.tier === "mine" ? (
				<p className="instances-mine">
					Gives everything: whoever uses it may reach every agent, read and write every scope and assign tasks, with no expiry.
				</p>
			) : (
				<PolicySummary policy={invite}>
					<li>{invite.per_principal ? "For the principal that opens it alone." : "For every principal of the instance that opens it."}</li>
					<li>
						{invite.expires_in !== null ? (
							`Its grant lasts ${durationWords(invite.expires_in)} from when the invite is used.`
						) : (
							<Expiry expires={invite.expires} now={now} />
						)}
					</li>
				</PolicySummary>
			)}
			<div className="byline">
				<span>
					Made by <span className="who">{invite.created_by.handle}</span>
				</span>
				<Time at={invite.created_at} />
			</div>
			{/* One that is used up or past its time has nothing left to stop. */}
			{invite.usable && (
				<div className="actions">
					<Confirmed
						label="Revoke"
						consequence="The link stops working. Grants it already started stay; end those on the instance's card."
						confirm="Revoke this invite"
						destructive
						pending={revoke.isPending}
						onConfirm={() => revoke.mutate()}
					/>
				</div>
			)}
			<Problem error={revoke.error} />
		</article>
	);
}
