import type { AccessRequest, EntryStub } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Prose } from "../boundary.tsx";
import { useAccessRequests, useAccessResolved, useScopes } from "../data.ts";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { accessHref, entryHref, placeHref, scopesHref, usePlace } from "../route.ts";
import { ScopeChips } from "../scope.tsx";
import { Problem, QueryNote, Time } from "../ui.tsx";

export function Access() {
	const { path, params } = usePlace();
	/** The request to point out, e.g. the one a message is about. */
	const pointed = path[1] ?? null;
	// A request that is pointed out may have been answered since, and only the full list has those.
	const all = pointed !== null || params.get("show") === "all";
	const requests = useAccessRequests(all ? "all" : "pending");
	const list = requests.data ?? [];
	return (
		<section className="stream">
			<div className="toolbar">
				<nav className="segmented" aria-label="Which requests">
					<a href={accessHref()} aria-current={!all ? "true" : undefined}>
						Pending
					</a>
					<a href={placeHref("config", pointed === null ? ["access"] : ["access", pointed], { show: "all" })} aria-current={all ? "true" : undefined}>
						All requests
					</a>
				</nav>
			</div>
			<p className="hint">
				An agent that finds an entry it cannot read can ask to read it: granting adds the requester to the entry's scope.
				An agent can also ask for a whole restricted scope: granting admits it to that scope, as a grant under{" "}
				<a href={scopesHref()}>Scopes</a> does, so it may search there and read what it finds. The requester is told
				by direct message either way.
			</p>
			<QueryNote
				query={requests}
				empty={list.length === 0 && (all ? "Nobody has asked for access yet." : "No requests are waiting for an answer.")}
			/>
			<ul className={requests.isPlaceholderData ? "cards stale" : "cards"}>
				{list.map(request => (
					<li key={request.id}>
						<RequestCard request={request} current={request.id === pointed} />
					</li>
				))}
			</ul>
		</section>
	);
}

function RequestCard({ request, current }: { request: AccessRequest; current: boolean }) {
	const { connection } = useKnowd();
	const resolved = useAccessResolved();
	const resolve = useMutation({
		mutationFn: (grant: boolean) => connection.request({ op: "access.resolve", id: request.id, grant }),
		onSuccess: resolved,
	});
	const card = useRef<HTMLElement>(null);
	useEffect(() => {
		if (current) card.current?.scrollIntoView({ block: "nearest" });
	}, [current]);
	const { entry, scope } = request;
	return (
		<article className={current ? "card current" : "card"} ref={card}>
			<div className="byline">
				<span className="who">{request.requester.handle}</span>
				<span>{entry !== null ? "asked to read" : "asked for access to a scope"}</span>
				<Time at={request.created_at} />
				<span className={`status ${request.status}`}>{request.status}</span>
			</div>
			<Prose text={request.reason} />
			{entry !== null && <RequestedEntry entry={entry} />}
			{scope !== null && <RequestedScope selector={scope} />}
			{request.status === "pending" ? (
				<div className="actions">
					<button type="button" className="primary" disabled={resolve.isPending} onClick={() => resolve.mutate(true)}>
						Grant
					</button>
					<button type="button" disabled={resolve.isPending} onClick={() => resolve.mutate(false)}>
						Deny
					</button>
				</div>
			) : (
				<p className="hint">
					{request.status === "granted" ? "Granted" : "Denied"}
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
				</p>
			)}
			<Problem error={resolve.error} />
		</article>
	);
}

function RequestedEntry({ entry }: { entry: EntryStub }) {
	return (
		<div className="card-entry">
			<a href={entryHref(entry.id)}>
				{entry.summary ?? "Entry without a summary"}
			</a>
			<span className="row-meta">
				<span className="topic">{entry.topic}</span>
				<span>{entry.type}</span>
				{entry.tags.map(tag => (
					<span key={tag} className="tag">
						{tag}
					</span>
				))}
				<span>
					by <span className="who">{entry.created_by.handle}</span>
				</span>
				<ScopeChips scope={entry.scope} />
			</span>
		</div>
	);
}

/** The scope asked for, with how it is set right now. */
function RequestedScope({ selector }: { selector: string }) {
	const scopes = useScopes();
	// `scope.list` leaves out selectors that are restricted and have no grants.
	const known = scopes.data?.find(info => info.selector === selector);
	return (
		<div className="card-entry">
			<a className="mono" href={placeHref("knowledge", [], { scope: selector })}>
				{selector}
			</a>
			{scopes.data && (
				<span className="row-meta">
					<span className={known?.open ? "status open" : "status"}>{known?.open ? "open" : "restricted"}</span>
					<span>
						{known?.open
							? "anyone who names it may already read what is there"
							: `${count(known?.grants.length ?? 0, "principal")} granted access so far`}
					</span>
					<a href={scopesHref()}>Scopes</a>
				</span>
			)}
			{known?.description && <span className="excerpt">{known.description}</span>}
			<QueryNote query={scopes} />
		</div>
	);
}
