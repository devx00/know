/**
 * The senders this instance refuses. Blocking is reachable from every row of the page — an
 * agent, a person, a whole instance — and the list of what is in force lives here, where the
 * rest of the people are; Config only points at it.
 */
import { Badge, Button, Card, Checkbox, Group, NativeSelect, Paper, Popover, Stack, Text } from "@mantine/core";
import type { Block, RequestInput } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { AddressField, useResolved } from "../../address.tsx";
import { usePrincipals } from "../../data.ts";
import { useKnowd } from "../../knowd.tsx";
import { useBlocks, useInboxChanged } from "../inbox/queries.ts";
import { type BlockTerms, BlockTermsFields, DAY_BLOCK, termsRequest } from "../inbox/terms.tsx";
import { shortId } from "../instances/parts.tsx";
import { usePeers } from "../instances/queries.ts";
import { Failure, Legacy, Note, When } from "./parts.tsx";

type CreateRequest = Extract<RequestInput, { op: "block.create" }>;

/** Whom a block from a row of the page is for: one principal, a person with all their instances, or a whole instance. */
export type Target = { what: "principal" | "person"; id: string; name: string } | { what: "instance"; id: string; name: string };

/**
 * Blocks the subject of a row, or lifts the block it already has. `block`: the one in force, so
 * that the same control serves both ways round.
 */
export function BlockControl({ target, block }: { target: Target; block: Block | null }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [open, setOpen] = useState(false);
	const [terms, setTerms] = useState<BlockTerms>(DAY_BLOCK);
	const create = useMutation({
		mutationFn: () => connection.request({ op: "block.create", [target.what]: target.id, ...termsRequest(terms) } as CreateRequest),
		onSuccess: () => {
			changed();
			setOpen(false);
		},
	});
	const lift = useMutation({
		mutationFn: () => connection.request({ op: "block.lift", id: block?.id ?? "" }),
		onSuccess: () => changed(),
	});
	if (block !== null) {
		return (
			<>
				<Button size="xs" variant="default" loading={lift.isPending} onClick={() => lift.mutate()} title="They can write to this instance again at once">
					Unblock {target.name}
				</Button>
				<Failure error={lift.error} />
			</>
		);
	}
	return (
		<Popover opened={open} onChange={setOpen} position="bottom-start" withArrow shadow="md" width={330} trapFocus>
			<Popover.Target>
				<Button size="xs" variant="default" color="red" onClick={() => setOpen(!open)}>
					Block
				</Button>
			</Popover.Target>
			<Popover.Dropdown>
				<Stack gap="xs">
					<Text size="sm">{WHAT[target.what](target.name)}</Text>
					<Legacy>
						<div className="instances-form">
							<BlockTermsFields terms={terms} onChange={setTerms} />
						</div>
					</Legacy>
					<Group gap="xs">
						<Button size="xs" color="red" loading={create.isPending} onClick={() => create.mutate()}>
							Block {target.name}
						</Button>
						<Button size="xs" variant="subtle" onClick={() => setOpen(false)}>
							Cancel
						</Button>
					</Group>
					<Failure error={create.error} />
				</Stack>
			</Popover.Dropdown>
		</Popover>
	);
}

const WHAT: Record<Target["what"], (name: string) => string> = {
	principal: name => `What ${name} sends to this instance is refused before it reaches anyone, and logged.`,
	person: name => `${name} is refused on every instance of theirs, and so are the agents that work for them.`,
	instance: name => `Nothing from ${name} reaches anyone here, whatever its grants say. The link itself stands.`,
};

/** Every block, in force or not, and a way of blocking someone no row of the page shows. */
export function Blocks() {
	const [all, setAll] = useState(false);
	const blocks = useBlocks(all);
	const list = blocks.data ?? [];
	return (
		<Stack gap="md">
			<Card>
				<Stack gap="xs">
					<Group justify="space-between" align="flex-start">
						<Text fw={600}>Blocked senders</Text>
						<Checkbox size="xs" label="Also those that ended or were lifted" checked={all} onChange={event => setAll(event.currentTarget.checked)} />
					</Group>
					<Text size="sm" c="dimmed">
						What a blocked sender sends to this instance is refused before it reaches anyone, and logged. A block is the
						instance's, whoever made it: it holds for everyone here. It ends by itself when its time is up, or when someone
						lifts it.
					</Text>
					<Note query={blocks} empty={list.length === 0 && (all ? "Nobody was ever blocked here." : "Nobody is blocked.")} />
					{list.map(block => (
						<BlockRow key={block.id} block={block} />
					))}
				</Stack>
			</Card>
			<NewBlock />
		</Stack>
	);
}

