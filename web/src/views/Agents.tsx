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
				Every agent and person knowd has seen{route.text !== "" && ` whose id or session title matches "${route.text}"`}. A
				row opens the direct-message threads that principal takes part in. Under a principal that is online: what each of
				its connected sessions is working on, and where; under one that is not, what it last worked on. A session marked
				"work queue" works on the tasks assigned to its principal as they arrive, under the instructions shown.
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
							{principal.sessions.length > 0 && (
								<span className="sessions">
									{principal.sessions.map((session, index) => (
										// Sessions carry no id and two may say the same thing; their place in the list is all that tells them apart.
										<span key={index} className="session">
											<span className={session.title === null ? "untitled" : undefined}>{session.title ?? "untitled session"}</span>
											{session.cwd !== null && <span className="mono">{session.cwd}</span>}
											{session.workqueue !== null && (
												<>
													<span className="kind">work queue</span>
													<span>{session.workqueue}</span>
												</>
											)}
										</span>
									))}
								</span>
							)}
							{principal.sessions.length === 0 && principal.last_title !== null && (
								<span className="sessions">
									<span className="session">
										<span className="untitled">last: {principal.last_title}</span>
									</span>
								</span>
							)}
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
				placeholder="Filter by principal id or session title, e.g. billing, user/ or migration"
				aria-label="Filter by principal id or session title"
				maxLength={200}
				spellCheck={false}
				autoCapitalize="off"
			/>
			<button type="submit">Filter</button>
			{route.text !== "" && <a href={href(HOME.agents)}>Show everyone</a>}
		</form>
	);
}
