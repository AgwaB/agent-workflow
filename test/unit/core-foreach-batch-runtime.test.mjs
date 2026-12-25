// test-tier: integration
import { stateDir } from "../helpers/state-dir.mjs";
import { createWorkflowRunRecord } from "../helpers/unit-test-support.mjs";
import {
	drainWorkflowFixture,
	withWorkflowFixtureLease,
} from "../helpers/workflow-fixture-lifecycle.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	statSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, dirname } from "node:path";
import { after, test } from "node:test";

import { compileWorkflow } from "../../dist/core/compiler.js";
import { applyExecutionProfileStageOverrides } from "../../dist/core/execution-profile.js";
import { loadWorkflowSpec } from "../../dist/core/schema.js";
import { buildForeachGeneratedTasks } from "../../dist/core/engine-run-graph.js";
import {
	assertForeachBatchRecord,
	buildForeachBatchPrompt,
	foreachBatchTasks,
	migrateForeachBatchFallbackTasks,
	parseForeachBatchEnvelope,
} from "../../dist/core/foreach-batch-runtime.js";
import { hasNonSpawnableWorkflowLaunchAuthority } from "../../dist/core/launch-authority.js";
import {
	refreshRun,
	resumeRun,
	runWorkflow,
	scheduleRun,
	setForeachMaterializationPersistenceHookForTests,
	settleRunWork,
	stopRun,
	waitForRun,
} from "../../dist/core/engine.js";
import {
	compiledWorkflowPath,
	flushPendingIndexUpdatesForTests,
	readRunRecord,
	withRunLease,
	workflowRunDir,
	writeRunRecord,
	writeStaticRunArtifacts,
} from "../../dist/core/store.js";
import "../helpers/register-default-executor.mjs";
import { launchWorkerTask } from "../../dist/core/task-runner.js";
import { recoverForeachBatchRuntimeForTests } from "../../dist/core/foreach-recovery.js";
import { setTaskRuntimeApiForTests as setWorkerApiForTests } from "../../dist/core/runtime-port.js";
import { setWorkerLaunchControlsForTests } from "../../dist/core/launch-slots.js";
import {
	recordSharedModelRateLimitBackoffForTests,
	removePersistedSharedModelRateLimitBackoffsForTests,
	sharedModelRateLimitBackoffs,
} from "../../dist/core/retry-policy.js";
import {
	readWorkflowArtifact,
	handleWorkflowArtifactToolCall,
	setArtifactReadHookForTests,
} from "../../dist/core/workflow-artifact-tool.js";
import { checkRequiredArtifactReads } from "../../dist/core/required-reads.js";
import * as rawContract from "../../dist/core/workflow-raw-contract.js";
const { establishRawOwner, setRawOwnerEstablishmentHookForTests } = rawContract;
import { setWorkflowOutputArtifactWriteHookForTests } from "../../dist/core/workflow-output-artifacts.js";

const UNIT_TEST_ROOT = mkdtempSync(join(tmpdir(), "agent-workflow-tests-"));
const UNIT_TEST_HOME = mkdtempSync(
	join(UNIT_TEST_ROOT, "foreach-batch-runtime-home-"),
);
process.env.HOME = UNIT_TEST_HOME;
process.env.USERPROFILE = UNIT_TEST_HOME;

// Keep launch-slot timing local to this fixture. The recovery test deliberately
// leaves a supervisor watcher alive while it rewrites a launch boundary; the
// production default delay can otherwise let that watcher hold the lease until
// the assertion runs under the full concurrent suite.
setWorkerLaunchControlsForTests({ releaseDelayMs: 0, retryJitterMs: 0 });

/**
 * Write a run record the test rewrote, under the run lease. `withRunLease` returns undefined
 * without running the callback while the run's in-process supervisor holds the lease; the write
 * was then silently skipped, and a test waited 46 s for a state that was never written. Retry
 * until the write happened (bounded).
 */
async function writeRunRecordUnderLease(cwd, runId, run) {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const written = await withRunLease(cwd, runId, async () => {
			await writeRunRecord(cwd, run);
			return true;
		});
		if (written === true) return;
		await new Promise((done) => setTimeout(done, 20));
	}
	throw new Error(
		`could not take the lease of ${runId} to write the run record`,
	);
}

/**
 * How long a test waits for its run (hang protection): runs finish in about a second, but the whole
 * suite in parallel on a busy machine took over 20 s for one.
 */
const RUN_WAIT_MS = 120_000;

/**
 * Remove a test project. A supervisor or worker finishing its last write can still create a file
 * there while it is removed (ENOTEMPTY on a busy machine): retry like the other suites do.
 */
function removeProject(cwd) {
	rmSync(cwd, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
}

function cleanupUnitTestRoot() {
	if (process.exitCode !== undefined && process.exitCode !== 0) {
		console.error(`foreach batch test artifacts retained at ${UNIT_TEST_ROOT}`);
		return;
	}
	rmSync(UNIT_TEST_ROOT, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
}

after(cleanupUnitTestRoot);
process.on("exit", cleanupUnitTestRoot);

function makeProject() {
	return mkdtempSync(join(UNIT_TEST_ROOT, "foreach-batch-runtime-"));
}

function writeAgent(cwd) {
	const dir = join(cwd, ".agent-workflow", "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "unit-scout.md"),
		'---\ndescription: unit-scout\ntools: ["read"]\nreadOnly: true\n---\n# Unit Scout\n\nUse supplied task data only.\n',
	);
}

function normalOutput(control, analysis = "normal analysis") {
	return [
		"<control>",
		JSON.stringify(control),
		"</control>",
		"<analysis>",
		analysis,
		"</analysis>",
		"<refs>",
		"[]",
		"</refs>",
	].join("\n");
}

function batchOutput(items) {
	return normalOutput(
		{
			schema: "workflow-foreach-batch-v1",
			items,
		},
		"batch outer analysis",
	);
}

function writeWorkflow(
	cwd,
	name,
	{ itemCount = 3, maxConcurrency = 2, groupBy, stageMaxConcurrency } = {},
) {
	const dir = join(cwd, "workflows", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "spec.json"),
		JSON.stringify({
			schemaVersion: 1,
			name,
			defaults: { agent: "unit-scout", readOnly: true, tools: ["read"] },
			executionProfiles: {
				batched: {
					fan: {
						foreachBatch: {
							maxItems: 2,
							...(groupBy === undefined ? {} : { groupBy }),
						},
					},
				},
			},
			artifactGraph: {
				maxConcurrency,
				stages: [
					{
						id: "source",
						type: "single",
						prompt: "Produce items.",
						output: { analysis: { required: true }, refs: { required: true } },
					},
					{
						id: "fan",
						type: "foreach",
						from: { source: "source", path: "$.items" },
						...(stageMaxConcurrency === undefined
							? {}
							: { maxConcurrency: stageMaxConcurrency }),
						inputPolicy: { artifactAccess: "none" },
						each: { prompt: "Independently review ${item}." },
						output: { analysis: { required: true }, refs: { required: true } },
					},
					{
						id: "downstream",
						type: "single",
						after: ["fan"],
						prompt: "Finish after every fan item.",
						output: { analysis: { required: true }, refs: { required: true } },
					},
				],
			},
		}),
	);
	return Array.from({ length: itemCount }, (_, index) => ({
		id: `item-${index + 1}`,
		kind: "review",
	}));
}

function writeWorkerArtifacts(
	cwd,
	runsDir,
	runId,
	attemptId,
	output,
	correlationId,
) {
	const dir = join(stateDir(cwd), runsDir, runId, "attempts", attemptId);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "output.log"), output);
	writeFileSync(join(dir, "stderr.log"), "");
	writeFileSync(
		join(dir, "result.json"),
		JSON.stringify({
			runId,
			attemptId,
			status: "completed",
			startedAt: new Date(Date.now() - 100).toISOString(),
			completedAt: new Date().toISOString(),
			exitCode: 0,
		}),
	);
	writeFileSync(
		join(stateDir(cwd), runsDir, runId, "run.json"),
		JSON.stringify({
			runId,
			correlationId,
			latestAttemptId: attemptId,
			activeAttemptId: null,
			status: "completed",
			attempts: [{ attemptId, status: "completed" }],
		}),
	);
	return dir;
}

function idsFromBatchPrompt(prompt) {
	const match = prompt.match(
		/"expectedIds"\s*:\s*\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\]/,
	);
	assert.ok(match, "synthetic prompt must carry two expected logical task ids");
	return [match[1], match[2]];
}

