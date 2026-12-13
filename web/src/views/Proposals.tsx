/** The config section for proposals: those made here, to answer, and those made from here elsewhere. */
import { Anchor, Badge, Button, Card, Code, Collapse, Group, SegmentedControl, SimpleGrid, Stack, Text, Textarea } from "@mantine/core";
import type { Proposal } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Prose } from "../boundary.tsx";
import { useEntry } from "../data.ts";
import { count } from "../format.ts";
import { useKnowd } from "../knowd.tsx";
import { entryHref, go, placeHref, usePlace } from "../route.ts";
import { Part } from "./config/parts.tsx";
import { Failure, When } from "./people/parts.tsx";
import { type Comparison, compare, type Field, proposedFields } from "./proposals/compare.ts";
import { useProposalResolved, useProposals } from "./proposals/queries.ts";
import { QueryState, ScopeBadges } from "./tasks/parts.tsx";

/** `proposal.resolve` takes a reason of at least this many characters. */
const REASON_MIN = 3;
const REASON_MAX = 1000;

export function Proposals() {
	const { path, params } = usePlace();
	const sent = path[1] === "sent";
	const all = params.get("status") === "all";
	return (
		<Part
			title="Proposals"
			intro="A proposal is a write by a principal of a linked instance whose grant holds its writes for acceptance. Nothing is recorded until someone here accepts it. A person may answer any proposal, and the proposer is told by direct message either way."
		>
			<Group gap="sm">
				<SegmentedControl
					size="xs"
					aria-label="Which proposals"
					value={sent ? "sent" : "received"}
					data={[
						{ value: "received", label: "Received" },
						{ value: "sent", label: "Sent" },
					]}
					onChange={value => go(placeHref("config", value === "sent" ? ["proposals", "sent"] : ["proposals"]))}
				/>
				{!sent && (
					<SegmentedControl
						size="xs"
						aria-label="Which received proposals"
						value={all ? "all" : "pending"}
						data={[
							{ value: "pending", label: "Pending" },
							{ value: "all", label: "All proposals" },
						]}
						onChange={value => go(placeHref("config", ["proposals"], value === "all" ? { status: "all" } : {}))}
					/>
				)}
			</Group>
			{sent ? <Sent /> : <Received all={all} />}
		</Part>
	);
}

function Received({ all }: { all: boolean }) {
	const proposals = useProposals("received", all ? "all" : "pending");
	const list = proposals.data ?? [];
	return (
		<>
			<QueryState
				query={proposals}
				empty={list.length === 0 && (all ? "No proposal has been made here yet." : "No proposal waits for an answer.")}
			/>
			<Stack gap="sm" opacity={proposals.isPlaceholderData ? 0.55 : 1}>
				{list.map(proposal =>
					proposal.base_revision === null ? (
						<NewEntryCard key={proposal.id} proposal={proposal} />
					) : (
						<RevisionCard key={proposal.id} proposal={proposal} base={proposal.base_revision} />
					),
				)}
			</Stack>
		</>
	);
}

function Sent() {
	const proposals = useProposals("sent", "all");
	const list = proposals.data ?? [];
	return (
		<>
			<QueryState query={proposals} empty={list.length === 0 && "Nobody here has proposed anything on another instance."} />
			<Stack gap="sm" opacity={proposals.isPlaceholderData ? 0.55 : 1}>
				{list.map(proposal => (
					<SentCard key={proposal.id} proposal={proposal} />
				))}
			</Stack>
		</>
	);
}

function StatusBadge({ status }: { status: Proposal["status"] }) {
	return (
		<Badge size="sm" color={status === "accepted" ? "green" : status === "rejected" ? "red" : "yellow"}>
			{status}
		</Badge>
	);
}

