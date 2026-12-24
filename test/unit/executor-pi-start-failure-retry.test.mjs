// test-tier: integration
// A Pi worker that dies before answering: (a) the anthropic-auth extension could not record its use
// of its state folder (a concurrent start), (b) Pi exited 0 with no assistant message and provably
// nothing ran, (c) the anthropic-auth extension had no current usage reading to route with. All are
// transient and go through the existing transient retry path; every other unmatched failure stays
// unknown (B3), and a spent quota stays a rate limit. Synthetic messages and fake worker status only.
import { withMaterializedRawHost } from "../helpers/raw-host-fixture.mjs";
import {
	assert,
	createPendingSingleTaskRun,
	join,
	launchWorkerTask,
	makeProject,
	mkdirSync,
	readRunRecord,
	refreshRunFromWorkerArtifacts,
	rmSync,
	setTaskRuntimeApiForTests as setRawApi,
	setWorkerLaunchControlsForTests,
	test,
	writeFileSync,
	writeRunRecord,
} from "../helpers/unit-test-support.mjs";
import {
	classifyPiFailure,
	PiEventNormalizer,
} from "../../dist/executors/pi/index.js";
import { statusForFailureClass } from "../../dist/runtime/index.js";
import { isAutoRetryable } from "../../dist/sdk/errors.js";
import { removeProviderPauseStateForTests } from "../../dist/core/provider-pause.js";
import {
	removePersistedSharedModelRateLimitBackoffsForTests,
	sharedModelRateLimitBackoffs,
} from "../../dist/core/retry-policy.js";

const setTaskRuntimeApiForTests = withMaterializedRawHost(setRawApi);

const STATE_FOLDER_RACE =
	"Failed to load extension: anthropic-auth could not record its use of its state folder, so it refuses to use that folder.";
const STATE_FOLDER_INVALID =
	"Failed to load extension: anthropic-auth could not use its state folder: the holder file there is invalid.";
const QUOTA_SNAPSHOT_WAIT =
	"Sticky-balanced routing is waiting for current OAuth quota snapshots";
/** How anthropic-auth words a refusal it makes itself because the accounts are used up. */
const spentQuota = (status, type, message) =>
	`Anthropic request failed: HTTP ${status} ${JSON.stringify({ type: "error", error: { type, message } })}`;
const SPENT_QUOTA_STOPPED = spentQuota(
	412,
	"FAILED_PRECONDITION",
	"No Claude account has room for this request (5-hour limit or your quota floor). This turn has stopped. The earliest reset is 14:20 UTC (in 3 h). Send the message again after 14:20 UTC. The plugin’s last usage check found the included limit used up.",
);
const GENERIC_EXTENSION_ERROR =
	"Failed to load extension: example-ext: Cannot find module 'example-dependency'";

function terminal({
	lines = [],
	exitCode = 0,
	stderr = "",
	oversizedLines,
} = {}) {
	const normalizer = new PiEventNormalizer({ sessionId: null });
	for (const line of lines) normalizer.line(line);
	return normalizer.finish({
		exitCode,
		signal: null,
		cancelled: false,
		stderr,
		...(oversizedLines === undefined ? {} : { oversizedLines }),
	});
}

const SESSION = JSON.stringify({ type: "session", id: "s1" });
const USER_MESSAGE = JSON.stringify({
	type: "message_end",
	message: { role: "user", content: [{ type: "text", text: "task" }] },
});
const TOOL_START = JSON.stringify({
	type: "tool_execution_start",
	toolName: "read",
	toolCallId: "t1",
	args: { path: "a" },
});
const STREAM_ERROR = JSON.stringify({ type: "error", error: "stream broke" });

