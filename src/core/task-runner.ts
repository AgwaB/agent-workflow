import { projectTaskActivity } from "./task-activity.js";
// Apply worktree and capability gates before launch; capability refusal has no effects.
// Each task uses its recorded executor and the run permission mode (safe when absent).
// Host-tool inheritance and accepted fast-tier options apply only to Pi tasks.
import { executorPolicy } from "./executor-policy.js";
import type { ExecutorDescriptor } from "../sdk/descriptor.js";
import type { NegotiationReport } from "../sdk/requirements.js";
import { enforcesReadOnly, type PermissionMode } from "../sdk/permission.js";
import type { ToolKind } from "../sdk/events.js";
import { isMutatingKind, WORKFLOW_TOOL_KINDS } from "../sdk/tools.js";
import { AGENT_WORKFLOW_ROLE_ENV } from "./process-role.js";
import {
	workflowTaskCapabilityLaunch,
	workflowTaskInheritsContext,
} from "./capability-negotiation.js";
import {
	ARTIFACT_ACCESS_CONFIG_FILE,
	ARTIFACT_MCP_SERVER_NAME,
	artifactAccessConfigPath,
	artifactMcpServerSpec,
	artifactServerOutputLimitForRun,
	readArtifactAccessConfig,
	WORKFLOW_ARTIFACT_TOOL_NAME,
	withArtifactMcpOutputLimit,
} from "./artifact-access.js";
import {
	renderWorkerPromptToolNames,
	renderWorkerTaskPromptToolNames,
	workflowArtifactToolGuidelinesSection,
	mcpPrefixedToolName,
} from "./artifact-tool-names.js";
import { DEFAULT_WORKER_TOOLS, workflowTaskReadOnly } from "./tool-policy.js";
import {
	type WorkflowTaskRunner,
	setWorkflowTaskRunner,
} from "./task-launch.js";
import { type WorkflowLaunchAuthorityGrant } from "./types.js";
import {
	userToolNames,
	userToolSafeModeMessage,
	userToolSafeModeRefusal,
} from "./user-tools.js";
import { cleanupWorkerRun } from "./task-cancellation.js";
import { createHash } from "node:crypto";
import {
	createOrResumeDurableLaunchBarrier,
	settleDurableLaunchBarrier,
} from "./launch-barrier-engine.js";
import { isTaskRuntimeApiInjected } from "./runtime-port.js";
import { workflowRunPermissionMode } from "./permission-mode.js";
import {
	recordedRunExecutorDescriptor,
	resolveRunExecutorSelection,
} from "./executor-registry.js";
import {
	type DurableLaunchBarrierDescriptor,
	type WorkerApi,
	type WorkerResultEnvelope,
	type WorkerRunStatusSnapshot,
	hasDurableLaunchBarrierApi,
	loadWorkerApi,
} from "./runtime-port.js";

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	activeForeachBatchRecordForTask,
	foreachBatchTasks,
	setForeachBatchPhase,
} from "./foreach-batch-runtime.js";
import {
	fallbackForeachBatchAfterTerminal,
	recoverForeachBatchRuntime,
} from "./foreach-recovery.js";
import {
	WorkflowLaunchAuthorityConsumedError,
	WorkflowLaunchAuthorityRegisteredError,
	assertCurrentWorkflowLaunchAuthority,
	consumeRegisteredWorkflowLaunchAuthority,
	consumeWorkflowLaunchAuthority,
	createWorkflowLaunchAuthority,
	hasNonSpawnableWorkflowLaunchAuthority,
	issueWorkflowLaunchAuthority,
	registerWorkflowLaunchAuthority,
} from "./launch-authority.js";
import { reconcileDurableLaunchBarrierTask } from "./launch-barrier-engine.js";
import {
	assertPreparedLaunchMatchesRecordedProvenance,
	assertRecordedLaunchBootstrapProvenance,
	createLaunchBootstrapProvenance,
	recordLaunchBootstrapProvenance,
} from "./launch-bootstrap-provenance.js";
import {
	WORKER_LAUNCH_ACK_TIMEOUT_MS,
	WORKER_REFRESH_OPERATION_TIMEOUT_MS,
	WorkerOperationTimeoutError,
	awaitWorkerOperation,
	combineAbortSignals,
	sleep,
	throwIfAborted,
	throwIfLaunchStopped,
} from "./launch-operations.js";
import { workflowTaskSessionId } from "./launch-session.js";
import {
	releaseUnneededOwnedSessions,
	workflowTaskKeepsSession,
} from "./owned-session-release.js";
import {
	afterLaunchAuthorityRegisteredHookForTests,
	beforeRunWorkerHookForTests,
	isLaunchGateSaturated,
	reconcileLiveModelWorkerSlots,
	releaseLiveModelWorkerSlotForTask,
	resolveMaxConcurrentLaunches,
	runWithLaunchSlot,
	transientRetryJitterMs,
	tryAcquireLiveModelWorkerSlot,
} from "./launch-slots.js";
import { modelTaskRuntimeDeadlineMs } from "./model-task-runtime.js";
import { recordParentWorkerChildEvent } from "./parent-child-events.js";
import {
	assertWorkflowResourcePolicyMatchesTask,
	resolveWorkflowResourcePolicy,
} from "./resource-inheritance.js";
import { isTaskTimedOut, markTaskTimedOut } from "./result.js";
import { preserveTimedOutPartialOutput } from "./timeout-partial.js";
import {
	launchRetryBackoffRemainingMs,
	modelRateLimitBackoffKey,
	sharedModelRateLimitBackoffRemaining,
	sharedModelRateLimitBackoffWaitingMessage,
} from "./retry-policy.js";
import {
	fromStatePath,
	isTerminalTaskStatus,
	nowIso,
	setTaskTerminal,
	toStatePath,
	writeRunRecord,
} from "./store.js";
import {
	type WorkerRunHandle,
	copyLogOrEmpty,
	findLog,
	getWorkerHandle,
	makeWorkerHandle,
	recoverWorkerHandle,
	workerRunsDir,
	workflowTaskStateCwd,
	writeTaskArtifactDetached,
} from "./task-artifacts.js";
import { acknowledgeWorkerTaskInterrupted } from "./task-cancellation.js";
import {
	type TaskLaunchResult,
	type PreparedWorkflowTaskLaunch,
} from "./task-launch.js";
import {
	bindTaskToolResultBudgetPendingConfiguration,
	clearTaskToolResultBudgetPendingConfiguration,
	dynamicTaskToolResultBudgetConfiguration,
	elapsedSince,
	recordTaskLaunchTiming,
	recordTaskTimingTelemetry,
	recordTaskToolResultBudgetPendingConfiguration,
	recordUnreadWorkerUsage,
} from "./task-observability.js";
import {
	providerPauseLaunchGate,
	providerPauseReleaseLease,
} from "./provider-pause.js";
import { materializeTerminalWorkerResult } from "./terminal-result.js";
import {
	type CompiledTask,
	type CompiledToolProvider,
	type WorkflowDurableLaunchBarrierRecord,
	type WorkflowRunRecord,
	type WorkflowTaskRunRecord,
} from "./types.js";
import { writeWorkflowPartialOutputLedgerFromFile } from "./workflow-partial-output.js";
import {
	isWorkflowStopRequestedError,
	throwIfWorkflowStopRequested,
} from "./workflow-stop.js";

const STALE_LAUNCH_CLAIM_GRACE_MS = 30_000;
const REFRESH_STATUS_RECONCILE_CONCURRENCY = 8;
async function deferLaunchForProviderPause(
	cwd: string,
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
	wait: { message: string; retryAfterMs: number; persist: boolean },
): Promise<TaskLaunchResult> {
	const changed =
		wait.persist ||
		task.status !== "pending" ||
		task.statusDetail !== "provider_pause" ||
		task.startedAt !== undefined ||
		task.lastMessage !== wait.message;
	task.status = "pending";
	task.statusDetail = "provider_pause";
	task.startedAt = undefined;
	task.lastMessage = wait.message;
	if (changed) await writeRunRecord(cwd, run);
	return {
		kind: "capacity",
		message: wait.message,
		retryAfterMs: wait.retryAfterMs,
	};
}

