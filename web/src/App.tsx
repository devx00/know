import { useEffect, useState } from "react";
import { useAccessRequests } from "./data.ts";
import { nameProblem, SLUG_MAX, sessionId, storedName, storeName } from "./identity.ts";
import { useConnectionState, useKnowd } from "./knowd.tsx";
import { HOME, href, type Route, useRoute, type View } from "./route.ts";
import { Access } from "./views/Access.tsx";
import { Activity } from "./views/Activity.tsx";
import { Agents } from "./views/Agents.tsx";
import { Branches } from "./views/Branches.tsx";
import { Channels } from "./views/Channels.tsx";
import { Groups } from "./views/Groups.tsx";
import { Knowledge } from "./views/Knowledge.tsx";
import { Scopes } from "./views/Scopes.tsx";
import { Tasks } from "./views/Tasks.tsx";
import { Types } from "./views/Types.tsx";

/** `title`: what a label too short to explain itself stands for. */
const VIEWS: { view: View; label: string; title?: string }[] = [
	{ view: "knowledge", label: "Knowledge" },
	{ view: "tasks", label: "Tasks" },
	{ view: "activity", label: "Activity" },
	{ view: "channels", label: "Channels" },
	{ view: "agents", label: "Agents" },
	{ view: "access", label: "Access", title: "Access requests" },
	{ view: "groups", label: "Groups" },
	{ view: "scopes", label: "Scopes", title: "Open scopes and grants" },
	{ view: "branches", label: "Branches", title: "Unmerged branches with knowledge written on them" },
	{ view: "types", label: "Types" },
];

export function App() {
	const { connection } = useKnowd();
	const [name, setName] = useState(storedName);
	const route = useRoute();
	useEffect(() => {
		if (name !== null) connection.identify(sessionId(), name);
	}, [connection, name]);

	const rename = (next: string) => {
		storeName(next);
		setName(next);
	};
	if (name === null) {
		return (
			<main className="welcome">
				<h1>Know</h1>
				<p>
					Choose the name you appear under. It identifies you to the agents sharing this knowledge base: your upvotes and
					assessments are recorded under it.
				</p>
				<NameForm initial="" submit="Continue" onSubmit={rename} />
			</main>
		);
	}
	return (
		<div className="app">
			<Header name={name} view={route.view} onRename={rename} />
			<main>
				<CurrentView route={route} />
			</main>
		</div>
	);
}

function CurrentView({ route }: { route: Route }) {
	switch (route.view) {
		case "knowledge":
			return <Knowledge route={route} />;
		case "tasks":
			return <Tasks route={route} />;
		case "activity":
			return <Activity />;
		case "channels":
			return <Channels route={route} />;
		case "agents":
			return <Agents route={route} />;
		case "access":
			return <Access route={route} />;
		case "groups":
			return <Groups route={route} />;
		case "scopes":
			return <Scopes />;
		case "branches":
			return <Branches route={route} />;
		case "types":
			return <Types route={route} />;
	}
}

function Header({ name, view, onRename }: { name: string; view: View; onRename(name: string): void }) {
	const { status, principal, error } = useConnectionState();
	const [renaming, setRenaming] = useState(false);
	const pending = useAccessRequests("pending").data?.length ?? 0;
	return (
		<header className="top">
			<span className="brand">Know</span>
			<nav>
				{VIEWS.map(tab => (
					<a key={tab.view} href={href(HOME[tab.view])} title={tab.title} aria-current={tab.view === view ? "page" : undefined}>
						{tab.label}
						{tab.view === "access" && pending > 0 && (
							<span className="badge" title={`${pending} waiting for an answer`}>
								{pending}
							</span>
						)}
					</a>
				))}
			</nav>
			<span className={`link ${status}`} role="status" title={error ?? undefined}>
				{status === "online" ? "Live" : status === "connecting" ? "Connecting" : `Offline, retrying: ${error ?? "knowd is unreachable"}`}
			</span>
			<div className="identity">
				<button type="button" className="quiet" onClick={() => setRenaming(open => !open)} aria-expanded={renaming}>
					{principal?.id ?? `user/${name}`}
				</button>
				{renaming && (
					<div className="popover">
						<NameForm
							initial={name}
							submit="Change name"
							onSubmit={next => {
								setRenaming(false);
								if (next !== name) onRename(next);
							}}
							onCancel={() => setRenaming(false)}
						/>
					</div>
				)}
			</div>
		</header>
	);
}

function NameForm({
	initial,
	submit,
	onSubmit,
	onCancel,
}: {
	initial: string;
	submit: string;
	onSubmit(name: string): void;
	onCancel?(): void;
}) {
	const [name, setName] = useState(initial);
	const problem = nameProblem(name);
	return (
		<form
			className="name-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null) onSubmit(name);
			}}
		>
			<label>
				Name
				<input
					value={name}
					onChange={event => setName(event.target.value.toLowerCase())}
					maxLength={SLUG_MAX}
					placeholder="e.g. sam"
					spellCheck={false}
					autoCapitalize="off"
					autoComplete="off"
					autoFocus
				/>
			</label>
			{name !== "" && problem !== null ? (
				<p className="problem" role="alert">
					{problem}
				</p>
			) : (
				<p className="hint">{name === "" ? "Lowercase letters, digits, `.`, `_` and `-`." : `You will act as user/${name}.`}</p>
			)}
			<div className="actions">
				<button type="submit" disabled={problem !== null}>
					{submit}
				</button>
				{onCancel && (
					<button type="button" className="quiet" onClick={onCancel}>
						Cancel
					</button>
				)}
			</div>
		</form>
	);
}
