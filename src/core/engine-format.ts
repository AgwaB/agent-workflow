import { blockedActionsLabel, runBlockedActions } from "./blocked-actions.js";
// Unreported run cost is unknown, never zero; scheduled retries are not no-progress stalls.
// Task lines name each task's executor in mixed runs.
import { lstat } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { displayPathUnderHome } from "./home-dir.js";
import { formatProviderPauseLine } from "./provider-pause.js";
import {
	DEFAULT_COMMAND_HINTS,
	type WorkflowCommandHints,
} from "./command-hints.js";
import { readFileLinesBounded } from "./workflow-preview.js";

import {
	DRIVER_LOST_RUN_SENTENCE,
	isDriverLostRun,
} from "./run-stop-marking.js";
import { formatDynamicAuditSummary } from "./dynamic-audit.js";
import { buildDynamicToolResultBudgetMetrics } from "./dynamic-tool-result-budget-metrics.js";
import {
	hasActiveSchedulerWork,
	isRefreshPollAggregateError,
	recordSupervisorError,
	refreshRun,
} from "./engine-wait.js";
import {
	isMockRunProvenance,
	isTerminalWorkflowStatus,
	isWorkflowRunLeaseLive,
	LEASE_STALE_MS,
	finalStageTasks,
	listRunRecords,
	readFreshIndex,
	readIndex,
	readJson,
	readRunRecord,
	summarizeTaskFailureClasses,
	supervisorPath,
	updateIndex,
	workflowsRoot,
} from "./store.js";
import { summarizeWorkflowTelemetry } from "./workflow-artifacts.js";
import {
	buildWorkflowRunMetrics,
	type WorkflowObservedUsageMetrics,
} from "./workflow-metrics.js";
import type {
	WorkflowIndexRecord,
	WorkflowRunRecord,
	WorkflowSupervisorRecord,
	WorkflowTaskRunRecord,
} from "./types.js";

const LOG_LINES_DEFAULT = 80;
const LOG_LINES_MAX = 400;
const TERMINAL_CAPTURE_LAG_WARNING_MS = 2 * 60_000;

/** A running run counts as making no task progress after this long. */
export const TASK_PROGRESS_STALL_MS = 10 * 60_000;
/** Supervisor heartbeat older than 2x the lease-stale threshold is lost. */
const SUPERVISOR_HEARTBEAT_LOST_MS = 2 * LEASE_STALE_MS;

export interface WorkflowRunStallInfo {
	kind: "no-progress" | "heartbeat-lost";
	ageMs: number;
}

/**
 * Detects the two silent-stall shapes of a `running` run:
 * - `heartbeat-lost`: supervisor.json stopped updating (supervisor gone).
 * - `no-progress`: heartbeat is fresh (supervisor alive) but no task status
 *   has transitioned for TASK_PROGRESS_STALL_MS — liveness without progress.
 */
export function detectRunStall(
	run: Pick<WorkflowRunRecord, "status" | "createdAt">,
	supervisor: WorkflowSupervisorRecord | undefined,
	nowMs = Date.now(),
): WorkflowRunStallInfo | undefined {
	if (run.status !== "running" || !supervisor) return undefined;
	const heartbeatMs = parseIsoTimeMs(supervisor.updatedAt);
	if (heartbeatMs === undefined) return undefined;
	const heartbeatAgeMs = Math.max(0, nowMs - heartbeatMs);
	if (heartbeatAgeMs >= SUPERVISOR_HEARTBEAT_LOST_MS)
		return { kind: "heartbeat-lost", ageMs: heartbeatAgeMs };
	const progressCapable =
		supervisor.lastTaskTransitionAt !== undefined ||
		supervisor.taskStatusCounts !== undefined;
	if (!progressCapable) return undefined;
	const transitionMs =
		parseIsoTimeMs(supervisor.lastTaskTransitionAt) ??
		parseIsoTimeMs(run.createdAt);
	if (transitionMs === undefined) return undefined;
	const ageMs = Math.max(0, nowMs - transitionMs);
	if (ageMs < TASK_PROGRESS_STALL_MS) return undefined;
	return { kind: "no-progress", ageMs };
}

/** WP18b: a running run that only waits for the scheduled retry of one or more tasks. */
export interface WorkflowScheduledRetryWait {
	/** Earliest `launchRetry.nextEligibleAt` (ISO) of the waiting tasks. */
	at: string;
	retryAfterMs: number;
	/** `launchRetry.reason`/`message` of the task retried first. */
	reason?: string;
	message?: string;
	taskIds: string[];
}

/**
 * WP18b (live 4, open problem 5): the run is `running`, no task is running, and every pending task
 * whose dependencies completed waits for a future `launchRetry.nextEligibleAt` (for example a
 * 15-minute rate-limit backoff). No task progress is then expected until that time, so it is not a
 * stall. Undefined when any task runs or could start now.
 */
export function scheduledRetryWait(
	run: Pick<WorkflowRunRecord, "status"> & {
		tasks?: readonly Pick<
			WorkflowTaskRunRecord,
			"taskId" | "specId" | "status" | "dependsOn" | "launchRetry"
		>[];
	},
	nowMs = Date.now(),
): WorkflowScheduledRetryWait | undefined {
	if (run.status !== "running" || !Array.isArray(run.tasks)) return undefined;
	if (run.tasks.some((task) => task.status === "running")) return undefined;
	const completed = new Set(
		run.tasks
			.filter((task) => task.status === "completed")
			.map((task) => task.specId),
	);
	const waiting: Array<{
		task: (typeof run.tasks)[number];
		atMs: number;
		at: string;
	}> = [];
	for (const task of run.tasks) {
		if (task.status !== "pending") continue;
		const at = task.launchRetry?.nextEligibleAt;
		const atMs = parseIsoTimeMs(at);
		if (at && atMs !== undefined && atMs > nowMs) {
			waiting.push({ task, atMs, at });
			continue;
		}
		if ((task.dependsOn ?? []).every((dep: string) => completed.has(dep)))
			return undefined;
	}
	if (waiting.length === 0) return undefined;
	waiting.sort((a, b) => a.atMs - b.atMs);
	const first = waiting[0]!;
	return {
		at: first.at,
		retryAfterMs: first.atMs - nowMs,
		...(first.task.launchRetry?.reason
			? { reason: first.task.launchRetry.reason }
			: {}),
		...(first.task.launchRetry?.message
			? { message: first.task.launchRetry.message }
			: {}),
		taskIds: waiting.map((entry) => entry.task.taskId),
	};
}