export async function launchWorkerTask(
	cwd: string,
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
	compiledTask: CompiledTask,
	leaseSignal?: AbortSignal,
	workflowStopSignal?: AbortSignal,
	preparedLaunch?: PreparedWorkflowTaskLaunch,
): Promise<TaskLaunchResult> {
	try {
		return await launchWorkerTaskGated(
			cwd,
			run,
			task,
			compiledTask,
			leaseSignal,
			workflowStopSignal,
			preparedLaunch,
		);
	} catch (error) {
		// The launch threw and the task is not running: no worker will report an outcome, so a
		// probe lease taken for it goes back instead of holding the provider until it times out.
		if (task.status === "pending")
			await providerPauseReleaseLease(
				run,
				task,
				modelRateLimitBackoffKey(task, compiledTask),
			);
		throw error;
	}
}

async function launchWorkerTaskGated(
	cwd: string,
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
	compiledTask: CompiledTask,
	leaseSignal?: AbortSignal,
	workflowStopSignal?: AbortSignal,
	preparedLaunch?: PreparedWorkflowTaskLaunch,
): Promise<TaskLaunchResult> {
	if (task.status !== "pending") return { kind: "launched" };
	if (task.workerHandle || task.pid) return { kind: "launched" };

	await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
	// B2: the executor recorded at run creation; a missing or invalid one is fatal before any
	// effect (no fallback executor).
	let executor: ExecutorDescriptor;
	// WP4d (B4): the recorded capability negotiation decides refusal and forced readOnly for this
	// task before any effect; runs recorded before WP4d carry none and are not checked.
	let capabilityLaunch: ReturnType<typeof workflowTaskCapabilityLaunch>;
	try {
		// WP31 (Q4): the task's own executor in a mixed run (role profile).
		executor = recordedRunExecutorDescriptor(
			run,
			compiledTask.runtime.executor,
		);
		capabilityLaunch = workflowTaskCapabilityLaunch(run, compiledTask);
	} catch (error) {
		return {
			kind: "fatal",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	// The last gate for every task, generated and replayed ones included: in safe mode a task that runs
	// readOnly (declared or forced here) never starts with a user's MCP server.
	const userToolRefusal = userToolSafeModeRefusal(
		workflowRunPermissionMode(run),
		compiledTask,
		capabilityLaunch.forcedReadOnly,
	);
	if (userToolRefusal !== undefined)
		return {
			kind: "fatal",
			message: userToolSafeModeMessage([userToolRefusal]),
		};
	// R#5 (D2): a task that requires a worktree must run inside its managed worktree. This is
	// the last gate before an executor effect, whatever engine path prepared the task.
	assertWorktreeEnforced(task, compiledTask);

	// Provider pause: while the provider of this task is overloaded nothing of it launches.
	const providerPauseKey = modelRateLimitBackoffKey(task, compiledTask);
	const pausedEarly = await providerPauseLaunchGate(
		run,
		task,
		providerPauseKey,
		{
			acquire: false,
		},
	);
	if (pausedEarly.kind === "wait")
		return await deferLaunchForProviderPause(cwd, run, task, pausedEarly);

	const taskHasRateLimitRetry =
		(task.launchRetry?.attempts ?? 0) > 0 &&
		(task.launchRetry?.reason ?? "").startsWith("model_rate_limit");
	if ((task.launchRetry?.attempts ?? 0) > 0) {
		const backoffRemainingMs = launchRetryBackoffRemainingMs(task);
		if (backoffRemainingMs !== undefined && backoffRemainingMs > 0) {
			const message = `waiting until ${task.launchRetry?.nextEligibleAt} before retrying transient-model launch${taskHasRateLimitRetry ? " after rate-limit backoff" : `: ${task.launchRetry?.message}`}`;
			const shouldWriteBackoffState =
				task.statusDetail !== "retry_model_failure" ||
				task.lastMessage !== message;
			task.statusDetail = "retry_model_failure";
			task.lastMessage = message;
			if (shouldWriteBackoffState) await writeRunRecord(cwd, run);
			return {
				kind: "capacity",
				message,
				retryAfterMs: backoffRemainingMs,
			};
		}
		if (backoffRemainingMs !== undefined && task.launchRetry) {
			delete task.launchRetry.nextEligibleAt;
			delete task.launchRetry.retryAfterMs;
		}
		const jitterMs = transientRetryJitterMs();
		task.statusDetail = "retry_model_failure";
		task.lastMessage = `waiting ${jitterMs}ms before retrying transient-model launch`;
		await writeRunRecord(cwd, run);
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		if (jitterMs > 0) {
			await sleep(jitterMs);
			await throwIfLaunchStopped(
				cwd,
				run.runId,
				leaseSignal,
				workflowStopSignal,
			);
		}
	}

	const sharedRateLimitBackoff = taskHasRateLimitRetry
		? undefined
		: await sharedModelRateLimitBackoffRemaining(
				modelRateLimitBackoffKey(task, compiledTask),
			);
	await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
	if (sharedRateLimitBackoff) {
		const message = sharedModelRateLimitBackoffWaitingMessage(
			sharedRateLimitBackoff.key,
			sharedRateLimitBackoff.nextEligibleAt,
		);
		const shouldWriteBackoffState =
			task.status !== "pending" ||
			task.statusDetail !== "pending" ||
			task.startedAt !== undefined ||
			task.lastMessage !== message;
		task.status = "pending";
		task.statusDetail = "pending";
		task.startedAt = undefined;
		task.lastMessage = message;
		if (shouldWriteBackoffState) await writeRunRecord(cwd, run);
		return {
			kind: "capacity",
			message,
			retryAfterMs: sharedRateLimitBackoff.remainingMs,
		};
	}

	// After `openUntil` exactly one task of the provider takes the probe lease here.
	const pausedLate = await providerPauseLaunchGate(
		run,
		task,
		providerPauseKey,
		{
			acquire: true,
		},
	);
	if (pausedLate.kind === "wait")
		return await deferLaunchForProviderPause(cwd, run, task, pausedLate);

	const systemPromptFile = fromStatePath(cwd, task.files.systemPrompt);
	const taskPromptFile = fromStatePath(cwd, task.files.taskPrompt);
	const outputFile = fromStatePath(cwd, task.files.output);
	const stderrFile = fromStatePath(cwd, task.files.stderr);
	const resultFile = fromStatePath(cwd, task.files.result);
	const runsDir = workerRunsDir(run, task);
	// WP39b (O7): a worktree task's attempt state stays in the project (the worker runs in the
	// worktree as the runtime's execution directory).
	const stateCwd = workflowTaskStateCwd(cwd, task);
	const correlationId = `${run.runId}:${task.taskId}`;
	const sessionId = workflowTaskSessionId(run, task);

	let launched: WorkerResultEnvelope;
	const basePreparedLaunch =
		preparedLaunch ??
		(await prepareWorkerTaskLaunch(cwd, run, task, compiledTask));
	assertWorkflowResourcePolicyMatchesTask(
		compiledTask,
		basePreparedLaunch.resourcePolicy,
	);
	let sealedLaunch = basePreparedLaunch;
	if (!basePreparedLaunch.authority) {
		const provenance = await createLaunchBootstrapProvenance(
			cwd,
			run,
			task,
			compiledTask,
			basePreparedLaunch,
		);
		recordLaunchBootstrapProvenance(task, provenance);
		const authority = createWorkflowLaunchAuthority(run, task, provenance);
		issueWorkflowLaunchAuthority(task, authority);
		sealedLaunch = { ...basePreparedLaunch, authority };
		await writeRunRecord(cwd, run);
	}
	const launchAuthority = sealedLaunch.authority;
	if (!launchAuthority)
		throw new Error("workflow launch authority is unavailable");
	const launchBootstrap = assertRecordedLaunchBootstrapProvenance(
		task,
		launchAuthority.launchBootstrapSha256,
	);
	const authorityBindingSha256 =
		launchBootstrap.effectivePolicy.externalLaunchGrantSha256;
	const toolResultBudgetConfiguration = sealedLaunch.toolResultBudget;
	const effectiveLaunchTools =
		compiledTask.runtime.tools === undefined &&
		sealedLaunch.hostContext === undefined
			? undefined
			: [...launchBootstrap.effectivePolicy.tools];
	// WP10: tasks with the artifact server get its guidelines (not every MCP client shows server
	// instructions). The prompt files keep the engine's canonical text (logical tool names; the
	// launch provenance digests compiledPrompt = task.md); the SubmitRequest carries the text
	// rendered for the executor (artifact tool by its visible name; WP37: the task prompt also names
	// the executor's own tools, see renderWorkerTaskPromptToolNames).
	const systemPrompt = buildSystemPrompt(compiledTask, effectiveLaunchTools, {
		artifactTool: launchHasArtifactTool(sealedLaunch, effectiveLaunchTools),
		// WP39b (O8): the worker gets the host tools exactly when the sealed launch carries the run's
		// host context (the executor policy's task descriptor); its prompt must name them.
		...(sealedLaunch.hostContext === undefined
			? {}
			: { inheritedHostTools: executorPolicy(executor.id).inheritedHostTools }),
		executorId: executor.id,
	});
	const renderedSystemPrompt = renderWorkerPromptToolNames(
		systemPrompt,
		executor.id,
	);
	const renderedTaskPrompt = renderControlSchemaPath(
		renderWorkerTaskPromptToolNames(compiledTask.compiledPrompt, executor.id),
		task,
	);
	let releaseLiveModelWorkerSlot: (() => void) | undefined;
	let launchApi: WorkerApi | undefined;
	let durableBarrierDescriptor: DurableLaunchBarrierDescriptor | undefined;
	let durableBarrierRecord: WorkflowDurableLaunchBarrierRecord | undefined;
	const hardenedBatchRecord =
		task.foreachBatch && !task.foreachBatch.batchingDisabled
			? (run.foreachBatches ?? []).find(
					(record) => record.batchId === task.foreachBatch?.batchId,
				)
			: undefined;
	try {
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		const launchAbortSignal = combineAbortSignals(
			leaseSignal,
			workflowStopSignal,
		);
		const liveModelWorkerAdmission = tryAcquireLiveModelWorkerSlot({
			run,
			task,
			compiledTask,
		});
		if (liveModelWorkerAdmission.kind === "deferred") {
			await providerPauseReleaseLease(run, task, providerPauseKey);
			const launchQueuedAt = task.timing?.launchQueuedAt ?? nowIso();
			task.status = "pending";
			task.statusDetail = "pending";
			task.startedAt = undefined;
			task.lastMessage = liveModelWorkerAdmission.message;
			recordTaskLaunchTiming(task, {
				launchQueuedAt,
				waitingForGlobalWorkerSlot: true,
			});
			await writeRunRecord(cwd, run).catch(() => undefined);
			return {
				kind: "capacity",
				message: liveModelWorkerAdmission.message,
				retryAfterMs: liveModelWorkerAdmission.retryAfterMs,
			};
		}
		releaseLiveModelWorkerSlot = liveModelWorkerAdmission.release;

		await mkdir(dirname(systemPromptFile), { recursive: true });
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		await rm(resultFile, { force: true });
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		await writeFile(systemPromptFile, systemPrompt, "utf8");
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		await writeFile(taskPromptFile, compiledTask.compiledPrompt, "utf8");
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		await writeTaskArtifactDetached(outputFile, "");
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		await writeTaskArtifactDetached(stderrFile, "");
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);

		if (toolResultBudgetConfiguration) {
			recordTaskToolResultBudgetPendingConfiguration({
				task,
				configuration: toolResultBudgetConfiguration,
				capturedAt: nowIso(),
			});
		}
		task.status = "running";
		task.statusDetail = "launching";
		task.startedAt = nowIso();
		task.workerFiles = {
			runsDir: toStatePath(cwd, resolve(stateCwd, runsDir)),
			correlationId,
			...(sessionId === undefined ? {} : { sessionId }),
		};
		task.lastMessage = `${executor.id} executor launch claim recorded`;
		await writeRunRecord(cwd, run);
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);

		const api = await loadWorkerApi();
		launchApi = api;
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		const durableBarrierAvailable = hasDurableLaunchBarrierApi(api);
		if (
			!durableBarrierAvailable &&
			!isTaskRuntimeApiInjected() &&
			hardenedBatchRecord &&
			(hardenedBatchRecord.stateRootSha256 ||
				hardenedBatchRecord.capabilitySubjectSha256)
		)
			throw new Error(
				`foreach batch ${hardenedBatchRecord.batchId} requires the durable launch barrier API`,
			);
		if (!durableBarrierAvailable && !isTaskRuntimeApiInjected()) {
			throw new Error(
				"the runtime API does not support the required durable launch barrier",
			);
		}
		if (durableBarrierAvailable) {
			({ descriptor: durableBarrierDescriptor, record: durableBarrierRecord } =
				await createOrResumeDurableLaunchBarrier({
					cwd,
					run,
					task,
					compiledTask,
					api,
					launchAuthority,
					authorityBindingSha256,
				}));
		}
		await throwIfLaunchStopped(cwd, run.runId, leaseSignal, workflowStopSignal);
		const taskTimeoutMs = modelTaskRuntimeDeadlineMs(
			compiledTask.runtime.maxRuntimeMs,
		);
		const workerOptions: Record<string, unknown> = {
			cwd: stateCwd,
			executor: workflowTaskExecutorDescriptor(
				executor,
				compiledTask,
				sealedLaunch,
				capabilityLaunch,
			),
			attemptKey: workflowExecutorAttemptKey(run, task, launchAuthority),
			task: renderedTaskPrompt,
			systemPrompt: renderedSystemPrompt,
			...(compiledTask.runtime.model === undefined
				? {}
				: { model: compiledTask.runtime.model }),
			...(compiledTask.runtime.effort === undefined
				? {}
				: { effort: compiledTask.runtime.effort }),
			readOnly:
				workflowTaskReadOnly(compiledTask) || capabilityLaunch.forcedReadOnly,
			isolation: workflowTaskIsolation(compiledTask),
			approvalPolicy: workflowTaskApprovalPolicy(
				compiledTask,
				capabilityLaunch.forcedReadOnly,
				workflowRunPermissionMode(run),
			),
			// WP4e: always explicit (records created before WP4e run as safe).
			permissionMode: workflowRunPermissionMode(run),
			env: { [AGENT_WORKFLOW_ROLE_ENV]: "worker" },
			async: true,
			onComplete: "detach",
			asyncDependency: "needed-before-final",
			workspace:
				stateCwd === task.cwd ? "shared" : { mode: "shared", path: task.cwd },
			worktreePolicy: "never",
			...(taskTimeoutMs === undefined ? {} : { timeoutMs: taskTimeoutMs }),
			runsDir,
			correlationId,
			// D3 (WP12a): the engine session id stays the attempt identity (workerFiles, launch
			// provenance); the executor is asked to keep a CLI session only when a same-session
			// repair may continue it. Otherwise adapters run without session persistence.
			...(sessionId === undefined ||
			!workflowTaskKeepsSession(task, process.env, run)
				? {}
				: { sessionId }),
			...(durableBarrierDescriptor === undefined
				? {}
				: { durableLaunchBarrier: durableBarrierDescriptor }),
		};
		const launchQueuedAt = nowIso();
		let launchStartedAt: string | undefined;
		recordTaskLaunchTiming(task, { launchQueuedAt });
		if (isLaunchGateSaturated()) {
			task.lastMessage = `waiting for executor launch slot (${resolveMaxConcurrentLaunches()} max)`;
			await writeRunRecord(cwd, run).catch(() => undefined);
			await throwIfLaunchStopped(
				cwd,
				run.runId,
				leaseSignal,
				workflowStopSignal,
			);
		}
		launched = await runWithLaunchSlot(
			async () => {
				await beforeRunWorkerHookForTests?.();
				await assertPreparedWorkerTaskLaunch(sealedLaunch);
				assertWorkflowResourcePolicyMatchesTask(
					compiledTask,
					sealedLaunch.resourcePolicy,
				);
				await throwIfWorkflowStopRequested(cwd, run.runId);
				throwIfAborted(leaseSignal);
				throwIfAborted(workflowStopSignal);
				assertCurrentWorkflowLaunchAuthority(run, task, launchAuthority);
				await assertPreparedLaunchMatchesRecordedProvenance(
					cwd,
					run,
					task,
					compiledTask,
					sealedLaunch,
					launchAuthority.launchBootstrapSha256,
				);
				// The sealed resource policy (skill discovery) maps to SubmitRequest.isolation
				// above; Pi's `skills: []` / extension isolation are Pi executor options (WP6).
				assertWorkflowResourcePolicyMatchesTask(
					compiledTask,
					sealedLaunch.resourcePolicy,
				);
				// `undefined` tools meant "the host's default tool selection" for Pi; the
				// runtime requires an explicit list, so use the same default worker tools.
				// User tools are served by their own injected MCP server, never as native tools.
				workerOptions.tools =
					effectiveLaunchTools === undefined
						? [...DEFAULT_WORKER_TOOLS]
						: effectiveLaunchTools.filter(
								(tool) =>
									!userToolNames(sealedLaunch.toolProviders).includes(tool),
							);
				workerOptions.mcpServers = preparedMcpServers(sealedLaunch, {
					artifactOutputLimitChars: artifactServerOutputLimitForRun(
						run,
						task.runtime.executor,
					),
				});
				if (sealedLaunch.captureToolCalls)
					workerOptions.captureToolCalls = true;
				// Tool-result budgets are enforced by the Pi executor only (C1, WP6); the
				// configuration stays sealed in the prepared launch and provenance.
				registerWorkflowLaunchAuthority(run, task, launchAuthority);
				await writeRunRecord(cwd, run);
				await afterLaunchAuthorityRegisteredHookForTests?.();
				await throwIfWorkflowStopRequested(cwd, run.runId);
				throwIfAborted(leaseSignal);
				throwIfAborted(workflowStopSignal);
				return awaitWorkerOperation(
					async () => {
						await throwIfWorkflowStopRequested(cwd, run.runId);
						throwIfAborted(leaseSignal);
						throwIfAborted(workflowStopSignal);
						return api.runWorker(workerOptions);
					},
					{
						operation: "launch acknowledgement",
						context: `workflow run ${run.runId} task ${task.taskId} (${task.specId})`,
						timeoutMs: WORKER_LAUNCH_ACK_TIMEOUT_MS,
						signal: leaseSignal,
					},
				);
			},
			() => {
				launchStartedAt = nowIso();
				recordTaskLaunchTiming(task, { launchQueuedAt, launchStartedAt });
			},
			launchAbortSignal,
		);
		recordTaskLaunchTiming(task, {
			launchQueuedAt,
			launchStartedAt,
			launchCompletedAt: nowIso(),
		});
	} catch (error) {
		if (
			error instanceof WorkflowLaunchAuthorityRegisteredError ||
			error instanceof WorkflowLaunchAuthorityConsumedError
		) {
			releaseLiveModelWorkerSlot?.();
			task.status = "running";
			task.statusDetail = "launch_ack_pending";
			task.lastMessage =
				error instanceof WorkflowLaunchAuthorityConsumedError
					? "launch authority is already consumed; awaiting handle recovery"
					: "launch authority is already registered; awaiting correlation recovery";
			await writeRunRecord(cwd, run).catch(() => undefined);
			return {
				kind: "capacity",
				message: task.lastMessage,
				retryAfterMs: STALE_LAUNCH_CLAIM_GRACE_MS,
			};
		}
		if (workflowStopSignal?.aborted || isWorkflowStopRequestedError(error)) {
			releaseLiveModelWorkerSlot?.();
			clearTaskToolResultBudgetPendingConfiguration(task);
			await providerPauseReleaseLease(run, task, providerPauseKey);
			throw error;
		}
		if (leaseSignal?.aborted) {
			task.status = "running";
			task.statusDetail = "launch_ack_aborted";
			task.lastMessage =
				"launch acknowledgement wait aborted; retaining claim for correlation-based recovery";
			await writeRunRecord(cwd, run).catch(() => undefined);
			throw error;
		}
		if (error instanceof WorkerOperationTimeoutError) {
			task.status = "running";
			task.statusDetail = "launch_ack_timeout";
			task.lastMessage = `${error.message}; retaining launch claim for correlation-based recovery`;
			await writeRunRecord(cwd, run).catch(() => undefined);
			return {
				kind: "capacity",
				message: task.lastMessage,
				retryAfterMs: STALE_LAUNCH_CLAIM_GRACE_MS,
			};
		}
		releaseLiveModelWorkerSlot?.();
		clearTaskToolResultBudgetPendingConfiguration(task);
		task.status = "pending";
		task.statusDetail = "pending";
		task.startedAt = undefined;
		task.lastMessage =
			"executor launch failed before worker handle was recorded";
		await writeRunRecord(cwd, run).catch(() => undefined);
		throw error;
	}

	const handle = makeWorkerHandle(
		task,
		launched.runId,
		launched.attemptId,
		runsDir,
		sessionId,
		stateCwd,
	);
	if (durableBarrierDescriptor !== undefined) {
		await settleDurableLaunchBarrier({
			cwd,
			run,
			task,
			handle,
			launched,
			launchApi,
			descriptor: durableBarrierDescriptor,
			record: durableBarrierRecord,
			launchAuthority,
			authorityBindingSha256,
			hardenedBatchRecord,
			leaseSignal,
			workflowStopSignal,
		});
	} else {
		consumeWorkflowLaunchAuthority(
			task,
			launchAuthority,
			launched.runId,
			launched.attemptId,
		);
	}
	task.workerHandle = handle;
	task.workerTaskId = launched.runId;
	if (toolResultBudgetConfiguration) {
		bindTaskToolResultBudgetPendingConfiguration({
			task,
			workerRunId: launched.runId,
			workerAttemptId: launched.attemptId,
			capturedAt: nowIso(),
		});
	}
	task.workerFiles = {
		runsDir: toStatePath(cwd, resolve(stateCwd, runsDir)),
		correlationId,
		...(sessionId === undefined ? {} : { sessionId }),
	};
	task.statusDetail = "running";
	task.lastMessage = `launched via the ${executor.id} executor`;
	await writeRunRecord(cwd, run).catch(() => undefined);
	await recordParentWorkerChildEvent({
		event: "started",
		childRunId: launched.runId,
		run,
		task,
		message: task.lastMessage,
	});
	return { kind: "launched" };
}

