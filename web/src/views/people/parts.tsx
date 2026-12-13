/** The pieces the People page's own views share, in Mantine. */
import { Alert, Anchor, Badge, Box, Button, Group, Loader, Popover, Stack, Text, type TextInputProps } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import type { Principal } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useChannelChanged } from "../../data.ts";
import { fullTime, shortTime } from "../../format.ts";
import { useKnowd } from "../../knowd.tsx";
import { channelHref, go } from "../../route.ts";
import { useConnectionState } from "../../knowd.tsx";

/**
 * Monospace in the field itself. `ff="monospace"` on a Mantine input sets its root, so the label
 * above the field is drawn in monospace too, which is not what any of these fields mean.
 */
export const MONO_INPUT: TextInputProps["styles"] = { input: { fontFamily: "var(--mantine-font-family-monospace)" } };

/**
 * A button for something far-reaching or not undoable: it opens with what the action does, and
 * only the second button acts. The same bargain as the Instances section's `Confirmed`, in
 * Mantine and without the page jumping as the text appears.
 */
export function ConfirmButton({
	label,
	consequence,
	confirm,
	destructive = false,
	variant = "default",
	size = "xs",
	pending = false,
	disabled = false,
	onConfirm,
}: {
	label: string;
	consequence: string;
	confirm: string;
	destructive?: boolean;
	variant?: string;
	size?: string;
	pending?: boolean;
	disabled?: boolean;
	onConfirm(): void;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Popover opened={open} onChange={setOpen} position="bottom-start" withArrow shadow="md" width={320} trapFocus>
			<Popover.Target>
				<Button
					variant={variant}
					size={size}
					color={destructive ? "red" : undefined}
					loading={pending}
					disabled={disabled}
					onClick={() => setOpen(!open)}
				>
					{label}
				</Button>
			</Popover.Target>
			<Popover.Dropdown>
				<Stack gap="xs">
					<Text size="sm">{consequence}</Text>
					<Group gap="xs">
						<Button
							size="xs"
							color={destructive ? "red" : undefined}
							loading={pending}
							onClick={() => {
								setOpen(false);
								onConfirm();
							}}
						>
							{confirm}
						</Button>
						<Button size="xs" variant="subtle" onClick={() => setOpen(false)}>
							Cancel
						</Button>
					</Group>
				</Stack>
			</Popover.Dropdown>
		</Popover>
	);
}

/** A daemon or connection error, next to whatever caused it. */
export function Failure({ error }: { error: Error | null }) {
	if (error === null) return null;
	return (
		<Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />} role="alert" p="xs">
			<Text size="sm">{error.message}</Text>
		</Alert>
	);
}

/** What a list says while it has nothing to show, and its query's error once it has one. */
export function Note({ query, empty }: { query: { isPending: boolean; error: Error | null }; empty?: string | false }) {
	const { status } = useConnectionState();
	if (query.error !== null) return <Failure error={query.error} />;
	if (query.isPending) {
		return (
			<Group gap="xs" c="dimmed">
				<Loader size="xs" />
				<Text size="sm">{status === "online" ? "Loading." : "Not connected to knowd."}</Text>
			</Group>
		);
	}
	return empty ? (
		<Text size="sm" c="dimmed">
			{empty}
		</Text>
	) : null;
}

/** A time, short in the line and whole in its title. */
export function When({ at }: { at: string }) {
	return (
		<Text component="time" size="sm" c="dimmed" title={fullTime(at)}>
			{shortTime(at)}
		</Text>
	);
}

/** A labelled fact in the details of an instance or an agent. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Box>
			<Text size="xs" c="dimmed" tt="uppercase" fw={700} lts={0.4}>
				{label}
			</Text>
			<Text size="sm" component="div">
				{children}
			</Text>
		</Box>
	);
}

/** Green while it is connected or online, grey while it is not, and hollow while nobody knows. */
export function Presence({ state, label }: { state: boolean | null; label: string }) {
	const colour = state === null ? "gray" : state ? "teal" : "gray";
	return (
		<Badge size="sm" variant={state === true ? "filled" : state === null ? "outline" : "light"} color={colour}>
			{label}
		</Badge>
	);
}

/**
 * Opens the direct channel with a principal and goes there. For a principal of another instance
 * that instance is asked first, and its refusal says what is missing.
 */
export function Message({ principal, disabled = false }: { principal: Principal; disabled?: boolean }) {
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
			<Button size="xs" variant="light" loading={open.isPending} disabled={disabled} onClick={() => open.mutate()}>
				Message
			</Button>
			<Failure error={open.error} />
		</>
	);
}

/**
 * A form of the Instances section, reused as it stands: `.legacy` is what the old stylesheet's
 * bare-element rules hang on, so a form carried over keeps its own look inside this page.
 */
export function Legacy({ children }: { children: ReactNode }) {
	return <div className="legacy">{children}</div>;
}

/** A link to a page that keeps a setting this page does not: Discovery, Pairing, Identity. */
export function Elsewhere({ href, children }: { href: string; children: ReactNode }) {
	return (
		<Anchor href={href} size="sm">
			{children}
		</Anchor>
	);
}
