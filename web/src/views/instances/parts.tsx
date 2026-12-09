/** Small pieces the parts of the Instances section share. */
import type { Principal } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { useChannelChanged } from "../../data.ts";
import { count } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { channelHref, go } from "../../route.ts";
import { Problem } from "../../ui.tsx";

/** How long "Copied" stays on a button. */
const COPIED_MS = 2000;
const ID_SHOWN = 10;

/** An instance id cut to its start, which `PeerRef` also accepts; show the whole id in a `title`. */
export function shortId(id: string): string {
	return id.length > ID_SHOWN ? `${id.slice(0, ID_SHOWN)}…` : id;
}

/** A duration in its two largest units: "1 hour", "2 days 4 hours". */
export function durationWords(seconds: number): string {
	const minutes = Math.max(1, Math.round(seconds / 60));
	if (minutes < 60) return count(minutes, "minute");
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 === 0 ? count(hours, "hour") : `${count(hours, "hour")} ${count(minutes % 60, "minute")}`;
	const days = Math.floor(hours / 24);
	return hours % 24 === 0 ? count(days, "day") : `${count(days, "day")} ${count(hours % 24, "hour")}`;
}

/** Copies `text`. Renders nothing where the page has no clipboard: a daemon reached by plain http on a LAN address. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
	const [copied, setCopied] = useState(false);
	const copy = useMutation({ mutationFn: () => navigator.clipboard.writeText(text), onSuccess: () => setCopied(true) });
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
		return () => window.clearTimeout(timer);
	}, [copied]);
	if (navigator.clipboard === undefined) return null;
	return (
		<>
			<button type="button" disabled={copy.isPending} onClick={() => copy.mutate()}>
				{copied ? "Copied" : label}
			</button>
			<Problem error={copy.error} />
		</>
	);
}

/**
 * Asks for the `know://` address of this instance, or of one of its principals (`principal`: its
 * id), and copies it. Where it cannot be copied the address is shown to be copied by hand.
 */
export function AddressButton({ principal, label }: { principal?: string; label: string }) {
	const { connection } = useKnowd();
	const address = useMutation({
		mutationFn: async () => {
			const { url } = await connection.request(principal === undefined ? { op: "peer.url" } : { op: "peer.url", principal });
			if (navigator.clipboard === undefined) return { url, copied: false };
			try {
				await navigator.clipboard.writeText(url);
				return { url, copied: true };
			} catch {
				// The browser refused (no permission, page not focused): the address is still worth showing.
				return { url, copied: false };
			}
		},
	});
	return (
		<>
			<button type="button" disabled={address.isPending} onClick={() => address.mutate()}>
				{label}
			</button>
			{address.data?.copied && <span className="hint">Copied.</span>}
			{address.data && !address.data.copied && (
				<input
					className="instances-url"
					readOnly
					value={address.data.url}
					aria-label="Address, to copy by hand"
					onFocus={event => event.target.select()}
				/>
			)}
			<Problem error={address.error} />
		</>
	);
}

/**
 * Opens the direct channel with a principal and goes there. For a principal of another instance
 * that instance is asked first, and its refusal says what is missing.
 */
export function MessageButton({ principal }: { principal: Principal }) {
	const { connection } = useKnowd();
	const changed = useChannelChanged();
	const open = useMutation({
		mutationFn: () => connection.request({ op: "channel.direct", with: [principal.id] }),
		onSuccess: channel => {
			changed(channel);
			go(channelHref(channel.name));
		},
	});
	return (
		<>
			<button type="button" disabled={open.isPending} onClick={() => open.mutate()}>
				Message
			</button>
			<Problem error={open.error} />
		</>
	);
}

/**
 * A button for something far-reaching or not undoable: the first click states the `consequence`
 * and offers `confirm`, the second click acts.
 */
export function Confirmed({
	label,
	consequence,
	confirm,
	destructive = false,
	quiet = false,
	pending,
	onConfirm,
}: {
	label: string;
	consequence: ReactNode;
	confirm: string;
	destructive?: boolean;
	/** The first button is a quiet one, for a row that has many. */
	quiet?: boolean;
	pending: boolean;
	onConfirm(): void;
}) {
	const [asking, setAsking] = useState(false);
	if (!asking) {
		return (
			<button type="button" className={quiet ? "quiet" : undefined} disabled={pending} onClick={() => setAsking(true)}>
				{label}
			</button>
		);
	}
	return (
		<span className="instances-confirm" role="group" aria-label={label}>
			<span>{consequence}</span>
			<button
				type="button"
				className={destructive ? "destructive" : "primary"}
				disabled={pending}
				onClick={() => {
					onConfirm();
					setAsking(false);
				}}
			>
				{confirm}
			</button>
			<button type="button" className="quiet" onClick={() => setAsking(false)}>
				Cancel
			</button>
		</span>
	);
}

/**
 * Stands where settings would be that knowd refused to give. Discovery methods and pairing
 * settings are answered only by a knowd that has them.
 */
export function Unanswered({ what, error }: { what: string; error: Error }) {
	return (
		<p className="instances-warning" role="status">
			knowd did not answer for {what}, so they cannot be shown or changed here. {error.message}
		</p>
	);
}
