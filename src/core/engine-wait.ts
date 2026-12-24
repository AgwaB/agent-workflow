import { interruptRunIfDriverLost } from "./driver-lost.js";
import { workflowTaskRunner } from "./task-launch.js";
import { formatApproxDuration } from "./run-estimates.js";
import {
	indexSupervisorErrorPath,
	readRunRecord,
	supervisorPath,
	withRunLease,
	writeJsonAtomic,
} from "./store.js";
import type { WorkflowRunRecord } from "./types.js";

const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const MAX_WAIT_TIMEOUT_MS = 14_400_000;
export const POLL_INTERVAL_MS = 1_000;

/**
 * `observer`: a reader (`status`, `show`, `logs`) refreshes the run but is not its driver, so its
 * lease leaves `supervisor.json` alone. Otherwise every read would stamp a fresh heartbeat and
 * the pid of the reading process, and a run whose driver died would look driven for as long as
 * something keeps reading it. An observer read is also where a run whose driver is clearly dead
 * (`interruptRunIfDriverLost`) becomes `interrupted`; drivers never convert.
 */
export async function refreshRun(
	cwd: string,
	runIdOrPrefix: string,
	options: { observer?: boolean } = {},
): Promise<WorkflowRunRecord> {
	const current = await readRunRecord(cwd, runIdOrPrefix);
	const refreshed = await withRunLease(
		cwd,
		current.runId,
		async () => {
			const run = await readRunRecord(cwd, current.runId);
			return workflowTaskRunner().refreshRun(cwd, run);
		},
		options,
	);
	const latest = refreshed ?? current;
	if (!options.observer) return latest;
	return (await interruptRunIfDriverLost(cwd, latest)) ?? latest;
}

export function hasActiveSchedulerWork(
	run: Pick<WorkflowRunRecord, "status" | "taskSummary">,
): boolean {
	return (
		run.status === "running" ||
		run.taskSummary.running > 0 ||
		run.taskSummary.pending > 0
	);
}

export function shouldWatchRun(
	run: Pick<WorkflowRunRecord, "status" | "taskSummary">,
): boolean {
	return hasActiveSchedulerWork(run);
}

export function schedulerPollDelayMs(
	run: Pick<WorkflowRunRecord, "tasks">,
	remainingMs: number,
	nowMs = Date.now(),
): number {
	let delayMs = Math.max(0, Math.min(POLL_INTERVAL_MS, remainingMs));
	for (const task of run.tasks) {
		if (task.status !== "pending") continue;
		const value = task.launchRetry?.nextEligibleAt;
		if (typeof value !== "string") continue;
		const deadlineMs = Date.parse(value);
		if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) continue;
		delayMs = Math.min(delayMs, Math.max(1, Math.ceil(deadlineMs - nowMs)));
	}
	return delayMs;
}

export function isRefreshPollAggregateError(
	error: unknown,
): error is AggregateError {
	return error instanceof AggregateError;
}

/**
 * The run lease went to another supervisor (for example, the process stalled past LEASE_STALE_MS
 * before this holder's first heartbeat was published). The run is not affected: as a busy lease.
 */
export function isLostRunLeaseError(error: unknown): boolean {
	return (
		error instanceof Error &&
		/^(Lost supervisor lease|Could not restore reclaimed lock)\b/.test(
			error.message,
		)
	);
}

export async function refreshRunOrRecordPollError(
	cwd: string,
	runIdOrPrefix: string,
	fallbackRun?: WorkflowRunRecord,
): Promise<WorkflowRunRecord> {
	try {
		return await refreshRun(cwd, runIdOrPrefix);
	} catch (error) {
		if (isLostRunLeaseError(error))
			return await readRunRecord(cwd, runIdOrPrefix);
		if (!isRefreshPollAggregateError(error)) throw error;
		const run = fallbackRun ?? (await readRunRecord(cwd, runIdOrPrefix));
		await recordSupervisorError(cwd, run.runId, error);
		return run;
	}
}

/**
 * Wait-timeout message. Messaging only: the run keeps progressing via the
 * in-session/detached supervisor after this error is thrown. Includes elapsed
 * wall time without deriving expectations from prior runs.
 */
export async function stillRunningAfterWaitMessage(
	run: WorkflowRunRecord,
	timeoutMs: number,
): Promise<string> {
	const createdAtMs = Date.parse(run.createdAt);
	const elapsed = formatApproxDuration(
		Number.isFinite(createdAtMs) ? Date.now() - createdAtMs : timeoutMs,
	);
	return `Workflow run ${run.runId} still running (${elapsed} elapsed) after ${timeoutMs}ms wait — will keep supervising; check agent-workflow status ${run.runId} (Pi: /aw status ${run.runId})`;
}

export async function recordSupervisorError(
	cwd: string,
	runId: string,
	error: unknown,
): Promise<void> {
	const file =
		runId === "index"
			? indexSupervisorErrorPath(cwd)
			: supervisorPath(cwd, runId);
	await writeJsonAtomic(file, {
		schemaVersion: 1,
		status: "error",
		runId,
		pid: process.pid,
		updatedAt: new Date().toISOString(),
		error: error instanceof Error ? error.message : String(error),
	}).catch(() => undefined);
}

export function clampTimeout(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value))
		return DEFAULT_WAIT_TIMEOUT_MS;
	return Math.max(
		POLL_INTERVAL_MS,
		Math.min(MAX_WAIT_TIMEOUT_MS, Math.floor(value)),
	);
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
