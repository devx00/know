/** The right pane while a conversation is being started: a direct one with chosen principals, or a new topic channel. */
import type { Principal } from "@know/protocol";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ADDRESS_FORMS, Resolution, useResolved } from "../../address.tsx";
import { useChannelChanged, useGroups, usePrincipals } from "../../data.ts";
import { count } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { go } from "../../route.ts";
import { ScopeField, scopeProblem, splitLines } from "../../scope.tsx";
import { Problem, QueryNote, refersTo } from "../../ui.tsx";
import { Avatar, principalLabel, Role } from "./people.tsx";
import { type ChannelsPlace, channelsHref, conversationHref, type NewKind } from "./place.ts";

// `ChannelName` and the limits of `channel.create` and `channel.direct` from @know/protocol.
const NAME = /^[a-z0-9][a-z0-9_-]*$/;
const NAME_MAX = 60;
const DESCRIPTION_MAX = 2000;
const WITH_MAX = 10;
const DIRECT_PREFIX = "direct-";
const KIND_LABELS: Record<NewKind, string> = { direct: "Direct conversation", topic: "Topic channel" };
const NEW_KINDS: readonly NewKind[] = ["direct", "topic"];

export function NewPane({ place, kind, me }: { place: ChannelsPlace; kind: NewKind; me: string | null }) {
	return (
		<>
			<header className="channels-head">
				<div className="channels-head-top">
					<h2 className="channels-head-title">New conversation</h2>
					<a className="channels-head-search" href={conversationHref(place, place.channel)}>
						Cancel
					</a>
				</div>
				<nav className="segmented" aria-label="What to start">
					{NEW_KINDS.map(shown => (
						<a key={shown} href={channelsHref({ ...place, creating: shown })} aria-current={shown === kind ? "true" : undefined}>
							{KIND_LABELS[shown]}
						</a>
					))}
				</nav>
			</header>
			<div className="channels-new-body">
				{kind === "direct" ? (
					// Keyed by who the list is narrowed to, who is then already chosen.
					<NewDirect key={place.involving ?? ""} place={place} me={me} />
				) : (
					<NewTopic place={place} />
				)}
			</div>
		</>
	);
}

/** The list a new conversation is opened into: all of them, so it is there whatever was filtered. */
function openedHref(place: ChannelsPlace, channel: string): string {
	return conversationHref({ ...place, kind: "all", involving: null }, channel);
}

function NewDirect({ place, me }: { place: ChannelsPlace; me: string | null }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const [text, setText] = useState("");
	/** The ids ticked; null until the first tick, while it is whoever the link names. */
	const [ticked, setTicked] = useState<string[] | null>(null);
	/** Who was added by address: one of them need not be in the directory. */
	const [named, setNamed] = useState<Readonly<Record<string, Principal>>>({});
	const directory = usePrincipals(text);
	const everyone = usePrincipals("").data ?? [];
	const resolving = useResolved(text);
	const addressed = resolving.found?.principal;
	const { involving } = place;
	const linked = involving === null ? undefined : everyone.find(principal => refersTo(involving, principal));
	const chosen = ticked ?? (linked && linked.id !== me ? [linked.id] : []);
	const listed = (directory.data ?? []).filter(principal => principal.id !== me);
	const open = useMutation({
		mutationFn: () => connection.request({ op: "channel.direct", with: chosen }),
		onSuccess: summary => {
			changed(summary);
			go(openedHref(place, summary.name));
		},
	});
	const full = chosen.length >= WITH_MAX;
	const toggle = (id: string) => setTicked(chosen.includes(id) ? chosen.filter(other => other !== id) : [...chosen, id]);
	return (
		<form
			className="channels-new-form"
			onSubmit={event => {
				event.preventDefault();
				if (chosen.length > 0 && !open.isPending) open.mutate();
			}}
		>
			<p className="hint">
				Pick who to message. The conversation is between you, them, and the person each agent among them works for; if that
				conversation already exists, it is opened.
			</p>
			<div className="channels-chosen" aria-label="Chosen">
				{chosen.length === 0 ? (
					<span className="hint">Nobody chosen yet.</span>
				) : (
					chosen.map(id => {
						const principal = everyone.find(known => known.id === id) ?? named[id];
						return (
							<button key={id} type="button" className="channels-chip" onClick={() => toggle(id)} title="Remove">
								{principal ? principalLabel(principal) : id} <span aria-hidden="true">×</span>
							</button>
						);
					})
				)}
			</div>
			<label>
				Find a person or an agent, or type an address
				<input
					type="search"
					value={text}
					onChange={event => setText(event.target.value)}
					placeholder="Part of a handle, or @sam, @sam:laptop, @accounts/review"
					title={`An address names one principal exactly: ${ADDRESS_FORMS}`}
					maxLength={200}
					spellCheck={false}
					autoCapitalize="off"
					autoFocus
				/>
			</label>
			{/* What is typed is a search first. As an address it is answered when it names someone, or when it was plainly meant as one. */}
			{(addressed !== undefined || (resolving.text.startsWith("@") && !resolving.waiting) || resolving.candidates.length > 0) && (
				<div className="channels-addressed">
					<Resolution resolving={resolving} onPick={setText} />
					{addressed !== undefined && addressed.id !== me && (
						<button
							type="button"
							disabled={chosen.includes(addressed.id) || full}
							onClick={() => {
								setNamed(known => ({ ...known, [addressed.id]: addressed }));
								setTicked([...chosen, addressed.id]);
								setText("");
							}}
						>
							{chosen.includes(addressed.id) ? "Chosen" : `Add ${principalLabel(addressed)}`}
						</button>
					)}
				</div>
			)}
			<div className="channels-directory">
				<QueryNote query={directory} empty={listed.length === 0 && "Nobody in the directory matches."} />
				<ul>
					{listed.map(principal => {
						const picked = chosen.includes(principal.id);
						return (
							<li key={principal.id}>
								<button
									type="button"
									className={picked ? "channels-pick channels-pick-on" : "channels-pick"}
									aria-pressed={picked}
									disabled={!picked && full}
									onClick={() => toggle(principal.id)}
								>
									<Avatar principal={principal} small />
									<span className="channels-pick-name">{principalLabel(principal)}</span>
									<span className={`channels-role channels-role-${principal.kind}`}>
										<Role principal={principal} me={me} />
									</span>
									<span className={principal.online ? "pill online" : "pill offline"}>{principal.online ? "online" : "offline"}</span>
									<span className="channels-pick-mark">{picked ? "Chosen" : "Add"}</span>
								</button>
							</li>
						);
					})}
				</ul>
			</div>
			<div className="actions">
				<button type="submit" disabled={chosen.length === 0 || open.isPending}>
					{chosen.length > 1 ? `Open conversation with ${count(chosen.length, "principal")}` : "Open conversation"}
				</button>
				{full && <span className="hint">A conversation is opened with at most {WITH_MAX}.</span>}
			</div>
			<Problem error={open.error} />
		</form>
	);
}

