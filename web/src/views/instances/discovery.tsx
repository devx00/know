/** The default for agents without their own discovery setting. */
import { Radio, Stack, Text } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useKnowd } from "../../knowd.tsx";
import { Part } from "../config/parts.tsx";
import { Failure } from "../people/parts.tsx";
import { QueryState } from "../tasks/parts.tsx";
import { useDiscovery, useInstancesChanged } from "./queries.ts";

export function Discovery() {
	const { connection } = useKnowd();
	const changed = useInstancesChanged();
	const discovery = useDiscovery();
	const setDefault = useMutation({
		mutationFn: (listed: boolean) => connection.request({ op: "discovery.set", listed }),
		onSuccess: () => changed(),
	});
	const listedDefault = discovery.data?.listed_default;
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
			<QueryState query={discovery} />
			<Text size="sm" c="dimmed">
				Change an individual local agent's listing and description from its menu in the Directory.
			</Text>
		</Part>
	);
}