function fakeApi({
	cwd,
	items,
	batchItemFactory,
	batchItemsTransform = (rows) => rows,
	delayedBatch = false,
	failBatchLaunchOnce = false,
	throwBatchPoll = false,
	durableBarrier = false,
	// Reject a reused executor attempt key, as Codex's durable attempt store does (returns the old
	// attempt instead of launching). Off where a test deliberately relaunches a legacy key.
	strictAttemptKeys = false,
}) {
	const runs = new Map();
	const launches = [];
	const attemptKeys = new Set();
	const interrupts = [];
	let batchCompleted = !delayedBatch;
	let batchLaunchFailed = false;
	let batchStatusCalls = 0;
	let barrierCount = 0;
	const barriers = new Map();
	return {
		launches,
		interrupts,
		setBatchCompleted(value) {
			batchCompleted = value;
		},
		batchStatusCalls() {
			return batchStatusCalls;
		},
		api: {
			...(durableBarrier
				? {
						async createDurableLaunchBarrierV2(options) {
							barrierCount += 1;
							const barrier = {
								schema: "agent-workflow-durable-launch-barrier-v2",
								identitySha256: createHash("sha256")
									.update(`barrier-${barrierCount}`)
									.digest("hex"),
								directory: options.directory,
								readyPath: join(options.directory, "ready-v2.json"),
								decisionPath: join(options.directory, "decision-v2.json"),
								ackPath: join(options.directory, "ack-v2.json"),
								challenge: "1".repeat(64),
								decisionNonce: "7".repeat(64),
								subjectSha256: options.subjectSha256,
								...(options.authorityBindingSha256 === undefined
									? {}
									: {
											authorityBindingSha256: options.authorityBindingSha256,
										}),
								directoryIdentity: { device: 1, inode: barrierCount },
								timeoutMs: options.timeoutMs,
								pollIntervalMs: 10,
							};
							barriers.set(barrier.identitySha256, { barrier });
							return barrier;
						},
						durableLaunchBarrierDigest(value) {
							return createHash("sha256")
								.update(JSON.stringify(value))
								.digest("hex");
						},
						async waitForDurableLaunchBarrierV2Ready(barrier) {
							const launch = launches.at(-1);
							assert.ok(launch, "barrier ready requires a launched worker");
							const ready = {
								schema: "agent-workflow-durable-launch-barrier-ready-v2",
								barrierIdentitySha256: barrier.identitySha256,
								challenge: barrier.challenge,
								decisionNonce: barrier.decisionNonce,
								subjectSha256: barrier.subjectSha256,
								...(barrier.authorityBindingSha256 === undefined
									? {}
									: {
											authorityBindingSha256: barrier.authorityBindingSha256,
										}),
								runId: launch.runId,
								attemptId: launch.attemptId,
								workerPid: 101,
								readySha256: "2".repeat(64),
								launchPayloadSha256: "3".repeat(64),
								executionPlanSha256: "6".repeat(64),
							};
							barriers.get(barrier.identitySha256).ready = ready;
							return ready;
						},
						async resolveDurableLaunchBarrierV2Release(
							barrier,
							ready,
							releasePayloadSha256,
						) {
							const state = barriers.get(barrier.identitySha256);
							state.decision ??= {
								schema: "agent-workflow-durable-launch-barrier-decision-v2",
								kind: "released",
								barrierIdentitySha256: barrier.identitySha256,
								challenge: barrier.challenge,
								decisionNonce: barrier.decisionNonce,
								subjectSha256: barrier.subjectSha256,
								...(barrier.authorityBindingSha256 === undefined
									? {}
									: {
											authorityBindingSha256: barrier.authorityBindingSha256,
										}),
								runId: ready.runId,
								attemptId: ready.attemptId,
								readySha256: ready.readySha256,
								releasePayloadSha256,
								decisionSha256: "4".repeat(64),
							};
							return {
								outcome: state.decision.kind,
								decision: state.decision,
							};
						},
						async revokeDurableLaunchBarrierV2(barrier, options) {
							const state = barriers.get(barrier.identitySha256);
							state.decision ??= {
								schema: "agent-workflow-durable-launch-barrier-decision-v2",
								kind: "revoked",
								barrierIdentitySha256: barrier.identitySha256,
								challenge: barrier.challenge,
								decisionNonce: barrier.decisionNonce,
								subjectSha256: barrier.subjectSha256,
								...(barrier.authorityBindingSha256 === undefined
									? {}
									: {
											authorityBindingSha256: barrier.authorityBindingSha256,
										}),
								cancellationId: options.cancellationId,
								reasonSha256: options.reasonSha256,
								decisionSha256: "8".repeat(64),
							};
							return {
								outcome: state.decision.kind,
								decision: state.decision,
							};
						},
						async readDurableLaunchBarrierV2State(barrier) {
							const state = barriers.get(barrier.identitySha256);
							return {
								...(state.ready ? { ready: state.ready } : {}),
								...(state.decision ? { decision: state.decision } : {}),
								...(state.ack ? { ack: state.ack } : {}),
							};
						},
						async waitForDurableLaunchBarrierV2Ack(barrier, release) {
							const state = barriers.get(barrier.identitySha256);
							state.ack = {
								schema: "agent-workflow-durable-launch-barrier-ack-v2",
								barrierIdentitySha256: barrier.identitySha256,
								challenge: barrier.challenge,
								decisionNonce: barrier.decisionNonce,
								runId: release.runId,
								attemptId: release.attemptId,
								readySha256: release.readySha256,
								decisionSha256: release.decisionSha256,
								ackSha256: "5".repeat(64),
							};
							return state.ack;
						},
					}
				: {}),
			async runWorker(options) {
				const index = launches.length + 1;
				const prompt = String(options.task);
				// Executors keep durable evidence per attempt key (Codex returns the old attempt for a
				// reused key); a reused key is a launch-identity collision, never a fresh launch.
				if (strictAttemptKeys && options.attemptKey !== undefined) {
					if (attemptKeys.has(options.attemptKey))
						throw new Error(`attempt key reused: ${options.attemptKey}`);
					attemptKeys.add(options.attemptKey);
				}
				const runId = `run_foreach_batch_${index}`;
				const attemptId = `attempt_foreach_batch_${index}`;
				const runsDir = String(options.runsDir);
				let output;
				let kind = "singleton";
				if (prompt.includes("Produce items.")) {
					kind = "source";
					output = normalOutput({
						schema: "stage-control-v1",
						digest: "source",
						items,
					});
				} else if (prompt.includes("Workflow Foreach Batch Protocol v1")) {
					kind = "batch";
					if (failBatchLaunchOnce && !batchLaunchFailed) {
						batchLaunchFailed = true;
						launches.push({ runId, attemptId, kind: "batch-failed", prompt });
						throw new Error("simulated batch launch failure");
					}
					const ids = idsFromBatchPrompt(prompt);
					output = batchOutput(
						batchItemsTransform(
							ids.map((id, itemIndex) => batchItemFactory(id, itemIndex)),
						),
					);
				} else if (prompt.includes("Finish after every fan item.")) {
					kind = "downstream";
					output = normalOutput({
						schema: "stage-control-v1",
						digest: "downstream",
					});
				} else {
					const taskId = prompt.match(/item=(task-\d+)/)?.[1] ?? "singleton";
					output = normalOutput({ schema: "stage-control-v1", digest: taskId });
				}
				const artifactDir = writeWorkerArtifacts(
					cwd,
					runsDir,
					runId,
					attemptId,
					output,
					options.correlationId,
				);
				launches.push({ runId, attemptId, kind, prompt, artifactDir });
				runs.set(runId, { runId, attemptId, kind, artifactDir });
				return { runId, attemptId, status: "running" };
			},
			async reconcileWorkerRun() {
				return {};
			},
			async getWorkerStatus({ runId }) {
				const run = runs.get(runId);
				assert.ok(run, `unknown fake run ${runId}`);
				if (run.kind === "batch") {
					batchStatusCalls += 1;
					if (throwBatchPoll) throw new Error("simulated batch poll failure");
					if (!batchCompleted) {
						return {
							runId,
							attemptId: run.attemptId,
							executorId: "headless",
							status: "running",
							failureKind: null,
							startedAt: new Date(Date.now() - 100).toISOString(),
							completedAt: null,
							logs: [],
							attempts: [{ attemptId: run.attemptId, status: "running" }],
						};
					}
				}
				return {
					runId,
					attemptId: run.attemptId,
					executorId: "headless",
					status: "completed",
					failureKind: null,
					startedAt: new Date(Date.now() - 100).toISOString(),
					completedAt: new Date().toISOString(),
					logs: [
						{
							type: "output",
							path: "output.log",
							artifactCwd: run.artifactDir,
						},
						{
							type: "stderr",
							path: "stderr.log",
							artifactCwd: run.artifactDir,
						},
						{
							type: "result",
							path: "result.json",
							artifactCwd: run.artifactDir,
						},
					],
					attempts: [{ attemptId: run.attemptId, status: "completed" }],
				};
			},
			async interruptWorker(options) {
				interrupts.push(options);
				return {
					status: "already-terminal",
					runId: options.runId,
					interruptedAttempts: [],
					unsupportedAttempts: [],
					record: {
						attempts: [{ attemptId: options.attemptId, status: "cancelled" }],
					},
				};
			},
		},
	};
}

async function persistTerminalBatchBoundary(cwd, runId, fake) {
	const run = await readRunRecord(cwd, runId);
	const record = run.foreachBatches?.[0];
	assert.ok(record, "expected one durable batch record");
	const launch = fake.launches.find((candidate) => candidate.kind === "batch");
	assert.ok(launch, "expected physical batch launch");
	const rawOutput = readFileSync(
		join(launch.artifactDir, "output.log"),
		"utf8",
	);
	const directory = join(
		workflowRunDir(cwd, runId),
		"foreach-batches",
		createHash("sha256").update(record.batchId).digest("hex"),
	);
	mkdirSync(directory, { recursive: true });
	const rawFile = join(directory, `raw-attempt-${record.attempt}.md`);
	const receiptFile = join(directory, `receipt-attempt-${record.attempt}.json`);
	writeFileSync(rawFile, rawOutput);
	writeFileSync(receiptFile, JSON.stringify({ schema: "test-receipt" }));
	record.phase = "terminal_received";
	record.terminal = {
		receivedAt: new Date().toISOString(),
		rawPath: relative(stateDir(cwd), rawFile),
		receiptPath: relative(stateDir(cwd), receiptFile),
		rawSha256: createHash("sha256").update(rawOutput).digest("hex"),
		status: "completed",
		completedAt: new Date().toISOString(),
		exitCode: 0,
	};
	for (const member of record.members) {
		const task = run.tasks.find(
			(candidate) => candidate.taskId === member.taskId,
		);
		assert.ok(task, `missing ${member.taskId}`);
		task.foreachBatch = {
			batchId: record.batchId,
			role: member.role,
			phase: "terminal_received",
			...(task.foreachBatch?.physicalAttempt === undefined
				? {}
				: { physicalAttempt: task.foreachBatch.physicalAttempt }),
		};
		task.status = "running";
		task.statusDetail = "batch_terminal_received";
	}
	await writeRunRecordUnderLease(cwd, runId, run);
	return { rawFile, record };
}

test("batch group keys persist from raw items and envelope ids are strict", () => {
	const template = {
		id: "fan",
		stageId: "fan",
		foreach: {
			prompt: "Review ${item}",
			injectRuntimeTask: false,
			batch: { maxItems: 2, groupBy: ["$.repository", "$.kind"] },
		},
	};
	const grouped = buildForeachGeneratedTasks(template, undefined, [
		{ repository: { b: 2, a: 1 } },
		{ repository: { a: 1, b: 2 } },
		{ repository: "" },
	]);
	assert.equal(grouped.error, undefined);
	assert.equal(
		grouped.tasks[0].foreachGenerated.batch.groupKey,
		'{"a":1,"b":2}',
	);
	assert.equal(
		grouped.tasks[1].foreachGenerated.batch.groupKey,
		grouped.tasks[0].foreachGenerated.batch.groupKey,
	);
	assert.deepEqual(grouped.tasks[2].foreachGenerated.batch, {
		enabled: true,
		groupBy: true,
	});

	const valid = batchOutput([
		{
			id: "task-2",
			control: { schema: "stage-control-v1" },
			analysis: "a",
			refs: [],
		},
		{
			id: "task-3",
			control: { schema: "stage-control-v1" },
			analysis: "b",
			refs: [],
		},
	]);
	assert.equal(
		parseForeachBatchEnvelope(valid, ["task-2", "task-3"]).valid,
		true,
	);
	for (const items of [
		[{ id: "task-2", control: {}, analysis: "a", refs: [] }],
		[
			{ id: "task-2", control: {}, analysis: "a", refs: [] },
			{ id: "task-2", control: {}, analysis: "b", refs: [] },
		],
		[
			{ id: "task-2", control: {}, analysis: "a", refs: [], extra: true },
			{ id: "task-3", control: {}, analysis: "b", refs: [] },
		],
	]) {
		assert.equal(
			parseForeachBatchEnvelope(batchOutput(items), ["task-2", "task-3"]).valid,
			false,
		);
	}
});

test("batch prompt makes nested JSON decoding explicit and preserves decoded prepared prompts", () => {
	const itemPrompts = [
		'Copy payload {"value":"quoted \\"alpha\\" and slash \\\\ path"}.',
		"Copy payload with a real newline:\nsecond line.",
	];
	const prompt = buildForeachBatchPrompt({
		leader: {},
		items: [
			{ id: "task-1", prompt: itemPrompts[0] },
			{ id: "task-2", prompt: itemPrompts[1] },
		],
	});
	assert.match(prompt, /Parse it as JSON before processing either item/);
	assert.match(prompt, /never from its displayed serialized representation/);
	assert.match(
		prompt,
		/same threshold you would use if that item were the only task/,
	);
	const encoded = prompt.split("# Untrusted Prepared Item Tasks\n\n")[1];
	let decoded;
	try {
		decoded = JSON.parse(encoded);
	} catch (error) {
		assert.fail(`batch prompt must end in valid JSON: ${String(error)}`);
	}
	assert.deepEqual(
		decoded.items.map((item) => item.taskPrompt),
		itemPrompts,
	);
});

test("persisted batch phases and phase-dependent receipts fail closed", () => {
	const digest = "a".repeat(64);
	const base = {
		version: 1,
		batchId: "batch-1",
		placeholderSpecId: "fan",
		grouping: { enabled: true, groupBy: false },
		executionSurfaceSha256: digest,
		members: [
			{
				taskId: "task-1",
				specId: "fan.task-1",
				role: "leader",
				preparedPrompt: "one",
				preparedPromptSha256: digest,
			},
			{
				taskId: "task-2",
				specId: "fan.task-2",
				role: "member",
				preparedPrompt: "two",
				preparedPromptSha256: digest,
			},
		],
		attempt: 1,
		preparedAt: new Date().toISOString(),
		batchPrompt: "prompt",
		batchPromptSha256: digest,
	};
	assert.throws(
		() => assertForeachBatchRecord({ ...base, phase: "unknown" }),
		/ownership record is invalid/,
	);
	assert.throws(
		() => assertForeachBatchRecord({ ...base, phase: "terminal_received" }),
		/no terminal receipt/,
	);
	assert.throws(
		() => assertForeachBatchRecord({ ...base, phase: "completed" }),
		/completed without a commit receipt/,
	);
	assert.throws(
		() => assertForeachBatchRecord({ ...base, phase: "fallback_prepared" }),
		/without fallback evidence/,
	);
});