interface RefreshPollItem {
	order: number;
	workflowRunId: string;
	task: WorkflowTaskRunRecord;
	handle: WorkerRunHandle;
}

interface RefreshPollResult extends RefreshPollItem {
	snapshot: WorkerRunStatusSnapshot | null;
	reconcileMs: number;
	statusPollMs: number;
}

type RefreshPollOperation = "reconcile" | "status";

export async function refreshRunFromWorkerArtifacts(
	cwd: string,
	run: WorkflowRunRecord,
): Promise<WorkflowRunRecord> {
	let changed = await recoverForeachBatchRuntime(cwd, run);
	let telemetryChanged = false;
	const pollItems: RefreshPollItem[] = [];
	reconcileLiveModelWorkerSlots(run);

	for (const [order, task] of run.tasks.entries()) {
		if (isTerminalTaskStatus(task.status) || task.status !== "running")
			continue;
		const activeBatch = activeForeachBatchRecordForTask(run, task);
		if (activeBatch && task.foreachBatch?.role === "member") continue;
		if (
			activeBatch &&
			activeBatch.phase !== "launching" &&
			activeBatch.phase !== "running"
		)
			continue;
		let handle = getWorkerHandle(task);
		if (!handle) {
			handle = await recoverWorkerHandle(run, task, cwd);
			if (handle) {
				task.workerHandle = handle;
				task.workerTaskId = handle.runId;
				task.workerFiles = {
					runsDir: toStatePath(cwd, resolve(handle.cwd, handle.runsDir)),
					correlationId: `${run.runId}:${task.taskId}`,
					...(handle.sessionId === undefined
						? {}
						: { sessionId: handle.sessionId }),
				};
				task.statusDetail = "running";
				task.lastMessage = `adopted runtime run ${handle.runId}/${handle.attemptId}`;
				changed = true;
			}
		}
		if (task.durableLaunchBarrier) {
			if (await reconcileDurableLaunchBarrierTask(cwd, run, task))
				changed = true;
			handle = getWorkerHandle(task);
		}
		if (
			handle &&
			!task.durableLaunchBarrier &&
			consumeRegisteredWorkflowLaunchAuthority(
				run,
				task,
				handle.runId,
				handle.attemptId,
			)
		) {
			// Recovery has just established a consumed host owner. Make that
			// authority durable before a terminal snapshot can publish raw; the
			// writer must not fall back through the old registered-only record.
			await writeRunRecord(cwd, run);
			changed = true;
		}
		if (handle && task.toolResultBudget?.pendingConfiguration) {
			bindTaskToolResultBudgetPendingConfiguration({
				task,
				workerRunId: handle.runId,
				workerAttemptId: handle.attemptId,
				capturedAt: nowIso(),
			});
			changed = true;
		}
		if (!handle) {
			if (isStaleLaunchClaim(task)) {
				if (hasNonSpawnableWorkflowLaunchAuthority(run, task)) {
					if (activeBatch) {
						await fallbackForeachBatchAfterTerminal(
							cwd,
							run,
							activeBatch,
							"batch launch authority could not be correlated",
						);
					} else {
						setTaskTerminal(
							task,
							"failed",
							"launch_authority_recovery_failed",
							{
								exitCode: 1,
								lastMessage:
									"registered launch authority could not be correlated; refusing duplicate spawn",
							},
						);
					}
				} else {
					resetStaleLaunchClaim(task);
					if (activeBatch) {
						const [, member] = foreachBatchTasks(run, activeBatch);
						setForeachBatchPhase(run, activeBatch, "prepared");
						member.status = "pending";
						member.statusDetail = "pending";
						member.startedAt = undefined;
						member.lastMessage =
							"foreach batch leader launch claim expired; retrying exact prepared pair";
					}
				}
				releaseLiveModelWorkerSlotForTask(run, task);
				changed = true;
				continue;
			}
			if (isTaskTimedOut(task)) {
				markWorkerTaskTimedOut(task);
				releaseLiveModelWorkerSlotForTask(run, task);
				if (activeBatch)
					await fallbackForeachBatchAfterTerminal(
						cwd,
						run,
						activeBatch,
						"batch leader timed out before a worker handle was recovered",
					);
				changed = true;
			}
			continue;
		}
		pollItems.push({ order, workflowRunId: run.runId, task, handle });
	}

	const api = pollItems.length > 0 ? await loadWorkerApi() : undefined;
	const pollResults = api
		? await allSettledBounded(
				pollItems,
				REFRESH_STATUS_RECONCILE_CONCURRENCY,
				(item) => pollWorkerForRefresh(api, item),
			)
		: [];
	const refreshErrors: unknown[] = [];

	for (const [pollIndex, pollResult] of pollResults.entries()) {
		if (pollResult.status === "rejected") {
			refreshErrors.push(pollResult.reason);
			const item = pollItems[pollIndex];
			if (item && isTaskTimedOut(item.task)) {
				try {
					await interruptTimedOutWorker(cwd, run, item.task);
					markWorkerTaskTimedOut(item.task);
					releaseLiveModelWorkerSlotForTask(run, item.task);
					const batch = activeForeachBatchRecordForTask(run, item.task);
					if (batch) {
						await fallbackForeachBatchAfterTerminal(
							cwd,
							run,
							batch,
							"batch leader timed out after worker refresh failure",
						);
					}
				} catch (error) {
					markCancellationFailed(item.task, "timeout", error);
					refreshErrors.push(error);
				}
				changed = true;
			}
			continue;
		}
		const { task, handle, snapshot, reconcileMs, statusPollMs } =
			pollResult.value;
		recordTaskTimingTelemetry(task, {
			refreshReconcileMs: reconcileMs,
			refreshStatusPollMs: statusPollMs,
		});
		telemetryChanged = true;

		if (snapshot === null) {
			if (isTaskTimedOut(task)) {
				try {
					await interruptTimedOutWorker(cwd, run, task);
					markWorkerTaskTimedOut(task);
					releaseLiveModelWorkerSlotForTask(run, task);
					const batch = activeForeachBatchRecordForTask(run, task);
					if (batch)
						await fallbackForeachBatchAfterTerminal(
							cwd,
							run,
							batch,
							"batch leader timed out while worker status was unavailable",
						);
				} catch (error) {
					markCancellationFailed(task, "timeout", error);
					refreshErrors.push(error);
				}
				changed = true;
			}
			continue;
		}

		const activeAttempt =
			snapshot.attempts?.find(
				(attempt) => attempt.attemptId === handle.attemptId,
			) ?? snapshot.attempts?.at(-1);
		const nextPid = activeAttempt?.workerPid ?? activeAttempt?.pid ?? task.pid;
		if (task.pid !== nextPid) {
			task.pid = nextPid;
			changed = true;
		}
		if (snapshot.status === "running" || snapshot.status === "pending") {
			await refreshRunningArtifactGraphPartialOutput(cwd, task, snapshot).catch(
				() => undefined,
			);
			if (task.statusDetail !== "running") {
				task.statusDetail = "running";
				changed = true;
			}
			const nextActivity = projectTaskActivity(activeAttempt?.activity);
			if (JSON.stringify(task.activity) !== JSON.stringify(nextActivity)) {
				if (nextActivity) task.activity = nextActivity;
				else delete task.activity;
				changed = true;
			}
			const nextLastMessage = activeAttempt?.heartbeatAt
				? `executor heartbeat ${activeAttempt.heartbeatAt}`
				: "executor running";
			if (task.lastMessage !== nextLastMessage) {
				task.lastMessage = nextLastMessage;
				changed = true;
			}
			if (isTaskTimedOut(task)) {
				try {
					await interruptTimedOutWorker(cwd, run, task);
					markWorkerTaskTimedOut(task);
					releaseLiveModelWorkerSlotForTask(run, task);
					const batch = activeForeachBatchRecordForTask(run, task);
					if (batch)
						await fallbackForeachBatchAfterTerminal(
							cwd,
							run,
							batch,
							"batch leader timed out",
						);
				} catch (error) {
					markCancellationFailed(task, "timeout", error);
					refreshErrors.push(error);
				}
				changed = true;
			}
			continue;
		}

		if (task.activity) {
			delete task.activity;
			changed = true;
		}
		if (await materializeTerminalWorkerResult(cwd, run, task, snapshot)) {
			releaseLiveModelWorkerSlotForTask(run, task);
			changed = true;
		}
	}

	// D3 (WP12a): delete worker sessions no attempt can use again.
	if (await releaseUnneededOwnedSessions(run)) changed = true;
	if (changed || telemetryChanged) await writeRunRecord(cwd, run);
	if (refreshErrors.length > 0) {
		throw new AggregateError(
			refreshErrors,
			"one or more worker refresh polls failed",
		);
	}
	return run;
}

