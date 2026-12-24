import { projectBlockedActions } from "./blocked-actions.js";
// An executor decision blocks the task without retry or relaunch; batches stop instead of falling back.
import { markForeachBatchStopped } from "./foreach-batch-runtime.js";
import { setTaskTerminal } from "./store.js";
import { type WorkerRunStatusSnapshot } from "./runtime-port.js";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { activeForeachBatchRecordForTask } from "./foreach-batch-runtime.js";
import {
	materializeTerminalForeachBatchResult,
	terminalForeachBatchStatus,
} from "./foreach-recovery.js";
import { observeLiveModelWorkerCompletion } from "./launch-slots.js";
import {
	hasPartialWorkerOutput,
	materializeTerminalArtifactGraphResult,
	shouldAttemptArtifactGraphSalvage,
} from "./output-validation.js";
import { recordTerminalParentWorkerChildEvent } from "./parent-child-events.js";
import {
	applyTaskResultArtifact,
	resultCompletedAfterTimeout,
} from "./result.js";
import {
	deferTaskForProviderPause,
	providerPauseAttemptPath,
	providerPauseObserveTerminal,
} from "./provider-pause.js";
import {
	classifyDeterministicBootFailure,
	classifyPermanentModelFailure,
	modelRateLimitBackoffKey,
	providerOverloadSignal,
	recordSharedModelRateLimitBackoff,
	retryOrFailTransientWorkerFailure,
	shouldRetryTransientModelFailure,
	taskConfiguredToolsSideEffectFree,
	transientFailureAttemptPath,
	spentLaunchAttempts,
	transientModelRateLimitBackoffMs,
	usageReadingRetryWait,
} from "./retry-policy.js";
import { fromStatePath, isTerminalTaskStatus, nowIso } from "./store.js";
import {
	copyLogOrEmptyMeasured,
	findLog,
	readFailedToolCalls,
	readJsonLoose,
	readToolCallsSummary,
	safeArtifactPath,
	writeJson,
} from "./task-artifacts.js";
import {
	recordTaskTimingTelemetry,
	recordTerminalTaskObservability,
} from "./task-observability.js";
import { timedOutPartialNote } from "./timeout-partial.js";
import { type WorkflowRunRecord, type WorkflowTaskRunRecord } from "./types.js";