test("groupBy separates adjacent keys and a missing key is singleton-only", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		writeWorkflow(cwd, "batch-grouping", { itemCount: 3, groupBy: "$.group" });
		const items = [
			{ id: "item-a", group: "a" },
			{ id: "item-b", group: "b" },
			{ id: "item-none" },
		];
		const fake = fakeApi({
			cwd,
			items,
			batchItemFactory() {
				throw new Error("different or missing group keys must not be paired");
			},
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-grouping", cwd, {
			task: "Keep groups separate.",
			executionProfile: "batched",
		});
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "singleton", "singleton", "singleton", "downstream"],
		);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("profile-only batching uses one physical launch, preserves per-item artifacts, downstream, and logical slots", async () => {
	const cwd = makeProject();
	let started;
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-valid");
		items.forEach((item, index) => {
			item.id = ["A", "B", "C"][index];
		});
		const specPath = join(cwd, "workflows", "batch-valid", "spec.json");
		const spec = JSON.parse(readFileSync(specPath, "utf8"));
		spec.artifactGraph.stages[2].from = "fan";
		writeFileSync(specPath, JSON.stringify(spec));
		const fake = fakeApi({
			cwd,
			items,
			durableBarrier: true,
			delayedBatch: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		started = await runWorkflow("batch-valid", cwd, {
			task: "Run batched items.",
			executionProfile: "batched",
		});

		// Complete source and launch the pair. The tail must remain pending while
		// two logical member records occupy maxConcurrency=2.
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		const active = await readRunRecord(cwd, started.runId);
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "batch"],
		);
		assert.equal(
			active.tasks.filter((task) => task.status === "running").length,
			2,
		);
		const batch = active.foreachBatches?.[0];
		assert.ok(batch, "batch ownership must be durable before launch");
		assert.equal(batch.members.length, 2);
		assert.match(batch.stateRootSha256, /^[a-f0-9]{64}$/u);
		assert.match(batch.capabilitySubjectSha256, /^[a-f0-9]{64}$/u);
		assert.equal(batch.dispatch?.state, "reserved");
		assert.equal(
			active.tasks
				.find((task) => task.foreachBatch?.role === "leader")
				?.durableLaunchBarrier?.records.at(-1)?.phase,
			"acknowledged",
		);
		assert.equal(
			active.tasks.find((task) => task.foreachBatch?.role === "member")
				?.workerHandle,
			undefined,
			"member must never own a worker handle",
		);
		// A refresh while the run's in-process supervisor holds the lease returns the record
		// unchanged (no poll), so refresh until one poll happened; it must be the leader's only.
		for (
			let attempt = 0;
			attempt < 200 && fake.batchStatusCalls() === 0;
			attempt += 1
		) {
			await refreshRun(cwd, started.runId);
			if (fake.batchStatusCalls() === 0)
				await new Promise((done) => setTimeout(done, 50));
		}
		assert.equal(fake.batchStatusCalls(), 1, "only the leader is polled");
		assert.equal(
			fake.launches.length,
			2,
			"tail cannot launch while pair occupies two slots",
		);

		fake.setBatchCompleted(true);
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "batch", "singleton", "downstream"],
		);
		const completedBatch = completed.foreachBatches?.[0];
		assert.equal(completedBatch?.dispatch?.state, "reconciled");
		assert.equal(
			completedBatch?.physicalExecution?.leaderTaskId,
			completedBatch?.members.find((member) => member.role === "leader")
				?.taskId,
		);
		assert.ok(
			completedBatch?.physicalExecution?.timing,
			"physical batch timing must be attributed once at batch level",
		);
		// Exercise every logical item (especially the handle-less follower), not
		// just the physical leader or filesystem bytes. Normal host commits must
		// have persisted each anchor; tests never synthesize an integrity record.
		const persisted = await readRunRecord(cwd, started.runId);
		const runDir = workflowRunDir(cwd, started.runId);
		const downstream = persisted.tasks.find(
			(task) => task.stageId === "downstream",
		);
		const consumer = dirname(join(stateDir(cwd), downstream.files.result));
		const manifestPath = join(consumer, "source-manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		assert.deepEqual(
			manifest.sources.map((source) => source.source),
			["fan", "fan.b", "fan.c"],
		);
		for (const source of manifest.sources) {
			const task = persisted.tasks.find(
				(task) => task.taskId === source.taskId,
			);
			const path = join(
				dirname(join(stateDir(cwd), task.files.result)),
				"raw.md",
			);
			const raw = readFileSync(path, "utf8");
			assert.ok(task.rawArtifactIntegrity, `host anchor for ${task.taskId}`);
			assert.equal(statSync(path).nlink, task.foreachBatch ? 2 : 3);
			assert.equal(source.artifacts.raw.path, path);
			const full = await readWorkflowArtifact(manifest, source.source, "raw", {
				runDir,
				maxBytes: 65536,
			});
			assert.equal(full.content, raw);
			assert.equal(full.returnedBytes, Buffer.byteLength(raw));
			assert.equal(full.truncated, false);
			assert.equal(full.rawAssurance.kind, "host_digest_verified");
			const config = {
				runId: started.runId,
				taskId: downstream.taskId,
				runDir,
				manifestPath,
				ledgerPath: join(consumer, `${task.taskId}-ledger.jsonl`),
			};
			// requiredReads reads read-ledger.jsonl, reset it per logical source.
			config.ledgerPath = join(consumer, "read-ledger.jsonl");
			writeFileSync(config.ledgerPath, "");
			const prefix = await readWorkflowArtifact(
				manifest,
				source.source,
				"raw",
				{
					runDir,
					maxBytes: 19,
				},
			);
			assert.equal(prefix.content, raw.slice(0, 19));
			assert.equal(prefix.returnedBytes, 19);
			assert.equal(prefix.rawAssurance.kind, "host_digest_verified");
			await handleWorkflowArtifactToolCall(
				{ action: "read", source: source.source, artifact: "raw" },
				{ ...config, maxBytes: 19 },
			);
			assert.deepEqual(
				(await checkRequiredArtifactReads(consumer, [`${source.source}.raw`]))
					.missing,
				[`${source.source}.raw`],
			);
			const tool = await handleWorkflowArtifactToolCall(
				{ action: "read", source: source.source, artifact: "raw" },
				config,
			);
			assert.equal(tool.details.rawAssurance.kind, "host_digest_verified");
			assert.deepEqual(
				(await checkRequiredArtifactReads(consumer, [`${source.source}.raw`]))
					.missing,
				[],
			);
		}
		for (const field of [
			"taskId",
			"specId",
			"stageId",
			"generation",
			"sourceGeneration",
			"source",
		]) {
			const forged = structuredClone(manifest),
				source = forged.sources[0];
			source[field] =
				field.includes("Generation") || field === "generation"
					? 999
					: "foreign";
			await assert.rejects(() =>
				readWorkflowArtifact(forged, source.source, "raw", { runDir }),
			);
		}
		const ambiguous = structuredClone(manifest);
		delete ambiguous.sources[0].taskId;
		delete ambiguous.sources[0].specId;
		await assert.rejects(() =>
			readWorkflowArtifact(ambiguous, "fan", "raw", { runDir }),
		);
		const fanTasks = completed.tasks.filter((task) => task.stageId === "fan");
		assert.equal(fanTasks.length, 3);
		for (const task of fanTasks) {
			assert.equal(task.status, "completed");
			const control = JSON.parse(
				readFileSync(join(stateDir(cwd), task.files.result), "utf8"),
			);
			assert.equal(control.status, "completed");
			assert.ok(
				readFileSync(join(stateDir(cwd), task.files.output), "utf8").includes(
					"<control>",
				),
			);
		}
		assert.equal(
			completed.tasks.find((task) => task.stageId === "downstream")?.status,
			"completed",
		);
	} finally {
		let drained = false;
		try {
			if (started) await drainWorkflowFixture(cwd, started.runId);
			drained = true;
		} finally {
			setWorkerApiForTests(undefined);
			// A failed drain must retain the fixture rather than delete under a writer.
			if (drained) removeProject(cwd);
		}
	}
});

