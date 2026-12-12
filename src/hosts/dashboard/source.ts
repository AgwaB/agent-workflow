// WP43: a dashboard is a host, not a second run store or scheduler.
import {
	logsAction,
	resumeAction,
	showAction,
	statusAction,
	stopAction,
	type HostApiContext,
	type LogsRequest,
	type LogsTask,
} from "../api.js";
import { runListSnapshots } from "../runs.js";
import { taskActivityAction } from "../logs.js";
import { hostTextRedactor } from "../redaction.js";
import type { RunReport } from "../run-artifacts.js";
import {
	projectRun,
	projectRunSummary,
	type DashboardRun,
	type DashboardRunSummary,
} from "./projection.js";
import { type DashboardTaskResult, readTaskResult } from "./task-result.js";
import { attachTaskTexts } from "./task-text.js";

export interface DashboardActionResult {
	outcome: string;
	status: string;
	text: string;
	pending?: boolean;
	interruptedTaskIds?: string[];
	resetTaskIds?: string[];
}
export interface DashboardProjectCounts {
	running: number;
	needsAttention: number;
	lastActivity: string | null;
}
export interface DashboardSource {
	/** Cheap overview/liveness without task logs or per-run detail. */
	counts?(): Promise<DashboardProjectCounts>;
	listRuns(options?: { poll?: boolean }): Promise<DashboardRunSummary[]>;
	run(runId: string): Promise<DashboardRun | undefined>;
	taskLogs(
		runId: string,
		taskId: string,
		options: Pick<LogsRequest, "stream" | "lines">,
	): Promise<LogsTask | undefined>;
	report(runId: string): Promise<RunReport | undefined>;
	/** 2026-11-23: one agent's latest activity (task-activity-feed.ts); absent: not offered. */
	taskActivity?(
		runId: string,
		taskId: string,
	): Promise<Awaited<ReturnType<typeof taskActivityAction>>>;
	/** A finished task's digest, analysis, refs and control (2026-11-03); absent: not offered. */
	taskResult?(
		runId: string,
		taskId: string,
	): Promise<DashboardTaskResult | undefined>;
	stop(runId: string): Promise<DashboardActionResult>;
	resume(runId: string): Promise<DashboardActionResult>;
}

/** Apply host redaction to string values, not JSON syntax (messages can contain quotes/newlines). */
export function redactDashboardData<T>(
	value: T,
	redact: (text: string) => string,
): T {
	if (typeof value === "string") return redact(value) as T;
	if (Array.isArray(value))
		return value.map((item) => redactDashboardData(item, redact)) as T;
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				redactDashboardData(item, redact),
			]),
		) as T;
	return value;
}

// Only live polls may reuse completed, redacted rows. Explicit reads are always fresh.
// Revisit even unchanged records for independently updated report and task artifacts.
const COMPLETED_ROW_TTL_MS = 10_000;
interface CompletedRow {
	version: string;
	expires: number;
	summary: DashboardRunSummary;
}

export function hostApiDashboardSource(ctx: HostApiContext): DashboardSource {
	let completed = new Map<string, CompletedRow>();
	const redact = hostTextRedactor(ctx.env ?? process.env);
	const safe = <T>(data: T) => redactDashboardData(data, redact);
	const detail = async (runId: string) => {
		const [status, shown] = await Promise.all([
			statusAction(ctx, { runId, boundedArtifacts: true, snapshot: true }),
			showAction(ctx, {
				ref: runId,
				includeTaskLogs: true,
				includeTask: true,
				snapshot: true,
			}),
		]);
		if (
			!status.data.run ||
			status.data.run.runId !== runId ||
			shown.data.kind !== "run" ||
			shown.data.run.runId !== runId
		)
			return undefined;
		return { run: status.data.run, shown: shown.data };
	};
	return {
		async counts() {
			const runs = (
				(await statusAction(ctx, { snapshot: true })).data.runs ?? []
			).filter((run) => !run.parentRunId);
			return {
				running: runs.filter(
					(run) => run.status === "running" || run.status === "blocked",
				).length,
				needsAttention: runs.filter(
					(run) =>
						run.status === "blocked" ||
						run.status === "failed" ||
						run.taskSummary.failed > 0,
				).length,
				lastActivity:
					runs
						.map((run) => run.updatedAt)
						.sort()
						.at(-1) ?? null,
			};
		},
		async listRuns({ poll = false } = {}) {
			const now = Date.now();
			const next = new Map<string, CompletedRow>();
			const versions = new Map<string, string>();
			const runs: DashboardRunSummary[] = [];
			const snapshots = runListSnapshots(ctx, (runId, info) => {
				const version = [
					info.dev,
					info.ino,
					info.size,
					info.mtimeMs,
					info.ctimeMs,
				].join(":");
				const cached = poll ? completed.get(runId) : undefined;
				if (cached && cached.version === version && cached.expires > now) {
					next.set(runId, cached);
					runs.push(structuredClone(cached.summary));
					return true;
				}
				versions.set(runId, version);
				return false;
			});
			for await (const { run, shown } of snapshots) {
				const summary = safe(projectRunSummary(run, shown));
				runs.push(summary);
				if (run.status === "completed")
					next.set(run.runId, {
						version: versions.get(run.runId)!,
						expires: now + COMPLETED_ROW_TTL_MS,
						summary: structuredClone(summary),
					});
			}
			completed = next;
			return runs.sort(
				(a, b) =>
					b.createdAt.localeCompare(a.createdAt) ||
					a.runId.localeCompare(b.runId),
			);
		},
		async run(runId) {
			const data = await detail(runId);
			if (!data) return undefined;
			const projected = projectRun(data.run, data.shown);
			// Titles and one-line results are a convenience: a failed read leaves the ids in place.
			await attachTaskTexts(
				ctx.cwd,
				data.shown.run.tasks,
				projected.tasks,
			).catch(() => undefined);
			return safe(projected);
		},
		async taskLogs(runId, taskId, options) {
			return safe(
				(
					await logsAction(ctx, {
						runId,
						task: taskId,
						...options,
						snapshot: true,
					})
				).data.tasks[0],
			);
		},
		async taskActivity(runId, taskId) {
			const feed = await taskActivityAction(ctx, { runId, task: taskId });
			return feed === undefined ? undefined : safe(feed);
		},
		async taskResult(runId, taskId) {
			const data = await detail(runId);
			const record = data?.shown.run.tasks.find(
				(task) => task.taskId === taskId,
			);
			if (!record) return undefined;
			const result = await readTaskResult(ctx.cwd, record);
			return result === undefined ? undefined : safe(result);
		},
		async report(runId) {
			const shown = await showAction(ctx, {
				ref: runId,
				includeReport: true,
				snapshot: true,
			});
			return shown.data.kind === "run" ? safe(shown.data.report) : undefined;
		},
		async stop(runId) {
			const result = await stopAction(ctx, { runId });
			return safe({
				outcome: result.outcome,
				status: result.data.status,
				pending: result.data.pending,
				interruptedTaskIds: result.data.interruptedTaskIds,
				text: result.text,
			});
		},
		async resume(runId) {
			const result = await resumeAction(ctx, { runId, detach: true });
			return safe({
				outcome: result.outcome,
				status: result.data.status,
				resetTaskIds: result.data.resetTaskIds,
				text: result.text,
			});
		},
	};
}
