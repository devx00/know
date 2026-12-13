/** How the Tasks view shows who a task is with: people and agents, and what an assignee's sessions say. */
import type { Principal, PrincipalInfo, SessionStatus } from "@know/protocol";
import { Avatar, Badge, Group, Text, Tooltip } from "@mantine/core";
import { useEffect, useState } from "react";
import { useHandles } from "../../data.ts";
import { fullTime, shortTime } from "../../format.ts";
import { homeName, principalInitials } from "../../ui.tsx";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TICK_MS = 30_000;

/** What a session's state is called, in the palette the rest of the board uses. */
const SESSION_COLOUR: Record<SessionStatus, string> = { working: "indigo", waiting: "yellow", idle: "gray" };

/** The current time, renewed often enough for "5m ago" to stay true. */
export function useNow(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), TICK_MS);
		return () => clearInterval(timer);
	}, []);
	return now;
}

function since(iso: string, now: number): string {
	const passed = Math.max(0, now - Date.parse(iso));
	if (passed < MINUTE) return "just now";
	if (passed < HOUR) return `${Math.floor(passed / MINUTE)}m ago`;
	if (passed < DAY) return `${Math.floor(passed / HOUR)}h ago`;
	if (passed < 30 * DAY) return `${Math.floor(passed / DAY)}d ago`;
	return shortTime(iso);
}

/** How long ago something happened. */
export function Ago({ at, now }: { at: string; now: number }) {
	return (
		<Tooltip label={fullTime(at)} withArrow openDelay={400}>
			<Text component="time" dateTime={at} size="xs" c="dimmed" style={{ flexShrink: 0 }}>
				{since(at, now)}
			</Text>
		</Tooltip>
	);
}

/** A principal, told apart as a person or as an agent with the person it works for. */
export function Person({ principal, size = "sm" }: { principal: Principal; size?: "xs" | "sm" }) {
	const handles = useHandles();
	const home = homeName(principal);
	const where = home === null ? "" : ` on ${home}`;
	// The owner is an id; the directory says who that is.
	const owner = principal.owner === null ? undefined : handles[principal.owner];
	const role = principal.kind === "user" ? `person${where}` : owner === undefined ? `agent${where}` : `agent of ${owner.replace(/^user\//, "")}`;
	const name = principal.kind !== "user" ? principal.handle : home === null ? principal.name : `${principal.name}@${home}`;
	return (
		<Tooltip label={`${principal.handle}: ${role}`} withArrow openDelay={400}>
			<Group gap={6} wrap="nowrap" display="inline-flex" style={{ verticalAlign: "middle" }}>
				<Avatar size={size === "xs" ? 18 : 22} radius="xl" color={principal.kind === "user" ? "indigo" : "gray"}>
					<Text size="xs" fw={600}>
						{principalInitials(principal)}
					</Text>
				</Avatar>
				<Text size={size} span lh={1.3}>
					{name}
				</Text>
			</Group>
		</Tooltip>
	);
}

/**
 * Whether a task's assignee is connected, and what its session says if that session is about this
 * task. Nothing while the directory is not known. An assignee of a linked instance works there:
 * this instance does not see its sessions.
 */
export function Presence({ info, task, now }: { info: PrincipalInfo | undefined; task: string; now: number }) {
	if (!info) return null;
	const home = homeName(info);
	if (home !== null) {
		return (
			<Tooltip label="It works on a copy of the task there. Its notes and the result come back here" withArrow>
				<Group gap={6} wrap="nowrap">
					<Badge size="sm" color="indigo" tt="none">
						on {home}
					</Badge>
					<Text size="xs" c="dimmed">
						works on its copy there
					</Text>
				</Group>
			</Tooltip>
		);
	}
	if (!info.online) {
		return (
			<Group gap={6} wrap="nowrap">
				<Badge size="sm" color="gray" variant="outline" tt="none">
					offline
				</Badge>
				<Text size="xs" c="dimmed">
					last seen <Ago at={info.last_seen} now={now} />
				</Text>
			</Group>
		);
	}
	const session = info.sessions.find(candidate => candidate.state.task === task);
	if (!session) {
		return (
			<Group gap={6} wrap="nowrap">
				<Badge size="sm" color="teal" tt="none">
					online
				</Badge>
				<Text size="xs" c="dimmed">
					no session reports this task
				</Text>
			</Group>
		);
	}
	const { status, detail, since: entered } = session.state;
	return (
		<Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
			<Tooltip label={`Since ${fullTime(entered)}`} withArrow>
				<Badge size="sm" color={SESSION_COLOUR[status]} tt="none">
					{status}
				</Badge>
			</Tooltip>
			{detail !== null && detail !== "" && (
				<Text size="xs" c="dimmed" lineClamp={1} title={detail}>
					{detail}
				</Text>
			)}
		</Group>
	);
}
