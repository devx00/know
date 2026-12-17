import { closeSync, constants, existsSync, fsyncSync, lstatSync, statSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { link, mkdtemp, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { download, findUpdate, RELEASE_KEY, TARGETS, type Target, VERSION } from "./release.ts";
import { type Attempt, readAttempt, recordAttempt } from "./status.ts";

function managed(): string {
	const target = join(homedir(), ".local", "bin", "know");
	if (!RELEASE_KEY) throw new Error("This build does not contain the official release key.");
	if (!process.getuid || process.execPath !== target) throw new Error("Updates require a standalone binary installed at ~/.local/bin/know.");
	for (const path of [target, dirname(target), dirname(dirname(target))]) {
		const stat = lstatSync(path);
		if (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0 ||
			(path === target ? !stat.isFile() : !stat.isDirectory())) {
			throw new Error("Managed install must use user-owned, non-symlink paths not writable by other users.");
		}
	}
	return target;
}

function marker(target: string): string { return `${target}.auto-update`; }
function stamp(target: string): string { return `${target}.update-checked`; }
function due(target: string): boolean {
	try {
		const checked = Number(readFileSync(stamp(target), "utf8"));
		const now = Date.now();
		return !Number.isFinite(checked) || checked > now || now - checked >= 86_400_000;
	} catch { return true; }
}

export function setAuto(enabled: boolean): void {
	const file = marker(managed());
	if (enabled) {
		if (existsSync(file)) return;
		writeFileSync(file, "", { flag: "wx", mode: 0o600 });
	} else {
		try { unlinkSync(file); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
	}
}

export function updateStatus() {
	let target: string;
	try { target = managed(); }
	catch (err) {
		return {
			version: VERSION, managed: false as const,
			reason: err instanceof Error ? err.message : String(err),
		};
	}
	let previousAvailable = false;
	try { previousAvailable = lstatSync(`${target}.previous`).isFile(); } catch { /* no previous binary */ }
	return {
		version: VERSION, managed: true as const, autoUpdate: existsSync(marker(target)),
		previousAvailable, lockPresent: existsSync(`${target}.update-lock`), ...readAttempt(target),
	};
}

export function autoExecutable(): string | null {
	try {
		const target = managed();
		return existsSync(marker(target)) && due(target) ? target : null;
	} catch { return null; }
}

export async function replaceBinary(target: string, bytes: Uint8Array): Promise<void> {
	const work = await mkdtemp(join(dirname(target), ".know-update-"));
	const candidate = join(work, "know");
	try {
		const file = await open(candidate, "wx", 0o755);
		try {
			await file.writeFile(bytes);
			await file.chmod(0o755);
			await file.sync();
		} finally { await file.close(); }
		const previous = join(work, "previous");
		await link(target, previous);
		await rename(previous, `${target}.previous`);
		await rename(candidate, target);
	} finally { await rm(work, { recursive: true, force: true }).catch(() => {}); }
}

const started = (() => { try { return process.platform === "linux" ? statSync("/proc/self/exe") : statSync(process.execPath); } catch { return null; } })();

export async function installUpdate(auto = false): Promise<string | null> {
	const target = managed();
	const lock = `${target}.update-lock`;
	let fd: number;
	try { fd = openSync(lock, "wx", 0o600); }
	catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Another update is running. If it was interrupted, see docs/releases.md.");
		throw err;
	}
	let attempt: Attempt | null = null;
	try {
		// An invocation from the replaced inode must not perform an update against a stale version.
		const requested = lstatSync(target);
		if (!started || started.dev !== requested.dev || started.ino !== requested.ino) {
			throw new Error("Know was replaced. Run the installed binary again.");
		}
		if (auto && (!existsSync(marker(target)) || !due(target))) return null;
		attempt = {
			checkedAt: new Date().toISOString(), finishedAt: null, mode: auto ? "automatic" : "manual",
			outcome: "checking", release: null, error: null,
		};
		await recordAttempt(target, attempt);
		const check = openSync(stamp(target), constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
		try { writeFileSync(check, String(Date.now())); fsyncSync(check); } finally { closeSync(check); }
		const tag = await findUpdate();
		if (!tag) { attempt.outcome = "up-to-date"; return null; }
		attempt.release = tag;
		const platform = `${process.platform}-${process.arch}` as Target;
		if (!TARGETS.includes(platform)) throw new Error("No official release for this platform.");
		const bytes = await download(tag, platform, RELEASE_KEY);
		const latest = lstatSync(target);
		if (latest.dev !== requested.dev || latest.ino !== requested.ino || latest.mtimeMs !== requested.mtimeMs) {
			throw new Error("Know changed during the update. Run it again.");
		}
		if (auto && !existsSync(marker(target))) { attempt.outcome = "cancelled"; return null; }
		await replaceBinary(target, bytes);
		attempt.outcome = "installed";
		return tag;
	} catch (err) {
		if (attempt) {
			attempt.outcome = "failed";
			attempt.error = err instanceof Error ? err.message : String(err);
		}
		throw err;
	} finally {
		if (attempt) {
			attempt.finishedAt = new Date().toISOString();
			await recordAttempt(target, attempt);
		}
		closeSync(fd);
		unlinkSync(lock);
	}
}
