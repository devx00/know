/** The right pane while messages are searched: in every conversation, or in the open one. */
import type { ChannelSummary } from "@know/protocol";
import { Anchor, Box, Button, Group, NativeSelect, Paper, Stack, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { useState } from "react";
import { preview } from "../../boundary.tsx";
import { useMessageSearch } from "../../data.ts";
import { count, fullTime, shortTime } from "../../format.ts";
import { accessHref, entryHref, go, taskHref } from "../../route.ts";
import { QueryState } from "../tasks/parts.tsx";
import { ConversationAvatar, conversationTitle, principalLabel, RoleText, unknownTitle } from "./people.tsx";
import { type ChannelsPlace, channelsHref, conversationHref } from "./place.ts";
import { SharedTitle } from "./share.tsx";

/** The most `channel.search` takes. */
const TEXT_MAX = 500;

export function SearchPane({ place, channels, me }: { place: ChannelsPlace; channels: readonly ChannelSummary[]; me: string | null }) {
	const open = channels.find(summary => summary.name === place.channel);
	const openTitle = place.channel === null ? null : open ? conversationTitle(open, me) : unknownTitle(place.channel);
	return (
		<>
			<Stack
				component="header"
				gap="xs"
				px="md"
				py="xs"
				style={{ flex: "none", borderBottom: "1px solid var(--mantine-color-default-border)" }}
			>
				<Group gap="sm" wrap="nowrap">
					<Title order={3} fz="md" flex={1} style={{ minWidth: 0 }}>
						Search messages
					</Title>
					<Button variant="subtle" size="compact-sm" component="a" href={conversationHref(place, place.channel)}>
						Close search
					</Button>
				</Group>
				{/* Keyed by what is applied, so back and forward reset what is typed to what is shown. */}
				<SearchForm key={channelsHref(place)} place={place} openTitle={openTitle} />
			</Stack>
			{place.q === "" ? (
				<Text size="sm" c="dimmed" ta="center" m="auto" p="xl" maw={420}>
					Search the messages of {place.here && openTitle !== null ? openTitle : "every conversation, topic and direct"}.
				</Text>
			) : (
				<Results place={place} channels={channels} me={me} />
			)}
		</>
	);
}

/** `openTitle`: what the open conversation is called; null with none open. */
function SearchForm({ place, openTitle }: { place: ChannelsPlace; openTitle: string | null }) {
	const [text, setText] = useState(place.q);
	const [here, setHere] = useState(place.here);
	return (
		<Group
			component="form"
			gap="xs"
			wrap="wrap"
			align="flex-end"
			onSubmit={(event: React.FormEvent) => {
				event.preventDefault();
				go(channelsHref({ ...place, search: true, q: text.trim(), here }));
			}}
		>
			<TextInput
				type="search"
				flex="1 1 200px"
				value={text}
				onChange={event => setText(event.currentTarget.value)}
				placeholder="Words in a message"
				aria-label="Search messages"
				maxLength={TEXT_MAX}
				// The pane was opened to type in this.
				autoFocus={place.q === ""}
			/>
			{openTitle !== null && (
				<NativeSelect
					flex="0 1 220px"
					value={here ? "here" : "all"}
					onChange={event => setHere(event.currentTarget.value === "here")}
					aria-label="Where to search"
					data={[
						{ value: "all", label: "Every conversation" },
						{ value: "here", label: `Only ${openTitle}` },
					]}
				/>
			)}
			<Button type="submit" disabled={text.trim() === ""}>
				Search
			</Button>
		</Group>
	);
}

function Results({ place, channels, me }: { place: ChannelsPlace; channels: readonly ChannelSummary[]; me: string | null }) {
	const results = useMessageSearch(place.q, place.here ? place.channel : null);
	const messages = results.data ?? [];
	return (
		<Box flex={1} px="md" py="sm" style={{ minHeight: 0, overflow: "auto" }}>
			<QueryState query={results} empty={messages.length === 0 && "No messages match."} />
			{messages.length > 0 && (
				<Text size="xs" c="dimmed" mb="xs">
					{count(messages.length, "message")}, best match first.
				</Text>
			)}
			<Stack gap="xs">
				{messages.map(message => {
					const summary = channels.find(known => known.name === message.channel);
					const by = message.created_by;
					return (
						<Paper key={message.id} withBorder p="xs">
							<Stack gap={3}>
								<Group gap="xs" wrap="nowrap" align="center">
									{summary && <ConversationAvatar summary={summary} me={me} size={24} />}
									<Anchor href={conversationHref(place, message.channel)} fw={600} truncate="end" flex={1} style={{ minWidth: 0 }}>
										{summary ? conversationTitle(summary, me) : unknownTitle(message.channel)}
									</Anchor>
									<Tooltip label={fullTime(message.created_at)} withArrow openDelay={400}>
										<Text component="time" dateTime={message.created_at} size="xs" c="dimmed" style={{ flex: "none" }}>
											{shortTime(message.created_at)}
										</Text>
									</Tooltip>
								</Group>
								<Group gap={6} align="baseline" wrap="wrap">
									<Text size="sm" fw={600}>
										{by.id === me ? "You" : principalLabel(by)}
									</Text>
									{by.id !== me && <RoleText principal={by} me={me} />}
								</Group>
								<Text size="sm" lineClamp={6} style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
									{message.body === "" && message.entry !== null ? <SharedTitle id={message.entry} /> : preview(message.body)}
								</Text>
								<Group gap="md" wrap="wrap">
									<Anchor size="xs" href={conversationHref(place, message.channel)}>
										Open the conversation
									</Anchor>
									{message.task !== null && (
										<Anchor size="xs" href={taskHref(message.task)}>
											Open the task
										</Anchor>
									)}
									{message.entry !== null && (
										<Anchor size="xs" href={entryHref(message.entry)}>
											Open the entry
										</Anchor>
									)}
									{message.request !== null && (
										<Anchor size="xs" href={accessHref(message.request)}>
											Open the access request
										</Anchor>
									)}
								</Group>
							</Stack>
						</Paper>
					);
				})}
			</Stack>
		</Box>
	);
}