test("pi: extension load failures — only the state-folder race is transient", () => {
	assert.equal(classifyPiFailure(STATE_FOLDER_RACE, 1), "transient");
	assert.equal(classifyPiFailure(`${STATE_FOLDER_RACE}\n`, 1), "transient");
	assert.equal(classifyPiFailure(STATE_FOLDER_INVALID, 1), "unknown");
	assert.equal(classifyPiFailure(GENERIC_EXTENSION_ERROR, 1), "unknown");
	const raced = terminal({ exitCode: 1, stderr: `${STATE_FOLDER_RACE}\n` });
	assert.equal(raced.type, "failed");
	assert.equal(raced.class, "transient");
	assert.equal(
		terminal({ exitCode: 1, stderr: STATE_FOLDER_INVALID }).class,
		"unknown",
	);
	assert.equal(
		terminal({ exitCode: 1, stderr: GENERIC_EXTENSION_ERROR }).class,
		"unknown",
	);
});

test("pi: exit 0 without an assistant message is transient only when nothing ran", () => {
	const quiet = terminal({ lines: [SESSION, USER_MESSAGE] });
	assert.equal(quiet.type, "failed");
	assert.equal(quiet.class, "transient");
	assert.equal(quiet.message, "pi produced no assistant message");
	assert.equal(terminal().class, "transient", "no output at all");
	const traces = {
		"a tool call": { lines: [SESSION, TOOL_START] },
		"stderr text": { lines: [SESSION], stderr: "warning: something\n" },
		"an unparsable line": { lines: [SESSION, "not json"] },
		"a dropped oversized line": { lines: [SESSION], oversizedLines: 1 },
		"a stream error": { lines: [SESSION, STREAM_ERROR] },
	};
	for (const [name, input] of Object.entries(traces)) {
		const event = terminal(input);
		assert.equal(event.type, "failed", name);
		assert.equal(event.class, "unknown", name);
	}
	assert.equal(isAutoRetryable("transient"), true);
	assert.equal(isAutoRetryable("unknown"), false);
});

/** Pi's own report of a provider error: exit 0, last assistant message with stopReason "error". */
const providerError = (errorMessage) =>
	terminal({
		lines: [
			SESSION,
			USER_MESSAGE,
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage,
				},
			}),
		],
	});

test("pi: waiting for quota snapshots is transient; a spent quota stays a rate limit", () => {
	assert.equal(classifyPiFailure(QUOTA_SNAPSHOT_WAIT, 0), "transient");
	assert.equal(
		classifyPiFailure(`Error: ${QUOTA_SNAPSHOT_WAIT}\n`, 1),
		"transient",
	);
	const waiting = providerError(QUOTA_SNAPSHOT_WAIT);
	assert.equal(waiting.type, "failed");
	assert.equal(waiting.class, "transient");
	for (const message of [
		// anthropic-auth, no account left (its 429 names the error type; its 412 only says "quota").
		spentQuota(
			429,
			"rate_limit_error",
			"No OAuth account currently satisfies sticky-balanced quota policy. Retry in 5m 0s. Reset at December 24, 02:20 PM UTC.",
		),
		spentQuota(
			429,
			"rate_limit_error",
			"Sticky OAuth account quota resets shortly; retaining session affinity.",
		),
		SPENT_QUOTA_STOPPED,
		spentQuota(
			412,
			"FAILED_PRECONDITION",
			"This turn has stopped. Reset time is unknown. Check account availability before sending the message again. Claude refused this request because its quota limit was reached.",
		),
		spentQuota(
			412,
			"FAILED_PRECONDITION",
			"This turn has stopped. Reset time is unknown. Check account availability before sending the message again. No vault account currently satisfies quota policy: quota floor. Open /claude → Killswitch / Quota to change these limits.",
		),
		"Pi native quota policy refused the OAuth route",
		// Providers.
		'{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
		"OpenAI API error (429): slow down",
		"You exceeded your current quota, please check your plan and billing details.",
		"insufficient_quota",
		"Monthly usage limit reached",
		"usage limit reached",
		"rate_limit_error",
		// The wait text next to a provider 429 is still that 429.
		`(429) ${QUOTA_SNAPSHOT_WAIT}`,
		// Only that message: other text about quota snapshots is not an exception.
		"OAuth quota snapshots show no remaining quota",
	]) {
		assert.equal(classifyPiFailure(message, 0), "rate_limit", message);
		assert.equal(providerError(message).class, "rate_limit", message);
	}
});

let counter = 0;

