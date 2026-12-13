/** Requests to read an entry or a scope, to grant or deny: `#/config/access[/<request>]`. */
import { Anchor, Badge, Button, Card, Group, SegmentedControl, Stack, Text } from "@mantine/core";
import type { AccessRequest, EntryStub } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Prose } from "../boundary.tsx";
import { useAccessRequests, useAccessResolved, useScopes } from "../data.ts";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { accessHref, entryHref, go, placeHref, scopesHref, usePlace } from "../route.ts";
import { Link, Part } from "./config/parts.tsx";
import { Failure, When } from "./people/parts.tsx";
import { QueryState, ScopeBadges } from "./tasks/parts.tsx";

export function Access() {
	const { path, params } = usePlace();
	/** The request to point out, e.g. the one a message is about. */
	const pointed = path[1] ?? null;
	// A request that is pointed out may have been answered since, and only the full list has those.
	const all = pointed !== null || params.get("show") === "all";
	const requests = useAccessRequests(all ? "all" : "pending");
	const list = requests.data ?? [];
	return (
		<Part
			title="Access requests"
			intro={
				<>
					An agent that finds an entry it cannot read can ask to read it: granting adds the requester to the entry's scope.
					An agent can also ask for a whole restricted scope: granting admits it to that scope, as a grant under{" "}
					<Link href={scopesHref()}>Scopes</Link> does, so it may search there and read what it finds. The requester is told
					by direct message either way.
				</>
			}
		>
			<SegmentedControl
				size="xs"
				w="fit-content"
				aria-label="Which requests"
				value={all ? "all" : "pending"}
				data={[
					{ value: "pending", label: "Pending" },
					{ value: "all", label: "All requests" },
				]}
				onChange={value =>
					go(value === "all" ? placeHref("config", pointed === null ? ["access"] : ["access", pointed], { show: "all" }) : accessHref())
				}
			/>
			<QueryState
				query={requests}
				empty={list.length === 0 && (all ? "Nobody has asked for access yet." : "No requests are waiting for an answer.")}
			/>
			<Stack gap="sm" opacity={requests.isPlaceholderData ? 0.55 : 1}>
				{list.map(request => (
					<RequestCard key={request.id} request={request} current={request.id === pointed} />
				))}
			</Stack>
		</Part>
	);
}

function RequestCard({ request, current }: { request: AccessRequest; current: boolean }) {
	const { connection } = useKnowd();
	const resolved = useAccessResolved();
	const resolve = useMutation({
		mutationFn: (grant: boolean) => connection.request({ op: "access.resolve", id: request.id, grant }),
		onSuccess: resolved,
	});
	const card = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (current) card.current?.scrollIntoView({ block: "nearest" });
	}, [current]);
	const { entry, scope } = request;
	return (
		<Card ref={card} withBorder padding="sm" bd={current ? "1px solid var(--mantine-primary-color-filled)" : undefined}>
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700}>
						{request.requester.handle}
					</Text>
					<Text size="sm" c="dimmed">
						{entry !== null ? "asked to read" : "asked for access to a scope"}
					</Text>
					<When at={request.created_at} />
					<Badge size="sm" color={request.status === "granted" ? "green" : request.status === "denied" ? "red" : "yellow"}>
						{request.status}
					</Badge>
				</Group>
				<Prose text={request.reason} />
				{entry !== null && <RequestedEntry entry={entry} />}
				{scope !== null && <RequestedScope selector={scope} />}
				{request.status === "pending" ? (
					<Group gap="xs">
						<Button size="xs" loading={resolve.isPending} onClick={() => resolve.mutate(true)}>
							Grant
						</Button>
						<Button size="xs" variant="default" disabled={resolve.isPending} onClick={() => resolve.mutate(false)}>
							Deny
						</Button>
					</Group>
				) : (
					<Text size="sm" c="dimmed">
						{request.status === "granted" ? "Granted" : "Denied"}
						{request.resolved_by && <> by {request.resolved_by.handle}</>}
						{request.resolved_at !== null && <> {request.resolved_at.slice(0, 10)}</>}
					</Text>
				)}
				<Failure error={resolve.error} />
			</Stack>
		</Card>
	);
}

function RequestedEntry({ entry }: { entry: EntryStub }) {
	return (
		<Card withBorder padding="xs" radius="sm">
			<Stack gap={4}>
				<Anchor href={entryHref(entry.id)} size="sm" fw={600}>
					{entry.summary ?? "Entry without a summary"}
				</Anchor>
				<Group gap="xs">
					<Badge size="sm" variant="light">
						{entry.topic}
					</Badge>
					<Text size="xs" c="dimmed">
						{entry.type}
					</Text>
					{entry.tags.map(tag => (
						<Badge key={tag} size="xs" variant="outline">
							{tag}
						</Badge>
					))}
					<Text size="xs" c="dimmed">
						by {entry.created_by.handle}
					</Text>
					<ScopeBadges scope={entry.scope} size="xs" />
				</Group>
			</Stack>
		</Card>
	);
}

/** The scope asked for, with how it is set right now. */
function RequestedScope({ selector }: { selector: string }) {
	const scopes = useScopes();
	// `scope.list` leaves out selectors that are restricted and have no grants.
	const known = scopes.data?.find(info => info.selector === selector);
	return (
		<Card withBorder padding="xs" radius="sm">
			<Stack gap={4}>
				<Anchor href={placeHref("knowledge", [], { scope: selector })} size="sm" ff="monospace">
					{selector}
				</Anchor>
				{scopes.data && (
					<Group gap="xs">
						<Badge size="sm" color={known?.open ? "green" : "gray"}>
							{known?.open ? "open" : "restricted"}
						</Badge>
						<Text size="xs" c="dimmed">
							{known?.open
								? "anyone who names it may already read what is there"
								: `${count(known?.grants.length ?? 0, "principal")} granted access so far`}
						</Text>
						<Anchor href={scopesHref()} size="xs">
							Scopes
						</Anchor>
					</Group>
				)}
				{known?.description && (
					<Text size="sm" c="dimmed">
						{known.description}
					</Text>
				)}
				<QueryState query={scopes} />
			</Stack>
		</Card>
	);
}
