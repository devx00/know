/**
 * Naming whom something is for: a field that takes an address, a handle or an id, asks knowd what
 * it names while it is typed (`address.resolve`), and says so before anything is sent.
 */
import { addressOf, parseAddress, type Principal, type ResolvedAddress } from "@know/protocol";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { useHandles } from "./data.ts";
import { count } from "./format.ts";
import { useConnectionState, useKnowd } from "./knowd.tsx";
import { Avatar, principalRole } from "./ui.tsx";

/** How long after the last keystroke knowd is asked. */
const RESOLVE_AFTER_MS = 300;
const ADDRESS_MAX = 400;
/** How many of the offered principals are listed under the field at once. */
const OFFERED = 8;
/** What can be a handle, a handle of a linked instance, an address or an id; knowd says the rest. */
const NAMEABLE = /^@?[a-z0-9][a-z0-9._:@/-]*$/;
/** The candidates a refusal for an ambiguous name ends with, each `@<name>:<instance>`. */
const CANDIDATE = /@[a-z0-9][a-z0-9._-]*:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){0,2}/g;

export const ADDRESS_FORMS = "@name, @project/name, @user:instance, @user:instance/project, a handle or an id";

/** Why `text` cannot name anyone, before knowd is asked; null when it may. */
function addressProblem(text: string): string | null {
	if (text.length > ADDRESS_MAX || !NAMEABLE.test(text)) return `Not a name knowd can look up. Use ${ADDRESS_FORMS}, in lowercase.`;
	if (text.startsWith("@") && parseAddress(text) === null) return `Not an address. Use ${ADDRESS_FORMS}.`;
	return null;
}

/** What a typed name resolves to, as far as it is known. */
export interface Resolving {
	/** What was typed, trimmed. */
	text: string;
	/** The answer for exactly `text`; null while there is none. */
	found: ResolvedAddress | null;
	/** Why `text` names nobody: the field's own check, or knowd's refusal. */
	problem: string | null;
	/** Other addresses the refusal offers, when the name fits several people. */
	candidates: string[];
	/** knowd has not answered for `text` yet. */
	waiting: boolean;
}

/** Asks knowd what `typed` names, a moment after it stops changing. Nothing is asked for an empty field. */
export function useResolved(typed: string): Resolving {
	const { connection } = useKnowd();
	const online = useConnectionState().status === "online";
	const text = typed.trim().toLowerCase();
	const [settled, setSettled] = useState(text);
	useEffect(() => {
		const timer = window.setTimeout(() => setSettled(text), RESOLVE_AFTER_MS);
		return () => window.clearTimeout(timer);
	}, [text]);
	const local = text === "" ? null : addressProblem(text);
	const asked = settled === text && text !== "" && local === null;
	const query = useQuery({
		queryKey: ["address", settled],
		queryFn: () => connection.request({ op: "address.resolve", address: settled }),
		enabled: online && asked,
	});
	if (text === "") return { text, found: null, problem: null, candidates: [], waiting: false };
	if (local !== null) return { text, found: null, problem: local, candidates: [], waiting: false };
	if (!asked || query.isPending) return { text, found: null, problem: null, candidates: [], waiting: true };
	if (query.error) {
		const { message } = query.error;
		return { text, found: null, problem: message, candidates: [...new Set(message.match(CANDIDATE) ?? [])].filter(other => other !== text), waiting: false };
	}
	return { text, found: query.data ?? null, problem: null, candidates: [], waiting: false };
}

/** What a resolved name reaches, in words: for a person with a person key, every instance known for them. */
function Reach({ found }: { found: ResolvedAddress }) {
	const { principal, person } = found;
	if (person === null) {
		if (principal.kind !== "user" || principal.home === null) return null;
		return <span className="hint">They have shown no person key, so this reaches them on that instance only.</span>;
	}
	const live = person.instances.filter(instance => instance.revoked === null);
	const reached = live.filter(instance => instance.here || instance.linked);
	const names = reached.map(instance => (instance.here ? "this instance" : (instance.name ?? instance.instance.slice(0, 10))));
	return (
		<span className="hint">
			One person on {count(live.length, "instance")}: what you send is delivered to {names.length === 0 ? "none of them yet" : names.join(", ")}
			{reached.length < live.length && ` (${live.length - reached.length} not linked with this instance)`}.
		</span>
	);
}

/** What knowd made of a typed name: who it is, why it is nobody, or which of several it could be. */
export function Resolution({ resolving, onPick }: { resolving: Resolving; onPick(address: string): void }) {
	const handles = useHandles();
	const { found, problem, candidates, waiting } = resolving;
	if (waiting) return <p className="hint address-resolution">Looking it up.</p>;
	if (found !== null) {
		return (
			<p className="address-resolution address-found" role="status">
				<Avatar principal={found.principal} />
				<span className="who mono">{found.principal.handle}</span>
				<span>{principalRole(found.principal, handles)}</span>
				<span className="mono" title="Its address: paste it anywhere someone is named">
					{found.address}
				</span>
				<Reach found={found} />
			</p>
		);
	}
	if (problem === null) return null;
	return (
		<div className="address-resolution" role="alert">
			<p className="problem">{problem}</p>
			{candidates.length > 0 && (
				<div className="actions">
					<span className="hint">Say which one:</span>
					{candidates.map(candidate => (
						<button key={candidate} type="button" className="mono" onClick={() => onPick(candidate)}>
							{candidate}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

/**
 * A field for one recipient. Whatever names a principal can be typed or pasted; `offered` are
 * listed under it to pick from, narrowed by what is typed. `resolving` is `useResolved(value)`,
 * held by the form so that it can send the principal's id.
 */
export function AddressField({
	label,
	value,
	onChange,
	resolving,
	offered = [],
	placeholder = "@name, @user:instance, a handle or an id",
	autoFocus = false,
}: {
	label: string;
	value: string;
	onChange(text: string): void;
	resolving: Resolving;
	offered?: readonly Principal[];
	placeholder?: string;
	autoFocus?: boolean;
}) {
	const id = useId();
	const needle = resolving.text;
	const matching = offered.filter(
		principal => principal.id !== resolving.found?.principal.id && (principal.handle.includes(needle) || addressOf(principal).includes(needle)),
	);
	// Part of a handle is a way of narrowing the list below, not a wrong address: knowd's "nobody
	// by that name" is kept back while the list still offers someone.
	const narrowing = matching.length > 0 && !needle.startsWith("@") && resolving.candidates.length === 0;
	const shown: Resolving = narrowing ? { ...resolving, problem: null, waiting: false } : resolving;
	return (
		<div className="address-field">
			<label htmlFor={id}>{label}</label>
			<input
				id={id}
				className="mono"
				value={value}
				onChange={event => onChange(event.target.value)}
				placeholder={placeholder}
				maxLength={ADDRESS_MAX}
				spellCheck={false}
				autoCapitalize="off"
				autoComplete="off"
				autoFocus={autoFocus}
				aria-invalid={shown.problem !== null || undefined}
			/>
			<Resolution resolving={shown} onPick={onChange} />
			{matching.length > 0 && (
				<ul className="address-offered" aria-label={`${label}: known principals`}>
					{matching.slice(0, OFFERED).map(principal => (
						<li key={principal.id}>
							<button type="button" className="quiet" onClick={() => onChange(principal.handle)}>
								<Avatar principal={principal} />
								<span className="mono">{principal.handle}</span>
							</button>
						</li>
					))}
					{matching.length > OFFERED && <li className="hint">{matching.length - OFFERED} more: type to narrow.</li>}
				</ul>
			)}
		</div>
	);
}