async function pollWorkerForRefresh(
	api: WorkerApi,
	item: RefreshPollItem,
): Promise<RefreshPollResult> {
	const { handle } = item;
	const reconcileStartedAtMs = Date.now();
	try {
		await awaitWorkerOperation(
			() =>
				api.reconcileWorkerRun({
					cwd: handle.cwd,
					runsDir: handle.runsDir,
					runId: handle.runId,
				}),
			{
				operation: "reconcile",
				context: `workflow run ${item.workflowRunId} task ${item.task.taskId} worker run ${handle.runId}/${handle.attemptId}`,
				timeoutMs: WORKER_REFRESH_OPERATION_TIMEOUT_MS,
			},
		);
	} catch (error) {
		throw refreshPollError(item, "reconcile", error);
	}
	const reconcileMs = elapsedSince(reconcileStartedAtMs);
	const statusPollStartedAtMs = Date.now();
	let snapshot: WorkerRunStatusSnapshot | null;
	try {
		snapshot = await awaitWorkerOperation(
			() =>
				api.getWorkerStatus({
					cwd: handle.cwd,
					runsDir: handle.runsDir,
					runId: handle.runId,
					attemptId: handle.attemptId,
				}),
			{
				operation: "status",
				context: `workflow run ${item.workflowRunId} task ${item.task.taskId} worker run ${handle.runId}/${handle.attemptId}`,
				timeoutMs: WORKER_REFRESH_OPERATION_TIMEOUT_MS,
			},
		);
	} catch (error) {
		throw refreshPollError(item, "status", error);
	}
	const statusPollMs = elapsedSince(statusPollStartedAtMs);
	return { ...item, snapshot, reconcileMs, statusPollMs };
}

