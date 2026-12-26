// Test cleanup that never kills somebody else's process. A pid kept until a test ends can belong to
// a different process by then: macOS hands pids out again once its counter wraps, and the full suite
// (twice in parallel) wraps it within minutes. Killing a stored pid, or its group, then took down
// another test's durable worker, whose run ended `blocked` (executor_needs_decision: owner gone, no
// result). Record a process's identity (birth time and process group) when its pid is learned;
// at cleanup it is killed only while that same process is still alive.
import { execFileSync } from "node:child_process";

import {
	captureProcessIdentity,
	verifyProcessIdentity,
} from "../../dist/runtime/process-identity.js";

const tracked = new Map();

/** Remember `pid`'s identity now, while it is the process the test started (never throws). */
export function trackProcess(pid) {
	if (!Number.isInteger(pid) || pid <= 0 || tracked.has(pid)) return;
	tracked.set(
		pid,
		captureProcessIdentity(pid).catch(() => undefined),
	);
}

/**
 * SIGKILL `pid` (with `group`, its whole process group) if it is still the process recorded by
 * `trackProcess`. Return true only if the original process is gone or was signalled. An
 * inconclusive check keeps the original identity for a later cleanup; never adopt a new owner.
 */
export async function killTrackedProcess(pid, { group = false } = {}) {
	const recorded = tracked.get(pid);
	const identity = await recorded;
	if (!identity) return false;
	let state = await verifyProcessIdentity(identity);
	for (let retry = 1; state === "unknown" && retry <= 2; retry++) {
		await new Promise((done) => setTimeout(done, retry * 100));
		state = await verifyProcessIdentity(identity);
	}
	if (state === "unknown" || tracked.get(pid) !== recorded) return false;
	if (state === "alive") {
		try {
			process.kill(group ? -identity.processGroupId : identity.pid, "SIGKILL");
		} catch (error) {
			if (group) return killTrackedProcess(pid);
			if (error.code !== "ESRCH") return false;
		}
	}
	tracked.delete(pid);
	return true;
}

/** SIGKILL a child of this process (its group with `group`) only if Node has not seen it exit. */
export function killLiveChild(child, { group = false } = {}) {
	if (
		child?.pid === undefined ||
		child.exitCode !== null ||
		child.signalCode !== null
	)
		return;
	try {
		process.kill(group ? -child.pid : child.pid, "SIGKILL");
	} catch {
		try {
			process.kill(child.pid, "SIGKILL");
		} catch {
			// Exited meanwhile.
		}
	}
}

/** The command line of `pid` now (`ps`), or undefined when no such process (never throws). */
export function processCommand(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		const text = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return text === "" ? undefined : text;
	} catch {
		return undefined;
	}
}

/**
 * SIGKILL `pid` (its group with `group`) only while its command line still contains `needle`
 * (e.g. the unique path of a stub CLI). For pids known only from a log written by the process
 * itself: a stub killed by a test never logs its exit, so its pid stays "running" in the log and
 * may belong to another process by cleanup time. Never throws.
 */
export function killIfCommandMatches(pid, needle, { group = false } = {}) {
	const command = processCommand(pid);
	if (command === undefined || !command.includes(needle)) return false;
	try {
		// Still our process, so its group (when it leads one) is still its own.
		process.kill(group ? -pid : pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			return false;
		}
	}
	return true;
}