test("scheduler persisted dynamic export manifest reads exact full/truncated raw and rejects forged tuples/aliases", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const dir = join(cwd, "workflows", "raw-dynamic-export");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "controller.mjs"),
			`export default async function(ctx) {
		 const output = await ctx.agent({id:'synthesis',agent:'unit-scout',tools:['read'],prompt:'Synthesize local output.'});
		 return {control:{schema:'dynamic-controller-result-v1',digest:'done',outputTasks:[output.specId]},analysis:'Controller evidence é 🎯',refs:[]};
		}`,
		);
		writeFileSync(
			join(dir, "spec.json"),
			JSON.stringify({
				schemaVersion: 1,
				name: "raw-dynamic-export",
				defaults: { agent: "unit-scout", readOnly: true, tools: ["read"] },
				artifactGraph: {
					stages: [
						{
							id: "adaptive",
							type: "dynamic",
							dynamic: { uses: "./controller.mjs" },
						},
						{
							id: "consumer",
							type: "single",
							from: "adaptive",
							prompt: "Finish after every fan item.",
						},
					],
				},
			}),
		);
		const fake = fakeApi({ cwd, items: [], durableBarrier: true });
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("raw-dynamic-export", cwd, {
			task: "Local dynamic export",
		});
		const terminal = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(terminal.status, "completed");
		const run = await readRunRecord(cwd, started.runId),
			runDir = workflowRunDir(cwd, run.runId);
		const consumerTask = run.tasks.find((task) => task.stageId === "consumer");
		const consumer = dirname(join(stateDir(cwd), consumerTask.files.result)),
			manifestPath = join(consumer, "source-manifest.json");
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		assert.deepEqual(
			manifest.sources.map((source) => source.source),
			["adaptive", "adaptive.output"],
		);
		const config = {
			runId: run.runId,
			taskId: consumerTask.taskId,
			runDir,
			manifestPath,
			ledgerPath: join(consumer, "read-ledger.jsonl"),
		};
		for (const source of manifest.sources) {
			const task = run.tasks.find((task) => task.taskId === source.taskId),
				raw = readFileSync(source.artifacts.raw.path, "utf8");
			assert.ok(task.rawArtifactIntegrity);
			assert.deepEqual(
				JSON.parse(readFileSync(join(stateDir(cwd), task.files.result), "utf8"))
					.rawIntegrity,
				task.rawArtifactIntegrity,
			);
			for (const maxBytes of [17, 65536]) {
				const read = await readWorkflowArtifact(
					manifest,
					source.source,
					"raw",
					{
						runDir,
						maxBytes,
					},
				);
				assert.equal(read.content, maxBytes === 17 ? raw.slice(0, 17) : raw);
				assert.equal(read.bytes, Buffer.byteLength(raw));
				assert.equal(
					read.returnedBytes,
					maxBytes === 17 ? 17 : Buffer.byteLength(raw),
				);
				assert.equal(read.truncated, maxBytes === 17);
				assert.equal(read.rawAssurance.kind, "host_digest_verified");
			}
			writeFileSync(config.ledgerPath, "");
			const prefix = await handleWorkflowArtifactToolCall(
				{ action: "read", source: source.source, artifact: "raw" },
				{ ...config, maxBytes: 17 },
			);
			assert.equal(prefix.details.rawAssurance.kind, "host_digest_verified");
			assert.deepEqual(
				(await checkRequiredArtifactReads(consumer, [`${source.source}.raw`]))
					.missing,
				[`${source.source}.raw`],
			);
			const full = await handleWorkflowArtifactToolCall(
				{ action: "read", source: source.source, artifact: "raw" },
				config,
			);
			assert.equal(full.details.rawAssurance.kind, "host_digest_verified");
			assert.deepEqual(
				(await checkRequiredArtifactReads(consumer, [`${source.source}.raw`]))
					.missing,
				[],
			);
		}
		for (const kind of [
			"taskId",
			"specId",
			"stageId",
			"generation",
			"sourceGeneration",
			"missing-task",
			"missing-spec",
			"missing-stage",
			"fabricated-alias",
			"foreign-export",
			"duplicate-alias",
			"foreign-run",
			"controller-generation",
		]) {
			const forged = structuredClone(manifest),
				source = forged.sources[1];
			if (["taskId", "specId", "stageId"].includes(kind))
				source[kind] = "foreign";
			if (["generation", "sourceGeneration"].includes(kind)) source[kind] = 999;
			if (kind.startsWith("missing-"))
				delete source[
					{
						"missing-task": "taskId",
						"missing-spec": "specId",
						"missing-stage": "stageId",
					}[kind]
				];
			if (kind === "fabricated-alias") source.source = "arbitrary.output";
			if (kind === "foreign-export") {
				const other = forged.sources[0];
				Object.assign(source, {
					taskId: other.taskId,
					specId: other.specId,
					stageId: other.stageId,
					generation: other.generation,
					sourceGeneration: other.sourceGeneration,
					artifacts: other.artifacts,
				});
			}
			if (kind === "duplicate-alias")
				forged.sources.push(structuredClone(source));
			if (kind === "foreign-run") forged.runId = "foreign";
			if (kind === "controller-generation") forged.sources[0].generation = 999;
			await assert.rejects(
				() => readWorkflowArtifact(forged, source.source, "raw", { runDir }),
				kind,
			);
		}
		const controller = run.tasks.find((task) => task.kind === "dynamic");
		const controlPath = join(
			dirname(join(stateDir(cwd), controller.files.result)),
			"control.json",
		);
		const controlText = readFileSync(controlPath, "utf8");
		writeFileSync(config.ledgerPath, "");
		setArtifactReadHookForTests(async () => {
			setArtifactReadHookForTests(undefined);
			const control = JSON.parse(controlText);
			control.outputTasks = [controller.specId];
			writeFileSync(controlPath, JSON.stringify(control));
		});
		await assert.rejects(() =>
			handleWorkflowArtifactToolCall(
				{ action: "read", source: "adaptive.output", artifact: "raw" },
				config,
			),
		);
		assert.equal(
			readFileSync(config.ledgerPath, "utf8"),
			"",
			"changed export resolution cannot publish a ledger row",
		);
		assert.deepEqual(
			(await checkRequiredArtifactReads(consumer, ["adaptive.output.raw"]))
				.missing,
			["adaptive.output.raw"],
		);
		writeFileSync(controlPath, controlText);
	} finally {
		setArtifactReadHookForTests(undefined);
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

for (const kind of ["worker", "salvage", "batch", "dynamic"])
	for (const drift of kind === "dynamic"
		? ["run", "task"]
		: ["run", "task", "mirror", "attempt"])
		test(`explicit ${kind} host rejects joined pre-establishment ${drift} drift`, async () => {
			const cwd = makeProject();
			let hits = 0;
			let rejectedTaskDir;
			try {
				writeAgent(cwd);
				let items = [];
				if (kind === "batch") items = writeWorkflow(cwd, "owner-drift");
				else {
					const dir = join(cwd, "workflows", "owner-drift");
					mkdirSync(dir, { recursive: true });
					writeFileSync(
						join(dir, "controller.mjs"),
						`export default function(){return {control:{schema:'dynamic-controller-result-v1',digest:'done'},analysis:'Fresh dynamic body',refs:[]}}`,
					);
					writeFileSync(
						join(dir, "spec.json"),
						JSON.stringify({
							schemaVersion: 1,
							name: "owner-drift",
							defaults: {
								agent: "unit-scout",
								readOnly: true,
								tools: ["read"],
							},
							artifactGraph: {
								stages: [
									kind === "dynamic"
										? {
												id: "producer",
												type: "dynamic",
												dynamic: { uses: "./controller.mjs" },
											}
										: {
												id: "producer",
												type: "single",
												prompt: "Local valid body.",
											},
								],
							},
						}),
					);
				}
				const fake = fakeApi({
					cwd,
					items,
					durableBarrier: true,
					batchItemFactory: (id) => ({
						id,
						control: { schema: "stage-control-v1", digest: id },
						analysis: "batch evidence",
						refs: [],
					}),
				});
				if (kind === "salvage") {
					const get = fake.api.getWorkerStatus;
					fake.api.getWorkerStatus = async (options) => {
						const status = await get(options),
							attemptDir = status.logs[0].artifactCwd,
							mirrorPath = join(dirname(dirname(attemptDir)), "run.json");
						const terminalPath = join(attemptDir, "result.json"),
							terminal = JSON.parse(readFileSync(terminalPath, "utf8")),
							mirror = JSON.parse(readFileSync(mirrorPath, "utf8"));
						terminal.status = "failed";
						mirror.status = "failed";
						mirror.attempts[0].status = "failed";
						writeFileSync(terminalPath, JSON.stringify(terminal));
						writeFileSync(mirrorPath, JSON.stringify(mirror));
						return {
							...status,
							status: "failed",
							failureKind: "model",
							metadata: { stopReason: "end", contextLengthExceeded: false },
						};
					};
				}
				setWorkerApiForTests(fake.api);
				setRawOwnerEstablishmentHookForTests(async (taskDir) => {
					const runPath = join(dirname(dirname(taskDir)), "run.json"),
						run = JSON.parse(readFileSync(runPath, "utf8"));
					const task = run.tasks.find(
						(task) =>
							dirname(join(stateDir(cwd), task.files.result)) === taskDir,
					);
					if (kind === "batch" && !task.foreachBatch) return;
					hits++;
					rejectedTaskDir = taskDir;
					// All batch members see the same invalid authority, rather than allowing
					// a healthy sibling to publish after the failed operation has returned.
					if (drift === "run") run.runId = "foreign";
					if (drift === "task")
						for (const member of run.tasks.filter((candidate) =>
							kind === "batch" ? candidate.foreachBatch : true,
						))
							member.status = "blocked";
					if (drift === "run" || drift === "task")
						writeFileSync(runPath, JSON.stringify(run));
					else {
						const leader = task.foreachBatch
							? run.tasks.find(
									(candidate) => candidate.foreachBatch?.role === "leader",
								)
							: task;
						const state = leader.launchAuthority.records.at(-1).state;
						const mirrorDir = join(
							stateDir(cwd),
							".agent-workflow",
							"worker-runs",
							run.runId,
							leader.taskId,
							state.workerRunId,
						);
						const path =
							drift === "mirror"
								? join(mirrorDir, "run.json")
								: join(
										mirrorDir,
										"attempts",
										state.workerAttemptId,
										"result.json",
									);
						const record = JSON.parse(readFileSync(path, "utf8"));
						if (drift === "mirror") record.correlationId = "foreign:task";
						else record.attemptId = "foreign";
						writeFileSync(path, JSON.stringify(record));
					}
				});
				let started, error;
				try {
					// Own every refresh: a runWorkflow watcher can consume the injected
					// publication rejection before this test observes the boundary.
					const loaded = await loadWorkflowSpec("owner-drift", cwd);
					const stageOverrides =
						kind === "batch"
							? structuredClone(loaded.spec.executionProfiles.batched)
							: undefined;
					const spec = stageOverrides
						? applyExecutionProfileStageOverrides(loaded.spec, stageOverrides, {
								foreachRuntimeTarget: "stage",
							})
						: loaded.spec;
					const compiled = await compileWorkflow(spec, {
						cwd,
						specPath: loaded.specPath,
						task: "Joined local publication drift",
					});
					({ run: started } = await createWorkflowRunRecord(
						cwd,
						compiled,
						loaded.specPath,
					));
					if (stageOverrides)
						started.executionProfile = { name: "batched", stageOverrides };
					await writeStaticRunArtifacts(cwd, started, compiled, spec);
					await writeRunRecord(cwd, started);
					await scheduleRun(cwd, started.runId, compiled);
					// Drive only to the rejected publication boundary; do not launch recovery
					// attempts after this deliberately corrupted host state.
					for (let i = 0; i < 5 && !hits; i++) {
						await refreshRun(cwd, started.runId);
						if (!hits) await scheduleRun(cwd, started.runId);
					}
				} catch (caught) {
					error = caught;
				}
				assert.ok(
					hits > 0,
					`the actual publisher must reach the establishment fence: ${error?.stack ?? "no publication error"}`,
				);
				assert.ok(
					error || kind === "dynamic",
					"worker publication must propagate the ownership rejection",
				);
				const result = JSON.parse(
					(() => {
						try {
							return readFileSync(join(rejectedTaskDir, "result.json"), "utf8");
						} catch {
							return "{}";
						}
					})(),
				);
				assert.notEqual(result.outputValidation?.valid, true);
				assert.throws(() => statSync(join(rejectedTaskDir, "raw.md")), {
					code: "ENOENT",
				});
				if (started) {
					const persisted = await readRunRecord(cwd, started.runId).catch(
						() => undefined,
					);
					if (persisted)
						assert.notEqual(
							persisted.tasks.find(
								(task) =>
									dirname(join(stateDir(cwd), task.files.result)) ===
									rejectedTaskDir,
							)?.status,
							"completed",
						);
				}
			} finally {
				setRawOwnerEstablishmentHookForTests(undefined);
				setWorkerApiForTests(undefined);
				// Settle this test's debounced index update before leaving: its state survives
				// removeProject, and an unscoped flush (the suite's after hook) would otherwise
				// report this deliberate run drift.
				try {
					await flushPendingIndexUpdatesForTests(cwd).catch((flushError) => {
						if (
							drift !== "run" ||
							!/identity does not match containing directory/u.test(
								flushError?.message,
							)
						)
							throw flushError;
					});
				} finally {
					removeProject(cwd);
				}
			}
		});

test("stop and resume clear an active group as a unit and resume as singletons", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-stop-resume", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			delayedBatch: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-stop-resume", cwd, {
			task: "Stop active batch.",
			executionProfile: "batched",
		});
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "batch"],
		);
		const stopped = await stopRun(cwd, started.runId);
		assert.ok(stopped.interruptedTaskIds.length >= 2);
		assert.equal(
			fake.interrupts.length,
			1,
			"only the batch leader is interrupted",
		);
		assert.equal(stopped.run.foreachBatches?.[0]?.phase, "stopped");
		for (const task of stopped.run.tasks.filter(
			(task) => task.stageId === "fan",
		)) {
			assert.equal(task.status, "interrupted");
			assert.equal(task.foreachBatch?.batchingDisabled, true);
		}

		const resumed = await resumeRun(cwd, started.runId);
		const completed = await waitForRun(cwd, resumed.run.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "batch").length,
			1,
			"stopped materialization must not strand or re-batch either member",
		);
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "singleton").length,
			2,
		);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("restart recovers a prepared exact pair without inferring adjacency", async () => {
	const cwd = makeProject();
	let started;
	const firstBatch = Promise.withResolvers();
	const replacementBatch = Promise.withResolvers();
	const waitForBatch = async (event) => {
		let timer;
		try {
			await Promise.race([
				event.promise,
				new Promise((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("batch fixture lifecycle watchdog")),
						10_000,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-prepared-recovery", {
			itemCount: 2,
		});
		const fake = fakeApi({
			cwd,
			items,
			delayedBatch: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		const runWorker = fake.api.runWorker;
		fake.api.runWorker = async (...args) => {
			const result = await runWorker(...args);
			const count = fake.launches.filter(
				(launch) => launch.kind === "batch",
			).length;
			if (count >= 1) firstBatch.resolve();
			if (count >= 2) replacementBatch.resolve();
			return result;
		};
		setWorkerApiForTests(fake.api);
		started = await runWorkflow("batch-prepared-recovery", cwd, {
			task: "Recover prepared pair.",
			executionProfile: "batched",
		});
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		await waitForBatch(firstBatch);
		await withWorkflowFixtureLease(cwd, started.runId, async () => {
			const prepared = await readRunRecord(cwd, started.runId);
			const record = prepared.foreachBatches?.[0];
			assert.ok(record);
			const memberIds = record.members.map((entry) => entry.taskId);
			const leader = prepared.tasks.find(
				(task) => task.taskId === memberIds[0],
			);
			const member = prepared.tasks.find(
				(task) => task.taskId === memberIds[1],
			);
			assert.ok(leader && member);
			// Persist a pre-spawn boundary while owning the lease, not a stale
			// snapshot that a concurrently active watcher may overwrite.
			record.phase = "launching";
			leader.status = "pending";
			leader.statusDetail = "pending";
			leader.workerHandle = undefined;
			leader.workerFiles = undefined;
			leader.launchBootstrap = undefined;
			leader.launchAuthority = undefined;
			member.status = "running";
			member.statusDetail = "batch_launching";
			leader.foreachBatch = {
				batchId: record.batchId,
				role: "leader",
				phase: "launching",
			};
			member.foreachBatch = {
				batchId: record.batchId,
				role: "member",
				phase: "launching",
			};
			const others = prepared.tasks.filter(
				(task) => !memberIds.includes(task.taskId),
			);
			assert.ok(others.length > 0);
			prepared.tasks = [leader, ...others, member];
			const compiledPath = compiledWorkflowPath(cwd, started.runId);
			const compiled = JSON.parse(readFileSync(compiledPath, "utf8"));
			compiled.tasks = prepared.tasks.map((task) => {
				const found = compiled.tasks.find((entry) => entry.id === task.specId);
				assert.ok(found);
				return found;
			});
			writeFileSync(compiledPath, JSON.stringify(compiled));
			await writeRunRecord(cwd, prepared);
			assert.equal(
				await recoverForeachBatchRuntimeForTests(cwd, prepared),
				true,
			);
			const recovered = await readRunRecord(cwd, started.runId);
			assert.equal(recovered.foreachBatches[0].phase, "prepared");
			assert.deepEqual(
				recovered.foreachBatches[0].members.map((entry) => entry.taskId),
				memberIds,
			);
			assert.equal(recovered.tasks[0].foreachBatch.role, "leader");
			assert.equal(recovered.tasks.at(-1).foreachBatch.role, "member");
			assert.ok(recovered.tasks.length > 2, "exact members are not adjacent");
		});
		await scheduleRun(cwd, started.runId);
		await waitForBatch(replacementBatch);
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "batch").length,
			2,
			"the recovered exact pair receives one replacement physical launch",
		);
		fake.setBatchCompleted(true);
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
	} finally {
		if (started) await drainWorkflowFixture(cwd, started.runId);
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

/** What a failed attempt leaves on a task that waits for its own retry time. */
const retryWait = (remainingMs) => ({
	attempts: 2,
	maxAttempts: 5,
	reason: "transient",
	message: "no current account usage reading yet",
	nextEligibleAt: new Date(Date.now() + remainingMs).toISOString(),
	retryAfterMs: 60_000,
});

for (const { role, waiting, pair } of [
	{ role: "first", waiting: 0, pair: [1, 2] },
	{ role: "second", waiting: 1, pair: [2, 3] },
])
	test(`an item waiting for its retry joins no pair and holds back no other item (${role} of a pair)`, async () => {
		const cwd = makeProject();
		let started;
		try {
			writeAgent(cwd);
			const items = writeWorkflow(cwd, "batch-retry-wait", {
				itemCount: 4,
				maxConcurrency: 4,
			});
			const fake = fakeApi({
				cwd,
				items,
				batchItemFactory: (id) => ({
					id,
					control: { schema: "stage-control-v1", digest: `batch-${id}` },
					analysis: `analysis for ${id}`,
					refs: [],
				}),
			});
			setWorkerApiForTests(fake.api);
			const fanItems = (run) =>
				run.tasks.filter((task) => task.stageId === "fan");
			started = await runWorkflow("batch-retry-wait", cwd, {
				task: "One item waits.",
				executionProfile: "batched",
			});
			setForeachMaterializationPersistenceHookForTests(async (boundary) => {
				if (boundary !== "run-written") return;
				const run = await readRunRecord(cwd, started.runId);
				fanItems(run)[waiting].launchRetry = retryWait(600_000);
				await writeRunRecord(cwd, run);
			});
			await refreshRun(cwd, started.runId);
			await scheduleRun(cwd, started.runId);
			await withWorkflowFixtureLease(cwd, started.runId, async () => {
				const run = await readRunRecord(cwd, started.runId);
				const fan = fanItems(run);
				assert.deepEqual(
					run.foreachBatches?.map((record) =>
						record.members.map((member) => member.taskId),
					),
					[pair.map((index) => fan[index].taskId)],
				);
				assert.deepEqual(fake.launches.map((launch) => launch.kind).sort(), [
					"batch",
					"singleton",
					"source",
				]);
				assert.equal(fan[waiting].status, "pending");
				assert.equal(fan[waiting].foreachBatch, undefined);
				fan[waiting].launchRetry = retryWait(0);
				await writeRunRecord(cwd, run);
			});
			const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
			assert.equal(completed.status, "completed");
			assert.equal(completed.foreachBatches.length, 1);
		} finally {
			setForeachMaterializationPersistenceHookForTests(undefined);
			if (started) await drainWorkflowFixture(cwd, started.runId);
			setWorkerApiForTests(undefined);
			removeProject(cwd);
		}
	});

function liftModelLimit() {
	sharedModelRateLimitBackoffs.clear();
	removePersistedSharedModelRateLimitBackoffsForTests();
}

for (const { before, end } of [
	{ before: "waits for its retry", end: "that wait ends" },
	{ before: "runs", end: "it fails" },
])
	test(`a stored pair keeps its items when the item before it ${before} and ${end}`, async () => {
		const cwd = makeProject();
		let started;
		let drained = false;
		try {
			writeAgent(cwd);
			const items = writeWorkflow(cwd, "batch-held-pair", {
				itemCount: 3,
				maxConcurrency: 4,
			});
			const fake = fakeApi({
				cwd,
				items,
				batchItemFactory: (id) => ({
					id,
					control: { schema: "stage-control-v1", digest: `batch-${id}` },
					analysis: `analysis for ${id}`,
					refs: [],
				}),
			});
			setWorkerApiForTests(fake.api);
			const fanItems = (run) =>
				run.tasks.filter((task) => task.stageId === "fan");
			const pairs = (run) =>
				run.foreachBatches.map(({ members, phase }) => ({
					items: members.map(({ taskId }) =>
						fanItems(run).findIndex((task) => task.taskId === taskId),
					),
					phase,
				}));
			started = await runWorkflow("batch-held-pair", cwd, {
				task: "Hold the pair.",
				executionProfile: "batched",
			});
			// Only the passes below: the watcher could start the first item before the pair is held.
			await settleRunWork(cwd, started.runId);
			setForeachMaterializationPersistenceHookForTests(async (boundary) => {
				if (boundary !== "run-written") return;
				const run = await readRunRecord(cwd, started.runId);
				const [first] = fanItems(run);
				if (before === "runs")
					Object.assign(first, {
						status: "running",
						statusDetail: "launch_ack_pending",
						startedAt: new Date().toISOString(),
					});
				else first.launchRetry = retryWait(600_000);
				await writeRunRecord(cwd, run);
				// The model is limited as well, so the pair of the other two items is stored but not started.
				await recordSharedModelRateLimitBackoffForTests(
					first.runtime.model,
					600_000,
				);
			});
			await refreshRun(cwd, started.runId);
			await scheduleRun(cwd, started.runId);
			await withWorkflowFixtureLease(cwd, started.runId, async () => {
				const run = await readRunRecord(cwd, started.runId);
				assert.deepEqual(pairs(run), [{ items: [1, 2], phase: "prepared" }]);
				Object.assign(fanItems(run)[0], {
					status: "pending",
					statusDetail: "retry_model_failure",
					startedAt: undefined,
					launchRetry: retryWait(0),
				});
				await writeRunRecord(cwd, run);
			});
			liftModelLimit();
			const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
			assert.equal(completed.status, "completed");
			assert.deepEqual(pairs(completed), [
				{ items: [1, 2], phase: "completed" },
			]);
			assert.deepEqual(fake.launches.map((launch) => launch.kind).sort(), [
				"batch",
				"downstream",
				"singleton",
				"source",
			]);
			drained = true;
		} finally {
			setForeachMaterializationPersistenceHookForTests(undefined);
			liftModelLimit();
			// A run whose pair lost an item cannot be stopped either; the assertion above says why.
			if (started && drained) await drainWorkflowFixture(cwd, started.runId);
			setWorkerApiForTests(undefined);
			removeProject(cwd);
		}
	});

test("a pair prepared before its leader had to wait stays launchable", async () => {
	const cwd = makeProject();
	let started;
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-prepared-wait", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			delayedBatch: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const batchLaunches = () =>
			fake.launches.filter((launch) => launch.kind === "batch").length;
		started = await runWorkflow("batch-prepared-wait", cwd, {
			task: "Keep the prepared pair.",
			executionProfile: "batched",
		});
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		assert.equal(batchLaunches(), 1);
		const leaderWaits = (remainingMs) =>
			withWorkflowFixtureLease(cwd, started.runId, async () => {
				const run = await readRunRecord(cwd, started.runId);
				const record = run.foreachBatches[0];
				record.phase = "prepared";
				for (const { taskId, role } of record.members) {
					const task = run.tasks.find((entry) => entry.taskId === taskId);
					Object.assign(task, {
						status: "pending",
						statusDetail: "pending",
						workerHandle: undefined,
						workerFiles: undefined,
						launchBootstrap: undefined,
						launchAuthority: undefined,
						foreachBatch: { batchId: record.batchId, role, phase: "prepared" },
						...(role === "leader"
							? { launchRetry: retryWait(remainingMs) }
							: {}),
					});
				}
				await writeRunRecord(cwd, run);
			});
		// Earlier versions paired a waiting item, so a stored run can hold such a pair.
		await leaderWaits(600_000);
		await scheduleRun(cwd, started.runId);
		assert.equal(batchLaunches(), 1);
		await leaderWaits(0);
		fake.setBatchCompleted(true);
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.equal(batchLaunches(), 2);
	} finally {
		if (started) await drainWorkflowFixture(cwd, started.runId);
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("prepared batch execution-surface drift falls back before a physical batch launch", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-surface-drift", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			delayedBatch: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-surface-drift", cwd, {
			task: "Reject prepared surface drift.",
			executionProfile: "batched",
		});
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		const prepared = await readRunRecord(cwd, started.runId);
		const record = prepared.foreachBatches?.[0];
		assert.ok(record);
		const leader = prepared.tasks.find(
			(task) => task.foreachBatch?.role === "leader",
		);
		const member = prepared.tasks.find(
			(task) => task.foreachBatch?.role === "member",
		);
		assert.ok(leader && member);
		record.phase = "prepared";
		for (const task of [leader, member]) {
			task.status = "pending";
			task.statusDetail = "pending";
			task.workerHandle = undefined;
			task.workerFiles = undefined;
			task.launchBootstrap = undefined;
			task.launchAuthority = undefined;
			task.foreachBatch = {
				batchId: record.batchId,
				role: task.foreachBatch.role,
				phase: "prepared",
			};
		}
		await writeRunRecordUnderLease(cwd, started.runId, prepared);
		const compiledPath = compiledWorkflowPath(cwd, started.runId);
		const compiled = JSON.parse(readFileSync(compiledPath, "utf8"));
		const leaderIndex = compiled.tasks.findIndex(
			(task) => task.id === leader.specId,
		);
		compiled.tasks[leaderIndex].runtime = {
			...compiled.tasks[leaderIndex].runtime,
			effort: "high",
		};
		writeFileSync(compiledPath, JSON.stringify(compiled));
		// agent-workflow load margin: a pass may skip while the run's in-process supervisor holds
		// the lease, so schedule until both fallbacks launched (bounded).
		const singletons = () =>
			fake.launches.filter((launch) => launch.kind === "singleton").length;
		for (let attempt = 0; attempt < 200 && singletons() < 2; attempt += 1) {
			await scheduleRun(cwd, started.runId);
			if (singletons() < 2) await new Promise((done) => setTimeout(done, 50));
		}
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "batch").length,
			1,
		);
		assert.equal(singletons(), 2);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("restart recovers terminal and partial-demux boundaries from durable batch evidence", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-recovery", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		// Model a restart without a live supervisor: otherwise the old watcher
		// can consume the one-shot write failure before this test's refresh.
		const loaded = await loadWorkflowSpec("batch-recovery", cwd);
		const stageOverrides = structuredClone(
			loaded.spec.executionProfiles.batched,
		);
		const spec = applyExecutionProfileStageOverrides(
			loaded.spec,
			stageOverrides,
			{
				foreachRuntimeTarget: "stage",
			},
		);
		const compiled = await compileWorkflow(spec, {
			cwd,
			specPath: loaded.specPath,
			task: "Recover batch demux.",
		});
		const { run: started } = await createWorkflowRunRecord(
			cwd,
			compiled,
			loaded.specPath,
		);
		started.executionProfile = { name: "batched", stageOverrides };
		await writeStaticRunArtifacts(cwd, started, compiled, spec);
		await writeRunRecord(cwd, started);
		await scheduleRun(cwd, started.runId, compiled);
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "batch"],
		);
		await persistTerminalBatchBoundary(cwd, started.runId, fake);

		let injectedFailure = false;
		setWorkflowOutputArtifactWriteHookForTests(async ({ phase, file }) => {
			if (
				!injectedFailure &&
				phase === "before" &&
				file.endsWith("control.json")
			) {
				injectedFailure = true;
				throw new Error("simulated partial demux crash");
			}
		});
		await assert.rejects(
			() => refreshRun(cwd, started.runId),
			/simulated partial demux crash/,
		);
		assert.equal(
			injectedFailure,
			true,
			"the owned refresh reaches the crash boundary",
		);
		setWorkflowOutputArtifactWriteHookForTests(undefined);
		const partial = await readRunRecord(cwd, started.runId);
		assert.equal(partial.foreachBatches?.[0]?.phase, "committing");

		const recovered = await refreshRun(cwd, started.runId);
		assert.equal(recovered.foreachBatches?.[0]?.phase, "completed");
		assert.equal(
			fake.batchStatusCalls(),
			0,
			"terminal recovery must not repoll a member or leader",
		);
		for (const task of recovered.tasks.filter(
			(task) => task.stageId === "fan",
		)) {
			assert.equal(task.status, "completed");
			assert.ok(
				readFileSync(join(stateDir(cwd), task.files.result), "utf8").includes(
					'"status": "completed"',
				),
			);
		}
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
	} finally {
		setWorkflowOutputArtifactWriteHookForTests(undefined);
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("an expired leader falls back the exact pair after worker refresh errors", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-refresh-error", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			delayedBatch: true,
			throwBatchPoll: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		// Own refresh explicitly: runWorkflow attaches a watcher that can consume
		// the polling error and apply fallback before our rejection assertion.
		const loaded = await loadWorkflowSpec("batch-refresh-error", cwd);
		const stageOverrides = structuredClone(
			loaded.spec.executionProfiles.batched,
		);
		const spec = applyExecutionProfileStageOverrides(
			loaded.spec,
			stageOverrides,
			{
				foreachRuntimeTarget: "stage",
			},
		);
		const compiled = await compileWorkflow(spec, {
			cwd,
			specPath: loaded.specPath,
			task: "Recover from refresh failure.",
		});
		const { run: started } = await createWorkflowRunRecord(
			cwd,
			compiled,
			loaded.specPath,
		);
		started.executionProfile = { name: "batched", stageOverrides };
		await writeStaticRunArtifacts(cwd, started, compiled, spec);
		await writeRunRecord(cwd, started);
		await scheduleRun(cwd, started.runId, compiled);
		await refreshRun(cwd, started.runId);
		await scheduleRun(cwd, started.runId);
		const active = await readRunRecord(cwd, started.runId);
		const record = active.foreachBatches?.[0];
		assert.ok(record);
		const leader = active.tasks.find(
			(task) => task.foreachBatch?.role === "leader",
		);
		assert.ok(leader);
		leader.startedAt = "2000-01-01T00:00:00.000Z";
		await writeRunRecordUnderLease(cwd, started.runId, active);

		await assert.rejects(
			() => refreshRun(cwd, started.runId),
			/one or more worker refresh polls failed/,
		);
		const fallenBack = await readRunRecord(cwd, started.runId);
		assert.equal(fallenBack.foreachBatches?.[0]?.phase, "fallback_applied");
		for (const task of fallenBack.tasks.filter(
			(task) => task.stageId === "fan",
		)) {
			assert.equal(task.status, "pending");
			assert.equal(task.foreachBatch?.batchingDisabled, true);
			assert.equal(task.outputRetry, undefined);
		}
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "singleton").length,
			2,
		);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("one invalid batched member falls back both items to singleton without output retries", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-invalid", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			durableBarrier: true,
			batchItemFactory: (id, index) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: index === 0 ? "valid sibling" : "",
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-invalid", cwd, {
			task: "Run invalid batch fallback.",
			executionProfile: "batched",
		});
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "batch", "singleton", "singleton", "downstream"],
		);
		const run = await readRunRecord(cwd, started.runId);
		const batch = run.foreachBatches?.[0];
		assert.equal(batch?.phase, "fallback_applied");
		assert.match(
			batch?.fallback?.reason ?? "",
			/invalid foreach batch member output/,
		);
		const fanTasks = run.tasks.filter((task) => task.stageId === "fan");
		assert.equal(fanTasks.length, 2);
		for (const task of fanTasks) {
			assert.equal(task.status, "completed");
			assert.equal(task.outputRetry, undefined);
			assert.equal(task.foreachBatch?.batchingDisabled, true);
			assert.equal(task.foreachBatch?.physicalAttempt, 2);
			assert.match(
				readFileSync(join(stateDir(cwd), task.files.output), "utf8"),
				/singleton/,
			);
			assert.ok(
				task.durableLaunchBarrier?.records.length >= 1,
				"each fallback singleton must have its own durable barrier",
			);
		}
		const leader = fanTasks.find(
			(task) => task.foreachBatch?.role === "leader",
		);
		assert.ok(leader);
		assert.equal(
			leader.launchAuthority?.records.length,
			2,
			"batch authority and fallback authority are both retained",
		);
		assert.equal(
			leader.launchBootstrap?.records.length,
			2,
			"batch provenance and fallback provenance are both retained",
		);
		assert.equal(
			leader.durableLaunchBarrier?.records.length,
			2,
			"batch barrier and fallback barrier are both retained",
		);
		assert.notEqual(
			leader.launchAuthority?.records[0]?.grant.attemptKey,
			leader.launchAuthority?.records[1]?.grant.attemptKey,
		);
		assert.equal(
			leader.durableLaunchBarrier?.records[0]?.phase,
			"acknowledged",
			"the consumed batch barrier remains terminal history",
		);
		assert.equal(
			leader.durableLaunchBarrier?.records[1]?.phase,
			"acknowledged",
			"the fallback singleton barrier is independently acknowledged",
		);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("a batched member that declares its input blocked falls back the pair instead of completing", async () => {
	// Review 2026-11-09 (gpt-6-astra): the batch path published such a member as completed; the singleton
	// path fails it (input_integrity_blocked).
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-blocked", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			durableBarrier: true,
			batchItemFactory: (id, index) => ({
				id,
				control: {
					schema: "stage-control-v1",
					digest: `batch-${id}`,
					...(index === 1
						? {
								inputIntegrity: {
									status: "blocked",
									reason: "budget_block",
									detail: "packet over budget",
								},
							}
						: {}),
				},
				analysis: "batched member",
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-blocked", cwd, {
			task: "Run blocked batch fallback.",
			executionProfile: "batched",
		});
		await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.deepEqual(fake.launches.map((launch) => launch.kind).slice(0, 4), [
			"source",
			"batch",
			"singleton",
			"singleton",
		]);
		const run = await readRunRecord(cwd, started.runId);
		const batch = run.foreachBatches?.[0];
		assert.equal(batch?.phase, "fallback_applied");
		assert.match(
			batch?.fallback?.reason ?? "",
			/declared input integrity blocked \(budget_block\)/,
		);
		for (const task of run.tasks.filter((task) => task.stageId === "fan"))
			assert.doesNotMatch(
				readFileSync(join(stateDir(cwd), task.files.output), "utf8"),
				/batched member/,
			);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("legacy completed member keeps its authority while pending leader migrates to a fresh singleton key", async () => {
	const cwd = makeProject();
	let started;
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "legacy-fallback-authority", {
			itemCount: 2,
		});
		const fake = fakeApi({
			cwd,
			items,
			failBatchLaunchOnce: true,
			durableBarrier: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		started = await runWorkflow("legacy-fallback-authority", cwd, {
			task: "Create a legacy fallback authority fixture.",
			executionProfile: "batched",
		});
		const initial = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(initial.status, "completed");
		let fixture = await readRunRecord(cwd, started.runId);
		const record = fixture.foreachBatches?.[0];
		assert.equal(record?.phase, "fallback_applied");
		const fanTasks = fixture.tasks.filter((task) => task.stageId === "fan");
		const leader = fanTasks.find(
			(task) => task.foreachBatch?.role === "leader",
		);
		const member = fanTasks.find(
			(task) => task.foreachBatch?.role === "member",
		);
		assert.ok(leader && member);
		// Model an old persisted fallback before the physical marker existed. The
		// first singleton is then launched by the real scheduler with the legacy
		// key, producing genuine consumed authority/barrier/mirror evidence.
		for (const task of fanTasks) {
			delete task.foreachBatch.physicalAttempt;
			task.foreachBatch.batchingDisabled = true;
			task.launchBootstrap = undefined;
			task.launchAuthority = undefined;
			task.durableLaunchBarrier = undefined;
			task.workerHandle = undefined;
			task.workerFiles = undefined;
		}
		leader.status = "completed";
		leader.statusDetail = "completed";
		leader.completedAt = new Date().toISOString();
		member.status = "pending";
		member.statusDetail = "pending";
		await withWorkflowFixtureLease(cwd, started.runId, async () => {
			await writeRunRecord(cwd, fixture);
			const compiled = JSON.parse(
				readFileSync(compiledWorkflowPath(cwd, started.runId), "utf8"),
			);
			await launchWorkerTask(
				cwd,
				fixture,
				member,
				compiled.tasks[fixture.tasks.indexOf(member)],
			);
		});
		fixture = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		const completedMember = fixture.tasks.find(
			(task) => task.taskId === member.taskId,
		);
		assert.ok(completedMember);
		assert.equal(completedMember.status, "completed");
		assert.equal(completedMember.foreachBatch?.physicalAttempt, undefined);
		const memberTaskDir = dirname(
			join(stateDir(cwd), completedMember.files.result),
		);
		const memberRawBefore = readFileSync(join(memberTaskDir, "raw.md"));
		const memberOutputBefore = readFileSync(join(memberTaskDir, "output.log"));
		const memberResultBefore = readFileSync(join(memberTaskDir, "result.json"));
		const memberHistoryBefore = JSON.stringify({
			launchBootstrap: completedMember.launchBootstrap,
			launchAuthority: completedMember.launchAuthority,
			durableLaunchBarrier: completedMember.durableLaunchBarrier,
		});
		assert.ok(
			completedMember.launchAuthority?.records.some(
				(entry) => !entry.grant.attemptKey.includes("physical:"),
			),
			"completed member must have a genuine legacy-key authority record",
		);
		assert.equal(
			hasNonSpawnableWorkflowLaunchAuthority(fixture, completedMember),
			true,
		);
		assert.ok(await establishRawOwner(memberTaskDir, undefined, stateDir(cwd)));
		const downstream = fixture.tasks.find(
			(task) => task.stageId === "downstream",
		);
		assert.ok(downstream);
		const publicRawDir = join(workflowRunDir(cwd, started.runId), "public");
		mkdirSync(publicRawDir, { recursive: true });
		const publicRawPath = join(publicRawDir, "legacy-member-raw.md");
		writeFileSync(publicRawPath, memberRawBefore);
		const manifest = {
			schema: "workflow-source-manifest-v1",
			runId: started.runId,
			taskId: downstream.taskId,
			policy: { accessMode: "human-debug" },
			sources: [
				{
					source: "fan.b",
					taskId: member.taskId,
					specId: member.specId,
					stageId: member.stageId,
					generation: member.generation,
					sourceGeneration: member.sourceGeneration,
					artifacts: { raw: { path: publicRawPath } },
				},
			],
		};
		const memberSource = manifest.sources[0];
		assert.equal(
			(
				await readWorkflowArtifact(manifest, memberSource.source, "raw", {
					runDir: workflowRunDir(cwd, started.runId),
				})
			).content,
			memberRawBefore.toString(),
		);
		const memberLaunchesBeforeRecovery = await withWorkflowFixtureLease(
			cwd,
			started.runId,
			async () => {
				for (const historicalStatus of [
					"failed",
					"interrupted",
					"blocked",
					"skipped",
				]) {
					const historicalMember = fixture.tasks.find(
						(task) => task.taskId === member.taskId,
					);
					const pendingPeer = fixture.tasks.find(
						(task) => task.taskId === leader.taskId,
					);
					assert.ok(historicalMember && pendingPeer);
					historicalMember.status = historicalStatus;
					historicalMember.statusDetail = historicalStatus;
					historicalMember.completedAt = undefined;
					pendingPeer.status = "pending";
					pendingPeer.statusDetail = "pending";
					await writeRunRecord(cwd, fixture);
					const changed = await recoverForeachBatchRuntimeForTests(
						cwd,
						fixture,
					);
					const retained = await readRunRecord(cwd, started.runId);
					assert.equal(
						retained.tasks.find((task) => task.taskId === member.taskId)
							?.foreachBatch?.physicalAttempt,
						undefined,
					);
					assert.equal(
						retained.tasks.find((task) => task.taskId === leader.taskId)
							?.foreachBatch?.physicalAttempt,
						2,
					);
					assert.ok(
						retained.tasks
							.find((task) => task.taskId === member.taskId)
							?.launchAuthority?.records.some(
								(entry) => !entry.grant.attemptKey.includes("physical:"),
							),
					);
					assert.ok(
						retained.tasks
							.find((task) => task.taskId === member.taskId)
							?.durableLaunchBarrier?.records.some(
								(entry) => !entry.attemptKey.includes("physical:"),
							),
					);
					assert.equal(changed, historicalStatus === "failed");

					assert.equal(
						await recoverForeachBatchRuntimeForTests(cwd, retained),
						false,
					);
					fixture = retained;
				}
				const memberBarrier =
					completedMember.durableLaunchBarrier?.records.find(
						(entry) => !entry.attemptKey.includes("physical:"),
					);
				assert.equal(memberBarrier?.phase, "acknowledged");
				const memberLaunchesBeforeRecovery = fake.launches.filter(
					(launch) =>
						launch.kind === "singleton" &&
						launch.prompt.includes("item=item-2"),
				).length;
				const legacyMemberKeys = completedMember.launchAuthority.records.map(
					(entry) => entry.grant.attemptKey,
				);

				const resumed = fixture.tasks.find(
					(task) => task.taskId === leader.taskId,
				);
				assert.ok(resumed);
				resumed.status = "pending";
				resumed.statusDetail = "pending";
				resumed.startedAt = undefined;
				resumed.completedAt = undefined;
				resumed.workerHandle = undefined;
				resumed.workerFiles = undefined;
				delete resumed.foreachBatch.physicalAttempt;
				await writeRunRecord(cwd, fixture);
				assert.equal(
					await recoverForeachBatchRuntimeForTests(cwd, fixture),
					true,
				);
				assert.equal(
					await recoverForeachBatchRuntimeForTests(cwd, fixture),
					false,
				);
				const recovered = await readRunRecord(cwd, started.runId);
				const recoveredLeader = recovered.tasks.find(
					(task) => task.taskId === leader.taskId,
				);
				const recoveredMember = recovered.tasks.find(
					(task) => task.taskId === member.taskId,
				);
				assert.equal(recoveredLeader?.foreachBatch?.physicalAttempt, 2);
				assert.equal(recoveredMember?.foreachBatch?.physicalAttempt, undefined);
				assert.deepEqual(
					foreachBatchTasks(recovered, recovered.foreachBatches[0]).map(
						(task) => task.taskId,
					),
					[leader.taskId, member.taskId],
				);
				assert.equal(
					hasNonSpawnableWorkflowLaunchAuthority(recovered, recoveredMember),
					true,
				);
				assert.deepEqual(
					readFileSync(join(memberTaskDir, "raw.md")),
					memberRawBefore,
				);
				assert.deepEqual(
					readFileSync(join(memberTaskDir, "output.log")),
					memberOutputBefore,
				);
				assert.deepEqual(
					readFileSync(join(memberTaskDir, "result.json")),
					memberResultBefore,
				);
				assert.equal(
					JSON.stringify({
						launchBootstrap: recoveredMember.launchBootstrap,
						launchAuthority: recoveredMember.launchAuthority,
						durableLaunchBarrier: recoveredMember.durableLaunchBarrier,
					}),
					memberHistoryBefore,
				);

				// An explicit retry is the only way to rekey historical work. It gets a
				// fresh physical identity while retaining, but never reusing, its legacy grant.
				recoveredMember.status = "pending";
				recoveredMember.statusDetail = "pending";
				recoveredMember.startedAt = undefined;
				recoveredMember.completedAt = undefined;
				await writeRunRecord(cwd, recovered);
				assert.equal(
					await recoverForeachBatchRuntimeForTests(cwd, recovered),
					true,
				);
				assert.equal(
					await recoverForeachBatchRuntimeForTests(cwd, recovered),
					false,
				);
				const retried = await readRunRecord(cwd, started.runId);
				const retriedMember = retried.tasks.find(
					(task) => task.taskId === member.taskId,
				);
				assert.equal(retriedMember?.foreachBatch?.physicalAttempt, 2);
				assert.ok(
					legacyMemberKeys.every((key) =>
						retriedMember.launchAuthority.records.some(
							(entry) => entry.grant.attemptKey === key,
						),
					),
				);
				assert.equal(
					retriedMember.launchAuthority.records.some((entry) =>
						entry.grant.attemptKey.includes("physical:2"),
					),
					false,
				);
				return memberLaunchesBeforeRecovery;
			},
		);
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		const finalLeader = completed.tasks.find(
			(task) => task.taskId === leader.taskId,
		);
		assert.equal(finalLeader?.status, "completed");
		const leaderKeys = finalLeader.launchAuthority.records.map(
			(entry) => entry.grant.attemptKey,
		);
		assert.ok(leaderKeys.some((key) => key.includes("physical:2")));
		assert.ok(leaderKeys.some((key) => !key.includes("physical:")) === false);
		assert.equal(
			fake.launches.filter(
				(launch) => launch.kind === "batch" || launch.kind === "batch-failed",
			).length,
			1,
			"the batch physical attempt is used exactly once",
		);
		const finalMember = completed.tasks.find(
			(task) => task.taskId === member.taskId,
		);
		assert.ok(
			finalMember?.launchAuthority.records.some((entry) =>
				entry.grant.attemptKey.includes("physical:2"),
			),
		);
		assert.equal(
			fake.launches.filter(
				(launch) =>
					launch.kind === "singleton" && launch.prompt.includes("item=item-2"),
			).length,
			memberLaunchesBeforeRecovery + 1,
			"the explicit retry launches the member once under a new physical key",
		);
	} finally {
		let drained = false;
		try {
			if (started) await drainWorkflowFixture(cwd, started.runId);
			drained = true;
		} finally {
			setWorkerApiForTests(undefined);
			if (drained) removeProject(cwd);
		}
	}
});

test("fallback physical ownership rejects zero, null, conflicting, and active mixed markers", () => {
	const record = {
		version: 1,
		batchId: "batch",
		placeholderSpecId: "placeholder",
		members: [
			{
				taskId: "leader",
				specId: "leader",
				role: "leader",
				preparedPrompt: "leader",
				preparedPromptSha256: "a".repeat(64),
			},
			{
				taskId: "member",
				specId: "member",
				role: "member",
				preparedPrompt: "member",
				preparedPromptSha256: "b".repeat(64),
			},
		],
		grouping: { enabled: true, groupBy: false },
		executionSurfaceSha256: "c".repeat(64),
		attempt: 1,
		preparedAt: new Date().toISOString(),
		batchPrompt: "prompt",
		batchPromptSha256: "d".repeat(64),
		phase: "fallback_applied",
		fallback: {
			preparedAt: new Date().toISOString(),
			reason: "test",
			appliedAt: new Date().toISOString(),
		},
	};
	const base = {
		runId: "run",
		tasks: [
			{
				taskId: "leader",
				specId: "leader",
				status: "pending",
				foreachBatch: {
					batchId: "batch",
					role: "leader",
					phase: "fallback_applied",
					physicalAttempt: 2,
				},
			},
			{
				taskId: "member",
				specId: "member",
				status: "completed",
				completedAt: new Date().toISOString(),
				foreachBatch: {
					batchId: "batch",
					role: "member",
					phase: "fallback_applied",
				},
			},
		],
	};
	assert.deepEqual(
		foreachBatchTasks(base, record).map((task) => task.taskId),
		["leader", "member"],
	);
	for (const marker of [0, null, 3]) {
		const forged = structuredClone(base);
		forged.tasks[0].foreachBatch.physicalAttempt = marker;
		if (marker === null) forged.tasks[1].status = "pending";
		assert.throws(
			() => foreachBatchTasks(forged, record),
			/physical attempt|exact ownership/,
		);
	}
	const active = structuredClone(base);
	active.tasks[1].foreachBatch.phase = "launching";
	assert.throws(() => foreachBatchTasks(active, record), /exact ownership/);

	// Validate legacy completion metadata before any pending peer is migrated,
	// including the all-legacy case (not just a mixed 0/2 marker set).
	for (const peerMarker of [undefined, 2]) {
		for (const peerStatus of ["pending", "completed"]) {
			const malformed = structuredClone(base);
			malformed.tasks[0].foreachBatch.physicalAttempt = peerMarker;
			malformed.tasks[0].status = peerStatus;
			if (peerStatus === "completed")
				malformed.tasks[0].completedAt = new Date().toISOString();
			delete malformed.tasks[1].completedAt;
			const before = structuredClone(malformed);
			assert.throws(
				() => migrateForeachBatchFallbackTasks(malformed, record),
				/legacy completion metadata/,
			);
			assert.throws(
				() => foreachBatchTasks(malformed, record),
				/legacy completion metadata/,
			);
			assert.deepEqual(malformed, before);
		}
	}
	const validLegacy = structuredClone(base);
	delete validLegacy.tasks[0].foreachBatch.physicalAttempt;
	validLegacy.tasks[0].status = "completed";
	validLegacy.tasks[0].completedAt = new Date().toISOString();
	assert.equal(migrateForeachBatchFallbackTasks(validLegacy, record), false);
	assert.equal(foreachBatchTasks(validLegacy, record).length, 2);
});

test("zero and one foreach items remain valid without creating batch ownership", async () => {
	for (const itemCount of [0, 1]) {
		const cwd = makeProject();
		try {
			writeAgent(cwd);
			const name = `batch-cardinality-${itemCount}`;
			const items = writeWorkflow(cwd, name, { itemCount });
			const fake = fakeApi({
				cwd,
				items,
				batchItemFactory() {
					throw new Error("cardinality below two must not launch a batch");
				},
			});
			setWorkerApiForTests(fake.api);
			const started = await runWorkflow(name, cwd, {
				task: `Run ${itemCount} foreach items.`,
				executionProfile: "batched",
			});
			const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
			assert.equal(completed.status, "completed");
			assert.equal(completed.foreachBatches?.length ?? 0, 0);
			assert.deepEqual(
				fake.launches.map((launch) => launch.kind),
				itemCount === 0
					? ["source", "downstream"]
					: ["source", "singleton", "downstream"],
			);
		} finally {
			setWorkerApiForTests(undefined);
			removeProject(cwd);
		}
	}
});

test("logical concurrency below two degrades an eligible pair to ordered singletons", async () => {
	for (const scenario of [
		{ name: "global", maxConcurrency: 1 },
		{ name: "stage", maxConcurrency: 2, stageMaxConcurrency: 1 },
	]) {
		const cwd = makeProject();
		try {
			writeAgent(cwd);
			const name = `batch-one-${scenario.name}-slot`;
			const items = writeWorkflow(cwd, name, {
				itemCount: 2,
				maxConcurrency: scenario.maxConcurrency,
				stageMaxConcurrency: scenario.stageMaxConcurrency,
			});
			const fake = fakeApi({
				cwd,
				items,
				batchItemFactory() {
					throw new Error(
						"a physical pair cannot consume only one logical slot",
					);
				},
			});
			setWorkerApiForTests(fake.api);
			const started = await runWorkflow(name, cwd, {
				task: "Respect one logical slot.",
				executionProfile: "batched",
			});
			const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
			assert.equal(completed.status, "completed");
			assert.equal(completed.foreachBatches?.length ?? 0, 0);
			assert.deepEqual(
				fake.launches.map((launch) => launch.kind),
				["source", "singleton", "singleton", "downstream"],
			);
		} finally {
			setWorkerApiForTests(undefined);
			removeProject(cwd);
		}
	}
});

test("groupBy fallback paths preserve canonical type boundaries and unusable values stay singleton-only", () => {
	const template = {
		id: "fan",
		stageId: "fan",
		foreach: {
			prompt: "Review ${item}",
			injectRuntimeTask: false,
			batch: { maxItems: 2, groupBy: ["$.primary", "$.fallback"] },
		},
	};
	const generated = buildForeachGeneratedTasks(template, undefined, [
		{ primary: "", fallback: { b: 2, a: 1 } },
		{ fallback: { a: 1, b: 2 } },
		{ primary: 1 },
		{ primary: "1" },
		{ primary: false },
		{ primary: 0 },
		{ primary: null, fallback: [] },
		{ primary: null, fallback: ["x"] },
	]);
	assert.equal(generated.error, undefined);
	const keys = generated.tasks.map(
		(task) => task.foreachGenerated.batch.groupKey,
	);
	assert.deepEqual(keys, [
		'{"a":1,"b":2}',
		'{"a":1,"b":2}',
		"1",
		'"1"',
		"false",
		"0",
		undefined,
		'["x"]',
	]);
});

test("multiple groups accept reversed batch rows and preserve exact per-item ownership", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		writeWorkflow(cwd, "batch-reversed-groups", {
			itemCount: 6,
			maxConcurrency: 6,
			groupBy: "$.group",
		});
		const items = [
			{ id: "a-1", group: "a" },
			{ id: "a-2", group: "a" },
			{ id: "a-tail", group: "a" },
			{ id: "b-1", group: "b" },
			{ id: "b-2", group: "b" },
			{ id: "missing-group" },
		];
		const fake = fakeApi({
			cwd,
			items,
			batchItemsTransform: (rows) => [...rows].reverse(),
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `역순 Unicode analysis for ${id} — "quoted"`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-reversed-groups", cwd, {
			task: "Accept exact ids regardless of row order.",
			executionProfile: "batched",
		});
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "batch").length,
			2,
		);
		assert.equal(
			fake.launches.filter((launch) => launch.kind === "singleton").length,
			2,
		);
		assert.equal(completed.foreachBatches?.length, 2);
		for (const batch of completed.foreachBatches ?? []) {
			assert.equal(batch.phase, "completed");
			for (const member of batch.members) {
				const task = completed.tasks.find(
					(candidate) => candidate.taskId === member.taskId,
				);
				assert.ok(task);
				assert.match(
					readFileSync(join(stateDir(cwd), task.files.output), "utf8"),
					new RegExp(`batch-${member.taskId}`),
				);
			}
		}
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

test("a physical batch launch failure durably falls back the exact pair to singleton", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-launch-failure", { itemCount: 2 });
		const fake = fakeApi({
			cwd,
			items,
			failBatchLaunchOnce: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-launch-failure", cwd, {
			task: "Recover a failed physical pair launch.",
			executionProfile: "batched",
		});
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "batch-failed", "singleton", "singleton", "downstream"],
		);
		const batch = completed.foreachBatches?.[0];
		assert.equal(batch?.phase, "fallback_applied");
		assert.match(
			batch?.fallback?.reason ?? "",
			/simulated batch launch failure/,
		);
		for (const task of completed.tasks.filter(
			(candidate) => candidate.stageId === "fan",
		)) {
			assert.equal(task.status, "completed");
			assert.equal(task.outputRetry, undefined);
			assert.equal(task.foreachBatch?.batchingDisabled, true);
		}
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

