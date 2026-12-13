/** How long a block lasts and why: the part every way of blocking a sender shares. */
import { NativeSelect, Stack, TextInput } from "@mantine/core";
import { durationWords } from "../instances/parts.tsx";
import { BLOCK_LASTS } from "./queries.ts";

const REASON_MAX = 500;

export interface BlockTerms {
	/** Seconds, as the select has them; empty for until lifted. */
	lasts: string;
	reason: string;
}

export const DAY_BLOCK: BlockTerms = { lasts: "86400", reason: "" };

/** `for_seconds` and `reason` as `block.create` and `inbox.dismiss` take them; unset ones left out. */
export function termsRequest(terms: BlockTerms): { for_seconds?: number; reason?: string } {
	const req: { for_seconds?: number; reason?: string } = {};
	if (terms.lasts !== "") req.for_seconds = Number(terms.lasts);
	if (terms.reason.trim() !== "") req.reason = terms.reason.trim();
	return req;
}

export function BlockTermsFields({ terms, onChange }: { terms: BlockTerms; onChange(next: BlockTerms): void }) {
	return (
		<Stack gap="sm">
			<NativeSelect
				label="For how long"
				value={terms.lasts}
				onChange={event => onChange({ ...terms, lasts: event.currentTarget.value })}
				data={[...BLOCK_LASTS.map(seconds => ({ value: String(seconds), label: durationWords(seconds) })), { value: "", label: "Until I lift it" }]}
			/>
			<TextInput
				label="Why (optional; kept with the block)"
				value={terms.reason}
				maxLength={REASON_MAX}
				onChange={event => onChange({ ...terms, reason: event.currentTarget.value })}
			/>
		</Stack>
	);
}
