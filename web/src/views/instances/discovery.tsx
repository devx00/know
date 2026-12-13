/** What other instances may discover of this one: which principals are listed, and their cards. */
import { Badge, Button, Card, Group, NativeSelect, Radio, Stack, Text, Textarea } from "@mantine/core";
import type { DiscoveryCard } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useKnowd } from "../../knowd.tsx";
import { AddressButton, Part } from "../config/parts.tsx";
import { Failure } from "../people/parts.tsx";
import { QueryState } from "../tasks/parts.tsx";
import { useDiscovery, useInstancesChanged } from "./queries.ts";

const DESCRIPTION_MAX = 500;

type Setting = "default" | "listed" | "hidden";

export function Discovery() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const discovery = useDiscovery();
	const setDefault = useMutation({
		mutationFn: (listed: boolean) => connection.request({ op: "discovery.set", listed }),
		onSuccess: () => changed(),
	});
	const listedDefault = discovery.data?.listed_default;
	const cards = discovery.data?.cards ?? [];
	return (
		<Part
			title="Discoverable agents"
			intro="Being listed lets linked instances see an agent's card (its handle, the description here, whether it is connected and what it is doing) and ask to contact it. It grants nothing: contact still needs a grant or your answer. One of your own instances sees every agent whatever is set here."
		>
			{listedDefault !== undefined && (
				<Radio.Group
					label="Agents without a setting of their own are"
					value={listedDefault ? "listed" : "hidden"}
					onChange={value => setDefault.mutate(value === "listed")}
				>
					<Stack gap={4} mt={4}>
						<Radio value="hidden" label="hidden from linked instances unless set otherwise" disabled={setDefault.isPending} />
						<Radio value="listed" label="listed unless set otherwise" disabled={setDefault.isPending} />
					</Stack>
				</Radio.Group>
			)}
			<Failure error={setDefault.error} />
			<QueryState query={discovery} empty={cards.length === 0 && "This instance has no principals to list yet."} />
			<Stack gap="sm">
				{cards.map(card => (
					// Keyed by what is stored, so the fields start from it again once a change is saved.
					<CardRow
						key={`${card.principal.id} ${card.listed} ${card.description ?? ""}`}
						card={card}
						listedDefault={listedDefault ?? false}
					/>
				))}
			</Stack>
		</Part>
	);
}

function CardRow({ card, listedDefault }: { card: DiscoveryCard; listedDefault: boolean }) {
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
		<Card withBorder padding="sm">
			<Stack gap="xs">
				<Group gap="xs">
					<Text size="sm" fw={700} ff="monospace">
						{card.principal.handle}
					</Text>
					<Badge size="sm" color={listed ? "green" : "gray"}>
						{listed ? "listed" : "hidden"}
					</Badge>
				</Group>
				<NativeSelect
					label="Linked instances see it"
					w={320}
					value={setting}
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
		</Card>
	);
}
