import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { download, findUpdate, RELEASE_KEY, TARGETS, type Target, VERSION } from "./release.ts";
import { type Attempt, readAttempt, recordAttempt } from "./status.ts";

function managed(): string {
	const home = realpathSync(homedir());
	const target = join(home, ".local", "bin", "know");
	if (!RELEASE_KEY) throw new Error("This build does not contain the official release key.");
	if (!process.getuid || realpathSync(process.execPath) !== target) throw new Error("Updates require a standalone binary installed at ~/.local/bin/know.");
	for (const path of [home, dirname(dirname(target)), dirname(target), target]) {
		const stat = lstatSync(path);
		if (stat.uid !== process.getuid() || (path === target ? !stat.isFile() : !stat.isDirectory())) {
			throw new Error(`Updates need ${path} to be a ${path === target ? "file" : "directory"} of yours, not a symlink.`);
		}
		if ((stat.mode & 0o022) !== 0) throw new Error(`Updates need ${path} to be writable by you alone: chmod go-w "${path}"`);
	}
	return target;
}

function marker(target: string): string { return `${target}.auto-update`; }
function stamp(target: string): string { return `${target}.update-checked`; }
function autoEnabled(target: string): boolean {
	try {
		const st = lstatSync(marker(target));
		return st.isFile() && st.uid === process.getuid?.() && (st.mode & 0o022) === 0;
	} catch { return false; }
}

function due(target: string): boolean {
	try {
		const fd = openSync(stamp(target), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const st = fstatSync(fd);
			if (!st.isFile() || st.size <= 0 || st.size > 32) return true;
			const value = Buffer.alloc(33);
			const size = readSync(fd, value, 0, value.length, null);
			const digits = value.toString("utf8", 0, size);
			if (!/^\d{1,16}(?![\s\S])$/.test(digits)) return true;
			const checked = Number(digits);
			const now = Date.now();
			return !Number.isSafeInteger(checked) || checked > now || now - checked >= 86_400_000;
		} finally { closeSync(fd); }
	} catch { return true; }
}

async function noteCheck(target: string): Promise<void> {
	const work = await mkdtemp(join(dirname(target), ".know-check-"));
	try {
		const temp = join(work, "checked");
		await writeFile(temp, String(Date.now()), { flag: "wx", mode: 0o600 });
		// Replace the directory entry, not its referent (symlink, hardlink or FIFO).
		await rename(temp, stamp(target));
	} finally { await rm(work, { recursive: true, force: true }).catch(() => {}); }
}

export function setAuto(enabled: boolean): void {
	const target = managed();
	const file = marker(target);
	if (enabled) {
		if (autoEnabled(target)) return;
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
		version: VERSION, managed: true as const, autoUpdate: autoEnabled(target),
		previousAvailable, lockPresent: existsSync(`${target}.update-lock`), ...readAttempt(target),
	};
}

export function autoExecutable(): string | null {
	try {
		const target = managed();
		return autoEnabled(target) && due(target) ? target : null;
	} catch { return null; }
}

export async function replaceBinary(target: string, bytes: Uint8Array, stillAllowed = () => true): Promise<boolean> {
	const work = await mkdtemp(join(dirname(target), ".know-update-"));
	const candidate = join(work, "know");
	try {
		const file = await open(candidate, "wx", 0o755);
		try {
			await file.writeFile(bytes);
			await file.chmod(0o755);
			await file.sync();
		} finally { await file.close(); }
		// Check again after writing/fsyncing the candidate, immediately before the swap.
		if (!stillAllowed()) return false;
		const previous = join(work, "previous");
		linkSync(target, previous);
		renameSync(previous, `${target}.previous`);
		renameSync(candidate, target);
		return true;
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
		const parent = lstatSync(dirname(target));
		if (!started || started.dev !== requested.dev || started.ino !== requested.ino) {
			throw new Error("Know was replaced. Run the installed binary again.");
		}
		if (auto && (!autoEnabled(target) || !due(target))) return null;
		attempt = {
			checkedAt: new Date().toISOString(), finishedAt: null, mode: auto ? "automatic" : "manual",
			outcome: "checking", release: null, error: null,
		};
		await recordAttempt(target, attempt);
		await noteCheck(target);
		const tag = await findUpdate();
		if (!tag) { attempt.outcome = "up-to-date"; return null; }
		attempt.release = tag;
		const platform = `${process.platform}-${process.arch}` as Target;
		if (!TARGETS.includes(platform)) throw new Error("No official release for this platform.");
		const bytes = await download(tag, platform, RELEASE_KEY);
		const changed = await replaceBinary(target, bytes, () => {
			managed(); // Recheck ownership, file type and mode before mutating the install.
			const currentParent = lstatSync(dirname(target));
			const latest = lstatSync(target);
			if (currentParent.dev !== parent.dev || currentParent.ino !== parent.ino ||
				latest.dev !== requested.dev || latest.ino !== requested.ino ||
				latest.mtimeMs !== requested.mtimeMs || latest.size !== requested.size) {
				throw new Error("Know changed during the update. Run it again.");
			}
			return !auto || autoEnabled(target);
		});
		if (!changed) { attempt.outcome = "cancelled"; return null; }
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