/** `waiting for scheduled retry at <time> (<reason>; task-2)`. */
export function formatScheduledRetryWait(
	wait: WorkflowScheduledRetryWait,
): string {
	const why = [wait.reason, wait.taskIds.join(", ")].filter(Boolean).join("; ");
	return `waiting for scheduled retry at ${friendlyTimestamp(wait.at)} (${why})`;
}

function expectsLiveDriver(
	run: Pick<WorkflowRunRecord, "status" | "taskSummary">,
): boolean {
	return !isTerminalWorkflowStatus(run.status) && hasActiveSchedulerWork(run);
}

/**
 * A run with scheduler work left, while no process drives it (`driverLive` is
 * the run lease / live-pid heartbeat check; `undefined` = not checked). Runs younger than the
 * lease-stale window are not judged: a launch may not have taken its lease yet. (`createdAt`, not
 * `updatedAt`: a refreshing read rewrites `run.json` and would keep a dead run looking young.)
 */
export function runHasNoLiveDriver(
	run: Pick<WorkflowRunRecord, "status" | "taskSummary" | "createdAt">,
	driverLive: boolean | undefined,
	nowMs = Date.now(),
): boolean {
	if (driverLive !== false || !expectsLiveDriver(run)) return false;
	const createdMs = parseIsoTimeMs(run.createdAt);
	return createdMs === undefined || nowMs - createdMs > LEASE_STALE_MS;
}

export function formatRunStallWarning(
	run: Pick<
		WorkflowRunRecord,
		"runId" | "status" | "createdAt" | "taskSummary" | "providerPause"
	> & {
		tasks?: WorkflowRunRecord["tasks"];
	},
	supervisor: WorkflowSupervisorRecord | undefined,
	nowMs = Date.now(),
	hints: WorkflowCommandHints = DEFAULT_COMMAND_HINTS,
	driverLive?: boolean,
): string | undefined {
	if (runHasNoLiveDriver(run, driverLive, nowMs)) {
		const heartbeatMs = parseIsoTimeMs(supervisor?.updatedAt);
		const last =
			heartbeatMs === undefined
				? ""
				: ` (last supervisor heartbeat ${formatStallAge(Math.max(0, nowMs - heartbeatMs))} ago)`;
		return `⚠ stalled — no live driver${last}; the run is not progressing. Continue it: ${hints.recover(run.runId)}`;
	}
	const stall = detectRunStall(run, supervisor, nowMs);
	if (!stall) return undefined;
	if (stall.kind === "heartbeat-lost")
		return `⚠ supervisor heartbeat lost (last heartbeat ${formatStallAge(stall.ageMs)} ago while run says running; inspect ${hints.logs?.(run.runId) ?? hints.status(run.runId)})`;
	const retry = scheduledRetryWait(run, nowMs);
	if (retry)
		return `⏳ ${formatScheduledRetryWait(retry)}; no task progress for ${formatStallAge(stall.ageMs)} is expected until then`;
	// A provider pause is shown on its own line; no task progress is expected while it lasts.
	if (formatProviderPauseLine(run, nowMs)) return undefined;
	return `⚠ no task progress for ${formatStallAge(stall.ageMs)} (heartbeat alive — possible stall; inspect ${hints.logs?.(run.runId) ?? hints.status(run.runId)})`;
}

/** Options of the human run cards (WP18b: `hints` = the host's command vocabulary). */
export interface HumanRunFormatOptions {
	supervisor?: WorkflowSupervisorRecord;
	nowMs?: number;
	hints?: WorkflowCommandHints;
	/** Whether a live process drives the run (lease check); `false` presents a stalled run. */
	driverLive?: boolean;
}

function formatStallAge(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	if (minutes >= 1) return `${minutes}m`;
	return `${Math.max(0, Math.floor(ms / 1000))}s`;
}