function BlockRow({ block }: { block: Block }) {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const lift = useMutation({
		mutationFn: () => connection.request({ op: "block.lift", id: block.id }),
		onSuccess: () => changed(),
	});
	return (
		<Paper withBorder p="xs">
			<Group gap="xs" justify="space-between" wrap="nowrap">
				<Stack gap={2}>
					<Group gap="xs">
						<Text size="sm" fw={600} ff="monospace">
							{block.what === "principal" && (block.principal?.handle ?? "a principal no longer known")}
							{block.what === "person" && (block.person?.name ?? block.principal?.handle ?? "no longer known")}
							{block.what === "instance" && (block.instance?.name ?? "no longer known")}
						</Text>
						<Badge size="sm" color={block.active ? "red" : "gray"}>
							{block.active ? "blocked" : block.lifted_at !== null ? "lifted" : "ended"}
						</Badge>
						{block.what === "person" && (
							<Text size="xs" c="dimmed">
								on all their instances, and their agents
							</Text>
						)}
						{block.what === "instance" && block.instance && (
							<Text size="xs" c="dimmed" ff="monospace" title={block.instance.id}>
								{shortId(block.instance.id)}
							</Text>
						)}
					</Group>
					<Group gap="xs">
						<Text size="xs" c="dimmed">
							Set by {block.created_by.handle}
						</Text>
						<When at={block.created_at} />
						<Text size="xs" c="dimmed">
							{block.active
								? block.expires !== null
									? "· in force until"
									: "· in force until someone lifts it"
								: block.lifted_at !== null
									? "· lifted"
									: "· ended"}
						</Text>
						{block.active && block.expires !== null && <When at={block.expires} />}
						{!block.active && block.lifted_at !== null && <When at={block.lifted_at} />}
						{block.reason !== null && (
							<Text size="xs" c="dimmed">
								{block.reason}
							</Text>
						)}
					</Group>
				</Stack>
				{block.active && (
					<Button size="xs" variant="default" loading={lift.isPending} onClick={() => lift.mutate()} title="They can write to this instance again at once">
						Lift
					</Button>
				)}
			</Group>
			<Failure error={lift.error} />
		</Paper>
	);
}

/** Blocks someone who is not on the page: a handle, an address or an id, or a linked instance. */
function NewBlock() {
	const { connection } = useKnowd();
	const changed = useInboxChanged();
	const [what, setWhat] = useState<Block["what"]>("principal");
	/** The principal or person as typed: an address, a handle or an id. */
	const [who, setWho] = useState("");
	/** The id of the linked instance; empty until chosen. */
	const [instance, setInstance] = useState("");
	const [terms, setTerms] = useState<BlockTerms>(DAY_BLOCK);
	const resolving = useResolved(what === "instance" ? "" : who);
	const peers = usePeers().data ?? [];
	const directory = usePrincipals("").data ?? [];
	const named = resolving.found?.principal;
	const problem = what === "instance" ? (instance === "" ? "Choose the instance." : null) : named === undefined ? "Say whom." : null;
	const create = useMutation({
		mutationFn: () => {
			const req: CreateRequest = { op: "block.create", ...termsRequest(terms) };
			if (what === "instance") req.instance = instance;
			else if (named !== undefined) req[what] = named.id;
			return connection.request(req);
		},
		onSuccess: () => {
			changed();
			setWho("");
			setInstance("");
			setTerms(DAY_BLOCK);
		},
	});
	return (
		<Card>
			<Stack gap="sm">
				<Text fw={600}>Block someone not listed here</Text>
				<NativeSelect
					label="What is blocked"
					value={what}
					onChange={event => setWhat(event.currentTarget.value as Block["what"])}
					data={[
						{ value: "principal", label: "One principal" },
						{ value: "person", label: "A person, with all their instances and the agents that work for them" },
						{ value: "instance", label: "A whole instance" },
					]}
				/>
				{what === "instance" ? (
					<NativeSelect
						label="Linked instance"
						value={instance}
						onChange={event => setInstance(event.currentTarget.value)}
						data={[{ value: "", label: "Choose one" }, ...peers.map(peer => ({ value: peer.id, label: peer.name }))]}
					/>
				) : (
					<Legacy>
						<div className="instances-form">
							<AddressField
								label={what === "person" ? "The person, or an agent of theirs" : "The principal"}
								value={who}
								onChange={setWho}
								resolving={resolving}
								offered={directory.filter(principal => principal.home !== null)}
							/>
						</div>
					</Legacy>
				)}
				<Legacy>
					<div className="instances-form">
						<BlockTermsFields terms={terms} onChange={setTerms} />
					</div>
				</Legacy>
				<Group gap="xs">
					<Button size="sm" color="red" disabled={problem !== null} loading={create.isPending} onClick={() => create.mutate()}>
						Block
					</Button>
					{problem !== null && (
						<Text size="sm" c="dimmed">
							{problem}
						</Text>
					)}
				</Group>
				<Failure error={create.error} />
			</Stack>
		</Card>
	);
}
