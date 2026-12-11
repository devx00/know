/** The linked instances: requests that wait for an answer, connecting to one, and what each may do here. */
import type { ContactRequest, Grant, PeerInfo, Principal, RemoteCard, RequestInput, Tier } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { nameProblem, SLUG_MAX } from "../../identity.ts";
import { useKnowd } from "../../knowd.tsx";
import { Problem, QueryNote, Time, useNow } from "../../ui.tsx";
import { Expiry, GrantedSummary, NO_POLICY, PolicyFields, PolicySummary, policyDraft, policyProblem, policyRequest } from "./grant.tsx";
import { Confirmed, durationWords, MessageButton, shortId } from "./parts.tsx";
import { useContacts, useInstancesChanged, usePeers } from "./queries.ts";

/** How a link came about, as the peer card shows it. */
const CAME_ABOUT: Record<NonNullable<PeerInfo["accepted_by"]>, string> = {
	person: "a person accepted it",
	invite: "it redeemed an invite",
	code: "it redeemed a pairing code",
	auto: "accepted automatically: this instance takes requests without asking",
	auto_accept: "accepted automatically for an agent that takes contact unasked",
};

type GrantRequest = Extract<RequestInput, { op: "peer.grant" }>;
type ConnectRequest = Extract<RequestInput, { op: "peer.connect" }>;
type ResolveRequest = Extract<RequestInput, { op: "contact.resolve" }>;

const DAY = 86400;
/** How long the contact that accepting a request grants can last, in seconds, besides "no limit". */
const CONTACT_LASTS: readonly number[] = [DAY, 7 * DAY, 30 * DAY];
const NOTE_MAX = 500;
/** The length `peer.confirm` takes for the digits. */
const CODE_MIN = 4;
const CODE_MAX = 20;
const URL_MAX = 2000;
/** How often the time left on a grant is told anew. */
const CLOCK_MS = 60_000;

export function Peers() {
	const peers = usePeers();
	const list = peers.data ?? [];
	return (
		<div className="instances-part">
			<Contacts />
			<Connect />
			<section>
				<h3>Linked instances</h3>
				<QueryNote
					query={peers}
					empty={list.length === 0 && "No instance is linked yet. Connect to one with its know:// address above, or hand out an invite."}
				/>
				<ul className="cards">
					{list.map(peer => (
						<li key={peer.id}>
							<PeerCard peer={peer} />
						</li>
					))}
				</ul>
			</section>
		</div>
	);
}

function Contacts() {
	const [all, setAll] = useState(false);
	// A request accepted and still waiting for the digits is unfinished business: it stays listed,
	// because the digits to give are on it.
	const contacts = useContacts("all");
	const list = (contacts.data ?? []).filter(request => all || request.status === "pending" || waitingForCode(request));
	return (
		<section>
			<h3>Waiting for your answer</h3>
			<p className="hint">
				Another instance asks here when it wants to be linked, or when one of its principals wants to contact an agent it has
				no grant for. Accepting links the instance if it was not linked yet, and lets that principal contact the one it asked
				for. It grants nothing else.
			</p>
			<label className="choice">
				<input type="checkbox" checked={all} onChange={event => setAll(event.target.checked)} />
				Also show the requests that were answered
			</label>
			<QueryNote
				query={contacts}
				empty={list.length === 0 && (all ? "No instance has asked for anything yet." : "No request is waiting for an answer.")}
			/>
			<ul className={contacts.isPlaceholderData ? "cards stale" : "cards"}>
				{list.map(request => (
					<li key={request.id}>
						<ContactCard request={request} />
					</li>
				))}
			</ul>
		</section>
	);
}

/** A request that was accepted and whose digits have not arrived: the link is not in effect yet. */
export function waitingForCode(request: ContactRequest): boolean {
	return request.status === "accepted" && request.confirmation !== null && !request.confirmed;
}

