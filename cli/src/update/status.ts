import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const OUTCOMES = ["checking", "up-to-date", "installed", "failed", "cancelled"] as const;
const LIMIT = 4096;

export type Attempt = {
	checkedAt: string;
	finishedAt: string | null;
	mode: "automatic" | "manual";
	outcome: typeof OUTCOMES[number];
	release: string | null;
	error: string | null;
};

type ReadStatus = { attempt: Attempt | null; recordError: string | null };
function filename(target: string): string { return `${target}.update-status.json`; }

function boundedMessage(message: string): string {
	return message.replace(/https?:\/\/[^\s]+/gi, "[URL]").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 400);
}

function validTime(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function readAttempt(target: string): ReadStatus {
	try {
		const fd = openSync(filename(target), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > LIMIT || stat.size <= 0) throw new Error("Invalid status file.");
			const data = Buffer.alloc(LIMIT + 1);
			let length = 0;
			while (length < data.length) {
				const count = readSync(fd, data, length, data.length - length, null);
				if (!count) break;
				length += count;
			}
			if (length > LIMIT) throw new Error("Invalid status file.");
			const v = JSON.parse(data.toString("utf8", 0, length)) as Attempt & { schema?: unknown };
			if (v?.schema !== 1 || !validTime(v.checkedAt) ||
				(v.finishedAt !== null && !validTime(v.finishedAt)) ||
				(v.mode !== "automatic" && v.mode !== "manual") || !OUTCOMES.includes(v.outcome) ||
				(v.release !== null && (typeof v.release !== "string" || !/^v\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(v.release))) ||
				(v.error !== null && typeof v.error !== "string")) throw new Error("Invalid status file.");
			const { checkedAt, finishedAt, mode, outcome, release, error } = v;
			return { attempt: { checkedAt, finishedAt, mode, outcome, release, error: error === null ? null : boundedMessage(error) }, recordError: null };
		} finally { closeSync(fd); }
	} catch (err) {
		return { attempt: null, recordError: (err as NodeJS.ErrnoException).code === "ENOENT" ? null : "Could not read the last update result." };
	}
}

export async function recordAttempt(target: string, attempt: Attempt): Promise<void> {
	let temp: string | undefined;
	try {
		temp = await mkdtemp(join(dirname(target), ".know-status-"));
		const path = join(temp, "status.json");
		const error = attempt.error === null ? null : boundedMessage(attempt.error);
		await writeFile(path, JSON.stringify({ schema: 1, ...attempt, error }) + "\n", { flag: "wx", mode: 0o600 });
		await rename(path, filename(target));
	} catch {
		// Local diagnostics must not prevent an update or hide the original update error.
	} finally {
		if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
	}
}