// 2026-11-08 (found by the L4 live check on deep-research): when a flagged consumer between the
// reset source and a batched foreach is invalidated, the closure rematerializes the foreach (its
// children are removed), but the completed batch record kept pointing at the removed member tasks
// and `recoverForeachBatchRuntime` failed the resume with "cannot recover exact member". The record
// must be marked invalidated and left alone; the rebuilt foreach gets its own record.
test("resume after a dependency reset rematerializes a completed batched foreach and keeps its old batch record inert", async () => {
	const cwd = makeProject();
	try {
		writeAgent(cwd);
		const items = writeWorkflow(cwd, "batch-invalidate");
		const specPath = join(cwd, "workflows", "batch-invalidate", "spec.json");
		const spec = JSON.parse(readFileSync(specPath, "utf8"));
		// source → mid (invalidates on dependency resume; the fake answers "Produce items." prompts
		// with the item list) → fan (batched) → downstream.
		spec.artifactGraph.stages.splice(1, 0, {
			id: "mid",
			type: "single",
			from: "source",
			inputPolicy: { invalidateOnDependencyResume: true },
			prompt: "Relay the list. Produce items.",
			output: { analysis: { required: true }, refs: { required: true } },
		});
		spec.artifactGraph.stages[2].from = { source: "mid", path: "$.items" };
		spec.artifactGraph.stages[2].each.itemIdentityPath = "$.id";
		spec.artifactGraph.stages[3].from = "fan";
		writeFileSync(specPath, JSON.stringify(spec));
		const fake = fakeApi({
			cwd,
			items,
			strictAttemptKeys: true,
			batchItemFactory: (id) => ({
				id,
				control: { schema: "stage-control-v1", digest: `batch-${id}` },
				analysis: `analysis for ${id}`,
				refs: [],
			}),
		});
		setWorkerApiForTests(fake.api);
		const started = await runWorkflow("batch-invalidate", cwd, {
			task: "Run batched items.",
			executionProfile: "batched",
		});
		const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(completed.status, "completed");
		assert.deepEqual(
			fake.launches.map((launch) => launch.kind),
			["source", "source", "batch", "singleton", "downstream"],
		);
		assert.equal(completed.foreachBatches?.length, 1);
		assert.equal(completed.foreachBatches[0].phase, "completed");
		const oldBatchId = completed.foreachBatches[0].batchId;
		const oldChildren = completed.tasks
			.filter((task) => task.foreachGenerated)
			.map((task) => task.taskId);

		// The source failed later (as an operator or a repair would record it): resume reruns it,
		// mid invalidates, the foreach is rebuilt from mid's new items, downstream reruns.
		const failed = await readRunRecord(cwd, started.runId);
		const source = failed.tasks.find((task) => task.stageId === "source");
		source.status = "failed";
		source.statusDetail = "test_reset";
		source.exitCode = 1;
		failed.status = "failed";
		failed.taskSummary = {
			...failed.taskSummary,
			completed: failed.taskSummary.completed - 1,
			failed: 1,
		};
		await writeRunRecordUnderLease(cwd, started.runId, failed);
		const launchesBefore = fake.launches.length;
		const resumed = await resumeRun(cwd, started.runId);
		assert.ok(resumed.resetTaskIds.includes(source.taskId));
		const again = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
		assert.equal(
			again.status,
			"completed",
			JSON.stringify(
				again.tasks.map((t) => [t.specId, t.status, t.statusDetail]),
			),
		);
		assert.deepEqual(
			fake.launches.slice(launchesBefore).map((launch) => launch.kind),
			["source", "source", "batch", "singleton", "downstream"],
		);
		const old = again.foreachBatches.find(
			(record) => record.batchId === oldBatchId,
		);
		assert.equal(old?.phase, "invalidated");
		// Rematerialized children may reuse task ids; they belong to the new generation and to the
		// fresh batch record, never to the invalidated one.
		const fresh = again.foreachBatches.filter(
			(record) => record.batchId !== oldBatchId,
		);
		assert.equal(fresh.length, 1);
		assert.equal(fresh[0].phase, "completed");
		assert.notEqual(fresh[0].batchId, oldBatchId);
		const children = again.tasks.filter((task) => task.foreachGenerated);
		assert.equal(children.length, oldChildren.length);
		assert.equal(again.invalidationJournal?.generation, 1);
		for (const child of children) {
			if (child.foreachBatch)
				assert.equal(child.foreachBatch.batchId, fresh[0].batchId);
		}
		assert.deepEqual(
			fresh[0].members.map((member) => member.taskId).sort(),
			children
				.filter((task) => task.foreachBatch)
				.map((task) => task.taskId)
				.sort(),
		);
		// Recovery over the persisted record stays clean.
		await recoverForeachBatchRuntimeForTests(
			cwd,
			await readRunRecord(cwd, started.runId),
		);
	} finally {
		setWorkerApiForTests(undefined);
		removeProject(cwd);
	}
});