function ContactCard({ request }: { request: ContactRequest }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	/** Seconds the contact lasts, as the select has them; empty for no limit. */
	const [lasts, setLasts] = useState("");
	const resolve = useMutation({
		mutationFn: (accept: boolean) => {
			const req: ResolveRequest = { op: "contact.resolve", id: request.id, accept };
			if (accept && lasts !== "") req.expires_in = Number(lasts);
			return connection.request(req);
		},
		// Accepting can link the instance, and its principals become known here with it.
		onSuccess: () => changed(true),
	});
	const { from, to, peer, confirmation } = request;
	// Accepted but still waiting for the digits: nothing is granted there until they arrive.
	const waiting = waitingForCode(request);
	return (
		<article className="card">
			<div className="byline">
				<span className="who mono">{from?.handle ?? "The instance itself"}</span>
				<span>
					of instance <span className="who mono">{peer.name}</span>
					{peer.status === "pending" && ", which is not linked yet,"}
				</span>
				{to !== null ? (
					<span>
						asks to contact <span className="who mono">{to.handle}</span>
					</span>
				) : (
					<span>asks to be linked</span>
				)}
				<Time at={request.created_at} />
				<span className={`status ${request.status}`}>{request.status === "denied" ? "declined" : request.status}</span>
				{confirmation !== null && request.confirmed && <span className="status granted">the digits arrived</span>}
				{waiting && <span className="status">accepted; waiting for the digits</span>}
			</div>
			{request.note !== null && <p className="prose">{request.note}</p>}
			{confirmation !== null && request.status !== "denied" && (
				<div className="instances-form">
					<p>
						Digits to give them <span className="pairing-code mono">{confirmation}</span>
					</p>
					<p className="hint">
						{request.confirmed
							? "They sent the right digits. The link takes effect as soon as you accept."
							: "Give these digits to the person asking, by a way you know reaches them — a call, a message in another app — and only if you want them linked. They enter them on their own instance; nothing of this is sent there. The link takes effect once you have accepted and the digits have arrived, in either order."}
					</p>
					{request.wrong_tries > 0 && (
						<p className="problem">
							{count(request.wrong_tries, "wrong try", "wrong tries")} so far. At five the request is declined and they have to ask again.
						</p>
					)}
				</div>
			)}
			{request.status === "pending" ? (
				<div className="actions">
					{to !== null && (
						<select value={lasts} onChange={event => setLasts(event.target.value)} aria-label="How long the contact is allowed">
							<option value="">Contact allowed without a time limit</option>
							{CONTACT_LASTS.map(seconds => (
								<option key={seconds} value={String(seconds)}>
									Contact allowed for {durationWords(seconds)}
								</option>
							))}
						</select>
					)}
					<button type="button" className="primary" disabled={resolve.isPending} onClick={() => resolve.mutate(true)}>
						Accept
					</button>
					<button type="button" disabled={resolve.isPending} onClick={() => resolve.mutate(false)}>
						Decline
					</button>
				</div>
			) : (
				<p className="hint">
					{request.status === "accepted" ? "Accepted" : "Declined"}
					{request.resolved_by && (
						<>
							{" "}
							by <span className="who">{request.resolved_by.handle}</span>
						</>
					)}
					{request.resolved_at !== null && (
						<>
							{" "}
							<Time at={request.resolved_at} />
						</>
					)}
					{waiting && " Nothing is granted there until the digits arrive."}
				</p>
			)}
			<Problem error={resolve.error} />
		</article>
	);
}