export async function materializeTerminalWorkerResult(
	cwd: string,
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
	snapshot: WorkerRunStatusSnapshot,
): Promise<boolean> {
	const outputRef = findLog(snapshot, "output");
	const stderrRef = findLog(snapshot, "stderr");
	const resultRef = findLog(snapshot, "result");
	const outputFile = fromStatePath(cwd, task.files.output);
	const stderrFile = fromStatePath(cwd, task.files.stderr);
	const resultFile = fromStatePath(cwd, task.files.result);
	const artifactRoot = task.workerFiles?.runsDir
		? fromStatePath(cwd, task.workerFiles.runsDir)
		: undefined;

	await mkdir(dirname(outputFile), { recursive: true });
	const [outputCopy, stderrCopy] = await Promise.all([
		copyLogOrEmptyMeasured(snapshot, outputRef, outputFile, artifactRoot),
		copyLogOrEmptyMeasured(snapshot, stderrRef, stderrFile, artifactRoot),
	]);
	recordTaskTimingTelemetry(task, {
		terminalOutputCopyMs: outputCopy.durationMs,
		terminalStderrCopyMs: stderrCopy.durationMs,
		terminalOutputBytes: outputCopy.bytes,
		terminalStderrBytes: stderrCopy.bytes,
	});

	const workerResult = resultRef
		? await readJsonLoose<Record<string, unknown>>(
				safeArtifactPath(snapshot, resultRef, artifactRoot),
			)
		: undefined;
	const toolCalls = await readToolCallsSummary(
		snapshot,
		workerResult,
		artifactRoot,
	);
	const failedToolCalls = await readFailedToolCalls(
		snapshot,
		workerResult,
		artifactRoot,
	);
	const [outputText, stderrText] = await Promise.all([
		readFile(outputFile, "utf8").catch(() => ""),
		readFile(stderrFile, "utf8").catch(() => ""),
	]);
	const outputBytes = Buffer.byteLength(outputText, "utf8");
	let statusInfo = workflowStatusFromWorker(
		snapshot,
		workerResult,
		outputBytes,
	);
	const deterministicBootFailure = classifyDeterministicBootFailure({
		statusInfo,
		stderrText,
		outputBytes,
		contextLengthExceeded: Boolean(
			(workerResult?.metadata as any)?.contextLengthExceeded ??
				snapshot.metadata?.contextLengthExceeded,
		),
	});
	if (deterministicBootFailure) {
		statusInfo = {
			status: "failed",
			failureKind: "deterministic_boot",
			errorMessage: deterministicBootFailure,
		};
	}
	const completedAt =
		typeof workerResult?.completedAt === "string"
			? workerResult.completedAt
			: (snapshot.completedAt ?? nowIso());
	const startedAt =
		typeof workerResult?.startedAt === "string"
			? workerResult.startedAt
			: snapshot.startedAt;
	const exitCode =
		typeof workerResult?.exitCode === "number"
			? workerResult.exitCode
			: statusInfo.status === "completed"
				? 0
				: 1;
	let errorMessage =
		statusInfo.errorMessage ??
		(typeof workerResult?.errorMessage === "string"
			? workerResult.errorMessage
			: undefined);
	// "executor run failed: executor_config" alone sends the owner to the logs; name the CLI's
	// own error line when it printed one (e.g. Pi: `Error: Model "x" is ambiguous …`).
	if (/^executor run failed: executor_/u.test(errorMessage ?? ""))
		errorMessage = withCliErrorLine(errorMessage!, stderrText);
	if (errorMessage !== statusInfo.errorMessage && statusInfo.errorMessage)
		statusInfo = { ...statusInfo, errorMessage };
	const contextLengthExceeded = Boolean(
		(workerResult?.metadata as any)?.contextLengthExceeded ??
			snapshot.metadata?.contextLengthExceeded,
	);
	const permanentModelFailure = classifyPermanentModelFailure({
		statusInfo,
		errorMessage,
		stderrText,
		outputBytes,
		contextLengthExceeded,
		workerResult,
		snapshotMetadata: snapshot.metadata,
	});
	if (permanentModelFailure) {
		statusInfo = {
			status: "failed",
			failureKind: "permanent_model_failure",
			errorMessage: permanentModelFailure,
		};
		errorMessage = permanentModelFailure;
	}
	if (statusInfo.failureKind === "timeout" && outputBytes > 0) {
		task.timedOutPartial = { outputBytes, validated: false };
		errorMessage = `${errorMessage ?? "executor run timed out"}${timedOutPartialNote(task)}`;
	} else delete task.timedOutPartial;
	recordTerminalTaskObservability({
		task,
		snapshot,
		workerResult,
		startedAt,
		completedAt,
	});
	recordTaskOwnedSession(task, snapshot, workerResult);
	const blockedActions = projectBlockedActions(
		(snapshot.metadata?.executor as { blockedActions?: unknown } | undefined)
			?.blockedActions,
	);
	if (blockedActions) task.blockedActions = blockedActions;
	else delete task.blockedActions;
	const activeForeachBatch = activeForeachBatchRecordForTask(run, task);
	// Provider pause: overload failures open (or extend) the pause and may be refunded; any other
	// outcome of the probe task closes it.
	const providerKey = modelRateLimitBackoffKey(task);
	const overload =
		statusInfo.status === "failed"
			? providerOverloadSignal({
					failureKind: statusInfo.failureKind,
					errorMessage,
					stderrText,
					workerResult,
					snapshotMetadata: snapshot.metadata,
				})
			: { overload: false, hintMs: undefined };
	const providerPause = await providerPauseObserveTerminal({
		run,
		task,
		key: providerKey,
		outcome: overload.overload
			? "overload"
			: statusInfo.status === "interrupted" || statusInfo.status === "blocked"
				? "release"
				: "success",
		hintMs: overload.hintMs,
	});
	// B3: the runtime could not prove whether the attempt launched (reconcile `unknown`). Stop
	// in a state that needs an owner decision; never retry, relaunch or fall back (a batch is
	// stopped with both members blocked instead of falling back to per-item launches).
	if (statusInfo.failureKind === EXECUTOR_NEEDS_DECISION_FAILURE_KIND) {
		const blocked =
			activeForeachBatch && task.foreachBatch?.role === "leader"
				? markForeachBatchStopped(run, activeForeachBatch)
				: [task];
		const message = `${statusInfo.errorMessage ?? "executor attempt state is unknown"} (runtime run ${snapshot.runId}/${snapshot.attemptId})`;
		await writeJson(resultFile, {
			status: "blocked",
			failureKind: statusInfo.failureKind,
			completedAt,
			startedAt,
			errorMessage: message,
			worker: {
				runId: snapshot.runId,
				attemptId: snapshot.attemptId,
				executorId: snapshot.executorId,
				failureKind: snapshot.failureKind,
				resultPath: resultRef?.path,
				artifactCwd: resultRef?.artifactCwd,
				metadata: snapshot.metadata,
			},
		});
		for (const blockedTask of blocked) {
			setTaskTerminal(
				blockedTask,
				"blocked",
				EXECUTOR_NEEDS_DECISION_STATUS_DETAIL,
				{ completedAt, exitCode: 1, lastMessage: message },
			);
			delete blockedTask.workerHandle;
			delete blockedTask.workerFiles;
		}
		await recordTerminalParentWorkerChildEvent(run, task, snapshot);
		return true;
	}
	if (activeForeachBatch && task.foreachBatch?.role === "leader") {
		activeForeachBatch.physicalExecution = {
			leaderTaskId: task.taskId,
			...(task.usage === undefined ? {} : { usage: task.usage }),
			...(task.timing === undefined ? {} : { timing: task.timing }),
		};
		const changed = await materializeTerminalForeachBatchResult({
			cwd,
			run,
			task,
			record: activeForeachBatch,
			rawOutput: outputText,
			stderr: stderrText,
			snapshot,
			status: terminalForeachBatchStatus(statusInfo.status),
			completedAt,
			startedAt,
			exitCode,
		});
		await recordTerminalParentWorkerChildEvent(run, task, snapshot);
		return changed;
	}
	if (statusInfo.status === "completed") {
		observeLiveModelWorkerCompletion(
			modelRateLimitBackoffKey(task),
			task.timing?.executionMs,
		);
	}
	if (task.artifactGraph?.enabled && statusInfo.status === "completed") {
		const changed = await materializeTerminalArtifactGraphResult(
			cwd,
			run,
			task,
			{
				outputFile,
				stderrFile,
				resultFile,
				completedAt,
				startedAt,
				exitCode,
				workerResult,
				workerToolCalls: failedToolCalls,
				workerToolCallsSummary: toolCalls,
			},
		);
		await recordTerminalParentWorkerChildEvent(run, task, snapshot);
		return changed;
	}
	if (
		shouldAttemptArtifactGraphSalvage({
			task,
			statusInfo,
			outputBytes,
			outputText,
			exitCode,
			contextLengthExceeded,
			workerResult,
			snapshot,
		})
	) {
		const changed = await materializeTerminalArtifactGraphResult(
			cwd,
			run,
			task,
			{
				outputFile,
				stderrFile,
				resultFile,
				completedAt,
				startedAt,
				exitCode,
				workerResult,
				workerToolCalls: failedToolCalls,
				workerToolCallsSummary: toolCalls,
				salvage: {
					failureKind:
						statusInfo.failureKind ?? snapshot.failureKind ?? "model",
					workerStatus: snapshot.status,
					workerFailureKind: snapshot.failureKind,
				},
			},
		);
		await recordTerminalParentWorkerChildEvent(run, task, snapshot);
		return changed;
	}
	const workflowResult = {
		...(blockedActions ? { blockedActions } : {}),
		status: statusInfo.status,
		failureKind: statusInfo.failureKind,
		exitCode,
		completedAt,
		startedAt,
		errorMessage,
		noFinalOutput: outputBytes === 0,
		contextLengthExceeded,
		...(task.timedOutPartial
			? {
					timedOutPartial: {
						...task.timedOutPartial,
						outputFile: task.files.output,
					},
				}
			: {}),
		worker: {
			runId: snapshot.runId,
			attemptId: snapshot.attemptId,
			executorId: snapshot.executorId,
			failureKind: snapshot.failureKind,
			resultPath: resultRef?.path,
			artifactCwd: resultRef?.artifactCwd,
			metadata: hasPartialWorkerOutput(snapshot, workerResult)
				? { ...snapshot.metadata, outputPartial: true }
				: snapshot.metadata,
			completion: snapshot.completion,
			toolsConfigured: task.tools,
			toolCalls: toolCalls?.summary,
			toolCallsPath: failedToolCalls?.ref.path,
			toolCallsSummaryPath: toolCalls?.ref.path,
			toolCallsArtifactCwd:
				failedToolCalls?.ref.artifactCwd ?? toolCalls?.ref.artifactCwd,
			failedToolCalls: failedToolCalls?.records,
		},
	};
	if (
		shouldRetryTransientModelFailure(
			statusInfo,
			workflowResult,
			outputBytes,
			toolCalls?.summary,
			taskConfiguredToolsSideEffectFree(task),
		)
	) {
		if (providerPause.refund && providerPause.openUntilMs !== undefined) {
			await writeJson(
				providerPauseAttemptPath(
					resultFile,
					(task.providerPauseRefunds ?? 0) + 1,
				),
				workflowResult,
			);
			deferTaskForProviderPause(task, {
				key: providerKey,
				message: errorMessage ?? "executor run failed before producing output",
				openUntilMs: providerPause.openUntilMs,
			});
			await recordTerminalParentWorkerChildEvent(run, task, snapshot);
			return true;
		}
		const retryAttempt = (task.launchRetry?.attempts ?? 0) + 1;
		const rateLimitBackoffMs = transientModelRateLimitBackoffMs({
			// Refunded attempts spent no retry: they must not lengthen the rate-limit backoff.
			attempt: spentLaunchAttempts(task) + 1,
			failureKind: statusInfo.failureKind,
			modelBackoffKey: modelRateLimitBackoffKey(task),
			errorMessage,
			stderrText,
			workerResult,
			snapshotMetadata: snapshot.metadata,
		});
		await recordSharedModelRateLimitBackoff(task, rateLimitBackoffMs);
		const usageReadingWait = usageReadingRetryWait({
			attempt: spentLaunchAttempts(task) + 1,
			failureKind: statusInfo.failureKind,
			stderrText,
		});
		await writeJson(
			transientFailureAttemptPath(resultFile, retryAttempt),
			workflowResult,
		);
		const changed = retryOrFailTransientWorkerFailure(task, {
			reason:
				rateLimitBackoffMs === undefined
					? (statusInfo.failureKind ?? "model")
					: "model_rate_limit",
			message: `${errorMessage ?? "executor run failed before producing output"}${usageReadingWait ? `: ${usageReadingWait.waitingFor}` : ""}`,
			backoffMs: rateLimitBackoffMs ?? usageReadingWait?.backoffMs,
		});
		await recordTerminalParentWorkerChildEvent(run, task, snapshot);
		return changed;
	}
	await writeJson(resultFile, workflowResult);

	const completedAfterTimeout = resultCompletedAfterTimeout(task, completedAt);
	const changed = await applyTaskResultArtifact(cwd, task, {
		resultFile,
		result: workflowResult,
		status: statusInfo.status,
		completedAfterTimeout,
	});
	if (isTerminalTaskStatus(task.status)) {
		delete task.workerHandle;
		delete task.workerFiles;
	}
	await recordTerminalParentWorkerChildEvent(run, task, snapshot);
	return changed;
}

