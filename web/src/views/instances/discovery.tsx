/** What other instances may discover of this one: which principals are listed, and their cards. */
import type { DiscoveryCard } from "@know/protocol";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useKnowd } from "../../knowd.tsx";
import { Problem, QueryNote } from "../../ui.tsx";
import { AddressButton } from "./parts.tsx";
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
		<div className="instances-part">
			<section>
				<h3>Addresses</h3>
				<p className="hint">
					An address grants nothing: whoever uses it asks, and you decide under Linked instances. Each agent below has an
					address of its own; for a link that carries access, create an invite.
				</p>
				<div className="actions">
					<AddressButton label="Copy this instance's address" />
				</div>
			</section>
			<section>
				<h3>Discoverable agents</h3>
				<p className="hint">
					Being listed lets linked instances see an agent's card (its handle, the description here, whether it is connected and
					what it is doing) and ask to contact it. It grants nothing: contact still needs a grant or your answer. One of your
					own instances sees every agent whatever is set here.
				</p>
				{listedDefault !== undefined && (
					<fieldset>
						<legend>Agents without a setting of their own are</legend>
						<label className="choice">
							<input
								type="radio"
								name="instances-listed-default"
								checked={!listedDefault}
								disabled={setDefault.isPending}
								onChange={() => setDefault.mutate(false)}
							/>
							hidden from linked instances unless set otherwise
						</label>
						<label className="choice">
							<input
								type="radio"
								name="instances-listed-default"
								checked={listedDefault}
								disabled={setDefault.isPending}
								onChange={() => setDefault.mutate(true)}
							/>
							listed unless set otherwise
						</label>
					</fieldset>
				)}
				<Problem error={setDefault.error} />
				<QueryNote query={discovery} empty={cards.length === 0 && "This instance has no principals to list yet."} />
				<ul className="cards">
					{cards.map(card => (
						<li key={card.principal.id}>
							{/* Keyed by what is stored, so the fields start from it again once a change is saved. */}
							<CardRow key={`${card.listed} ${card.description ?? ""}`} card={card} listedDefault={listedDefault ?? false} />
						</li>
					))}
				</ul>
			</section>
		</div>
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
		<article className="card">
			<div className="byline">
				<span className="who mono">{card.principal.handle}</span>
				<span className={listed ? "pill online" : "pill offline"}>{listed ? "listed" : "hidden"}</span>
			</div>
			<label>
				Linked instances see it
				<select
					value={setting}
					onChange={event => setSetting(event.target.value === "listed" ? "listed" : event.target.value === "hidden" ? "hidden" : "default")}
				>
					<option value="default">As the default says ({listedDefault ? "listed" : "hidden"})</option>
					<option value="listed">Listed</option>
					<option value="hidden">Hidden</option>
				</select>
			</label>
			<label>
				Description on its card
				<textarea
					rows={2}
					maxLength={DESCRIPTION_MAX}
					value={description}
					onChange={event => setDescription(event.target.value)}
					placeholder="What this agent does and what to ask it, for someone on another instance."
				/>
			</label>
			<div className="actions">
				<button type="button" disabled={unchanged || save.isPending} onClick={() => save.mutate()}>
					Save
				</button>
				<AddressButton principal={card.principal.id} label="Copy address" />
			</div>
			<Problem error={save.error} />
		</article>
	);
}