/** "Connect me to this": takes a `know://` URL someone handed over. */
function Connect() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [url, setUrl] = useState("");
	const [mine, setMine] = useState(false);
	const [note, setNote] = useState("");
	const now = useNow(CLOCK_MS);
	const address = url.trim();
	const problem = address === "" ? "Paste the address." : !address.startsWith("know://") ? "An address starts with know://." : null;
	const connect = useMutation({
		mutationFn: () => {
			const req: ConnectRequest = { op: "peer.connect", url: address };
			if (mine) req.tier = "mine";
			if (note.trim() !== "") req.note = note.trim();
			return connection.request(req);
		},
		onSuccess: () => {
			changed(true);
			setUrl("");
			setNote("");
			setMine(false);
		},
	});
	const answer = connect.data;
	return (
		<section>
			<h3>Connect to an instance</h3>
			<form
				className="instances-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null) connect.mutate();
				}}
			>
				<label>
					The know:// address or invite link you were given
					<input
						className="mono"
						value={url}
						onChange={event => setUrl(event.target.value)}
						maxLength={URL_MAX}
						placeholder="know://…"
						spellCheck={false}
						autoCapitalize="off"
						autoComplete="off"
					/>
				</label>
				<fieldset>
					<legend>Whose instance it is</legend>
					<label className="choice">
						<input type="radio" name="instances-connect-tier" checked={!mine} onChange={() => setMine(false)} />
						Someone else's instance
					</label>
					<label className="choice">
						<input type="radio" name="instances-connect-tier" checked={mine} onChange={() => setMine(true)} />
						One of my own instances
					</label>
				</fieldset>
				<p className="hint">
					{mine
						? "It will be trusted with everything: it may reach every agent here, read and write every scope and assign tasks, for good, without grants."
						: "It can do nothing here until you give it a grant. A link with an invite also gives this instance what the invite says over there."}
				</p>
				<label>
					Note for the other instance's owner, shown with the request when the address carries no invite (optional)
					<textarea rows={2} maxLength={NOTE_MAX} value={note} onChange={event => setNote(event.target.value)} />
				</label>
				<div className="actions">
					<button type="submit" disabled={problem !== null || connect.isPending}>
						Connect
					</button>
					{address !== "" && problem !== null && <span className="problem">{problem}</span>}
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
								Asked <span className="who mono">{answer.peer.name}</span>. Its owner has to accept before anything can be sent
								there.
							</>
						)}
					</p>
					{answer.confirm && (
						<p className="hint">
							It also wants digits: its owner has six digits for you. Ask them for the digits by a way you know reaches them,
							and enter them on its card under Linked instances. The link takes effect once they have accepted and the digits
							have arrived, in either order.
						</p>
					)}
					{answer.accepted && (
						<>
							<p className="hint">What it lets this instance do there right now:</p>
							<GrantedSummary granted={answer.granted} now={now} />
						</>
					)}
					<div className="actions">
						{answer.principal && (
							<>
								<span>
									The address names <span className="who mono">{answer.principal.handle}</span>.
								</span>
								<MessageButton principal={answer.principal} />
							</>
						)}
						<button type="button" className="quiet" onClick={() => connect.reset()}>
							Dismiss
						</button>
					</div>
				</div>
			)}
		</section>
	);
}