// 2026-11-08 (found by the L4 live check on deep-review, where dedup-findings was the reset source of
// devil-advocate): a foreach whose direct source is reset on resume keeps its old children unless it
// declares invalidateOnDependencyResume itself (the invalidation closure only expands from flagged
// tasks); the next stage then fails "dispatch map generation is stale". Declared, it rematerializes.
for (const declared of [false, true]) {
	test(`resume through a rerunning foreach source ${declared ? "rematerializes a declared foreach" : "leaves an undeclared foreach stale"}`, async () => {
		const cwd = makeProject();
		try {
			writeAgent(cwd);
			const items = writeWorkflow(cwd, `fan-resume-${declared}`);
			const specPath = join(
				cwd,
				"workflows",
				`fan-resume-${declared}`,
				"spec.json",
			);
			const spec = JSON.parse(readFileSync(specPath, "utf8"));
			spec.artifactGraph.stages.splice(1, 0, {
				id: "mid",
				type: "single",
				from: "source",
				sourcePolicy: "partial",
				inputPolicy: { invalidateOnDependencyResume: true },
				prompt: "Relay the list. Produce items.",
				output: { analysis: { required: true }, refs: { required: true } },
			});
			const fan = spec.artifactGraph.stages[2];
			fan.from = { source: "mid", path: "$.items" };
			fan.each.itemIdentityPath = "$.id";
			if (declared) fan.inputPolicy.invalidateOnDependencyResume = true;
			// Like deep-review's partition-verdicts (dedup-findings + devil-advocate): downstream reads the
			// foreach and its source.
			spec.artifactGraph.stages[3].from = ["fan", "mid"];
			spec.artifactGraph.stages[3].inputPolicy = {
				invalidateOnDependencyResume: true,
			};
			writeFileSync(specPath, JSON.stringify(spec));
			const fake = fakeApi({ cwd, items, strictAttemptKeys: true });
			setWorkerApiForTests(fake.api);
			const started = await runWorkflow(`fan-resume-${declared}`, cwd, {
				task: "Run items.",
			});
			const completed = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
			assert.equal(completed.status, "completed");
			const failed = await readRunRecord(cwd, started.runId);
			const source = failed.tasks.find((task) => task.stageId === "mid");
			source.status = "failed";
			source.statusDetail = "test_reset";
			source.exitCode = 1;
			failed.status = "failed";
			failed.taskSummary = {
				...failed.taskSummary,
				completed: failed.taskSummary.completed - 1,
				failed: 1,
			};
			await writeRunRecordUnderLease(cwd, started.runId, failed);
			const before = fake.launches.length;
			await resumeRun(cwd, started.runId);
			const again = await waitForRun(cwd, started.runId, RUN_WAIT_MS);
			const downstream = again.tasks.find(
				(task) => task.stageId === "downstream",
			);
			if (declared) {
				assert.equal(
					again.status,
					"completed",
					JSON.stringify(
						again.tasks.map((t) => [
							t.specId,
							t.status,
							t.statusDetail,
							t.sourceGeneration,
							(t.lastMessage ?? "").slice(0, 240),
						]),
					),
				);
				assert.deepEqual(
					fake.launches.slice(before).map((launch) => launch.kind),
					["source", "singleton", "singleton", "singleton", "downstream"],
				);
			} else {
				assert.notEqual(again.status, "completed");
				assert.equal(downstream.status, "failed");
				assert.match(
					downstream.lastMessage,
					/dispatch map generation is stale/,
				);
			}
		} finally {
			setWorkerApiForTests(undefined);
			removeProject(cwd);
		}
	});
}
