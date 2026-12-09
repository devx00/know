import { principalHandle } from "@know/protocol";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { useAccessRequests, useChannels } from "./data.ts";
import { count } from "./format.ts";
import { nameProblem, SLUG_MAX, sessionId, storedName, storeName, subscribeName } from "./identity.ts";
import { useConnectionState, useKnowd } from "./knowd.tsx";
import { go, placeHref, usePlace, type View } from "./route.ts";
import { Activity } from "./views/Activity.tsx";
import { Agents } from "./views/Agents.tsx";
import { Channels } from "./views/Channels.tsx";
import { Config } from "./views/Config.tsx";
import { Inbox } from "./views/Inbox.tsx";
import { useInboxWaiting } from "./views/inbox/queries.ts";
import { usePendingContacts } from "./views/instances/queries.ts";
import { Knowledge } from "./views/Knowledge.tsx";
import { usePendingProposals } from "./views/proposals/queries.ts";
import { Tasks } from "./views/Tasks.tsx";

/** `icon`: the shapes of a 16 by 16 line drawing, which stands for the view where the sidebar has no room for words. */
const VIEWS: { view: View; label: string; icon: ReactNode }[] = [
	{
		view: "knowledge",
		label: "Knowledge",
		icon: <path d="M8 4.5C6.6 3.5 4.7 3.1 2.5 3.2v8.6c2.2-.1 4.1.3 5.5 1.3 1.4-1 3.3-1.4 5.5-1.3V3.2c-2.2-.1-4.1.3-5.5 1.3zm0 0v8.6" />,
	},
	{ view: "channels", label: "Channels", icon: <path d="M2.5 3.5h11v7.5H7.6l-3.1 2.5V11h-2z" /> },
	{ view: "inbox", label: "Inbox", icon: <path d="M2.5 9.5l1.8-6h7.4l1.8 6v3.5h-11zM2.5 9.5h3.2l.8 1.5h3l.8-1.5h3.2" /> },
	{ view: "tasks", label: "Tasks", icon: <path d="M2.5 2.5h3v11h-3zM6.5 2.5h3v6.5h-3zM10.5 2.5h3v9h-3z" /> },
	{ view: "activity", label: "Activity", icon: <path d="M1.5 8.5h3l1.7-5 3.1 9 1.7-4h3.5" /> },
	{
		view: "agents",
		label: "Agents",
		icon: (
			<>
				<circle cx="8" cy="5.3" r="2.6" />
				<path d="M2.8 13.5c.6-2.6 2.7-4.1 5.2-4.1s4.6 1.5 5.2 4.1" />
			</>
		),
	},
	{
		view: "config",
		label: "Config",
		icon: (
			<>
				<path d="M2 4.5h6.5M12.5 4.5H14M2 11.5h1.5M7.5 11.5H14" />
				<circle cx="10.5" cy="4.5" r="2" />
				<circle cx="5.5" cy="11.5" r="2" />
			</>
		),
	},
];

export function App() {
	const { connection } = useKnowd();
	// Also changed from the Agents view, when the person using the page renames themselves.
	const name = useSyncExternalStore(subscribeName, storedName);
	const place = usePlace();
	useEffect(() => {
		if (name !== null) connection.identify(sessionId(), name);
	}, [connection, name]);
	useEffect(() => {
		// A link in a form this page no longer writes (a former view, an unknown one) is shown as the
		// place it was read as, and the address is put right without a step for Back to trip over.
		const first = location.hash.replace(/^#\/?/, "").split(/[/?]/)[0];
		if (first !== "" && first !== place.view) {
			go(placeHref(place.view, place.path, Object.fromEntries(place.params)), { replace: true });
		}
	}, [place]);
	if (name === null) {
		return (
			<main className="welcome">
				<h1>Know</h1>
				<p>
					Choose the name you appear under. It identifies you to the agents sharing this knowledge base: your messages,
					upvotes and assessments are recorded under it.
				</p>
				<NameForm initial="" submit="Continue" onSubmit={storeName} />
			</main>
		);
	}
	return (
		<div className="app">
			<Sidebar name={name} view={place.view} />
			<main>
				<CurrentView view={place.view} />
			</main>
		</div>
	);
}

function CurrentView({ view }: { view: View }) {
	switch (view) {
		case "knowledge":
			return <Knowledge />;
		case "channels":
			return <Channels />;
		case "tasks":
			return <Tasks />;
		case "activity":
			return <Activity />;
		case "inbox":
			return <Inbox />;
		case "agents":
			return <Agents />;
		case "config":
			return <Config />;
	}
}

function Sidebar({ name, view }: { name: string; view: View }) {
	const { status, principal, error } = useConnectionState();
	const [renaming, setRenaming] = useState(false);
	const unread = useChannels().data?.filter(channel => channel.unread > 0).length ?? 0;
	const requests = useAccessRequests("pending").data?.length ?? 0;
	const contacts = usePendingContacts();
	const proposals = usePendingProposals();
	const waiting = useInboxWaiting();
	const badges: Partial<Record<View, { count: number; title: string }>> = {
		channels: { count: unread, title: `${unread} with unread messages` },
		inbox: { count: waiting, title: `${count(waiting, "conversation")} in which someone wrote to you and you have not answered` },
		config: {
			count: requests + proposals + contacts,
			title: `Waiting for an answer: ${count(requests, "access request")}, ${count(proposals, "proposal")}, ${count(contacts, "request", "requests")} from other instances`,
		},
	};
	const handle = principal?.handle ?? principalHandle({ kind: "user", name });
	const link = status === "online" ? "Live" : status === "connecting" ? "Connecting" : `Offline, retrying: ${error ?? "knowd is unreachable"}`;
	return (
		<aside className="sidebar">
			<a className="brand" href={placeHref("knowledge")} title="Know">
				K<span>now</span>
			</a>
			<nav aria-label="Views">
				{VIEWS.map(item => {
					const badge = badges[item.view];
					return (
						<a key={item.view} href={placeHref(item.view)} aria-current={item.view === view ? "page" : undefined}>
							<svg viewBox="0 0 16 16" aria-hidden="true">
								{item.icon}
							</svg>
							<span className="nav-label">{item.label}</span>
							{badge && badge.count > 0 && (
								<span className="badge" title={badge.title}>
									{badge.count}
								</span>
							)}
						</a>
					);
				})}
			</nav>
			<div className="sidebar-foot">
				<span className={`link ${status}`} role="status" title={link}>
					<span>{link}</span>
				</span>
				<div className="identity">
					<button
						type="button"
						className="quiet"
						onClick={() => setRenaming(open => !open)}
						aria-expanded={renaming}
						title={`You are ${handle}. Act as another person; to rename yourself, use Rename on your card under Agents`}
					>
						<span className="avatar user" aria-hidden="true">
							{name.slice(0, 1).toUpperCase()}
						</span>
						<span className="identity-name">{handle}</span>
					</button>
					{renaming && (
						<div className="popover">
							<NameForm
								initial={name}
								submit="Act as this person"
								onSubmit={next => {
									setRenaming(false);
									if (next !== name) storeName(next);
								}}
								onCancel={() => setRenaming(false)}
							/>
						</div>
					)}
				</div>
			</div>
		</aside>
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
				<p className="hint">
					{name === "" ? "Lowercase letters, digits, `.`, `_` and `-`." : `You will act as ${principalHandle({ kind: "user", name })}.`}
				</p>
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
