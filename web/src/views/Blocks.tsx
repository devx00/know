/** The senders this instance refuses: `#/config/blocks`. */
import type { Block, RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AddressField, useResolved } from "../address.tsx";
import { usePrincipals } from "../data.ts";
import { useKnowd } from "../knowd.tsx";
import { Problem, QueryNote, Time } from "../ui.tsx";
import { useBlocks, useInboxChanged } from "./inbox/queries.ts";
import { type BlockTerms, BlockTermsFields, DAY_BLOCK, termsRequest } from "./inbox/terms.tsx";
import "./instances/instances.css";
import { shortId } from "./instances/parts.tsx";
import { usePeers } from "./instances/queries.ts";

type CreateRequest = Extract<RequestInput, { op: "block.create" }>;

const WHAT: Record<Block["what"], string> = {
	principal: "One principal",
	person: "A person, with all their instances and the agents that work for them",
	instance: "A whole instance",
};

export function Blocks() {
	const [all, setAll] = useState(false);
	const blocks = useBlocks(all);
	const list = blocks.data ?? [];
	return (
		<section className="stream">
			<div className="instances-part">
				<section>
					<h3>Blocked senders</h3>
					<p className="hint">
						What a blocked sender sends to this instance is refused before it reaches anyone, and logged. A block is the
						instance's, whoever made it: it holds for everyone here. It ends by itself when its time is up, or when someone
						lifts it.
					</p>
					<label className="choice">
						<input type="checkbox" checked={all} onChange={event => setAll(event.target.checked)} />
						Also show blocks that ended or were lifted
					</label>
					<QueryNote query={blocks} empty={list.length === 0 && (all ? "Nobody was ever blocked here." : "Nobody is blocked.")} />
					<ul className={blocks.isPlaceholderData ? "cards stale" : "cards"}>
						{list.map(block => (
							<li key={block.id}>
								<BlockCard block={block} />
							</li>
						))}
					</ul>
				</section>
				<NewBlock />
			</div>
		</section>
	);
}

function BlockCard({ block }: { block: Block }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const lift = useMutation({
		mutationFn: () => connection.request({ op: "block.lift", id: block.id }),
		onSuccess: changed,
	});
	return (
		<article className="card">
			<div className="byline">
				{block.what === "principal" && <span className="who mono">{block.principal?.handle ?? "a principal no longer known"}</span>}
				{block.what === "person" && (
					<span>
						the person <span className="who mono">{block.person?.name ?? block.principal?.handle ?? "no longer known"}</span>, on all their
						instances, and their agents
					</span>
				)}
				{block.what === "instance" && (
					<span>
						the whole instance <span className="who mono">{block.instance?.name ?? "no longer known"}</span>
						{block.instance && (
							<span className="mono" title={block.instance.id}>
								{" "}
								{shortId(block.instance.id)}
							</span>
						)}
					</span>
				)}
				<span className={block.active ? "status denied" : "status"}>
					{block.active ? "blocked" : block.lifted_at !== null ? "lifted" : "ended"}
				</span>
				{block.active &&
					(block.expires !== null ? (
						<span>
							until <Time at={block.expires} />
						</span>
					) : (
						<span>until lifted</span>
					))}
				{block.lifted_at !== null && (
					<span>
						lifted <Time at={block.lifted_at} />
					</span>
				)}
				<span>
					by <span className="who">{block.created_by.handle}</span> <Time at={block.created_at} />
				</span>
			</div>
			{block.reason !== null && <p className="prose">{block.reason}</p>}
			{block.active && (
				<div className="actions">
					<button type="button" disabled={lift.isPending} onClick={() => lift.mutate()} title="They can write to this instance again at once">
						Lift
					</button>
				</div>
			)}
			<Problem error={lift.error} />
		</article>
	);
}

function NewBlock() {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [what, setWhat] = useState<Block["what"]>("principal");
	/** The principal or person as typed: an address, a handle or an id. */
	const [who, setWho] = useState("");
	/** The id of the linked instance; empty until chosen. */
	const [instance, setInstance] = useState("");
	const [terms, setTerms] = useState<BlockTerms>(DAY_BLOCK);
	const resolving = useResolved(what === "instance" ? "" : who);
	const peers = usePeers().data ?? [];
	const directory = usePrincipals("").data ?? [];
	const named = resolving.found?.principal;
	const problem = what === "instance" ? (instance === "" ? "Choose the instance." : null) : named === undefined ? "Say whom." : null;
	const create = useMutation({
		mutationFn: () => {
			const req: CreateRequest = { op: "block.create", ...termsRequest(terms) };
			if (what === "instance") req.instance = instance;
			else if (named !== undefined) req[what] = named.id;
			return connection.request(req);
		},
		onSuccess: () => {
			changed();
			setWho("");
			setInstance("");
			setTerms(DAY_BLOCK);
		},
	});
	return (
		<section>
			<h3>Block a sender</h3>
			<form
				className="instances-form"
				onSubmit={event => {
					event.preventDefault();
					if (problem === null && !create.isPending) create.mutate();
				}}
			>
				<fieldset>
					<legend>What to block</legend>
					{(["principal", "person", "instance"] as const).map(kind => (
						<label key={kind} className="choice">
							<input type="radio" name="blocks-what" checked={what === kind} onChange={() => setWhat(kind)} />
							{WHAT[kind]}
						</label>
					))}
				</fieldset>
				{what === "instance" ? (
					<label>
						Linked instance
						<select value={instance} onChange={event => setInstance(event.target.value)}>
							<option value="">Choose an instance</option>
							{peers.map(peer => (
								<option key={peer.id} value={peer.id}>
									{peer.name}
								</option>
							))}
						</select>
					</label>
				) : (
					<AddressField
						label={what === "person" ? "The person, or an agent of theirs" : "The principal"}
						value={who}
						onChange={setWho}
						resolving={resolving}
						offered={directory.filter(principal => principal.home !== null)}
					/>
				)}
				<BlockTermsFields terms={terms} onChange={setTerms} />
				<div className="actions">
					<button type="submit" className="destructive" disabled={problem !== null || create.isPending}>
						Block
					</button>
				</div>
				<Problem error={create.error} />
			</form>
		</section>
	);
}