/** The pending task's attempt ends failed with the Pi terminal event; refresh materializes it. */
async function failWithPiTerminal(
	cwd,
	item,
	event,
	{ launchRetry, stderr = "" } = {},
) {
	counter += 1;
	const { run, task } = item;
	// A task the launch gate started keeps its handle: only that attempt may report its end.
	const runId = task.workerHandle?.runId ?? `run_pi_start_${counter}`;
	const attemptId =
		task.workerHandle?.attemptId ?? `attempt_pi_start_${counter}`;
	task.status = "running";
	task.statusDetail = "running";
	task.startedAt = new Date().toISOString();
	task.workerHandle ??= {
		runId,
		attemptId,
		cwd,
		runsDir: `.agent-workflow/worker-runs/${runId}`,
		display: `worker run ${runId}/${attemptId}`,
	};
	if (launchRetry) task.launchRetry = launchRetry;
	const { failureKind } = statusForFailureClass(event.class);
	const metadata = { contextLengthExceeded: false };
	const dirName = `.fake-pi-start-worker-${counter}`;
	const dir = join(cwd, dirName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "output.log"), "");
	writeFileSync(join(dir, "stderr.log"), stderr);
	writeFileSync(
		join(dir, "result.json"),
		JSON.stringify({
			status: "failed",
			failureKind,
			exitCode: 1,
			completedAt: new Date().toISOString(),
			startedAt: task.startedAt,
			errorMessage: event.message,
			metadata,
		}),
	);
	const logs = ["output", "stderr", "result"].map((type) => ({
		type,
		path: `${dirName}/${type === "result" ? "result.json" : `${type}.log`}`,
		artifactCwd: cwd,
	}));
	setTaskRuntimeApiForTests({
		async runWorker() {
			throw new Error("not expected");
		},
		async reconcileWorkerRun() {
			return {};
		},
		async getWorkerStatus() {
			return {
				runId,
				attemptId,
				executorId: "pi",
				status: "failed",
				failureKind,
				startedAt: task.startedAt,
				completedAt: new Date().toISOString(),
				logs,
				metadata,
				attempts: [{ attemptId, status: "failed", pid: 99999999 }],
			};
		},
		async interruptWorker() {
			return {};
		},
	});
	await writeRunRecord(cwd, run);
	const refreshed = await refreshRunFromWorkerArtifacts(
		cwd,
		await readRunRecord(cwd, run.runId),
	);
	item.run = refreshed;
	item.task = refreshed.tasks[0];
	return item.task;
}

async function withProject(body) {
	setWorkerLaunchControlsForTests({ releaseDelayMs: 0, retryJitterMs: 0 });
	const cwd = makeProject();
	try {
		await body(cwd);
	} finally {
		setTaskRuntimeApiForTests(undefined);
		rmSync(cwd, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 10,
		});
	}
}