/** A received proposal to revise an entry, against the entry as it stands. */
function RevisionCard({ proposal, base }: { proposal: Proposal; base: number }) {
	const pending = proposal.status === "pending";
	const current = useEntry(proposal.entry, null);
	const against = useEntry(proposal.entry, pending ? null : base);
	const entry = current.data;
	const latest = entry === undefined ? null : entry.restricted ? entry.revision : entry.latest_revision;
	const revised = pending && latest !== null && latest !== base;
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700}>
						{proposal.proposer.handle}
					</Text>
					<Text size="sm" c="dimmed">
						of {proposal.peer.name}
					</Text>
					<Text size="sm" c="dimmed">
						{pending ? "proposes" : "proposed"} a revision of
					</Text>
					<Anchor href={entryHref(proposal.entry)} size="sm">
						{entry !== undefined && !entry.restricted ? entry.title : "an entry"}
					</Anchor>
					<When at={proposal.created_at} />
					<StatusBadge status={proposal.status} />
				</Group>
				{proposal.put.change !== null && <Prose text={proposal.put.change} />}
				{revised && (
					<Text size="sm" c="orange">
						The entry was revised since this proposal was written: it was written against revision {base}, and the entry is
						now at revision {latest}. It can therefore no longer be accepted, only rejected.
					</Text>
				)}
				{pending && entry?.retired && (
					<Text size="sm" c="orange">
						The entry has been retired since.
					</Text>
				)}
				{against.data === undefined ? (
					<>
						<QueryState query={against} />
						<FieldList fields={proposedFields(proposal.put)} />
					</>
				) : against.data.restricted ? (
					<>
						<Text size="sm" c="dimmed">
							You cannot read the entry, so this is what the proposal would record, without a comparison.
						</Text>
						<FieldList fields={proposedFields(proposal.put)} />
					</>
				) : (
					<Differences
						comparison={compare(against.data, proposal.put)}
						against={pending ? `the entry as it is now (revision ${against.data.revision})` : `revision ${base}, which it was written against`}
						old={pending ? "current" : `revision ${base}`}
					/>
				)}
				{pending ? <AnswerForm proposal={proposal} revised={revised} /> : <Resolution proposal={proposal} />}
			</Stack>
		</Card>
	);
}

/** A received proposal to record an entry that does not exist yet. */
function NewEntryCard({ proposal }: { proposal: Proposal }) {
	const pending = proposal.status === "pending";
	const { put } = proposal;
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700}>
						{proposal.proposer.handle}
					</Text>
					<Text size="sm" c="dimmed">
						of {proposal.peer.name}
					</Text>
					<Text size="sm" c="dimmed">
						{pending ? "proposes" : "proposed"} a new entry
					</Text>
					<When at={proposal.created_at} />
					<StatusBadge status={proposal.status} />
				</Group>
				{put.change !== null && <Prose text={put.change} />}
				<Group gap="xs">
					<Text size="sm" c="dimmed">
						type {put.type}
					</Text>
					{put.scope !== null && <ScopeBadges scope={put.scope} size="xs" />}
				</Group>
				<FieldList fields={proposedFields(put)} />
				{pending ? <AnswerForm proposal={proposal} revised={false} /> : <Resolution proposal={proposal} />}
			</Stack>
		</Card>
	);
}

/** Accept or reject, with what the answerer has to say. */
function AnswerForm({ proposal, revised }: { proposal: Proposal; revised: boolean }) {
	const { connection } = useKnowd();
	const resolved = useProposalResolved();
	const [text, setText] = useState("");
	const reason = text.trim();
	const resolve = useMutation({
		mutationFn: (accept: boolean) => connection.request({ op: "proposal.resolve", id: proposal.id, accept, ...(reason !== "" && { reason }) }),
		onSuccess: resolved,
	});
	const short = reason.length < REASON_MIN;
	const missing = REASON_MIN - reason.length;
	return (
		<Stack gap="xs">
			<Textarea
				label="A note for the proposer: optional to accept, required to reject"
				autosize
				minRows={2}
				maxLength={REASON_MAX}
				value={text}
				disabled={resolve.isPending}
				onChange={event => setText(event.currentTarget.value)}
			/>
			<Group gap="xs">
				<Button
					size="xs"
					variant={revised ? "default" : "filled"}
					// A note is optional, but the daemon refuses one shorter than a reason.
					disabled={revised || (reason !== "" && short)}
					loading={resolve.isPending}
					onClick={() => resolve.mutate(true)}
				>
					{revised
						? "Accept (the entry was revised since)"
						: reason !== "" && short
							? `Accept (the note needs ${count(missing, "more character")}, or none)`
							: "Accept"}
				</Button>
				<Button size="xs" variant="default" disabled={short} loading={resolve.isPending} onClick={() => resolve.mutate(false)}>
					{reason === ""
						? "Reject (write a reason first)"
						: short
							? `Reject (the reason needs ${count(missing, "more character")})`
							: "Reject"}
				</Button>
			</Group>
			<Text size="sm" c="dimmed">
				{revised
					? "It can no longer be accepted."
					: proposal.base_revision === null
						? `Accepting records it as a new entry attributed to ${proposal.proposer.handle}.`
						: `Accepting records it as revision ${proposal.base_revision + 1} of the entry, attributed to ${proposal.proposer.handle}.`}{" "}
				Rejecting records nothing.
			</Text>
			<Failure error={resolve.error} />
		</Stack>
	);
}

