/** The small pieces the directory's own views share, in Mantine. */
import { Alert, Group, Loader, Text, type TextInputProps } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { Fragment } from "react";
import { useConnectionState } from "../../knowd.tsx";

/**
 * Monospace in the field itself: `ff="monospace"` on a Mantine input would set its root, and draw
 * the label above the field in monospace too.
 */
export const MONO_INPUT: TextInputProps["styles"] = { input: { fontFamily: "var(--mantine-font-family-monospace)" } };

/**
 * A handle, folded only where one part of it ends: `user/sam@ag-q` goes over to the next line after
 * the `/` or before the `@`, never inside `user`, `sam` or the instance's name. The break
 * opportunities are written in, so that nothing but a part longer than the box is ever cut.
 */
export function Handle({ handle }: { handle: string }) {
	const parts = handle.split(/(?<=\/)|(?=@)/);
	return (
		<>
			{parts.map((part, index) => (
				// The parts of a handle keep their order and are not edited: their place in it is their key.
				<Fragment key={`${index} ${part}`}>
					{index > 0 && <wbr />}
					{part}
				</Fragment>
			))}
		</>
	);
}

/** A daemon or connection error, next to whatever caused it. */
export function Fault({ error }: { error: Error | null }) {
	if (error === null) return null;
	return (
		<Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />} role="alert" p="xs">
			<Text size="sm">{error.message}</Text>
		</Alert>
	);
}

/** What the page says while its query has nothing to show, and the query's error once it has one. */
export function Note({ query, empty }: { query: { isPending: boolean; error: Error | null }; empty?: string | false }) {
	const { status } = useConnectionState();
	if (query.error !== null) return <Fault error={query.error} />;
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