function PeerCard({ peer }: { peer: PeerInfo }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [renaming, setRenaming] = useState(false);
	const accept = useMutation({
		mutationFn: (tier: Tier) => connection.request({ op: "peer.accept", peer: peer.id, tier }),
		onSuccess: () => changed(true),
	});
	const setTier = useMutation({
		mutationFn: (tier: Tier) => connection.request({ op: "peer.set", peer: peer.id, tier }),
		onSuccess: () => changed(),
	});
	const remove = useMutation({
		mutationFn: () => connection.request({ op: "peer.remove", peer: peer.id }),
		onSuccess: () => changed(),
	});
	const busy = accept.isPending || setTier.isPending || remove.isPending;
	return (
		<article className="card">
			<div className="byline">
				<span className="who mono">{peer.name}</span>
				{peer.given_name !== peer.name && <span title="The name here is this instance's own; a peer renaming itself never changes it">calls itself {peer.given_name}</span>}
				<span className="mono" title={peer.id}>
					{shortId(peer.id)}
				</span>
				<span className={peer.tier === "mine" ? "pill working" : "pill"}>{peer.tier === "mine" ? "my own instance" : "peer"}</span>
				{peer.person !== null ? (
					<span className="pill online" title="It showed a certificate signed with this person's key, which this instance checked">
						proved to be {peer.person.name}'s
					</span>
				) : (
					// `proven` says a certificate of one of this instance's people stands behind it, so its owner is not in doubt.
					!peer.proven && (
						<span className="pill" title="It showed no certificate of a person key: whose it is rests on what you were told">
							owner not proven
						</span>
					)
				)}
				{peer.tier === "mine" &&
					(peer.proven ? (
						<span className="status granted" title="A certificate of your own person key says this instance is yours">
							yours by your person key
						</span>
					) : (
						<span className="status denied" title="It is trusted with everything because a person here said it is theirs. Certify it under Config, Identity to prove it">
							yours on your word alone
						</span>
					))}
				{peer.status === "pending" && <span className="status">asked to be linked; not accepted yet</span>}
				{peer.status === "requested" && (
					<span className={peer.code_closed ? "status denied" : "status"}>
						{peer.wants_code
							? "asked; it wants the digits its owner gave you"
							: peer.code_closed
								? "asked; it closed that request"
								: "asked; waiting for its owner to accept"}
					</span>
				)}
				{peer.status === "accepted" && (
					<span className="status granted">
						linked
						{peer.accepted_at !== null && (
							<>
								{" "}
								since <Time at={peer.accepted_at} />
							</>
						)}
					</span>
				)}
				<span className={peer.connected ? "pill online" : "pill offline"}>
					{peer.connected === null ? "connection unknown" : peer.connected ? "connected" : "not connected"}
				</span>
				{peer.last_seen !== null ? (
					<span>
						last seen <Time at={peer.last_seen} />
					</span>
				) : (
					<span>never seen</span>
				)}
				{peer.undelivered > 0 && (
					<span className="status denied">
						{peer.undelivered === 1 ? "1 message waits" : `${peer.undelivered} messages wait`} to be delivered
					</span>
				)}
				{peer.accepted_by !== null && <span title="How the link came about">{CAME_ABOUT[peer.accepted_by]}</span>}
			</div>
			{/* The first thing to know about a peer that no longer fits: nothing passes until one side is updated. */}
			{peer.outdated !== null && (
				<p className="status denied">
					Out of date: it speaks version {peer.outdated.their_protocol} of the instance protocol and answers {peer.outdated.their_min} and
					up, this instance speaks {peer.outdated.our_protocol} and answers {peer.outdated.our_min} and up. Requests between the two are
					refused until Know on {peer.outdated.side === "them" ? peer.name : "this instance"} is updated; the link and its grants stand.
				</p>
			)}
			{peer.outdated === null && peer.missing.length > 0 && (
				<p className="muted">
					It does not do {peer.missing.join(", ")}: an older build of Know than this one
					{peer.speaks === null ? ", which reports nothing of what it can do" : ""}.
				</p>
			)}
			{renaming ? (
				<PeerName peer={peer} onDone={() => setRenaming(false)} />
			) : (
				<div className="actions">
					{peer.status === "pending" && (
						<>
							<button type="button" className="primary" disabled={busy} onClick={() => accept.mutate("peer")}>
								Accept
							</button>
							<Confirmed
								label="Accept as my own"
								consequence="As one of your own instances it may do everything here, for good, without grants."
								confirm="Accept and trust it with everything"
								pending={busy}
								onConfirm={() => accept.mutate("mine")}
							/>
						</>
					)}
					<button type="button" disabled={busy} onClick={() => setRenaming(true)}>
						Rename
					</button>
					{peer.status !== "pending" &&
						(peer.tier === "peer" ? (
							<Confirmed
								label="Make it my own instance"
								consequence="It may then do everything here, for good, without grants."
								confirm="Trust it with everything"
								pending={busy}
								onConfirm={() => setTier.mutate("mine")}
							/>
						) : (
							<Confirmed
								label="Make it someone else's instance"
								consequence="It may then do only what its grants say."
								confirm="Limit it to its grants"
								pending={busy}
								onConfirm={() => setTier.mutate("peer")}
							/>
						))}
					<Confirmed
						label="Remove"
						consequence="The link ends and its grants with it. Its principals and what they wrote here stay."
						confirm={`Remove ${peer.name}`}
						destructive
						pending={busy}
						onConfirm={() => remove.mutate()}
					/>
				</div>
			)}
			<Problem error={accept.error} />
			<Problem error={setTier.error} />
			<Problem error={remove.error} />
			{peer.status === "requested" && peer.wants_code && <ConfirmCode peer={peer} />}
			{peer.status === "requested" && !peer.wants_code && peer.code_closed && <CodeClosed peer={peer} />}
			<PeerGrants peer={peer} />
			{peer.status === "accepted" && <PeerGranted peer={peer} />}
			{peer.status === "accepted" && <PeerAgents peer={peer} />}
		</article>
	);
}

/**
 * It asked for digits and closed the request: five wrong ones were entered, or it holds the
 * request no longer. There is nothing to enter any more; the way on is to ask to be linked again.
 */
function CodeClosed({ peer }: { peer: PeerInfo }) {
	return (
		<div className="instances-form">
			<h4 className="instances-direction">It closed the request</h4>
			<p className="hint">
				{peer.name} asked for digits and closed the request — too many wrong ones were entered, or it holds it no longer.
				Nothing there waits for a code now, and nothing of yours is in effect there. Ask to be linked again above, with its{" "}
				<code>know://</code> address or a pairing code, and its owner gives the person here new digits.
			</p>
		</div>
	);
}

