/** Mounted only while a local agent's discovery editor is open; discovery data shares the settings cache. */
import type { DiscoveryCard, PrincipalInfo } from "@know/protocol";
import { Badge, Button, Group, Modal, NativeSelect, Stack, Text, Textarea } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useKnowd } from "../../knowd.tsx";
import { AddressButton } from "../config/parts.tsx";
import { useDiscovery, useInstancesChanged } from "../instances/queries.ts";
import { Failure } from "../people/parts.tsx";
import { QueryState } from "../tasks/parts.tsx";

const DESCRIPTION_MAX = 500;
type Setting = "default" | "listed" | "hidden";

export function DiscoveryEditor({ principal, onClose }: { principal: PrincipalInfo; onClose(): void }) {
	const discovery = useDiscovery();
	const card = discovery.data?.cards.find(card => card.principal.id === principal.id);
	return (
		<Modal opened onClose={onClose} title={`Discovery: ${principal.handle}`}>
			<Stack gap="sm">
				<QueryState query={discovery} empty={discovery.data !== undefined && !card && "This agent is no longer available."} />
				{card && discovery.data && (
					<DiscoveryForm
						key={`${card.principal.id} ${card.listed} ${card.description ?? ""}`}
						card={card}
						listedDefault={discovery.data.listed_default}
					/>
				)}
			</Stack>
		</Modal>
	);
}

function DiscoveryForm({ card, listedDefault }: { card: DiscoveryCard; listedDefault: boolean }) {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const stored: Setting = card.listed === null ? "default" : card.listed ? "listed" : "hidden";
	const [setting, setSetting] = useState<Setting>(stored);
	const [description, setDescription] = useState(card.description ?? "");
	const save = useMutation({
		mutationFn: () =>
			connection.request({
				op: "discovery.set",
				principal: card.principal.id,
				listed: setting === "default" ? null : setting === "listed",
				description: description.trim(),
			}),
		onSuccess: () => changed(),
	});
	const unchanged = setting === stored && description.trim() === (card.description ?? "");
	const listed = card.listed ?? listedDefault;
	return (
		<Stack gap="sm">
			<Badge size="sm" color={listed ? "green" : "gray"}>
				{listed ? "listed" : "hidden"}
			</Badge>
			<Text size="sm" c="dimmed">
				Being listed lets linked instances see this agent's card. It grants no access. Your own instances can see it regardless.
			</Text>
			<NativeSelect
				label="Linked instances see it"
				value={setting}
				disabled={save.isPending}
				data={[
					{ value: "default", label: `As the default says (${listedDefault ? "listed" : "hidden"})` },
					{ value: "listed", label: "Listed" },
					{ value: "hidden", label: "Hidden" },
				]}
				onChange={event =>
					setSetting(event.currentTarget.value === "listed" ? "listed" : event.currentTarget.value === "hidden" ? "hidden" : "default")
				}
			/>
			<Textarea
				label="Description on its card"
				autosize
				minRows={2}
				maxLength={DESCRIPTION_MAX}
				value={description}
				disabled={save.isPending}
				placeholder="What this agent does and what to ask it, for someone on another instance."
				onChange={event => setDescription(event.currentTarget.value)}
			/>
			<Group gap="xs" align="flex-start">
				<Button size="xs" disabled={unchanged} loading={save.isPending} onClick={() => save.mutate()}>
					Save
				</Button>
				<AddressButton principal={card.principal.id} label="Copy address" />
			</Group>
			<Failure error={save.error} />
		</Stack>
	);
}