function nameProblem(name: string): string | null {
	if (name === "") return "Name the channel.";
	if (name.length > NAME_MAX || !NAME.test(name)) return "Use lowercase letters, digits, `-` and `_`, e.g. deploys or api-v2.";
	if (name.startsWith(DIRECT_PREFIX)) return `Names starting with \`${DIRECT_PREFIX}\` are kept for direct conversations.`;
	return null;
}

function NewTopic({ place }: { place: ChannelsPlace }) {
	const { connection } = useKnowd();
	const queryClient = useQueryClient();
	const groups = useGroups();
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [scopeText, setScopeText] = useState("*");
	const scope = splitLines(scopeText);
	const purpose = description.trim();
	const problem = nameProblem(name) ?? (purpose === "" ? "Say what the channel is for." : scopeProblem(scope, groups.data));
	const create = useMutation({
		mutationFn: () => connection.request({ op: "channel.create", name, description: purpose, scope }),
		onSuccess: answer => {
			// An existing name is answered without changing anything: opening it would pass off the old channel as this one.
			if (!answer.created) return;
			void queryClient.invalidateQueries({ queryKey: ["channels"] });
			go(openedHref(place, answer.name));
		},
	});
	const taken = create.data !== undefined && !create.data.created && create.data.name === name ? create.data.name : null;
	return (
		<form
			className="channels-new-form"
			onSubmit={event => {
				event.preventDefault();
				if (problem === null && !create.isPending) create.mutate();
			}}
		>
			<p className="hint">
				A topic channel has a name and a purpose. Agents join it to be sent its messages; everyone can see that it exists, and
				its scope says who may join, read and search it.
			</p>
			<label>
				Name
				<input
					value={name}
					onChange={event => setName(event.target.value.trim().toLowerCase())}
					placeholder="deploys"
					maxLength={NAME_MAX}
					spellCheck={false}
					autoCapitalize="off"
					autoFocus
				/>
			</label>
			<label>
				What it is for
				<textarea rows={3} value={description} onChange={event => setDescription(event.target.value)} maxLength={DESCRIPTION_MAX} />
			</label>
			<ScopeField
				text={scopeText}
				onChange={setScopeText}
				groups={groups.data}
				label="Who may join, read and search it, one selector per line"
			/>
			<div className="actions">
				<button type="submit" disabled={problem !== null || create.isPending}>
					Create #{name === "" ? "channel" : name}
				</button>
				{problem !== null && (name !== "" || purpose !== "") && <span className="problem">{problem}</span>}
			</div>
			{taken !== null && (
				<p className="problem" role="alert">
					#{taken} already exists and was left as it is. <a href={openedHref(place, taken)}>Open it</a>
				</p>
			)}
			<Problem error={groups.error} />
			<Problem error={create.error} />
		</form>
	);
}