function workflowStatusFromWorker(
	snapshot: WorkerRunStatusSnapshot,
	result: Record<string, unknown> | undefined,
	outputBytes: number,
): {
	status: WorkflowTaskRunRecord["status"];
	failureKind?: string;
	errorMessage?: string;
} {
	const contextLengthExceeded = Boolean(
		(result?.metadata as any)?.contextLengthExceeded ??
			snapshot.metadata?.contextLengthExceeded,
	);
	const outputPartial = hasPartialWorkerOutput(snapshot, result);
	if (snapshot.failureKind === EXECUTOR_NEEDS_DECISION_FAILURE_KIND) {
		const workerExit = (
			snapshot.metadata?.executor as { workerExit?: unknown } | undefined
		)?.workerExit;
		return {
			status: "blocked",
			failureKind: EXECUTOR_NEEDS_DECISION_FAILURE_KIND,
			errorMessage: `executor reconcile could not prove whether the attempt launched; an owner decision is required (resume relaunches with a new attempt, stop abandons it)${typeof workerExit === "string" ? `; worker: ${workerExit}` : ""}`,
		};
	}
	if (snapshot.status === "completed" && outputPartial)
		return {
			status: "failed",
			failureKind: "partial_output",
			errorMessage: "executor reported unverified partial output",
		};
	if (snapshot.status === "completed" && outputBytes === 0)
		return {
			status: "failed",
			failureKind: "no_final_output",
			errorMessage: "executor produced no final assistant output",
		};
	if (snapshot.status === "completed") return { status: "completed" };
	if (
		snapshot.failureKind === "model" &&
		outputBytes > 0 &&
		snapshot.metadata?.stopReason === "stop" &&
		!outputPartial &&
		!contextLengthExceeded
	) {
		return { status: "completed" };
	}
	if (contextLengthExceeded)
		return {
			status: "failed",
			failureKind: "context_or_request_too_large",
			errorMessage: "executor exceeded the model context window",
		};
	if (snapshot.status === "cancelled")
		return {
			status: "interrupted",
			failureKind: snapshot.failureKind ?? "cancelled",
			errorMessage: "executor run was cancelled",
		};
	if (snapshot.failureKind === "timeout")
		return {
			status: "failed",
			failureKind: "timeout",
			errorMessage: "executor run timed out",
		};
	if (
		snapshot.failureKind === "abort" ||
		snapshot.failureKind === "cancelled" ||
		snapshot.failureKind === "stale"
	) {
		return {
			status: "interrupted",
			failureKind: snapshot.failureKind,
			errorMessage: `executor run ${snapshot.failureKind}`,
		};
	}
	return {
		status: "failed",
		failureKind: snapshot.failureKind ?? "model",
		errorMessage: snapshot.failureKind
			? `executor run failed: ${snapshot.failureKind}`
			: "executor run failed",
	};
}