function refreshPollError(
	item: RefreshPollItem,
	operation: RefreshPollOperation,
	error: unknown,
): Error {
	const { task, handle } = item;
	return new Error(
		`worker refresh ${operation} failed for workflow run ${item.workflowRunId} task ${task.taskId} (${task.specId}) worker run ${handle.runId}/${handle.attemptId}`,
		{ cause: error },
	);
}

async function allSettledBounded<T, R>(
	items: readonly T[],
	limit: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	const results = new Array<PromiseSettledResult<R>>(items.length);
	let nextIndex = 0;
	const workerCount = Math.min(Math.max(1, Math.floor(limit)), items.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= items.length) return;
				try {
					results[index] = {
						status: "fulfilled",
						value: await worker(items[index]!, index),
					};
				} catch (reason) {
					results[index] = { status: "rejected", reason };
				}
			}
		}),
	);
	return results;
}

async function refreshRunningArtifactGraphPartialOutput(
	cwd: string,
	task: WorkflowTaskRunRecord,
	snapshot: WorkerRunStatusSnapshot,
): Promise<void> {
	const partial = task.artifactGraph?.output.partial;
	if (!partial || partial.paths.length === 0) return;
	const outputRef = findLog(snapshot, "output");
	const outputFile = fromStatePath(cwd, task.files.output);
	const artifactRoot = task.workerFiles?.runsDir
		? fromStatePath(cwd, task.workerFiles.runsDir)
		: undefined;
	await copyLogOrEmpty(snapshot, outputRef, outputFile, artifactRoot);
	await writeWorkflowPartialOutputLedgerFromFile({
		taskDir: dirname(fromStatePath(cwd, task.files.result)),
		outputFile,
		allowedPaths: partial.paths,
	});
}

