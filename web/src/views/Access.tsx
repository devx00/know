import type { AccessRequest } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useAccessRequests, useAccessResolved } from "../data.ts";
import { useKnowd } from "../knowd.tsx";
import { href, NO_FILTER, type Route } from "../route.ts";
import { ScopeChips } from "../scope.tsx";
import { Problem, QueryNote, Time } from "../ui.tsx";

type AccessRoute = Extract<Route, { view: "access" }>;

export function Access({ route }: { route: AccessRoute }) {
	const requests = useAccessRequests(route.all ? "all" : "pending");
	const list = requests.data ?? [];
	return (
		<section className="stream">
			<div className="toolbar">
				<nav className="tabs" aria-label="Which requests">
					<a href={href({ ...route, all: false })} aria-current={!route.all || undefined}>
						Pending
					</a>
					<a href={href({ ...route, all: true })} aria-current={route.all || undefined}>
						All requests
					</a>
				</nav>
			</div>
			<p className="hint">
				An agent that finds an entry outside its scope can ask to read it. Granting adds the requester to the entry's scope;
				the requester is told by direct message either way.
			</p>
			<QueryNote
				query={requests}
				empty={list.length === 0 && (route.all ? "Nobody has asked for access yet." : "No requests are waiting for an answer.")}
			/>
			<ul className={requests.isPlaceholderData ? "cards stale" : "cards"}>
				{list.map(request => (
					<li key={request.id}>
						<RequestCard request={request} current={request.id === route.request} />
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
	const { entry } = request;
	return (
		<article className={current ? "card current" : "card"} ref={card}>
			<div className="byline">
				<span className="who">{request.requester.id}</span>
				<span>asked to read</span>
				<Time at={request.created_at} />
				<span className={`status ${request.status}`}>{request.status}</span>
			</div>
			<p className="prose">{request.reason}</p>
			<div className="card-entry">
				<a href={href({ view: "knowledge", filter: NO_FILTER, entry: entry.id, revision: null })}>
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
						by <span className="who">{entry.created_by.id}</span>
					</span>
					<ScopeChips scope={entry.scope} />
				</span>
			</div>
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
							by <span className="who">{request.resolved_by.id}</span>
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