/** Append the last `Error: …` line an executor CLI printed to stderr (bounded, one line). */
export function withCliErrorLine(message: string, stderrText: string): string {
	const line = stderrText
		.slice(-16_384)
		.split(/\r?\n/u)
		.map((entry) => entry.replace(/^\w+: (?=Error\b)/u, "").trim())
		.filter((entry) => /^(?:Error|error|fatal|FATAL)\b[:\s]/u.test(entry))
		.at(-1)
		?.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ");
	if (!line) return message;
	return `${message} — ${line.length > 240 ? `${line.slice(0, 239)}…` : line}`;
}

/** Runtime failure kind for reconcile `unknown` (docs/extending.md#architecture "Failure kinds"). */
export const EXECUTOR_NEEDS_DECISION_FAILURE_KIND = "needs_decision";
/** Task statusDetail of a task blocked on an owner decision (B3). Resumable by an explicit resume. */
export const EXECUTOR_NEEDS_DECISION_STATUS_DETAIL = "executor_needs_decision";

/**
 * R#10 (D3): remember a worker session the executor kept and reported as `ownedSession`
 * (runtime `metadata.executor.ownedSession`). Retention deletes exactly these locators.
 */
export function recordTaskOwnedSession(
	task: WorkflowTaskRunRecord,
	snapshot: WorkerRunStatusSnapshot,
	workerResult: Record<string, unknown> | undefined,
): void {
	const metadata = (workerResult?.metadata ?? snapshot.metadata) as
		| Record<string, unknown>
		| undefined;
	const executor = metadata?.executor as Record<string, unknown> | undefined;
	const owned = executor?.ownedSession as Record<string, unknown> | undefined;
	if (
		typeof executor?.id !== "string" ||
		typeof owned?.kind !== "string" ||
		typeof owned.locator !== "string" ||
		owned.kind.length === 0 ||
		owned.locator.length === 0
	)
		return;
	const entry = {
		executorId: executor.id,
		kind: owned.kind,
		locator: owned.locator,
		workerRunId: snapshot.runId,
		workerAttemptId: snapshot.attemptId,
		recordedAt: nowIso(),
	};
	task.ownedSessions ??= [];
	if (
		!task.ownedSessions.some(
			(existing) =>
				existing.executorId === entry.executorId &&
				existing.kind === entry.kind &&
				existing.locator === entry.locator,
		)
	)
		task.ownedSessions.push(entry);
}
