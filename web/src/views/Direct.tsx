import type { DirectMessage, DmThread, Principal } from "@know/protocol";
import { useMemo, useState } from "react";
import { conversation, useDmHistory, useDmSearch, useThreads } from "../data.ts";
import { count } from "../format.ts";
import { useLiveActivity } from "../knowd.tsx";
import { href, navigate, type Route, taskHref } from "../route.ts";
import { MessageLog, QueryNote, Time } from "../ui.tsx";

type DmsRoute = Extract<Route, { view: "dms" }>;

/** What a message sent by knowd is about: the access request or the task. */
function SubjectLink({ message }: { message: DirectMessage }) {
	if (message.task !== null) return <a href={taskHref(message.task)}>Task</a>;
	if (message.request === null) return null;
	// Resolved requests are only in the full list, and this one may have been answered since.
	return <a href={href({ view: "access", all: true, request: message.request })}>Access request</a>;
}

export function Direct({ route }: { route: DmsRoute }) {
	const { thread, search, involving } = route;
	const threads = useThreads();
	const all = threads.data ?? [];
	const list = involving === null ? all : all.filter(summary => summary.participants.some(principal => principal.id === involving));
	return (
		<div className={thread === null && search === "" ? "split" : "split selected"}>
			<section className="master">
				{involving !== null && (
					<p className="hint">
						Threads involving <span className="who">{involving}</span>.{" "}
						<a href={href({ ...route, involving: null })}>Show all threads</a>
					</p>
				)}
				<QueryNote
					query={threads}
					empty={
						list.length === 0 &&
						(involving === null ? "No direct messages have been sent yet." : "This principal has no direct-message threads.")
					}
				/>
				<ul className="rows">
					{list.map(summary => (
						<li key={summary.id}>
							<a
								className={summary.id === thread ? "row current" : "row"}
								href={href({ ...route, thread: summary.id, search: "" })}
								aria-current={summary.id === thread || undefined}
							>
								<span className="row-head">
									<span className="row-title">
										{summary.participants[0].id} and {summary.participants[1].id}
									</span>
									{summary.last_message_at === null ? (
										<span className="time">no messages</span>
									) : (
										<Time at={summary.last_message_at} />
									)}
								</span>
								<span className="row-meta">
									<span>{count(summary.messages, "message")}</span>
									{summary.unread > 0 && <span>{summary.unread} unread by you</span>}
								</span>
							</a>
						</li>
					))}
				</ul>
			</section>
			<section className="detail chat">
				<a className="back" href={href({ ...route, thread: null, search: "" })}>
					All threads
				</a>
				{/* Keyed by the applied search, so back/forward resets what is typed to what is shown. */}
				<SearchForm key={href(route)} route={route} />
				{search !== "" ? (
					<SearchResults text={search} route={route} />
				) : thread !== null ? (
					<Thread key={thread} id={thread} summary={all.find(summary => summary.id === thread)} />
				) : (
					<p className="note">Select a thread to follow it, or search all direct messages.</p>
				)}
			</section>
		</div>
	);
}

function SearchForm({ route }: { route: DmsRoute }) {
	const [text, setText] = useState(route.search);
	return (
		<form
			className="search"
			onSubmit={event => {
				event.preventDefault();
				navigate({ ...route, search: text.trim() });
			}}
		>
			<input
				type="search"
				value={text}
				onChange={event => setText(event.target.value)}
				placeholder="Search all direct messages"
				aria-label="Search all direct messages"
				maxLength={500}
			/>
			<button type="submit">Search</button>
			{route.search !== "" && <a href={href({ ...route, search: "" })}>Close search</a>}
		</form>
	);
}

function SearchResults({ text, route }: { text: string; route: DmsRoute }) {
	const results = useDmSearch(text);
	const messages = results.data ?? [];
	return (
		<div className="scroll">
			<p className="hint">Direct messages matching "{text}" in all threads, best match first.</p>
			<QueryNote query={results} empty={messages.length === 0 && "No direct messages match."} />
			<ul className="messages">
				{messages.map(message => (
					<li key={message.id}>
						<div className="byline">
							<span className="who">{message.from.id}</span>
							<span>to</span>
							<span className="who">{message.to.id}</span>
							<Time at={message.created_at} />
							<a href={href({ ...route, thread: message.thread, search: "" })}>Open thread</a>
							<SubjectLink message={message} />
						</div>
						<p className="prose">{message.body}</p>
					</li>
				))}
			</ul>
		</div>
	);
}

/** `summary`: the thread as the list knows it, which a thread opened by link may not be yet. */
function Thread({ id, summary }: { id: string; summary: DmThread | undefined }) {
	const history = useDmHistory(id);
	const live = useLiveActivity();
	const messages = useMemo(
		() =>
			conversation(
				history.data,
				live.flatMap(item => (item.kind === "dm" && item.message.thread === id ? [item.message] : [])),
			),
		[history.data, live, id],
	);
	const first = messages[0];
	const participants: readonly Principal[] = summary ? summary.participants : first ? [first.from, first.to] : [];
	return (
		<>
			<header className="chat-head">
				<h2>{participants.length === 0 ? "Direct messages" : participants.map(principal => principal.id).join(" and ")}</h2>
				<p className="hint">Only these two and people can read this thread.</p>
			</header>
			<MessageLog history={history} messages={messages} empty="No messages in this thread.">
				{message => (
					<>
						<div className="byline">
							<span className="who">{message.from.id}</span>
							<Time at={message.created_at} />
							<SubjectLink message={message} />
						</div>
						<p className="prose">{message.body}</p>
					</>
				)}
			</MessageLog>
		</>
	);
}