for (const [name, event] of [
	[
		"the state-folder race",
		terminal({ exitCode: 1, stderr: `${STATE_FOLDER_RACE}\n` }),
	],
	[
		"no assistant message, nothing ran",
		terminal({ lines: [SESSION, USER_MESSAGE] }),
	],
]) {
	test(`scheduler: ${name} is retried, bounded, and then fails with the message`, async () => {
		assert.equal(event.class, "transient");
		await withProject(async (cwd) => {
			const item = await createPendingSingleTaskRun(cwd, {
				specName: `pi-start-${counter}`,
			});
			const first = await failWithPiTerminal(cwd, item, event);
			assert.equal(first.status, "pending");
			assert.equal(first.statusDetail, "retry_model_failure");
			assert.equal(first.launchRetry?.attempts, 1);
			assert.equal(first.launchRetry?.reason, "transient");
			const max = first.launchRetry?.maxAttempts;
			assert.ok(Number.isSafeInteger(max) && max >= 1);
			assert.match(first.lastMessage, /retrying transient-model failure \(1\//);
			// Persistent: the last allowed attempt fails the same way and the task ends failed.
			const last = await failWithPiTerminal(cwd, item, event, {
				launchRetry: { attempts: max, maxAttempts: max, reason: "transient" },
			});
			assert.equal(last.status, "failed");
			assert.equal(last.statusDetail, "transient_exhausted");
			assert.equal(last.launchRetry?.attempts, max + 1);
			// The engine's existing transient wording (the Pi text stays in the attempt's own records).
			assert.match(
				last.lastMessage,
				new RegExp(
					`^executor run failed: transient; transient-model failure retries exhausted \\(${max}\\)$`,
				),
			);
		});
	});
}

test("scheduler: an unmatched extension load error is not retried", async () => {
	const event = terminal({ exitCode: 1, stderr: GENERIC_EXTENSION_ERROR });
	assert.equal(event.class, "unknown");
	await withProject(async (cwd) => {
		const item = await createPendingSingleTaskRun(cwd, {
			specName: "pi-start-unknown",
		});
		const task = await failWithPiTerminal(cwd, item, event);
		assert.equal(task.status, "failed");
		assert.equal(task.launchRetry, undefined);
	});
});

/** Launches the item's task through the real launch gate; returns the result and the launch count. */
async function launchThroughGate(cwd, item) {
	let launches = 0;
	setTaskRuntimeApiForTests({
		async runWorker() {
			launches += 1;
			counter += 1;
			return {
				runId: `run_pi_start_${counter}`,
				attemptId: `attempt_pi_start_${counter}`,
				status: "running",
			};
		},
		async getWorkerStatus() {
			return null;
		},
		async reconcileWorkerRun() {
			return {};
		},
		async interruptWorker() {
			return {};
		},
	});
	const result = await launchWorkerTask(
		cwd,
		item.run,
		item.task,
		item.compiled.tasks[0],
	);
	return { ...result, launches };
}

async function withProviderState(body) {
	const reset = async () => {
		sharedModelRateLimitBackoffs.clear();
		removePersistedSharedModelRateLimitBackoffsForTests();
		await removeProviderPauseStateForTests();
	};
	await reset();
	try {
		await withProject(body);
	} finally {
		await reset();
	}
}

const pendingOnModel = (cwd, name) =>
	createPendingSingleTaskRun(cwd, {
		model: "quota-wait-test/model-1",
		specName: `pi-quota-wait-${name}`,
	});

/** The attempt ends as the runtime records it: stderr.log carries "<class>: <message>". */
const failWithMessage = (cwd, item, message) => {
	const event = providerError(message);
	return failWithPiTerminal(cwd, item, event, {
		stderr: `${event.class}: ${event.message}\n`,
	});
};

test("scheduler: tasks waiting for quota snapshots are retried at once and defer no sibling", async () => {
	await withProviderState(async (cwd) => {
		// Three failures in a row, as in the recorded run: enough to open a provider pause too.
		const failed = [];
		for (const name of ["a", "b", "c"]) {
			const item = await pendingOnModel(cwd, name);
			const task = await failWithMessage(cwd, item, QUOTA_SNAPSHOT_WAIT);
			assert.equal(task.status, "pending");
			assert.equal(task.statusDetail, "retry_model_failure");
			assert.equal(task.launchRetry?.attempts, 1);
			assert.equal(task.launchRetry?.reason, "transient");
			assert.equal(task.launchRetry?.nextEligibleAt, undefined);
			failed.push(item);
		}
		assert.equal(sharedModelRateLimitBackoffs.size, 0);
		const sibling = await launchThroughGate(
			cwd,
			await pendingOnModel(cwd, "sibling"),
		);
		assert.equal(sibling.kind, "launched");
		assert.equal(sibling.launches, 1);
		for (const item of failed) {
			const retried = await launchThroughGate(cwd, item);
			assert.equal(retried.kind, "launched");
			assert.equal(retried.launches, 1);
		}
	});
});

/**
 * Relaunches one task until it is routed or its retries are used up. Every attempt that reaches the
 * provider before `conditionMs` ends with `message`. The clock is mocked and moves by the shortest
 * retry jitter (1 s) and the fastest recorded start (1.3 s) per attempt, plus the wait the launch gate
 * asks for: the case in which the retries are spent soonest.
 */
async function retryUntilRouted(t, cwd, name, message, conditionMs) {
	const start = Date.now();
	t.mock.timers.enable({ apis: ["Date"], now: start });
	try {
		const item = await pendingOnModel(cwd, name);
		const waits = [];
		for (;;) {
			const task = await failWithMessage(cwd, item, message);
			if (task.status !== "pending") return { task, waits, routed: false };
			waits.push(task.launchRetry.retryAfterMs ?? 0);
			let launch = await launchThroughGate(cwd, item);
			if (launch.kind === "capacity") {
				assert.equal(launch.launches, 0);
				assert.equal(launch.retryAfterMs, waits.at(-1));
				const waiting = item.task.lastMessage;
				assert.match(waiting, /^waiting until .* no current account usage/);
				assert.doesNotMatch(waiting, /rate.limit/i);
				const sibling = await pendingOnModel(cwd, `${name}-${waits.length}`);
				assert.equal((await launchThroughGate(cwd, sibling)).kind, "launched");
				t.mock.timers.tick(launch.retryAfterMs);
				launch = await launchThroughGate(cwd, item);
			}
			assert.equal(launch.kind, "launched");
			assert.equal(sharedModelRateLimitBackoffs.size, 0);
			t.mock.timers.tick(1_000 + 1_300);
			if (Date.now() - start >= conditionMs)
				return { task: item.task, waits, routed: true };
		}
	} finally {
		t.mock.timers.reset();
	}
}

for (const [seconds, waits] of [
	[2, [0]],
	[60, [0, 60_000]],
	[300, [0, 60_000, 120_000, 240_000]],
]) {
	test(`scheduler: ${seconds} s without a usage reading end in a run, and only that task waits`, async (t) => {
		await withProviderState(async (cwd) => {
			const result = await retryUntilRouted(
				t,
				cwd,
				`reading-${seconds}`,
				QUOTA_SNAPSHOT_WAIT,
				seconds * 1000,
			);
			assert.equal(result.routed, true, result.task.statusDetail);
			assert.deepEqual(result.waits, waits);
		});
	});
}

test("scheduler: a usage reading that never comes still ends the task, and says why", async (t) => {
	await withProviderState(async (cwd) => {
		const { task, waits, routed } = await retryUntilRouted(
			t,
			cwd,
			"reading-never",
			QUOTA_SNAPSHOT_WAIT,
			Number.POSITIVE_INFINITY,
		);
		assert.equal(routed, false);
		assert.deepEqual(waits, [0, 60_000, 120_000, 240_000, 300_000]);
		assert.equal(task.statusDetail, "transient_exhausted");
		assert.match(
			task.lastMessage,
			/no current account usage reading yet; transient-model failure retries exhausted \(5\)$/,
		);
	});
});

test("scheduler: other transient failures keep their immediate retries", async (t) => {
	for (const message of [
		"fetch failed",
		"The model failed mid-stream.",
		'{"code":500,"status":"Internal Server Error"}',
	])
		await withProviderState(async (cwd) => {
			const { task, waits, routed } = await retryUntilRouted(
				t,
				cwd,
				"other-transient",
				message,
				Number.POSITIVE_INFINITY,
			);
			assert.equal(routed, false);
			assert.deepEqual(waits, [0, 0, 0, 0, 0], message);
			assert.equal(
				task.lastMessage,
				"executor run failed: transient; transient-model failure retries exhausted (5)",
			);
		});
});

test("scheduler: a spent quota reported by the extension still backs the whole model off", async () => {
	await withProviderState(async (cwd) => {
		const item = await pendingOnModel(cwd, "spent");
		const task = await failWithMessage(cwd, item, SPENT_QUOTA_STOPPED);
		assert.equal(task.status, "pending");
		assert.equal(task.launchRetry?.reason, "model_rate_limit");
		assert.equal(task.launchRetry?.retryAfterMs, 15 * 60_000);
		const sibling = await launchThroughGate(
			cwd,
			await pendingOnModel(cwd, "spent-sibling"),
		);
		assert.equal(sibling.kind, "capacity");
		assert.equal(sibling.launches, 0);
		assert.match(sibling.message, /shared quota-wait-test provider/);
	});
});