function parseIsoTimeMs(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Lease check for runs with scheduler work (undefined if no driver is expected). */
export async function readDriverLive(
	cwd: string,
	run: Pick<WorkflowRunRecord, "runId" | "status" | "taskSummary">,
): Promise<boolean | undefined> {
	if (!expectsLiveDriver(run)) return undefined;
	return await isWorkflowRunLeaseLive(cwd, run.runId).catch(() => undefined);
}

async function readRunSupervisor(
	cwd: string,
	runId: string,
): Promise<WorkflowSupervisorRecord | undefined> {
	try {
		return await readJson<WorkflowSupervisorRecord>(supervisorPath(cwd, runId));
	} catch {
		return undefined;
	}
}

export async function formatStatus(
	cwd: string,
	hints: WorkflowCommandHints = DEFAULT_COMMAND_HINTS,
): Promise<string> {
	const cached = await readFreshIndex(cwd);
	if (cached) {
		await reconcileIndexedActiveRuns(cwd, cached);
		const refreshed = (await readFreshIndex(cwd).catch(() => cached)) ?? cached;
		if (refreshed.runs.length === 0) return "No workflow runs found.";
		return formatHumanRunList(cwd, refreshed, hints);
	}

	const runs = await reconcileActiveRuns(cwd);
	if (runs.length === 0 && !(await hasWorkflowState(cwd)))
		return "No workflow runs found.";
	const rebuilt = await updateIndex(cwd).catch(() => readIndex(cwd));
	if (!rebuilt || rebuilt.runs.length === 0) return "No workflow runs found.";
	return formatHumanRunList(cwd, rebuilt, hints);
}

async function hasWorkflowState(cwd: string): Promise<boolean> {
	try {
		await lstat(workflowsRoot(cwd));
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return false;
		throw error;
	}
}

interface FormatRefreshResult {
	run: WorkflowRunRecord;
	warning?: string;
}

async function refreshRunForFormat(
	cwd: string,
	runIdOrPrefix: string,
): Promise<FormatRefreshResult> {
	try {
		return { run: await refreshRun(cwd, runIdOrPrefix, { observer: true }) };
	} catch (error) {
		if (!isRefreshPollAggregateError(error)) throw error;
		const run = await readRunRecord(cwd, runIdOrPrefix);
		await recordSupervisorError(cwd, run.runId, error);
		return {
			run,
			warning: `Warning: refresh poll failed; showing last cached workflow run state (${error.message}).`,
		};
	}
}

function prependRefreshWarning(text: string, warning?: string): string {
	return warning ? `${warning}\n\n${text}` : text;
}

export async function formatRunDetails(
	cwd: string,
	runIdOrPrefix: string,
	hints?: WorkflowCommandHints,
): Promise<string> {
	const { run, warning } = await refreshRunForFormat(cwd, runIdOrPrefix);
	const supervisor = await readRunSupervisor(cwd, run.runId);
	const driverLive = await readDriverLive(cwd, run);
	return prependRefreshWarning(
		formatHumanRunDetails(run, {
			supervisor,
			driverLive,
			...(hints ? { hints } : {}),
		}),
		warning,
	);
}

export async function formatRawRunDetails(
	cwd: string,
	runIdOrPrefix: string,
	hints?: WorkflowCommandHints,
): Promise<string> {
	const { run, warning } = await refreshRunForFormat(cwd, runIdOrPrefix);
	const supervisor = await readRunSupervisor(cwd, run.runId);
	const driverLive = await readDriverLive(cwd, run);
	return prependRefreshWarning(
		formatRun(run, "full", {
			supervisor,
			driverLive,
			...(hints ? { hints } : {}),
		}),
		warning,
	);
}

export async function formatRunStatus(
	cwd: string,
	runIdOrPrefix: string,
	hints?: WorkflowCommandHints,
): Promise<string> {
	const { run, warning } = await refreshRunForFormat(cwd, runIdOrPrefix);
	const supervisor = await readRunSupervisor(cwd, run.runId);
	const driverLive = await readDriverLive(cwd, run);
	return prependRefreshWarning(
		formatHumanRunStatus(run, {
			supervisor,
			driverLive,
			...(hints ? { hints } : {}),
		}),
		warning,
	);
}

export async function formatLogs(
	cwd: string,
	runIdOrPrefix: string,
	taskId = "task-1",
	lineCount = LOG_LINES_DEFAULT,
): Promise<string> {
	const { run, warning } = await refreshRunForFormat(cwd, runIdOrPrefix);
	const task = run.tasks.find(
		(item) => item.taskId === taskId || item.specId === taskId,
	);
	if (!task) throw new Error(`Task not found in ${run.runId}: ${taskId}`);

	const count = Math.max(
		1,
		Math.min(LOG_LINES_MAX, Math.floor(lineCount || LOG_LINES_DEFAULT)),
	);
	const tail = (await readFileLinesBounded(cwd, task.files.output, count))
		.join("\n")
		.trim();
	return prependRefreshWarning(
		[
			`Logs: ${task.displayName || task.specId}`,
			`Run: ${run.runId}`,
			`Task: ${task.specId || task.taskId}`,
			`Output: ${task.files.output}`,
			"",
			tail || "(empty log)",
		].join("\n"),
		warning,
	);
}

export function formatHumanRunStatus(
	run: WorkflowRunRecord,
	options: HumanRunFormatOptions = {},
): string {
	return formatHumanRunCard(run, { ...options, mode: "status" });
}

export function formatHumanRunDetails(
	run: WorkflowRunRecord,
	options: HumanRunFormatOptions = {},
): string {
	return formatHumanRunCard(run, {
		...options,
		mode: "details",
		includeUsage: true,
	});
}

export function formatHumanRunOutcome(
	run: WorkflowRunRecord,
	options: HumanRunFormatOptions = {},
): string {
	return formatHumanRunCard(run, {
		...options,
		mode: "outcome",
		includeUsage: true,
	});
}

export function formatHumanRunResume(
	run: WorkflowRunRecord,
	resetCount: number,
	options: HumanRunFormatOptions & { handoffFailed?: boolean } = {},
): string {
	return [
		`Workflow ${run.status === "running" ? "resumed" : "resume result"}: ${workflowName(run)}`,
		`Run: ${run.runId}`,
		"",
		resetCount === 0
			? "No tasks were reset."
			: options.handoffFailed
				? `Reset ${resetCount} task(s); remaining work was not scheduled.`
				: `Reset ${resetCount} task(s) and scheduled remaining work.`,
		`Progress: ${formatHumanProgress(run)}`,
		...formatWarnings(run, options),
		...taskSections(run),
		"",
		`Open: ${(options.hints ?? DEFAULT_COMMAND_HINTS).status(run.runId)}`,
	].join("\n");
}

export function formatHumanRunStop(
	run: WorkflowRunRecord,
	interruptedCount: number,
	hints: WorkflowCommandHints = DEFAULT_COMMAND_HINTS,
): string {
	return [
		`Workflow stopped: ${workflowName(run)}`,
		`Run: ${run.runId}`,
		"",
		interruptedCount === 0
			? "Nothing was interrupted."
			: `Interrupted ${interruptedCount} task(s).`,
		`Progress: ${formatHumanProgress(run)}`,
		"",
		`Open: ${hints.status(run.runId)}`,
		`Resume: ${hints.resume(run.runId)}`,
	].join("\n");
}

export function formatHumanRunLaunch(
	run: WorkflowRunRecord,
	options: HumanRunFormatOptions = {},
): string {
	return [
		`Run: ${run.runId}`,
		"",
		`Progress: ${formatHumanProgress(run)}`,
		...formatWarnings(run, options),
		...taskSections(run),
	].join("\n");
}

/**
 * One line per loop stage so status/show expose round count and the loop
 * outcome, which otherwise only appear in run.json `loopStates` or per-round
 * task ids such as `<loop>.r02.<child>`.
 */
export function formatLoopSummaryLines(run: WorkflowRunRecord): string[] {
	const states = run.loopStates ?? [];
	if (states.length === 0) return [];
	return states.map((state) => {
		const rounds = `${state.round} round${state.round === 1 ? "" : "s"}`;
		const outcome =
			state.status === "failed"
				? "stopped: a loop child did not complete successfully"
				: state.status === "completed"
					? "stopped: until condition met"
					: state.status === "exhausted"
						? "exhausted: maxRounds reached before the until condition was met"
						: state.status === "stopped_no_progress"
							? "stopped: no progress between rounds"
							: state.awaitingOnExhausted
								? "awaiting onExhausted stage"
								: "in progress";
		return `Loop ${state.loopId}: ${rounds} · ${outcome}`;
	});
}

function formatHumanRunCard(
	run: WorkflowRunRecord,
	options: HumanRunFormatOptions & {
		mode: "status" | "details" | "outcome";
		includeUsage?: boolean;
	},
): string {
	const hints = options.hints ?? DEFAULT_COMMAND_HINTS;
	const heading =
		options.mode === "outcome"
			? `Workflow ${run.status}: ${workflowName(run)}`
			: `Workflow: ${workflowName(run)}`;
	const lines = [heading, `Run: ${run.runId}`];
	if (options.mode !== "outcome")
		lines.push(
			`Status: ${run.status}${runHasNoLiveDriver(run, options.driverLive, options.nowMs) ? " — no live driver, not progressing" : ""}`,
		);
	if (options.mode === "details") {
		lines.push(`Started: ${friendlyTimestamp(run.createdAt)}`);
		lines.push(`Updated: ${friendlyTimestamp(run.updatedAt)}`);
	}
	lines.push("", `Progress: ${formatHumanProgress(run)}`);
	lines.push(...formatLoopSummaryLines(run));
	const usage = options.includeUsage ? formatHumanUsageLine(run) : undefined;
	if (usage) lines.push(usage);
	lines.push(...formatWarnings(run, options));
	const problem = firstProblemTask(run);
	if (problem)
		lines.push(
			"",
			"Needs attention:",
			`  • ${formatTaskHuman(problem, true)}`,
			`    ${taskReason(problem)}`,
		);
	if (options.mode === "details") {
		const done = run.tasks.filter((task) => task.status === "completed");
		const completed = cappedCompleted(run, done);
		if (completed.length > 0) {
			const hidden = done.length - completed.length;
			lines.push(
				"",
				"Completed:",
				...completed.map((task) => `  ✓ ${task.displayName || task.specId}`),
				...(hidden > 0 ? [`  … and ${hidden} more completed`] : []),
			);
		}
	}
	lines.push(...taskSections(run));
	lines.push(...skippedSection(run));
	const affected = run.tasks.filter((task) => task.blockedActions?.count);
	if (affected.length)
		lines.push(
			"",
			"Blocked actions:",
			...affected.map(
				(task) =>
					`  • ${formatTaskHuman(task, true)} · ${blockedActionsLabel(task.blockedActions)}`,
			),
		);
	lines.push(...formatRunWorktreeLines(run));
	lines.push("", `Open: ${hints.status(run.runId)}`);
	if (["failed", "blocked", "interrupted"].includes(run.status))
		lines.push(`Resume: ${hints.resume(run.runId)}`);
	if (options.mode === "details") {
		if (hints.logs)
			lines.push(`Logs: ${hints.logs(run.runId, "<task-or-spec-id>")}`);
		if (hints.raw) lines.push(`Raw: ${hints.raw(run.runId)}`);
	}
	return lines.join("\n");
}

const COMPLETED_LIST_MAX = 5;

// The cap must not hide the stage that produced the run's result: list the final-stage tasks first (a loop's own
// rounds are leaves too, but they are not the result), then fill in run order.
function cappedCompleted(
	run: WorkflowRunRecord,
	done: WorkflowTaskRunRecord[],
): WorkflowTaskRunRecord[] {
	if (done.length <= COMPLETED_LIST_MAX) return done;
	const final = new Set(
		finalStageTasks(run.tasks).filter((task) => task.loopChild === undefined),
	);
	const chosen = new Set<WorkflowTaskRunRecord>(
		done.filter((task) => final.has(task)).slice(0, COMPLETED_LIST_MAX),
	);
	for (const task of done) {
		if (chosen.size >= COMPLETED_LIST_MAX) break;
		chosen.add(task);
	}
	return done.filter((task) => chosen.has(task));
}

function taskSections(run: WorkflowRunRecord): string[] {
	const sections: string[] = [];
	appendTaskSection(
		sections,
		"Now",
		run.tasks.filter((task) => task.status === "running"),
		true,
		"running",
	);
	appendTaskSection(sections, "Waiting", waitingTasks(run), true, "waiting");
	appendTaskSection(sections, "Next", nextReadyTasks(run), false, "ready");
	return sections;
}

const TASK_SECTION_MAX = 3;

// Skipped tasks, each with its own plain reason: every input failed (partial model stage) or a needed input did not finish.
function skippedSection(run: WorkflowRunRecord): string[] {
	const skipped = run.tasks.filter((task) => task.status === "skipped");
	if (skipped.length === 0) return [];
	const hidden = skipped.length - TASK_SECTION_MAX;
	return [
		"",
		"Skipped:",
		...skipped
			.slice(0, TASK_SECTION_MAX)
			.map(
				(task) =>
					`  • ${task.displayName || task.specId} — ${skippedReason(run, task)}`,
			),
		...(hidden > 0 ? [`  … and ${hidden} more skipped`] : []),
	];
}

const DEPENDENCY_SKIP_MESSAGE =
	/^skipped because dependency (.+) did not complete$/u;

function skippedReason(
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
): string {
	const dependency = DEPENDENCY_SKIP_MESSAGE.exec(task.lastMessage ?? "")?.[1];
	if (dependency === undefined)
		return taskReason(task).replace(/^skipped: /u, "");
	const status = run.tasks.find((item) => item.specId === dependency)?.status;
	const what =
		status === "failed"
			? "failed"
			: status === "blocked" || status === "interrupted" || status === "skipped"
				? `was ${status}`
				: "did not complete";
	return `its input ${dependency} ${what}`;
}

function appendTaskSection(
	lines: string[],
	label: string,
	tasks: WorkflowTaskRunRecord[],
	includeRuntime: boolean,
	noun: string,
): void {
	if (tasks.length === 0) return;
	const hidden = tasks.length - TASK_SECTION_MAX;
	lines.push(
		"",
		`${label}:`,
		...tasks
			.slice(0, TASK_SECTION_MAX)
			.map((task) => `  • ${formatTaskHuman(task, includeRuntime)}`),
		// The list is capped; say what it leaves out instead of dropping it silently.
		...(hidden > 0 ? [`  … and ${hidden} more ${noun}`] : []),
	);
}

function waitingTasks(run: WorkflowRunRecord): WorkflowTaskRunRecord[] {
	return run.tasks.filter(isWaitingTask);
}

function nextReadyTasks(run: WorkflowRunRecord): WorkflowTaskRunRecord[] {
	const completed = new Set(
		run.tasks
			.filter((task) => task.status === "completed")
			.map((task) => task.specId),
	);
	return run.tasks.filter((task) => {
		if (task.status !== "pending" || isWaitingTask(task)) return false;
		return (task.dependsOn ?? []).every((dep) => completed.has(dep));
	});
}

function isWaitingTask(task: WorkflowTaskRunRecord): boolean {
	const nextEligibleAt = task.launchRetry?.nextEligibleAt;
	if (
		typeof nextEligibleAt === "string" &&
		Number.isFinite(Date.parse(nextEligibleAt)) &&
		Date.parse(nextEligibleAt) > Date.now()
	)
		return true;
	const text =
		`${task.statusDetail} ${task.lastMessage ?? ""} ${task.launchRetry?.reason ?? ""} ${task.launchRetry?.message ?? ""}`.toLowerCase();
	return (
		text.includes("backoff") ||
		text.includes("waiting until") ||
		text.includes("retry_model_failure") ||
		text.includes("provider_pause") ||
		text.includes("rate-limit")
	);
}

function firstProblemTask(
	run: WorkflowRunRecord,
): WorkflowTaskRunRecord | undefined {
	return run.tasks.find((task) =>
		["failed", "blocked", "interrupted"].includes(task.status),
	);
}

const OUTPUT_PROTOCOL_ERROR_PREFIX =
	"Validation error: workflow output protocol was invalid.";
const VALIDATION_ISSUES_MAX = 3;

/**
 * The retry prompt ("Return exactly these sections … Schema repair guidance …") is instructions for the
 * model, not a reason for the reader: show the issues it lists and leave the full text in the task record.
 */
function plainValidationMessage(message: string): string {
	if (!message.startsWith(OUTPUT_PROTOCOL_ERROR_PREFIX)) return message;
	const marker = message.indexOf("\nIssues:\n");
	if (marker < 0) return message;
	const issues = message
		.slice(marker + "\nIssues:\n".length)
		.split("\n")
		.map((line) => line.replace(/^- /u, "").trim())
		.filter((line) => line !== "");
	if (issues.length === 0) return message;
	const hidden = issues.length - VALIDATION_ISSUES_MAX;
	return `the model's output was invalid: ${issues.slice(0, VALIDATION_ISSUES_MAX).join("; ")}${hidden > 0 ? ` (and ${hidden} more)` : ""}`;
}

function taskReason(task: WorkflowTaskRunRecord): string {
	return plainValidationMessage(
		task.lastMessage ||
			task.launchRetry?.message ||
			task.outputRetry?.message ||
			task.statusDetail ||
			task.status,
	);
}

function formatTaskHuman(
	task: WorkflowTaskRunRecord,
	includeRuntime: boolean,
): string {
	const reason = isWaitingTask(task) ? ` — ${formatWaitingReason(task)}` : "";
	const runtime = includeRuntime ? ` · ${taskRuntime(task)}` : "";
	return `${task.displayName || task.specId} — ${task.agent}${runtime}${reason}`;
}

function formatWaitingReason(task: WorkflowTaskRunRecord): string {
	const nextEligibleAt = task.launchRetry?.nextEligibleAt;
	if (nextEligibleAt) {
		// Not a rate limit: say what the task waits for.
		const why =
			task.launchRetry?.reason === "transient"
				? ` (${task.launchRetry.message})`
				: "";
		return `retry at ${friendlyTimestamp(nextEligibleAt)}${why}`;
	}
	return (
		task.lastMessage ||
		task.launchRetry?.message ||
		task.statusDetail ||
		"waiting"
	);
}

function taskRuntime(task: WorkflowTaskRunRecord): string {
	if (task.kind === "support") return "local support";
	const model = task.runtime.model ?? "model unknown";
	const effort = task.runtime.effort
		? `${task.runtime.effort} effort`
		: "effort unknown";
	// WP31: a role-profile run records each task's executor.
	const executor = task.runtime.executor ? `${task.runtime.executor} · ` : "";
	return `${executor}${model} · ${effort}`;
}

function formatWarnings(
	run: WorkflowRunRecord,
	options: HumanRunFormatOptions,
): string[] {
	const lines: string[] = [];
	// Interrupted by the engine because the process driving the run ended: not a user stop.
	if (isDriverLostRun(run)) lines.push(DRIVER_LOST_RUN_SENTENCE);
	if (run.degradation?.summary)
		lines.push(`⚠ Degraded: ${run.degradation.summary}`);
	const captureLag = formatTerminalCaptureLagWarning(run);
	if (captureLag) lines.push(captureLag);
	const toolResultBudget = formatHumanToolResultBudgetSignal(run);
	if (toolResultBudget) lines.push(toolResultBudget);
	const stall = formatRunStallWarning(
		run,
		options.supervisor,
		options.nowMs ?? Date.now(),
		options.hints,
		options.driverLive,
	);
	if (stall) lines.push(stall);
	else {
		const retry = scheduledRetryWait(run, options.nowMs ?? Date.now());
		if (retry) lines.push(`⏳ ${formatScheduledRetryWait(retry)}`);
	}
	const pause = formatProviderPauseLine(run, options.nowMs ?? Date.now());
	if (pause) lines.push(`⏳ ${pause}`);
	return lines.length > 0 ? ["", ...lines] : [];
}

function formatTerminalCaptureLagWarning(
	run: WorkflowRunRecord,
): string | undefined {
	const metricsByTask = new Map(
		buildWorkflowRunMetrics(run).byTask.map((task) => [task.taskId, task]),
	);
	const lagged = run.tasks
		.map((task) => ({ task, metrics: metricsByTask.get(task.taskId) }))
		.filter(
			(entry) =>
				entry.metrics?.launchTiming.terminalCaptureLagMs !== null &&
				(entry.metrics?.launchTiming.terminalCaptureLagMs ?? 0) >=
					TERMINAL_CAPTURE_LAG_WARNING_MS,
		)
		.sort(
			(left, right) =>
				(right.metrics?.launchTiming.terminalCaptureLagMs ?? 0) -
				(left.metrics?.launchTiming.terminalCaptureLagMs ?? 0),
		);
	if (lagged.length === 0) return undefined;
	const first = lagged[0];
	const lagMs = first.metrics?.launchTiming.terminalCaptureLagMs ?? 0;
	const completedAt = first.task.timing?.executionCompletedAt;
	const capturedAt = first.task.timing?.capturedAt;
	const timing =
		completedAt && capturedAt
			? `; completed ${friendlyTimestamp(completedAt)}, captured ${friendlyTimestamp(capturedAt)}`
			: "";
	return `⚠ terminal capture lag ${formatStallAge(lagMs)} on ${first.task.taskId}/${first.task.specId}${timing} (${lagged.length} task${lagged.length === 1 ? "" : "s"} over 2m; model execution may have completed earlier)`;
}

function hasToolResultBudgetSignal(run: WorkflowRunRecord): boolean {
	const totals = buildDynamicToolResultBudgetMetrics(run).totals;
	return (
		totals.evictionAttempts > 0 ||
		totals.forcedEvictionAttempts > 0 ||
		totals.contextRecoveryAttempts > 0 ||
		totals.contextLengthExceededAttempts > 0 ||
		totals.warningAttempts > 0
	);
}

function formatHumanToolResultBudgetSignal(
	run: WorkflowRunRecord,
): string | undefined {
	if (!hasToolResultBudgetSignal(run)) return undefined;
	const totals = buildDynamicToolResultBudgetMetrics(run).totals;
	const parts: string[] = [];
	if (totals.evictionAttempts > 0) {
		parts.push(
			`${totals.evictionAttempts} eviction attempt${totals.evictionAttempts === 1 ? "" : "s"}`,
			`${totals.observedEvictedCount} observed results / ${totals.observedEvictedChars} observed chars evicted`,
		);
	}
	if (totals.forcedEvictionAttempts > 0) {
		parts.push(`${totals.forcedEvictionAttempts} forced-eviction attempts`);
	}
	if (totals.maxUtilization !== null) {
		parts.push(`peak retained/cap ${Math.round(totals.maxUtilization * 100)}%`);
	}
	if (totals.contextRecoveryAttempts > 0) {
		parts.push(`${totals.contextRecoveryAttempts} context recoveries`);
	}
	if (totals.contextLengthExceededAttempts > 0) {
		parts.push(
			`${totals.contextLengthExceededAttempts} context-limit attempts`,
		);
	}
	if (totals.warningAttempts > 0) {
		parts.push(`${totals.warningAttempts} worker warnings`);
	}
	const telemetryDenominator =
		totals.fullyReportingTasks +
		totals.partiallyReportingTasks +
		totals.unavailableTasks;
	parts.push(
		`telemetry ${totals.fullyReportingTasks}/${telemetryDenominator} complete${totals.partiallyReportingTasks > 0 ? `, ${totals.partiallyReportingTasks} partial` : ""}`,
		`eviction counters ${totals.evictionCounterReportingAttempts}/${totals.evictionCounterExpectedAttempts} attempts`,
	);
	return `⚠ Tool-result budget: ${parts.join(" · ")}`;
}

function formatRawToolResultBudgetSignal(
	run: WorkflowRunRecord,
): string | undefined {
	if (!hasToolResultBudgetSignal(run)) return undefined;
	const totals = buildDynamicToolResultBudgetMetrics(run).totals;
	const telemetryDenominator =
		totals.fullyReportingTasks +
		totals.partiallyReportingTasks +
		totals.unavailableTasks;
	return `toolResultBudget=evictionAttempts=${totals.evictionAttempts}, observedEvictedCount=${totals.observedEvictedCount}, observedEvictedChars=${totals.observedEvictedChars}, forcedEvictionAttempts=${totals.forcedEvictionAttempts}, maxUtilization=${totals.maxUtilization ?? "n/a"}, contextRecoveryAttempts=${totals.contextRecoveryAttempts}, contextLengthExceededAttempts=${totals.contextLengthExceededAttempts}, warningAttempts=${totals.warningAttempts}, tasksFullyReporting=${totals.fullyReportingTasks}/${telemetryDenominator}, tasksPartiallyReporting=${totals.partiallyReportingTasks}, evictionCountersReporting=${totals.evictionCounterReportingAttempts}/${totals.evictionCounterExpectedAttempts}`;
}

function formatHumanProgress(run: WorkflowRunRecord): string {
	const summary = run.taskSummary;
	const parts = [
		`${summary.completed}/${summary.total} completed`,
		`${summary.running} running`,
		`${summary.pending} queued`,
	];
	if (summary.blocked > 0) parts.push(`${summary.blocked} blocked`);
	if (summary.failed > 0) parts.push(`${summary.failed} failed`);
	if (summary.interrupted > 0) parts.push(`${summary.interrupted} interrupted`);
	if ((summary.skipped ?? 0) > 0) parts.push(`${summary.skipped} skipped`);
	const blocked = runBlockedActions(run);
	if (blocked) parts.push(blockedActionsLabel(blocked));
	return parts.join(" · ");
}

function workflowName(run: Pick<WorkflowRunRecord, "name" | "type">): string {
	return run.name ?? run.type;
}

function friendlyTimestamp(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	return date
		.toISOString()
		.replace("T", " ")
		.replace(/:\d{2}\.\d{3}Z$/, "Z");
}

function formatHumanUsageLine(run: WorkflowRunRecord): string | undefined {
	const usage = buildWorkflowRunMetrics(run).totals.usage.observed;
	const partial = partialUsageMark(usage);
	if (
		usage.totalTokens === null &&
		usage.inputTokens === null &&
		usage.outputTokens === null
	)
		return undefined;
	const parts = [
		`Usage: ${usage.totalTokens ?? "n/a"} tokens${partial("totalTokens")}`,
		`in ${usage.inputTokens ?? "n/a"}`,
		`out ${usage.outputTokens ?? "n/a"}`,
	];
	if (
		usage.cacheReadInputTokens !== null ||
		usage.cacheCreationInputTokens !== null
	)
		parts.push(
			`cache r/w ${usage.cacheReadInputTokens ?? "n/a"} / ${usage.cacheCreationInputTokens ?? "n/a"}`,
		);
	// WP12a: an unknown cost is "unknown", never $0. The line has tokens, so only the price is missing.
	parts.push(
		usage.costUsd === null
			? "cost unknown (no price reported)"
			: `cost ${formatUsd(usage.costUsd)}${partial("costUsd")}`,
	);
	parts.push(
		`${usage.contributingTaskIds.length}/${run.tasks.length} tasks reporting`,
	);
	return parts.join(" · ");
}

async function formatHumanRunList(
	cwd: string,
	index: WorkflowIndexRecord,
	hints: WorkflowCommandHints,
): Promise<string> {
	const active = index.runs.filter((run) =>
		["running", "blocked", "failed", "interrupted"].includes(run.status),
	);
	const completed = index.runs
		.filter((run) => run.status === "completed")
		.slice(0, 5);
	const mockTags = await mockTagMap(cwd, [...active, ...completed]);
	// Say when a run with active work has nobody driving it.
	for (const run of active) {
		if (runHasNoLiveDriver(run, await readDriverLive(cwd, run)))
			mockTags.set(
				run.runId,
				`${mockTags.get(run.runId) ?? ""} (no live driver — not progressing)`,
			);
	}
	const lines = ["Workflow runs"];
	appendRunGroup(
		lines,
		"Active",
		active.filter((run) => run.status === "running"),
		mockTags,
		hints,
	);
	appendRunGroup(
		lines,
		"Needs attention",
		active.filter((run) => run.status !== "running"),
		mockTags,
		hints,
	);
	appendRunGroup(lines, "Recently completed", completed, mockTags, hints);
	if (lines.length === 1) lines.push("", "No active workflow runs.");
	return lines.join("\n");
}

async function mockTagMap(
	cwd: string,
	runs: WorkflowIndexRecord["runs"],
): Promise<Map<string, string>> {
	const entries = await Promise.all(
		runs.map(async (run) => {
			const fullRun = await readRunRecord(cwd, run.runId).catch(
				() => undefined,
			);
			const mode = isMockRunProvenance(fullRun?.provenance)
				? fullRun?.provenance?.mode
				: undefined;
			return [run.runId, mode ? ` mock(${mode})` : ""] as const;
		}),
	);
	return new Map(entries);
}

function appendRunGroup(
	lines: string[],
	label: string,
	runs: WorkflowIndexRecord["runs"],
	mockTags: Map<string, string>,
	hints: WorkflowCommandHints,
): void {
	if (runs.length === 0) return;
	lines.push("", label);
	for (const run of runs) {
		lines.push(
			`  • ${run.name ?? run.type} — ${run.status}${mockTags.get(run.runId) ?? ""} · ${formatSummaryProgress(run.taskSummary)}${run.blockedActions ? ` · ${blockedActionsLabel(run.blockedActions)}` : ""}`,
		);
		lines.push(`    ${hints.status(run.runId)}`);
	}
}

function formatSummaryProgress(
	summary: WorkflowRunRecord["taskSummary"],
): string {
	const parts = [
		`${summary.completed}/${summary.total} completed`,
		`${summary.running} running`,
		`${summary.pending} queued`,
	];
	if (summary.blocked > 0) parts.push(`${summary.blocked} blocked`);
	if (summary.failed > 0) parts.push(`${summary.failed} failed`);
	if (summary.interrupted > 0) parts.push(`${summary.interrupted} interrupted`);
	return parts.join(" · ");
}

function runFailurePolicyEnabled(run: WorkflowRunRecord): boolean {
	const policy = run.failurePolicy;
	return (
		policy?.failFast === true &&
		(policy.cancelSiblingsOnFailure === true ||
			policy.cancelDescendantsOnParentFailure === true)
	);
}

export function formatRun(
	run: WorkflowRunRecord,
	detail: "summary" | "full" = "summary",
	options: HumanRunFormatOptions = {},
): string {
	const telemetry = summarizeWorkflowTelemetry(run);
	const failureClasses = summarizeTaskFailureClasses(run.tasks);
	const lines = [
		`${run.runId} [${run.status}] type=${run.type}${run.degradation ? ` — degraded: ${run.degradation.summary}` : ""}`,
		`created=${run.createdAt} updated=${run.updatedAt}`,
		`tasks=${run.taskSummary.completed}/${run.taskSummary.total} completed, running=${run.taskSummary.running}, pending=${run.taskSummary.pending}, blocked=${run.taskSummary.blocked}, failed=${run.taskSummary.failed}, interrupted=${run.taskSummary.interrupted}`,
	];
	if (failureClasses.failFastCancelled > 0 || runFailurePolicyEnabled(run)) {
		lines.push(
			`failureClasses=failed=${failureClasses.failed}, failFastCancelled=${failureClasses.failFastCancelled}, otherInterrupted=${failureClasses.otherInterrupted}`,
		);
	}
	lines.push(
		`completion=${telemetry.completion.health}, outputRetries=${telemetry.retryCounts.output}, launchRetries=${telemetry.retryCounts.launch}, resumeEvents=${telemetry.resumeCounts.events}, contextLimitFailures=${telemetry.completion.contextLimitFailures}`,
	);
	const usageLine = formatRunUsageLine(run);
	if (usageLine) lines.push(usageLine);
	const captureLagWarning = formatTerminalCaptureLagWarning(run);
	if (captureLagWarning) lines.push(captureLagWarning);
	const toolResultBudgetSignal = formatRawToolResultBudgetSignal(run);
	if (toolResultBudgetSignal) lines.push(toolResultBudgetSignal);
	if (run.dynamicAudit) lines.push(formatDynamicAuditSummary(run.dynamicAudit));
	const stallWarning = formatRunStallWarning(
		run,
		options.supervisor,
		options.nowMs ?? Date.now(),
		options.hints,
		options.driverLive,
	);
	if (stallWarning) lines.push(stallWarning);
	const pauseLine = formatProviderPauseLine(run, options.nowMs ?? Date.now());
	if (pauseLine) lines.push(`⏳ ${pauseLine}`);
	if (isDriverLostRun(run)) lines.push(DRIVER_LOST_RUN_SENTENCE);

	for (const task of run.tasks) {
		lines.push(formatTask(task, detail));
	}

	return lines.join("\n");
}

function formatRunUsageLine(run: WorkflowRunRecord): string | undefined {
	const usage = buildWorkflowRunMetrics(run).totals.usage;
	const observed = usage.observed;
	const partial = partialUsageMark(observed);
	if (
		observed.totalTokens === null &&
		observed.inputTokens === null &&
		observed.outputTokens === null
	)
		return undefined;
	const parts = [
		`tokens=${observed.totalTokens ?? "n/a"}${partial("totalTokens")}`,
		`in=${observed.inputTokens ?? "n/a"}`,
		`out=${observed.outputTokens ?? "n/a"}`,
	];
	if (
		observed.cacheReadInputTokens !== null ||
		observed.cacheCreationInputTokens !== null
	) {
		parts.push(`cacheRead=${observed.cacheReadInputTokens ?? "n/a"}`);
		parts.push(`cacheWrite=${observed.cacheCreationInputTokens ?? "n/a"}`);
	}
	parts.push(
		`cost=${observed.costUsd === null ? "unknown" : `${roundUsd(observed.costUsd)}${partial("costUsd")}`}`,
	);
	parts.push(
		`tasksReporting=${observed.contributingTaskIds.length}/${run.tasks.length}`,
	);
	return `usage=${parts.join(", ")}`;
}

/** " (incomplete)" after a known sum that leaves out an attempt which did not report the metric. */
function partialUsageMark(
	observed: WorkflowObservedUsageMetrics,
): (metric: "totalTokens" | "costUsd") => string {
	return (metric) =>
		observed[metric] !== null && observed.incompleteMetrics.includes(metric)
			? " (incomplete)"
			: "";
}

function roundUsd(value: number): number {
	return Math.round(value * 1e6) / 1e6;
}

function formatUsd(value: number): string {
	return `$${roundUsd(value)}`;
}

async function reconcileActiveRuns(cwd: string): Promise<WorkflowRunRecord[]> {
	const runs = await listRunRecords(cwd);
	for (const run of runs) {
		if (hasActiveSchedulerWork(run))
			await refreshRunRecordingSupervisorError(cwd, run.runId);
	}
	return runs;
}

async function reconcileIndexedActiveRuns(
	cwd: string,
	index: WorkflowIndexRecord,
): Promise<void> {
	for (const run of index.runs) {
		if (hasActiveSchedulerWork(run))
			await refreshRunRecordingSupervisorError(cwd, run.runId);
	}
}

async function refreshRunRecordingSupervisorError(
	cwd: string,
	runId: string,
): Promise<void> {
	try {
		await refreshRun(cwd, runId, { observer: true });
	} catch (error) {
		await recordSupervisorError(cwd, runId, error);
	}
}

function formatTask(
	task: WorkflowTaskRunRecord,
	detail: "summary" | "full",
): string {
	const elapsed = formatTaskElapsed(task);
	const pid = task.pid ? ` pid=${task.pid}` : "";
	const runtime = formatTaskRuntime(task);
	const full = formatTaskDetail(task, detail);
	const message = task.lastMessage ? `\n  last=${task.lastMessage}` : "";
	const kind = task.kind && task.kind !== "main" ? ` kind=${task.kind}` : "";
	return `- ${task.taskId}${kind} spec=${task.specId} agent=${task.agent} [${task.status}/${task.statusDetail}]${elapsed}${pid} ${runtime}${full}${message}`;
}

function formatTaskElapsed(task: WorkflowTaskRunRecord): string {
	return task.elapsedMs !== undefined
		? ` elapsed=${Math.round(task.elapsedMs / 1000)}s`
		: "";
}

function formatTaskRuntime(task: WorkflowTaskRunRecord): string {
	if (task.kind === "support") return "runtime=local-support";
	const executor = task.runtime.executor
		? `executor=${task.runtime.executor} `
		: "";
	return `${executor}model=${task.runtime.model ?? "(not recorded)"} effort=${task.runtime.effort ?? "(not recorded)"}`;
}

function formatTaskDetail(
	task: WorkflowTaskRunRecord,
	detail: "summary" | "full",
): string {
	if (detail !== "full") return ` output=${task.files.output}`;
	return `\n  agentFile=${task.agentFile}\n  cwd=${task.cwd}${formatTaskWorktree(task)}${formatTaskDependencies(task)}\n  tools=${formatTaskTools(task)}\n  output=${task.files.output}\n  stderr=${task.files.stderr}\n  result=${task.files.result}`;
}

/**
 * WP39b (live bundle 5, O7): where a worktree task's result is. `path` relative to the checkout it
 * was made from when it lies inside it.
 */
export function formatTaskWorktreeLocation(
	task: Pick<WorkflowTaskRunRecord, "worktree">,
): string | undefined {
	const worktree = task.worktree;
	if (!worktree?.enabled || typeof worktree.path !== "string") return undefined;
	const base = typeof worktree.baseCwd === "string" ? worktree.baseCwd : "";
	const rel = base ? relative(base, worktree.path) : "";
	const shown =
		rel && !rel.startsWith("..") && !isAbsolute(rel)
			? rel
			: displayPathUnderHome(worktree.path);
	return `${shown}${worktree.branch ? ` (branch ${worktree.branch})` : ""}`;
}

/** One `Worktree:` line per managed worktree of the run (kept after the run; no auto-merge). */
export function formatRunWorktreeLines(run: WorkflowRunRecord): string[] {
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const task of run.tasks ?? []) {
		const location = formatTaskWorktreeLocation(task);
		if (!location || seen.has(location)) continue;
		seen.add(location);
		lines.push(`  ${task.displayName || task.specId}: Worktree: ${location}`);
	}
	if (lines.length === 0) return [];
	return [
		"",
		"Worktrees (kept after the run; review and merge, or remove with the dashboard or git worktree remove):",
		...lines,
	];
}

function formatTaskWorktree(task: WorkflowTaskRunRecord): string {
	return task.worktree.enabled ? `\n  worktree=${task.worktree.path}` : "";
}

function formatTaskDependencies(task: WorkflowTaskRunRecord): string {
	return task.dependsOn && task.dependsOn.length > 0
		? `\n  dependsOn=${task.dependsOn.join(",")}`
		: "";
}

function formatTaskTools(task: WorkflowTaskRunRecord): string {
	if (task.kind === "support") return "(support helper; not worker tools)";
	return task.tools?.join(",") ?? "(Pi default)";
}