async function interruptTimedOutWorker(
	cwd: string,
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
): Promise<void> {
	await acknowledgeWorkerTaskInterrupted(cwd, run, task, "workflow timeout");
	await preserveTimedOutPartialOutput(cwd, task);
}

function markCancellationFailed(
	task: WorkflowTaskRunRecord,
	reason: string,
	error: unknown,
): void {
	task.statusDetail = "cancellation_failed";
	task.lastMessage = `${reason} cancellation failed; worker handle preserved: ${error instanceof Error ? error.message : String(error)}`;
}

function markWorkerTaskTimedOut(task: WorkflowTaskRunRecord): void {
	markTaskTimedOut(task);
	recordUnreadWorkerUsage(task, getWorkerHandle(task));
	task.workerHandle = undefined;
	task.workerTaskId = task.taskId;
	task.pid = undefined;
}

function isStaleLaunchClaim(task: WorkflowTaskRunRecord): boolean {
	if (
		(task.statusDetail !== "launching" &&
			task.statusDetail !== "launch_ack_pending" &&
			task.statusDetail !== "launch_ack_timeout" &&
			task.statusDetail !== "launch_ack_aborted") ||
		!task.startedAt
	)
		return false;
	const startedAtMs = Date.parse(task.startedAt);
	return (
		Number.isFinite(startedAtMs) &&
		Date.now() - startedAtMs > STALE_LAUNCH_CLAIM_GRACE_MS
	);
}

function resetStaleLaunchClaim(task: WorkflowTaskRunRecord): void {
	clearTaskToolResultBudgetPendingConfiguration(task);
	task.status = "pending";
	task.statusDetail = "pending";
	task.startedAt = undefined;
	task.workerHandle = undefined;
	task.workerFiles = undefined;
	task.workerTaskId = task.taskId;
	task.pid = undefined;
	task.lastMessage = "stale executor launch claim reset";
}

