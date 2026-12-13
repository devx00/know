/** Knowledge entries in conversations: sending one, attaching one to a message, the card a message shows, and where an entry was shared. */
import type { EntryDetail, EntryResult, Message, RequestInput } from "@know/protocol";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { preview } from "../../boundary.tsx";
import { SHARED_LIMIT, useChannelChanged, useChannels, useEntry, useEntryShared, useHandles, usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { useConnectionState, useKnowd } from "../../knowd.tsx";
import { channelHref, entryHref } from "../../route.ts";
import { isNote, NoteMark, Problem, QueryNote, Score, Time } from "../../ui.tsx";
import { CLOSENESS } from "../knowledge/place.ts";
import { entryLabel } from "../knowledge/queries.ts";
import { Avatar, ConversationAvatar, conversationMatches, conversationTitle, principalLabel, Role, unknownTitle } from "./people.tsx";
import "./share.css";

type QueryRequest = Extract<RequestInput, { op: "entry.query" }>;

/** The most `channel.post` takes. */
const BODY_MAX = 8000;
/** The most `entry.query` takes as `text` and as `semantic`. */
const TEXT_MAX = 500;
const SEMANTIC_MAX = 1000;
/** How many entries the attach search lists. */
const PICK_LIMIT = 8;
/** How much of an entry's content a card shows when it has no summary. */
const EXCERPT_MAX = 280;

function useMe(): string | null {
	return useConnectionState().principal?.id ?? null;
}

/** The start of what an entry says: its summary, or else the text among its data. */
function excerpt(entry: EntryDetail): string | null {
	if (entry.summary !== null) return entry.summary;
	const text = Object.values(entry.data)
		.filter((value): value is string => typeof value === "string" && value.trim() !== "")
		.join(" · ");
	if (text === "") return null;
	return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX).trimEnd()}…` : text;
}

/** The entry a message shares, inside its bubble. A reader outside the entry's scope sees what its stub allows. */
export function EntryCard({ id }: { id: string }) {
	const detail = useEntry(id, null);
	const entry = detail.data;
	const text = entry === undefined ? null : entry.restricted ? entry.summary : excerpt(entry);
	return (
		<div className="channels-entry">
			<QueryNote query={detail} />
			{entry && (
				<>
					<span className="channels-entry-title">{entry.restricted ? "Restricted entry" : entry.title}</span>
					<span className="channels-entry-meta">
						{isNote(entry) ? <NoteMark resolved={entry.retired} /> : <span>{entry.type}</span>}
						<span className="topic">{entry.topic}</span>
						{entry.retired && !isNote(entry) && <span className="retired">retired</span>}
						{entry.restricted && (
							<span className="pill" title="Outside your scope: its title and data cannot be read. Access can be requested from the entry.">
								restricted
							</span>
						)}
					</span>
					{text !== null && <span className="channels-entry-text">{text}</span>}
					<Score score={entry} terse />
				</>
			)}
			<a className="channels-subject" href={entryHref(id)}>
				Open the entry
			</a>
		</div>
	);
}

/** What stands for a message that shares an entry and says nothing itself. */
export function SharedTitle({ id }: { id: string }) {
	const entry = useEntry(id, null).data;
	return <>{entry ? `Shared: ${entryLabel(entry)}` : "Shared an entry"}</>;
}

/** Where a sent entry went. */
interface Sent {
	name: string;
	title: string;
}

type Destination = { kind: "channel"; name: string; title: string } | { kind: "principal"; id: string; title: string };

/** The control on an entry that posts it to a conversation, and says where it went. */
export function SendToChannel({ entry }: { entry: string }) {
	const [open, setOpen] = useState(false);
	const [sent, setSent] = useState<Sent | null>(null);
	return (
		<div className="share">
			<div className="actions">
				<button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
					{open ? "Cancel sending" : "Send to channel"}
				</button>
				{sent !== null && !open && (
					<span role="status">
						Sent to <a href={channelHref(sent.name)}>{sent.title}</a>.
					</span>
				)}
			</div>
			{open && (
				<SendForm
					entry={entry}
					onSent={where => {
						setSent(where);
						setOpen(false);
					}}
				/>
			)}
		</div>
	);
}

function SendForm({ entry, onSent }: { entry: string; onSent(where: Sent): void }) {
	const { connection } = useKnowd();
	const me = useMe();
	const changed = useChannelChanged();
	const channels = useChannels();
	const [text, setText] = useState("");
	const [to, setTo] = useState<Destination | null>(null);
	const [comment, setComment] = useState("");
	const directory = usePrincipals(text);
	const handles = useHandles();
	const words = text.toLowerCase().split(/\s+/).filter(word => word !== "");
	const conversations = (channels.data ?? []).filter(summary => !summary.restricted && conversationMatches(summary, words, handles));
	const principals = (directory.data ?? []).filter(principal => principal.id !== me);
	const send = useMutation({
		mutationFn: async (destination: Destination): Promise<Sent> => {
			let where: Sent;
			if (destination.kind === "channel") where = { name: destination.name, title: destination.title };
			else {
				const summary = await connection.request({ op: "channel.direct", with: [destination.id] });
				changed(summary);
				where = { name: summary.name, title: conversationTitle(summary, me) };
			}
			// The message itself comes back as activity, which alone adds it to the conversation.
			await connection.request({ op: "channel.post", channel: where.name, body: comment.trim(), entry });
			return where;
		},
		onSuccess: onSent,
	});
	return (
		<form
			className="share-form"
			onSubmit={event => {
				event.preventDefault();
				if (to !== null && !send.isPending) send.mutate(to);
			}}
		>
			{to !== null ? (
				<div className="share-chosen">
					<span className="hint">To</span>
					<button type="button" className="share-chip" title="Choose another" onClick={() => setTo(null)}>
						{to.title} <span aria-hidden="true">×</span>
					</button>
					{to.kind === "principal" && <span className="hint">in your direct conversation, opened if there is none yet</span>}
				</div>
			) : (
				<>
					<input
						type="search"
						value={text}
						onChange={event => setText(event.target.value)}
						placeholder="Find a conversation, a person or an agent"
						aria-label="Where to send it"
						maxLength={200}
						autoFocus
					/>
					<div className="share-options">
						<QueryNote query={channels} />
						{conversations.length > 0 && <p className="share-group">Conversations</p>}
						<ul>
							{conversations.map(summary => {
								const title = conversationTitle(summary, me);
								return (
									<li key={summary.name}>
										<button type="button" className="share-pick" onClick={() => setTo({ kind: "channel", name: summary.name, title })}>
											<ConversationAvatar summary={summary} me={me} />
											<span className="share-pick-name">{title}</span>
											<span className="hint">{summary.kind === "topic" ? count(summary.members, "member") : "direct"}</span>
										</button>
									</li>
								);
							})}
						</ul>
						{principals.length > 0 && <p className="share-group">New direct conversation with</p>}
						<ul>
							{principals.map(principal => (
								<li key={principal.id}>
									<button
										type="button"
										className="share-pick"
										onClick={() => setTo({ kind: "principal", id: principal.id, title: principalLabel(principal) })}
									>
										<Avatar principal={principal} small />
										<span className="share-pick-name">{principalLabel(principal)}</span>
										<span className="hint">
											<Role principal={principal} me={me} />
										</span>
									</button>
								</li>
							))}
						</ul>
						{channels.data && directory.data && conversations.length === 0 && principals.length === 0 && (
							<p className="note">No conversation or principal matches.</p>
						)}
						<Problem error={directory.error} />
					</div>
				</>
			)}
			<label>
				Comment, optional
				<textarea rows={2} value={comment} onChange={event => setComment(event.target.value)} maxLength={BODY_MAX} />
			</label>
			<div className="actions">
				<button type="submit" className="primary" disabled={to === null || send.isPending}>
					{send.isPending ? "Sending" : "Send"}
				</button>
				{to === null && <span className="hint">Pick where to send it.</span>}
			</div>
			<Problem error={send.error} />
		</form>
	);
}

/** An entry chosen to go with a message. */
export interface Attached {
	id: string;
	label: string;
}

/** The newest entries, or those matching `text` by its words or by its meaning. */
function useEntrySearch(text: string, meaning: boolean) {
	const { connection } = useKnowd();
	const online = useConnectionState().status === "online";
	const req: QueryRequest = { op: "entry.query", limit: PICK_LIMIT };
	const wanted = text.trim();
	if (wanted !== "") {
		if (meaning) {
			req.semantic = wanted.slice(0, SEMANTIC_MAX);
			// Without a floor every entry comes back, merely reordered.
			req.min_similarity = CLOSENESS.normal;
		} else req.text = wanted.slice(0, TEXT_MAX);
	}
	return useQuery({
		// Under the prefix the cache refetches whenever an entry changes.
		queryKey: ["entries", "query", req],
		queryFn: () => connection.request(req),
		enabled: online,
		placeholderData: keepPreviousData,
	});
}

/** Finds the entry to attach to a message being written. Lives inside the compose form, so it never submits. */
export function EntryPicker({ onPick, onCancel }: { onPick(entry: Attached): void; onCancel(): void }) {
	const [text, setText] = useState("");
	const [meaning, setMeaning] = useState(false);
	const found = useEntrySearch(text, meaning);
	const entries: EntryResult[] = found.data ?? [];
	return (
		<div className="share-picker">
			<div className="share-picker-top">
				<input
					type="search"
					value={text}
					onChange={event => setText(event.target.value)}
					onKeyDown={event => {
						if (event.key === "Enter") event.preventDefault();
						if (event.key === "Escape") onCancel();
					}}
					placeholder={meaning ? "Describe the entry you are looking for" : "Words in the entry's title or content"}
					aria-label="Find an entry to attach"
					maxLength={TEXT_MAX}
					autoFocus
				/>
				<label className="share-meaning" title="Rank entries by how close their content is to the text, whatever words they use">
					<input type="checkbox" checked={meaning} onChange={event => setMeaning(event.target.checked)} /> By meaning
				</label>
				<button type="button" className="quiet" onClick={onCancel}>
					Cancel
				</button>
			</div>
			<div className="share-options">
				<QueryNote
					query={found}
					empty={
						entries.length === 0 &&
						(text.trim() === "" ? "No entries yet." : meaning ? "Nothing is close enough in meaning." : "No entry matches these words.")
					}
				/>
				<ul className={found.isPlaceholderData ? "share-stale" : undefined}>
					{entries.map(entry => (
						<li key={entry.id}>
							<button
								type="button"
								className="share-pick"
								disabled={entry.restricted}
								title={entry.restricted ? "Outside your scope: an entry you cannot read cannot be shared" : undefined}
								onClick={() => onPick({ id: entry.id, label: entryLabel(entry) })}
							>
								<span className="share-pick-name">{entryLabel(entry)}</span>
								<span className="hint">{entry.type}</span>
								<span className="hint topic">{entry.topic}</span>
								{entry.retired && <span className="retired">retired</span>}
							</button>
						</li>
					))}
				</ul>
			</div>
		</div>
	);
}

/** The messages that shared an entry: who, where, when and what they said about it. */
export function SharedIn({ id }: { id: string }) {
	const me = useMe();
	const shared = useEntryShared(id);
	const channels = useChannels();
	const byName = useMemo(() => new Map(channels.data?.map(summary => [summary.name, summary])), [channels.data]);
	const messages: Message[] = shared.data?.messages ?? [];
	const total = shared.data?.total ?? 0;
	const hidden = total - messages.length;
	return (
		<>
			<QueryNote query={shared} empty={total === 0 && "No message has shared this entry."} />
			{shared.data && total > 0 && (
				<p className="hint share-count">
					Shared in {count(total, "message")}
					{hidden > 0 && messages.length < SHARED_LIMIT && `, ${hidden} of them in channels you cannot read`}
					{hidden > 0 && messages.length >= SHARED_LIMIT && `; the latest ${messages.length} you can read are shown`}.
				</p>
			)}
			<ul className="share-messages">
				{messages.map(message => {
					const summary = byName.get(message.channel);
					return (
						<li key={message.id}>
							<span className="share-message-head">
								<span className="who">{message.created_by.id === me ? "You" : principalLabel(message.created_by)}</span>
								<span className="hint">in</span>
								<a href={channelHref(message.channel)}>{summary ? conversationTitle(summary, me) : unknownTitle(message.channel)}</a>
								<Time at={message.created_at} />
							</span>
							{message.body !== "" && <span className="share-message-text">{preview(message.body)}</span>}
						</li>
					);
				})}
			</ul>
		</>
	);
}

/** How many messages shared an entry, for a heading; nothing until it is known. */
export function SharedCount({ id }: { id: string }) {
	const total = useEntryShared(id).data?.total;
	return total === undefined ? null : <span className="share-total">{total}</span>;
}