/**
 * The digits the other instance's owner gave the person here, by a call or a message elsewhere.
 * Entering them is what completes the link; nothing beside the field says what they are, because
 * this instance is never told.
 */
function ConfirmCode({ peer }: { peer: PeerInfo }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const now = useNow(CLOCK_MS);
	const [typed, setTyped] = useState("");
	const code = typed.replace(/\s/g, "");
	const confirm = useMutation({
		mutationFn: () => connection.request({ op: "peer.confirm", peer: peer.id, code }),
		onSuccess: () => changed(true),
		// A refused try may have been the last one, after which it waits for no code: the card is read anew.
		onError: () => changed(),
	});
	const answer = confirm.data;
	return (
		<form
			className="instances-form"
			onSubmit={event => {
				event.preventDefault();
				if (code.length >= CODE_MIN && !confirm.isPending) confirm.mutate();
			}}
		>
			<h4 className="instances-direction">It asks for the digits</h4>
			<p className="hint">
				Its owner has digits for you. Ask them for the digits by a way you know reaches them, and enter them here; they are
				not sent to this instance in any other way. The link takes effect once their owner has accepted and these digits have
				arrived, in either order. Five wrong tries close the request, and you would ask to be linked again.
			</p>
			<label>
				The digits they gave you
				<input
					className="mono instances-narrow"
					value={typed}
					onChange={event => setTyped(event.target.value)}
					inputMode="numeric"
					maxLength={CODE_MAX}
					autoComplete="off"
				/>
			</label>
			<div className="actions">
				<button type="submit" disabled={code.length < CODE_MIN || confirm.isPending}>
					Send the digits
				</button>
			</div>
			{answer && (
				<div className="instances-result" role="status">
					<p>
						{answer.linked ? (
							<>
								The digits were right and <span className="who mono">{answer.peer.name}</span> is linked.
							</>
						) : (
							"The digits were right. The link takes effect when its owner accepts."
						)}
					</p>
					{answer.linked && <GrantedSummary granted={answer.granted} now={now} />}
				</div>
			)}
			<Problem error={confirm.error} />
		</form>
	);
}

/** Changes the name this instance calls a peer by. */
function PeerName({ peer, onDone }: { peer: PeerInfo; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [name, setName] = useState(peer.name);
	const problem = nameProblem(name);
	const rename = useMutation({
		mutationFn: () => connection.request({ op: "peer.set", peer: peer.id, name }),
		onSuccess: () => {
			// Every handle of its principals ends in the name.
			changed(true);
			onDone();
		},
	});
	return (
		<form
			className="instances-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) rename.mutate();
			}}
		>
			<label>
				The name this instance calls it by
				<input
					className="mono"
					value={name}
					onChange={event => setName(event.target.value.toLowerCase())}
					maxLength={SLUG_MAX}
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
				/>
			</label>
			<p className="hint">
				It is the <code>@{name === "" ? "name" : name}</code> at the end of its principals' handles, so renaming it renames them
				all here. The other instance does not see this name.
			</p>
			<div className="actions">
				<button type="submit" disabled={problem !== null || name === peer.name || rename.isPending}>
					Save name
				</button>
				<button type="button" className="quiet" disabled={rename.isPending} onClick={onDone}>
					Cancel
				</button>
				{problem !== null && <span className="problem">{problem}</span>}
			</div>
			<Problem error={rename.error} />
		</form>
	);
}

function PeerGrants({ peer }: { peer: PeerInfo }) {
	const now = useNow(CLOCK_MS);
	/** The id of the grant being changed, `"new"` for one being added, or null. */
	const [editing, setEditing] = useState<string | null>(null);
	if (peer.tier === "mine") {
		return (
			<div className="instances-grants">
				<h4 className="instances-direction">What it may do here</h4>
				<p className="instances-mine">
					As one of your own instances it needs no grant: it may reach every agent, read and write every scope and assign
					tasks, with no expiry.
				</p>
			</div>
		);
	}
	const live = peer.grants.filter(grant => grant.live);
	const ended = peer.grants.filter(grant => !grant.live);
	return (
		<div className="instances-grants">
			<h4 className="instances-direction">What it may do here</h4>
			{live.length === 0 && <p className="note">No grant is in force, so it can do nothing here.</p>}
			{live.map(grant =>
				grant.id === editing ? (
					<GrantEditor key={grant.id} peer={peer} grant={grant} onDone={() => setEditing(null)} />
				) : (
					<GrantRow key={grant.id} grant={grant} now={now} onChange={() => setEditing(grant.id)} />
				),
			)}
			{editing === "new" ? (
				<GrantEditor peer={peer} grant={null} onDone={() => setEditing(null)} />
			) : (
				<div className="actions">
					<button type="button" onClick={() => setEditing("new")}>
						Add a grant
					</button>
					{live.length > 1 && <span className="hint">Grants add up: a request is allowed when one grant covers all of it.</span>}
				</div>
			)}
			{ended.length > 0 && (
				<details>
					<summary className="instances-fold">{count(ended.length, "ended grant")}</summary>
					{ended.map(grant => (
						<GrantRow key={grant.id} grant={grant} now={now} />
					))}
				</details>
			)}
		</div>
	);
}

