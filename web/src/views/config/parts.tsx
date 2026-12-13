/**
 * The Mantine pieces the Settings sections share, so that none of them needs a stylesheet of
 * its own. The confirmation button, the error and the empty state are the ones the converted
 * pages already use (`people/parts.tsx`, `tasks/parts.tsx`): Settings wears them, it does not
 * grow a second set.
 */
import { Alert, Anchor, Button, Group, Paper, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { useKnowd } from "../../knowd.tsx";
import { Failure, MONO_INPUT } from "../people/parts.tsx";

/** How long "Copied" stays on a button. */
const COPIED_MS = 2000;

export const MONO = "var(--mantine-font-family-monospace)";

/** One block of a section: a heading, what it is for, and its controls. */
export function Part({ title, intro, children }: { title: string; intro?: ReactNode; children: ReactNode }) {
	return (
		<Stack gap="xs">
			<Title order={3} size="h5">
				{title}
			</Title>
			{intro !== undefined && (
				<Text size="sm" c="dimmed">
					{intro}
				</Text>
			)}
			{children}
		</Stack>
	);
}

/** A heading inside a part, over a list or a group of fields. */
export function Direction({ children }: { children: ReactNode }) {
	return (
		<Text size="sm" fw={600}>
			{children}
		</Text>
	);
}

/** Something the person should not miss, short of an error. */
export function Warning({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
	return (
		<Alert color="yellow" variant="light" icon={<IconAlertTriangle size={16} />} role={alert ? "alert" : undefined} p="xs">
			<Text size="sm" component="div">
				{children}
			</Text>
		</Alert>
	);
}

/** The answer to something just done, kept until dismissed. */
export function Result({ children }: { children: ReactNode }) {
	return (
		<Paper withBorder p="sm" role="status" bg="var(--mantine-color-blue-light)">
			<Stack gap="xs">{children}</Stack>
		</Paper>
	);
}

/** A value to be read and copied by hand: an address, an invite link, a certificate, a key. */
export function Copyable({ value, label }: { value: string; label: string }) {
	return (
		<TextInput readOnly value={value} aria-label={label} size="xs" styles={MONO_INPUT} onFocus={event => event.target.select()} />
	);
}

/** Monospace in a line of text, where `Text` itself would start a paragraph inside one. */
export function Mono({ children, title }: { children: ReactNode; title?: string }) {
	return (
		<Text component="span" ff="monospace" title={title} inherit>
			{children}
		</Text>
	);
}

/** Copies `text`. Renders nothing where the page has no clipboard: a daemon reached by plain http on a LAN address. */
export function CopyAction({ text, label = "Copy", size = "xs" }: { text: string; label?: string; size?: string }) {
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
			<Button size={size} variant="default" loading={copy.isPending} onClick={() => copy.mutate()}>
				{copied ? "Copied" : label}
			</Button>
			<Failure error={copy.error} />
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
			<Group gap="xs">
				<Button size="xs" variant="default" loading={address.isPending} onClick={() => address.mutate()}>
					{label}
				</Button>
				{address.data?.copied && (
					<Text size="sm" c="dimmed">
						Copied.
					</Text>
				)}
			</Group>
			{address.data && !address.data.copied && <Copyable value={address.data.url} label="Address, to copy by hand" />}
			<Failure error={address.error} />
		</>
	);
}

/** A link to another Settings section or page, in a line of text. */
export function Link({ href, children }: { href: string; children: ReactNode }) {
	return (
		<Anchor href={href} inherit>
			{children}
		</Anchor>
	);
}