function captureToolCallsEnabled(): boolean {
	const value = process.env.AGENT_WORKFLOW_CAPTURE_TOOL_CALLS;
	return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

/**
 * WP35: the executor descriptor for one task: the executor policy adds its per-task config (Pi:
 * `inheritHostTools`, fast tier, the sealed tool-result budget); other executors get the recorded
 * descriptor unchanged.
 */
export function workflowTaskExecutorDescriptor(
	descriptor: ExecutorDescriptor,
	compiledTask: Pick<CompiledTask, "runtime">,
	launch: Pick<PreparedWorkflowTaskLaunch, "hostContext" | "toolResultBudget">,
	capability: { report?: NegotiationReport } = {},
): ExecutorDescriptor {
	return (
		executorPolicy(descriptor.id).taskDescriptor?.(
			descriptor,
			compiledTask,
			launch,
			capability,
		) ?? descriptor
	);
}

/**
 * Prepare the sealed launch inputs for one task. Executor-specific launch parts (Pi extensions, fast
 * tier) belong to the executor and its policy, not to this sealed launch.
 */
export async function prepareWorkerTaskLaunch(
	cwd: string,
	run: WorkflowRunRecord,
	task: WorkflowTaskRunRecord,
	compiledTask: CompiledTask,
	requireArtifactBinding = false,
): Promise<PreparedWorkflowTaskLaunch> {
	const resourcePolicy = resolveWorkflowResourcePolicy(compiledTask);
	const toolProviders = compiledTask.runtime.toolProviders;
	const taskDir = dirname(fromStatePath(cwd, task.files.result));
	const artifactBinding = await sealArtifactBinding(
		task,
		taskDir,
		requireArtifactBinding,
	);
	// Host-tool inheritance (Pi executor only, WP6): the prepared launch carries the run's
	// HostContext exactly when the task inherits host tools. WP35: launch provenance then requires
	// the run's executor to be pi (it receives `inheritHostTools` as per-task descriptor config,
	// workflowTaskExecutorDescriptor), so other executors fail closed.
	const hostContext =
		compiledTask.runtime.inheritHostTools === true &&
		compiledTask.runtime.tools?.length !== 0
			? run.hostContext
			: undefined;
	const toolResultBudget = dynamicTaskToolResultBudgetConfiguration(task);
	return {
		...(resourcePolicy === undefined ? {} : { resourcePolicy }),
		...(hostContext === undefined ? {} : { hostContext: { ...hostContext } }),
		...(toolProviders
			? { toolProviders: clonePreparedToolProviders(toolProviders) }
			: {}),
		captureToolCalls: captureToolCallsEnabled(),
		...(toolResultBudget === undefined ? {} : { toolResultBudget }),
		...(artifactBinding === undefined ? {} : { artifactBinding }),
	};
}

async function sealArtifactBinding(
	task: WorkflowTaskRunRecord,
	taskDir: string,
	required: boolean,
): Promise<PreparedWorkflowTaskLaunch["artifactBinding"]> {
	if (
		!task.artifactGraph?.enabled ||
		task.artifactGraph.artifactAccess === "none"
	)
		return undefined;
	const manifestPath = join(taskDir, "source-manifest.json");
	const configPath = join(taskDir, ARTIFACT_ACCESS_CONFIG_FILE);
	if (!required && !existsSync(manifestPath) && !existsSync(configPath))
		return undefined;
	try {
		const [expectedManifestBytes, access] = await Promise.all([
			readFile(manifestPath, "utf8"),
			readArtifactAccessConfig(configPath),
		]);
		if (artifactAccessConfigPath(access.config) !== configPath)
			throw new Error("artifact access config path mismatch");
		return {
			manifestPath,
			expectedManifestBytes,
			configPath,
			expectedConfigBytes: access.bytes,
			serverSpec: artifactMcpServerSpec(access.config),
		};
	} catch {
		throw new Error("launch-bootstrap artifact binding is unavailable");
	}
}

async function assertPreparedWorkerTaskLaunch(
	preparedLaunch: PreparedWorkflowTaskLaunch,
): Promise<void> {
	if (preparedLaunch.artifactBinding) {
		let actualManifest: string;
		let actualConfig: string;
		try {
			[actualManifest, actualConfig] = await Promise.all([
				readFile(preparedLaunch.artifactBinding.manifestPath, "utf8"),
				readFile(preparedLaunch.artifactBinding.configPath, "utf8"),
			]);
		} catch {
			throw new Error("launch-bootstrap artifact binding is unavailable");
		}
		if (
			actualManifest !== preparedLaunch.artifactBinding.expectedManifestBytes ||
			actualConfig !== preparedLaunch.artifactBinding.expectedConfigBytes
		)
			throw new Error("launch-bootstrap artifact binding drift detected");
	}
}

function clonePreparedToolProviders(
	providers: Record<string, CompiledToolProvider>,
): Record<string, CompiledToolProvider> {
	return Object.fromEntries(
		Object.entries(providers).map(([tool, provider]) => [
			tool,
			{
				...provider,
				...(provider.fallbackTools !== undefined
					? { fallbackTools: [...provider.fallbackTools] }
					: {}),
				...(provider.mcpServer !== undefined
					? {
							mcpServer: {
								...provider.mcpServer,
								args: [...provider.mcpServer.args],
							},
						}
					: {}),
			},
		]),
	);
}

/** The task launches with the workflow_artifact MCP server (sealed binding, provider, or tool). */
function launchHasArtifactTool(
	preparedLaunch: Pick<
		PreparedWorkflowTaskLaunch,
		"toolProviders" | "artifactBinding"
	>,
	effectiveLaunchTools: readonly string[] | undefined,
): boolean {
	return (
		preparedLaunch.artifactBinding !== undefined ||
		Object.values(preparedLaunch.toolProviders ?? {}).some(
			(provider) => provider.mcpServer?.name === ARTIFACT_MCP_SERVER_NAME,
		) ||
		(effectiveLaunchTools ?? []).includes(WORKFLOW_ARTIFACT_TOOL_NAME)
	);
}

/** The web tools of a task, named positively (never "unavailable"); undefined without any. */
function webToolsHint(enabledTools: readonly string[]): string | undefined {
	const search = enabledTools.includes("web_search");
	const fetch = enabledTools.includes("fetch_content");
	if (!search && !fetch) return undefined;
	const use = [
		search ? "web_search to find sources" : undefined,
		fetch ? "fetch_content to read a page" : undefined,
	].filter((part): part is string => part !== undefined);
	return `Web tools are enabled for this task: use ${use.join(" and ")}. Report evidence gaps instead of broad raw document retrieval.`;
}

/**
 * 2026-12-24: on Pi, `fetch_content` brings the optional `get_search_content` along
 * (web-tools.ts `PI_WEB_READ_ON_TOOL`), which the enabled-tools line does not name. Conditional wording, because
 * pi-web-access can turn the tool off; it then never names it, and the line does not apply.
 */
function piReadOnHint(enabledTools: readonly string[]): string | undefined {
	if (!enabledTools.includes("fetch_content")) return undefined;
	return "When fetch_content says it showed only part of a page and names get_search_content, that tool is enabled too: instead of fetching the page again, read on with offset, or give findText several short terms (one or two words each) the passage must contain. findText matches literally, so a sentence you only expect to be there finds nothing.";
}

/** The worker system prompt before executor rendering (exported for tests; not package API). */
export function buildSystemPrompt(
	task: CompiledTask,
	effectiveLaunchTools: readonly string[] | undefined,
	options: {
		artifactTool?: boolean;
		inheritedHostTools?: readonly string[];
		/** Executor that runs the task; only Pi gets the read-on line ({@link piReadOnHint}). */
		executorId?: string;
	} = {},
): string {
	const workflowMaxDigestChars = task.artifactGraph?.output.maxDigestChars;
	const workflowRefsMinItems = task.artifactGraph?.output.refsMinItems;
	const workflowRefsUrlValidation =
		task.artifactGraph?.output.refsUrlValidation;
	const workflowOutputContract =
		task.foreachBatchSynthetic?.schema === "workflow-foreach-batch-v1"
			? [
					"# Workflow Output Contract",
					"This is a runtime-managed foreach batch. The exact outer control envelope is defined in the task prompt and overrides singleton control requirements.",
					"Your final response must start exactly with <control> and end exactly with </refs>, with no prose outside the three required sections.",
					"Do not add a singleton control.digest field or any other outer-envelope key not required by the batch prompt.",
				]
			: task.artifactGraph?.enabled
				? [
						"# Workflow Output Contract",
						"For this workflow task, the output protocol in the task prompt overrides any direct-response format in the agent definition.",
						"Your final response must start exactly with <control> and end exactly with </refs>.",
						"Do not include preambles, status updates, Markdown headings, or prose outside the required workflow output sections.",
						"Never start with status text such as 'I have enough evidence' or 'Composing output'; put all explanatory prose inside <analysis> only.",
						...(workflowMaxDigestChars !== undefined
							? [
									`The control.digest string is required and must be at most ${workflowMaxDigestChars} characters; prefer one short sentence.`,
								]
							: []),
						...(workflowRefsMinItems !== undefined && workflowRefsMinItems > 0
							? [
									`The <refs> JSON array must include at least ${workflowRefsMinItems} item${workflowRefsMinItems === 1 ? "" : "s"}. Include URLs or local file paths used by the analysis.`,
								]
							: []),
						...(workflowRefsUrlValidation
							? [
									"External URLs in <refs> are validated before completion. Use the available web tools to open the URL and check the evidence before citing it; replace stale or unreachable URLs with working canonical URLs or omit them.",
								]
							: []),
					]
				: [
						"When complete, provide a concise final report with findings, changed files if any, and blockers.",
					];
	// A user tool is called by its MCP name (`mcp__<server>__<tool>`, the same on Pi, Codex and Claude).
	const userToolNamesByTool = new Map<string, string>();
	for (const tool of effectiveLaunchTools ?? []) {
		const provider = task.runtime.toolProviders?.[tool];
		if (provider?.userTool !== undefined && provider.mcpServer !== undefined)
			userToolNamesByTool.set(
				tool,
				mcpPrefixedToolName(provider.mcpServer.name, provider.userTool.mcpTool),
			);
	}
	const enabledTools = (effectiveLaunchTools ?? []).map(
		(tool) => userToolNamesByTool.get(tool) ?? tool,
	);
	const userTools = [...userToolNamesByTool.values()];
	const inheritedHostTools = options.inheritedHostTools ?? [];
	const hostTools = inheritedHostTools.length > 0;
	const toolPolicy = [
		"# Effective Tool Policy",
		effectiveLaunchTools === undefined
			? "Tool availability follows the host's default tool selection."
			: enabledTools.length > 0
				? `Only these ${hostTools ? "workflow tools" : "tools"} are enabled for this workflow task: ${enabledTools.join(", ")}.`
				: `No ${hostTools ? "workflow tools" : "tools"} are enabled for this workflow task.`,
		// 2026-12-07 live check: with only the built-in web line below, workers read social pages with
		// fetch_content (login wall) and left the user's reader unused.
		userTools.length > 0
			? `User tools registered on this machine: ${userTools.join(", ")}. Read each one's description; where it says the tool handles something better than a built-in tool (for example pages the built-in tools cannot read), use it for that instead.`
			: undefined,
		// WP39b (live bundle 5, O8): inherited host tools (Pi executor only, never readOnly stages).
		hostTools
			? `Host tools inherited from the Pi session are also available: ${inheritedHostTools.map((name) => (name === "mcp__*" ? "mcp__* (matching MCP tools)" : name)).join(", ")}; use them when the task needs them. Discover MCP tools through tool_search or codemode; trust, exposure and permission checks still apply.`
			: undefined,
		effectiveLaunchTools === undefined
			? "Use only tools actually available from the host."
			: hostTools
				? "If the agent definition below mentions other tools, ignore those mentions; tools outside these two lists cannot be called in this workflow run."
				: "If the agent definition below mentions tools that are not in this enabled list, ignore those mentions; unavailable tools cannot be called in this workflow run.",
		enabledTools.includes("mcp__*") && !hostTools
			? "mcp__* includes matching active MCP tools, not a literal callable name. Discover them through tool_search or codemode; trust, exposure and permission checks still apply."
			: undefined,
		// C2/WP10: the workflow_web_* source-card tools are gone; web tools are the CLI's own.
		// 2026-11-03: the line said "Full cached search-content hydration is unavailable here" (a
		// pi-web-access detail); on Antigravity 7 of 16 verifiers then reported the web tools as
		// unavailable and made no web call. It now only says how to use them.
		!enabledTools.includes("get_search_content")
			? webToolsHint(enabledTools)
			: undefined,
		options.executorId === "pi" ? piReadOnHint(enabledTools) : undefined,
	].filter((line): line is string => typeof line === "string");
	return [
		`You are workflow worker '${task.agent}'.`,
		"You were launched by agent-workflow from a deterministic workflow spec.",
		"Do not assume parent conversation history.",
		"Do not launch other agents or orchestration workflows unless explicitly instructed.",
		...toolPolicy,
		...(options.artifactTool ? workflowArtifactToolGuidelinesSection() : []),
		...workflowOutputContract,
		"",
		"# Agent Definition",
		task.agentSystemPrompt.trim(),
		...(task.artifactGraph?.enabled
			? [
					"",
					"# Workflow Output Contract Reminder",
					"Ignore any agent-definition final-answer format that conflicts with the workflow output protocol. The first byte of your final answer must be '<' in <control>; place all prose inside <analysis>; end with </refs>.",
				]
			: []),
	].join("\n");
}

/**
 * Engine-issued executor attempt key (B3), stable per task attempt:
 * `awf1:<workflowRunId>:<taskId>:<16 hex>` where the hex is the first 16 characters of
 * SHA-256 over the launch authority's attempt identity (`launch-retry:N;output-retry:N;
 * resume:N[;physical:N];session:<id|none>`). A relaunch of the same logical attempt (crash
 * recovery, ack timeout) reuses the key, so an idempotent executor returns the existing ExecRef
 * instead of producing a second effect; every retry/resume/physical attempt gets a new key.
 */
export function workflowExecutorAttemptKey(
	run: Pick<WorkflowRunRecord, "runId">,
	task: Pick<WorkflowTaskRunRecord, "taskId">,
	launchAuthority: Pick<WorkflowLaunchAuthorityGrant, "attemptKey">,
): string {
	const digest = createHash("sha256")
		.update(launchAuthority.attemptKey, "utf8")
		.digest("hex")
		.slice(0, 16);
	return `awf1:${run.runId}:${task.taskId}:${digest}`;
}

/** B5: inherit the user's context files/skills only when the stage or agent opts in. */
/**
 * WP12a (live bundle 3 open problem 3): the compiled output protocol names the control schema
 * relative to the workflow bundle (`./schemas/…`), which does not resolve from the worker's cwd.
 * The prompt sent to the executor names the run's own copy of the schema
 * (`artifactGraph.output.controlSchemaPath`, absolute, under the run's `bundle/`) instead, so a
 * worker can read it from any cwd (also a worktree). The canonical task.md keeps the compiled text.
 */
export function renderControlSchemaPath(
	prompt: string,
	task: Pick<WorkflowTaskRunRecord, "artifactGraph">,
): string {
	const output = task.artifactGraph?.output;
	const relative = output?.controlSchema;
	const absolute = output?.controlSchemaPath;
	if (!relative || !absolute || !isAbsolute(absolute) || relative === absolute)
		return prompt;
	const marker = "workflow-local control schema file: ";
	return prompt.split(`${marker}${relative}`).join(`${marker}${absolute}`);
}

export function workflowTaskIsolation(compiledTask: CompiledTask): {
	inherit: boolean;
	scope?: { contextFiles: boolean; skills: boolean };
} {
	if (!workflowTaskInheritsContext(compiledTask)) return { inherit: false };
	// C2 (2026-11-08): say which part was asked for, so an adapter that can (Pi) keeps the rest isolated.
	return {
		inherit: true,
		scope: {
			contextFiles: compiledTask.inheritProjectContext === true,
			skills: compiledTask.inheritSkills === true,
		},
	};
}

/**
 * Engine approval policy (D2, R#4): kinds the stage's own tools imply are answered `allow`;
 * mutating kinds are never allowed for a read-only task in safe mode. Free mode is allowed before
 * tool-kind checks by decideApproval; safe denies other kinds without an interactive host (WP2b).
 */
export function workflowTaskApprovalPolicy(
	compiledTask: CompiledTask,
	forcedReadOnly = false,
	permissionMode?: PermissionMode,
): {
	allowKinds: ToolKind[];
	interactive: false;
} {
	const kinds = new Set<ToolKind>();
	const tools = compiledTask.runtime.tools ?? [...DEFAULT_WORKER_TOOLS];
	for (const tool of tools) {
		const kind = (WORKFLOW_TOOL_KINDS as Record<string, ToolKind | undefined>)[
			tool
		];
		if (kind !== undefined) kinds.add(kind);
	}
	const readOnly = enforcesReadOnly({
		readOnly: workflowTaskReadOnly(compiledTask) || forcedReadOnly,
		permissionMode,
	});
	const allowKinds = [...kinds]
		.filter((kind) => !(readOnly && isMutatingKind(kind)))
		.sort();
	return { allowKinds, interactive: false };
}

/**
 * `toolProviders[*].mcpServer` (WP4b, e.g. workflow_artifact) → `SubmitRequest.mcpServers`.
 * WP5b: the workflow_artifact server gets `--max-output-chars <artifactOutputLimitChars>` when the
 * run recorded an executor MCP output limit (`artifactServerOutputLimitForRun`); launch provenance
 * digests the same limited spec (launch-bootstrap-provenance `artifactIdentity`).
 */
export function preparedMcpServers(
	preparedLaunch: Pick<
		PreparedWorkflowTaskLaunch,
		"toolProviders" | "artifactBinding"
	>,
	options: { artifactOutputLimitChars?: number | null } = {},
): Array<{ name: string; command: string; args: string[] }> {
	const servers = new Map<
		string,
		{ name: string; command: string; args: string[] }
	>();
	for (const provider of Object.values(preparedLaunch.toolProviders ?? {})) {
		const server = provider.mcpServer;
		if (server === undefined) continue;
		const existing = servers.get(server.name);
		const candidate = {
			name: server.name,
			command: server.command,
			args: [...server.args],
		};
		if (
			existing !== undefined &&
			JSON.stringify(existing) !== JSON.stringify(candidate)
		)
			throw new Error(
				`tool providers declare conflicting MCP servers named ${server.name}`,
			);
		servers.set(server.name, candidate);
	}
	const sealed = preparedLaunch.artifactBinding?.serverSpec;
	if (sealed !== undefined) {
		const existing = servers.get(sealed.name);
		if (
			existing !== undefined &&
			(existing.command !== sealed.command ||
				JSON.stringify(existing.args) !== JSON.stringify(sealed.args))
		)
			throw new Error(
				"workflow_artifact MCP server drifted from the sealed artifact binding",
			);
	}
	const artifactServer = servers.get(ARTIFACT_MCP_SERVER_NAME);
	if (artifactServer !== undefined)
		servers.set(ARTIFACT_MCP_SERVER_NAME, {
			name: artifactServer.name,
			command: artifactServer.command,
			args: [
				...withArtifactMcpOutputLimit(
					artifactServer,
					options.artifactOutputLimitChars,
				).args,
			],
		});
	return [...servers.values()].sort((left, right) =>
		left.name.localeCompare(right.name),
	);
}

/**
 * R#5 (D2) worker gate: a task whose compiled safety requires a worktree launches only inside
 * the managed worktree recorded on the task. Throws before any executor effect.
 */
export function assertWorktreeEnforced(
	task: Pick<WorkflowTaskRunRecord, "taskId" | "cwd" | "worktree">,
	compiledTask: Pick<CompiledTask, "safety">,
): void {
	if (!compiledTask.safety.requiresWorktree) return;
	const path = task.worktree?.enabled === true ? task.worktree.path : undefined;
	if (typeof path !== "string" || resolve(task.cwd) !== resolve(path))
		throw new Error(
			`task ${task.taskId} can write and requires a managed worktree, but it is not running in one; refusing to launch (D2)`,
		);
}

export interface OneShotWorkerEnvelope {
	runId: string;
	attemptId: string;
	status: string;
	cwd?: string;
	artifacts?: Array<{ type: string; path: string; artifactCwd?: string }>;
}

/**
 * Shared entry point for one-off synchronous executor calls (workflow router comparison).
 * Honors setTaskRuntimeApiForTests. The call names its executor explicitly; an unavailable executor
 * throws before any launch.
 */
export async function runOneShotWorkerCall(
	options: Record<string, unknown> & { executor: string },
): Promise<OneShotWorkerEnvelope> {
	if (typeof options.executor !== "string" || options.executor.trim() === "")
		throw new Error("one-shot calls require an explicit executor");
	const api = await loadWorkerApi();
	const { executor: executorId, ...rest } = options;
	const selection = resolveRunExecutorSelection({
		runFlag: executorId,
	});
	return (await api.runWorker({
		// WP4e: engine calls always set the mode (engine default free; readOnly is intent only).
		permissionMode: "free",
		...rest,
		executor: selection.descriptor,
		readOnly: true,
		isolation: { inherit: false },
		env: { [AGENT_WORKFLOW_ROLE_ENV]: "worker" },
	})) as OneShotWorkerEnvelope;
}

/** The task runner on the agent-workflow runtime API (durable worker runs). */
export const runtimeTaskRunner: WorkflowTaskRunner = {
	refreshRun: refreshRunFromWorkerArtifacts,
	cleanupRun: cleanupWorkerRun,
	async prepareTaskLaunch(cwd, run, task, compiledTask) {
		return prepareWorkerTaskLaunch(cwd, run, task, compiledTask, true);
	},
	async launchTask(
		cwd,
		run,
		task,
		compiledTask,
		leaseSignal,
		workflowStopSignal,
		preparedLaunch,
	) {
		try {
			return await launchWorkerTask(
				cwd,
				run,
				task,
				compiledTask,
				leaseSignal,
				workflowStopSignal,
				preparedLaunch,
			);
		} catch (error) {
			if (
				leaseSignal?.aborted ||
				workflowStopSignal?.aborted ||
				isWorkflowStopRequestedError(error)
			) {
				throw error;
			}
			return {
				kind: "fatal",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	},
};

let restoreRuntimeTaskRunner: (() => void) | undefined;

/** Idempotently install the runtime task runner. */
export function ensureRuntimeTaskRunnerRegistered(): void {
	restoreRuntimeTaskRunner ??= setWorkflowTaskRunner(runtimeTaskRunner);
}

ensureRuntimeTaskRunnerRegistered();