/** One grant in words. `onChange`: opens the form to change it; left out for a grant that ended. */
function GrantRow({ grant, now, onChange }: { grant: Grant; now: number; onChange?: () => void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const revoke = useMutation({
		mutationFn: () => connection.request({ op: "peer.revoke", grant: grant.id }),
		onSuccess: () => changed(),
	});
	return (
		<div className={grant.live ? "instances-grant" : "instances-grant ended"}>
			<PolicySummary policy={grant}>
				<li>
					{grant.principal !== null ? (
						<>
							For <span className="who mono">{grant.principal.handle}</span> alone.
						</>
					) : (
						"For every principal of the instance."
					)}
				</li>
				<li>
					{grant.revoked_at !== null ? (
						<>
							Revoked <Time at={grant.revoked_at} />.
						</>
					) : (
						<Expiry expires={grant.expires} now={now} />
					)}
				</li>
				<li className="hint">
					{grant.invite !== null ? "Started by an invite" : <>Set by {grant.created_by.handle}</>} <Time at={grant.created_at} />
				</li>
			</PolicySummary>
			{onChange && (
				<div className="actions">
					<button type="button" disabled={revoke.isPending} onClick={onChange}>
						Change
					</button>
					<Confirmed
						label="Revoke"
						consequence="The grant ends now. Conversations it opened stop accepting the other side's messages."
						confirm="Revoke this grant"
						destructive
						pending={revoke.isPending}
						onConfirm={() => revoke.mutate()}
					/>
				</div>
			)}
			<Problem error={revoke.error} />
		</div>
	);
}

/** The grant form for a peer. `grant` null: a new grant; else the one it replaces. */
function GrantEditor({ peer, grant, onDone }: { peer: PeerInfo; grant: Grant | null; onDone(): void }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const [draft, setDraft] = useState(() => (grant ? policyDraft(grant) : NO_POLICY));
	/** The id of the one remote principal it is for; empty for the whole instance. */
	const [principal, setPrincipal] = useState(grant?.principal?.id ?? "");
	const known = (usePrincipals("").data ?? []).filter(other => other.home === peer.id);
	// The principal a grant is for stays choosable though the directory does not have it (any more).
	const own = grant?.principal ?? null;
	const theirs: readonly Principal[] = own !== null && !known.some(other => other.id === own.id) ? [own, ...known] : known;
	const problem = policyProblem(draft);
	// Not linked yet: the grant is recorded now and in force the moment the instance is accepted.
	const ahead = peer.status !== "accepted";
	const save = useMutation({
		mutationFn: async () => {
			const req: GrantRequest = { op: "peer.grant", peer: peer.id, when_accepted: ahead, ...policyRequest(draft) };
			if (principal !== "") req.principal = principal;
			const saved = await connection.request(req);
			// The new grant stands before the old one ends, so access never lapses in between.
			if (grant) await connection.request({ op: "peer.revoke", grant: grant.id });
			return saved;
		},
		onSuccess: onDone,
		// Also after a failure: the new grant may stand though the old one could not be ended.
		onSettled: () => changed(),
	});
	return (
		<form
			className="instances-form instances-grant"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) save.mutate();
			}}
		>
			<label>
				For whom
				<select value={principal} onChange={event => setPrincipal(event.target.value)}>
					<option value="">Every principal of {peer.name}</option>
					{theirs.map(other => (
						<option key={other.id} value={other.id}>
							Only {other.handle}
						</option>
					))}
				</select>
			</label>
			{theirs.length === 0 && (
				<p className="hint">
					None of its principals is known here yet. They become known when its agents are listed below, or when one of them
					makes contact.
				</p>
			)}
			{ahead && (
				<p className="hint">
					{peer.name} is not linked yet:{" "}
					{peer.status === "pending"
						? "it asked to be linked and nobody here has answered."
						: "its owner has not answered this instance's request to be linked."}{" "}
					This grant is recorded now and is in force the moment that instance is accepted, with nobody asked again.
				</p>
			)}
			<PolicyFields draft={draft} onChange={setDraft} starts="from now" />
			<div className="actions">
				{ahead ? (
					<Confirmed
						label={grant ? "Save changed grant" : "Add this grant"}
						consequence={`It allows nothing while ${peer.name} is not linked, and all of it the moment that instance is accepted.`}
						confirm="Grant it on those terms"
						pending={save.isPending}
						onConfirm={() => {
							if (problem === null) save.mutate();
						}}
					/>
				) : (
					<button type="submit" disabled={problem !== null || save.isPending}>
						{grant ? "Save changed grant" : "Add this grant"}
					</button>
				)}
				<button type="button" className="quiet" disabled={save.isPending} onClick={onDone}>
					Cancel
				</button>
				{problem !== null && <span className="problem">{problem}</span>}
			</div>
			<Problem error={save.error} />
		</form>
	);
}

