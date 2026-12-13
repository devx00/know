/**
 * The pieces the Tasks view shares between the board, the task drawer and the new-task drawer,
 * built from Mantine so that the page needs no stylesheet of its own.
 */
import { addressOf, type Group as GroupType, type Principal, type ResolvedAddress } from "@know/protocol";
import { Alert, Badge, Button, Group, Paper, Stack, Text, TextInput, Textarea, Tooltip, UnstyledButton } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { type ReactNode, useId } from "react";
import type { Resolving } from "../../address.tsx";
import { useHandles } from "../../data.ts";
import { count } from "../../format.ts";
import { useConnectionState } from "../../knowd.tsx";
import { isPublic, splitLines } from "../../scope.tsx";
import { principalRole } from "../../ui.tsx";
import { Person } from "./people.tsx";

const ADDRESS_MAX = 400;
/** How many of the offered principals are listed under the assignee field at once. */
const OFFERED = 8;
const MONO = "var(--mantine-font-family-monospace)";

/** A daemon or connection error, next to whatever caused it. */
export function Fault({ error }: { error: Error | null }) {
	if (!error) return null;
	return (
		<Alert variant="light" color="red" icon={<IconAlertTriangle size={18} />} role="alert" py="xs">
			<Text size="sm">{error.message}</Text>
		</Alert>
	);
}

/** What a pane says while its query has nothing to show, and the query's error once it has one. */
export function QueryState({ query, empty }: { query: { isPending: boolean; error: Error | null }; empty?: string | false }) {
	const { status } = useConnectionState();
	if (query.error) return <Fault error={query.error} />;
	if (query.isPending) {
		return (
			<Text size="sm" c="dimmed">
				{status === "online" ? "Loading." : "Not connected to knowd."}
			</Text>
		);
	}
	return empty ? (
		<Text size="sm" c="dimmed">
			{empty}
		</Text>
	) : null;
}

/** A scope's selectors. A public scope reads "everyone". */
export function ScopeBadges({ scope, size = "sm" }: { scope: readonly string[]; size?: "xs" | "sm" }) {
	return (
		<Tooltip label="Scope: who may read the content, besides its creator and people" withArrow openDelay={400}>
			<Group gap={6} wrap="wrap" display="inline-flex">
				{isPublic(scope) ? (
					<Badge size={size} color="gray" tt="none">
						everyone
					</Badge>
				) : (
					scope.map(selector => (
						<Badge key={selector} size={size} color="gray" style={{ fontFamily: MONO, textTransform: "none" }}>
							{selector}
						</Badge>
					))
				)}
			</Group>
		</Tooltip>
	);
}

/** One label and its value, the shape the task drawer states facts in. */
export function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Stack gap={4}>
			<Text size="xs" c="dimmed" tt="uppercase" fw={600} lts={0.4}>
				{label}
			</Text>
			{typeof children === "string" ? <Text size="sm">{children}</Text> : children}
		</Stack>
	);
}

/** What a resolved name reaches, in words: for a person with a person key, every instance known for them. */
function Reach({ found }: { found: ResolvedAddress }) {
	const { principal, person } = found;
	if (person === null) {
		if (principal.kind !== "user" || principal.home === null) return null;
		return (
			<Text size="xs" c="dimmed">
				They have shown no person key, so this reaches them on that instance only.
			</Text>
		);
	}
	const live = person.instances.filter(instance => instance.revoked === null);
	const reached = live.filter(instance => instance.here || instance.linked);
	const names = reached.map(instance => (instance.here ? "this instance" : (instance.name ?? instance.instance.slice(0, 10))));
	return (
		<Text size="xs" c="dimmed">
			One person on {count(live.length, "instance")}: what you send is delivered to {names.length === 0 ? "none of them yet" : names.join(", ")}
			{reached.length < live.length && ` (${live.length - reached.length} not linked with this instance)`}.
		</Text>
	);
}

/** What knowd made of a typed name: who it is, why it is nobody, or which of several it could be. */
function Resolution({ resolving, onPick }: { resolving: Resolving; onPick(address: string): void }) {
	const handles = useHandles();
	const { found, problem, candidates, waiting } = resolving;
	if (waiting) {
		return (
			<Text size="xs" c="dimmed">
				Looking it up.
			</Text>
		);
	}
	if (found !== null) {
		return (
			<Paper withBorder p="xs" role="status">
				<Group gap="xs" wrap="wrap">
					<Person principal={found.principal} size="xs" />
					<Text size="xs" c="dimmed">
						{principalRole(found.principal, handles)}
					</Text>
					<Tooltip label="Its address: paste it anywhere someone is named" withArrow>
						<Text size="xs" style={{ fontFamily: MONO }}>
							{found.address}
						</Text>
					</Tooltip>
				</Group>
				<Reach found={found} />
			</Paper>
		);
	}
	if (problem === null) return null;
	return (
		<Stack gap={6} role="alert">
			<Text size="xs" c="red">
				{problem}
			</Text>
			{candidates.length > 0 && (
				<Group gap={6} wrap="wrap">
					<Text size="xs" c="dimmed">
						Say which one:
					</Text>
					{candidates.map(candidate => (
						<Button key={candidate} size="compact-xs" variant="default" ff="monospace" onClick={() => onPick(candidate)}>
							{candidate}
						</Button>
					))}
				</Group>
			)}
		</Stack>
	);
}