/** Who answered a proposal, when, with what words, and for an accepted one what it became. */
function Resolution({ proposal, at = null }: { proposal: Proposal; at?: string | null }) {
	return (
		<>
			<Text size="sm" c="dimmed">
				{proposal.status === "accepted" ? "Accepted" : "Rejected"}
				{proposal.resolved_by !== null && <> by {proposal.resolved_by.handle}</>}
				{proposal.resolved_at !== null && <> {proposal.resolved_at.slice(0, 10)}</>}
				{proposal.status === "accepted" && proposal.revision !== null && (
					<>
						. It became{" "}
						<Anchor href={entryHref(proposal.entry, proposal.revision, at)} inherit>
							revision {proposal.revision} of the entry
						</Anchor>
						.
					</>
				)}
			</Text>
			{proposal.reason !== null && <Prose text={proposal.reason} />}
		</>
	);
}

/** A proposal a principal of this instance made on another one. */
function SentCard({ proposal }: { proposal: Proposal }) {
	const { put } = proposal;
	const [shown, setShown] = useState(false);
	// An entry that was proposed exists there only once the proposal is accepted.
	const exists = proposal.base_revision !== null || proposal.status === "accepted";
	return (
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700}>
						{proposal.proposer.handle}
					</Text>
					<Text size="sm" c="dimmed">
						{proposal.base_revision === null ? "proposed a new entry on" : "proposed a revision on"} {proposal.peer.name}
					</Text>
					<When at={proposal.created_at} />
					<StatusBadge status={proposal.status} />
				</Group>
				<Card withBorder padding="xs" radius="sm">
					<Stack gap={4}>
						{exists ? (
							<Anchor href={entryHref(proposal.entry, null, proposal.peer.name)} size="sm" fw={600}>
								{put.title}
							</Anchor>
						) : (
							<Text size="sm" fw={600}>
								{put.title}
							</Text>
						)}
						<Group gap="xs">
							<Badge size="sm" variant="light">
								{put.topic}
							</Badge>
							<Text size="xs" c="dimmed">
								{put.type}
							</Text>
						</Group>
					</Stack>
				</Card>
				{put.change !== null && <Prose text={put.change} />}
				{proposal.status !== "pending" && <Resolution proposal={proposal} at={proposal.peer.name} />}
				<Button size="xs" variant="subtle" w="fit-content" onClick={() => setShown(!shown)}>
					{shown ? "Hide what it would record" : "What it would record"}
				</Button>
				<Collapse expanded={shown}>
					<FieldList fields={proposedFields(put)} />
				</Collapse>
			</Stack>
		</Card>
	);
}

/** Strings as written; everything else as JSON. */
function Value({ value, side }: { value: unknown; side?: "old" | "new" }) {
	const colour = side === "old" ? "var(--mantine-color-red-light)" : side === "new" ? "var(--mantine-color-green-light)" : undefined;
	return typeof value === "string" ? (
		<Text size="sm" bg={colour} p={4} style={{ whiteSpace: "pre-wrap" }}>
			{value}
		</Text>
	) : (
		<Code block bg={colour}>
			{JSON.stringify(value, null, 2)}
		</Code>
	);
}

function FieldName({ field, note }: { field: { label: string; data: boolean }; note?: string }) {
	return (
		<Group gap={6}>
			<Text size="xs" c="dimmed" fw={700} ff={field.data ? "monospace" : undefined}>
				{field.label}
			</Text>
			{note !== undefined && (
				<Text size="xs" c="dimmed">
					{note}
				</Text>
			)}
		</Group>
	);
}

/** What a proposal would record, with nothing to compare it with. */
function FieldList({ fields }: { fields: Field[] }) {
	return (
		<Stack gap="xs">
			{fields.map(field => (
				<Stack key={field.key} gap={2}>
					<FieldName field={field} />
					<Value value={field.value} />
				</Stack>
			))}
		</Stack>
	);
}

function Differences({ comparison, against, old }: { comparison: Comparison; against: string; old: string }) {
	const { differences, unchanged } = comparison;
	return (
		<>
			<Text size="sm" c="dimmed">
				{differences.length === 0 ? "Nothing differs from" : "Compared with"} {against}.
				{unchanged > 0 && ` ${count(unchanged, "field")} unchanged.`}
			</Text>
			<Stack gap="xs">
				{differences.map(difference => (
					<Stack key={difference.key} gap={2}>
						<FieldName field={difference} note={difference.kind} />
						{difference.kind === "changed" ? (
							<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
								<Stack gap={2}>
									<Text size="xs" c="dimmed">
										{old}
									</Text>
									<Value value={difference.before} side="old" />
								</Stack>
								<Stack gap={2}>
									<Text size="xs" c="dimmed">
										proposed
									</Text>
									<Value value={difference.after} side="new" />
								</Stack>
							</SimpleGrid>
						) : difference.kind === "added" ? (
							<Value value={difference.after} side="new" />
						) : (
							<Value value={difference.before} side="old" />
						)}
					</Stack>
				))}
			</Stack>
		</>
	);
}