/** What a peer lets this instance do there, asked of it when the button is pressed. Read-only: its owner decides. */
function PeerGranted({ peer }: { peer: PeerInfo }) {
	const { connection } = useKnowd();
	const now = useNow(CLOCK_MS);
	const granted = useMutation({ mutationFn: () => connection.request({ op: "peer.granted", peer: peer.id }) });
	return (
		<div className="instances-grants">
			<h4 className="instances-direction">What this instance may do there</h4>
			<div className="actions">
				<button type="button" disabled={granted.isPending} onClick={() => granted.mutate()}>
					{granted.isSuccess ? "Ask again" : "Ask what it allows"}
				</button>
				<span className="hint">
					{granted.isPending
						? `Asking ${peer.name}.`
						: `Asks ${peer.name} now. Its owner sets this over there; it cannot be changed from here.`}
				</span>
			</div>
			<Problem error={granted.error} />
			{granted.isSuccess && <GrantedSummary granted={granted.data} now={now} />}
		</div>
	);
}

/** The principals a peer lets this instance see, asked of it when the button is pressed. */
function PeerAgents({ peer }: { peer: PeerInfo }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const directory = useMutation({
		mutationFn: () => connection.request({ op: "peer.directory", peer: peer.id }),
		// Each one listed becomes a principal known here.
		onSuccess: () => changed(true),
	});
	const cards = directory.data;
	return (
		<div className="instances-grants">
			<div className="actions">
				<button type="button" disabled={directory.isPending} onClick={() => directory.mutate()}>
					{cards ? "Ask for its agents again" : "Show its agents"}
				</button>
				<span className="hint">
					{directory.isPending
						? `Asking ${peer.name}.`
						: "Asks the other instance now for the agents it lists and those its grants let this instance reach."}
				</span>
			</div>
			<Problem error={directory.error} />
			{cards?.length === 0 && <p className="note">{peer.name} shows none of its agents to this instance.</p>}
			{cards && cards.length > 0 && (
				<ul className="instances-agents">
					{cards.map(card => (
						<li key={card.id}>
							<AgentRow card={card} />
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function AgentRow({ card }: { card: RemoteCard }) {
	return (
		<>
			<div className="byline">
				<span className="who mono">{card.handle}</span>
				{card.online ? (
					<span className={card.status === "working" || card.status === "waiting" ? `pill ${card.status}` : "pill online"}>
						{card.status ?? "online"}
					</span>
				) : (
					<span className="pill offline">offline</span>
				)}
				{card.online && card.detail !== null && <span>{card.detail}</span>}
				{!card.online &&
					(card.last_seen !== null ? (
						<span>
							last seen <Time at={card.last_seen} />
						</span>
					) : (
						<span>never seen</span>
					))}
			</div>
			{card.description !== null && <p className="prose">{card.description}</p>}
			<div className="actions">
				<MessageButton principal={card} />
				<span className="hint">
					{card.reachable
						? "This instance can reach it: Message opens a conversation."
						: "It is only listed: messaging it becomes a contact request that its instance's owner has to accept."}
				</span>
			</div>
		</>
	);
}