/**
 * A field for one recipient. Whatever names a principal can be typed or pasted; `offered` are
 * listed under it to pick from, narrowed by what is typed. `resolving` is `useResolved(value)`,
 * held by the form so that it can send the principal's id.
 */
export function AssigneeField({
	label,
	description,
	value,
	onChange,
	resolving,
	offered = [],
	autoFocus = false,
}: {
	label: string;
	description?: ReactNode;
	value: string;
	onChange(text: string): void;
	resolving: Resolving;
	offered?: readonly Principal[];
	autoFocus?: boolean;
}) {
	const needle = resolving.text;
	const matching = offered.filter(
		principal => principal.id !== resolving.found?.principal.id && (principal.handle.includes(needle) || addressOf(principal).includes(needle)),
	);
	// Part of a handle is a way of narrowing the list below, not a wrong address: knowd's "nobody
	// by that name" is kept back while the list still offers someone.
	const narrowing = matching.length > 0 && !needle.startsWith("@") && resolving.candidates.length === 0;
	const shown: Resolving = narrowing ? { ...resolving, problem: null, waiting: false } : resolving;
	return (
		<Stack gap={6}>
			<TextInput
				label={label}
				description={description}
				value={value}
				onChange={event => onChange(event.currentTarget.value)}
				placeholder="@name, @user:instance, a handle or an id"
				maxLength={ADDRESS_MAX}
				spellCheck={false}
				autoCapitalize="off"
				autoComplete="off"
				autoFocus={autoFocus}
				aria-invalid={shown.problem !== null || undefined}
				styles={{ input: { fontFamily: MONO } }}
			/>
			<Resolution resolving={shown} onPick={onChange} />
			{matching.length > 0 && (
				<Group gap={6} wrap="wrap" aria-label={`${label}: known principals`}>
					{matching.slice(0, OFFERED).map(principal => (
						<UnstyledButton key={principal.id} onClick={() => onChange(principal.handle)}>
							<Badge size="sm" color="gray" variant="outline" style={{ cursor: "pointer", fontFamily: MONO, textTransform: "none" }}>
								{principal.handle}
							</Badge>
						</UnstyledButton>
					))}
					{matching.length > OFFERED && (
						<Text size="xs" c="dimmed">
							{matching.length - OFFERED} more: type to narrow.
						</Text>
					)}
				</Group>
			)}
		</Stack>
	);
}

/**
 * Selectors as typed, one per line, with the shortcuts for filling them in. `hint` replaces the
 * explanation of what a selector is; a list with a `hint` of its own gets no shortcut to "everyone".
 */
export function ScopeInput({
	text,
	onChange,
	groups,
	label = "Readers, one selector per line",
	hint,
}: {
	text: string;
	onChange(text: string): void;
	groups: GroupType[] | undefined;
	label?: string;
	hint?: ReactNode;
}) {
	const id = useId();
	const selectors = splitLines(text);
	const unused = groups?.filter(group => !selectors.includes(`@${group.name}`)) ?? [];
	return (
		<Stack gap={6}>
			<Textarea
				id={id}
				label={label}
				rows={Math.min(Math.max(selectors.length + 1, 3), 8)}
				value={text}
				onChange={event => onChange(event.currentTarget.value)}
				spellCheck={false}
				autoCapitalize="off"
				styles={{ input: { fontFamily: MONO } }}
			/>
			<Text size="xs" c="dimmed">
				{hint ?? (
					<>
						<Text span ff="monospace" inherit>
							*
						</Text>{" "}
						everyone,{" "}
						<Text span ff="monospace" inherit>
							project/*
						</Text>{" "}
						every agent of a project,{" "}
						<Text span ff="monospace" inherit>
							project
						</Text>{" "}
						its main agent,{" "}
						<Text span ff="monospace" inherit>
							project/name
						</Text>{" "}
						another of its agents,{" "}
						<Text span ff="monospace" inherit>
							@group
						</Text>{" "}
						the members of a group. The creator and people can always read it. A scope that contains{" "}
						<Text span ff="monospace" inherit>
							*
						</Text>{" "}
						is stored as just{" "}
						<Text span ff="monospace" inherit>
							*
						</Text>
						.
					</>
				)}
			</Text>
			<Group gap="xs" wrap="wrap">
				{hint === undefined && !selectors.includes("*") && (
					<Button size="compact-sm" variant="default" onClick={() => onChange("*")}>
						Everyone
					</Button>
				)}
				{unused.map(group => (
					<Button
						key={group.name}
						size="compact-sm"
						variant="default"
						title={group.description}
						onClick={() => onChange([...selectors.filter(selector => selector !== "*"), `@${group.name}`].join("\n"))}
					>
						Add @{group.name}
					</Button>
				))}
			</Group>
		</Stack>
	);
}
