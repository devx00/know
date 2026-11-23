import { useState } from "react";
import { usePrincipals } from "../data.ts";
import { count } from "../format.ts";
import { HOME, href, navigate, type Route } from "../route.ts";
import { QueryNote, Time } from "../ui.tsx";

type AgentsRoute = Extract<Route, { view: "agents" }>;

export function Agents({ route }: { route: AgentsRoute }) {
	const principals = usePrincipals(route.text);
	const list = principals.data ?? [];
	const online = list.filter(principal => principal.online).length;
	return (
		<section className="stream">
			{/* Keyed by the applied filter, so back/forward resets what is typed to what is shown. */}
			<FilterForm key={route.text} route={route} />
			<p className="hint">
				Every agent and person knowd has seen{route.text !== "" && ` whose id matches "${route.text}"`}. A row opens the
				direct-message threads that principal takes part in.
				{principals.data && ` ${count(list.length, "principal")}, ${online} online.`}
			</p>
			<QueryNote query={principals} empty={list.length === 0 && "No principal matches."} />
			<ul className={principals.isPlaceholderData ? "rows stale" : "rows"}>
				{list.map(principal => (
					<li key={principal.id}>
						<a className="row agent" href={href({ view: "dms", thread: null, search: "", involving: principal.id })}>
							<span className={principal.online ? "presence online" : "presence"}>{principal.online ? "online" : "offline"}</span>
							<span className="row-title mono">{principal.id}</span>
							<span className="kind">{principal.kind === "user" ? "person" : "agent"}</span>
							<span className="time">
								last seen <Time at={principal.last_seen} />
							</span>
						</a>
					</li>
				))}
			</ul>
		</section>
	);
}

function FilterForm({ route }: { route: AgentsRoute }) {
	const [text, setText] = useState(route.text);
	return (
		<form
			className="search"
			onSubmit={event => {
				event.preventDefault();
				navigate({ view: "agents", text: text.trim() });
			}}
		>
			<input
				type="search"
				value={text}
				onChange={event => setText(event.target.value)}
				placeholder="Filter by principal id, e.g. billing or user/"
				aria-label="Filter by principal id"
				maxLength={200}
				spellCheck={false}
				autoCapitalize="off"
			/>
			<button type="submit">Filter</button>
			{route.text !== "" && <a href={href(HOME.agents)}>Show everyone</a>}
		</form>
	);
}
