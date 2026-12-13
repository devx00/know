/** What this instance is for linking, and the invites and the log that belong to it: `#/config/instances[/<part>]`. */
import { Badge, Code, Group, SegmentedControl, Stack, Text, Title } from "@mantine/core";
import type { InstanceInfo } from "@know/protocol";
import { go, placeHref, usePlace } from "../route.ts";
import { CopyAction, Link, Mono, Warning } from "./config/parts.tsx";
import { Invites } from "./instances/invites.tsx";
import { Log } from "./instances/log.tsx";
import { useInstance } from "./instances/queries.ts";
import { QueryState } from "./tasks/parts.tsx";

const PARTS = [
	{ value: "invites", label: "Invites" },
	{ value: "log", label: "Request log" },
] as const;
type Part = (typeof PARTS)[number]["value"];

export function Instances() {
	const { path } = usePlace();
	const part: Part = PARTS.find(known => known.value === path[1])?.value ?? "invites";
	const instance = useInstance();
	const info = instance.data;
	return (
		<Stack gap="md">
			<QueryState query={instance} />
			{info && <InstanceHead info={info} />}
			{/* Without an id there is nothing to link, invite to or list. */}
			{info && info.id !== null && (
				<>
					<SegmentedControl
						size="xs"
						w="fit-content"
						aria-label="Parts of Instances"
						value={part}
						data={PARTS.map(known => ({ value: known.value, label: known.label }))}
						onChange={value => go(placeHref("config", ["instances", value]))}
					/>
					{part === "invites" ? <Invites /> : <Log />}
				</>
			)}
		</Stack>
	);
}

function InstanceHead({ info }: { info: InstanceInfo }) {
	const { id } = info;
	if (id === null) {
		return (
			<Stack gap="xs">
				<Title order={3} size="h5">
					{info.name ?? "This instance"}
				</Title>
				<Text size="sm">
					This instance has no link endpoint yet, so it has no id and cannot be linked with other instances. Everything else
					in Know works as before.
				</Text>
				<Text size="sm" c="dimmed">
					To enable it, run <Code>know-link run</Code> on the host and give knowd the secret it creates (
					<Code>KNOW_LINK_SECRET_FILE</Code>). The steps are in <Code>docs/collaboration.md</Code>, under "Running a linked
					instance".
				</Text>
			</Stack>
		);
	}
	return (
		<Stack gap="xs">
			<Group gap="xs">
				<Title order={3} size="h5">
					{info.name ?? "This instance"}
				</Title>
				<Badge size="sm" color={info.linked ? "green" : "yellow"}>
					{info.linked ? "link endpoint attached" : "link endpoint detached"}
				</Badge>
			</Group>
			<Group gap="xs">
				<Text size="sm" c="dimmed">
					Instance id
				</Text>
				<Text size="sm" ff="monospace" style={{ overflowWrap: "anywhere" }}>
					{id}
				</Text>
				<CopyAction text={id} label="Copy id" />
			</Group>
			<Text size="sm" c="dimmed">
				{info.hints.length > 0 ? <>Dialled directly at <Mono>{info.hints.join(", ")}</Mono>.</> : "No direct address reported."}{" "}
				{info.relays.length > 0 ? <>Relays: <Mono>{info.relays.join(", ")}</Mono>.</> : "No relay reported."}
			</Text>
			<Text size="sm" c="dimmed">
				The instances this one is linked with, what each may do here and the requests waiting for an answer are on{" "}
				<Link href={placeHref("people")}>People</Link>.
			</Text>
			{!info.linked && (
				<Warning>
					The link endpoint is not attached. Nothing reaches or leaves this instance until it is back (
					<Code>know-link status</Code> on the host says why). Everything below can still be set up in the meantime.
				</Warning>
			)}
		</Stack>
	);
}
