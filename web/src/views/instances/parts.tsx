/** Small pieces the parts of the Instances section share. */
import { count } from "../../format.ts";

const ID_SHOWN = 10;

/** An instance id cut to its start, which `PeerRef` also accepts; show the whole id in a `title`. */
export function shortId(id: string): string {
	return id.length > ID_SHOWN ? `${id.slice(0, ID_SHOWN)}…` : id;
}

/** A duration in its two largest units: "1 hour", "2 days 4 hours". */
export function durationWords(seconds: number): string {
	const minutes = Math.max(1, Math.round(seconds / 60));
	if (minutes < 60) return count(minutes, "minute");
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 === 0 ? count(hours, "hour") : `${count(hours, "hour")} ${count(minutes % 60, "minute")}`;
	const days = Math.floor(hours / 24);
	return hours % 24 === 0 ? count(days, "day") : `${count(days, "day")} ${count(hours % 24, "hour")}`;
}
