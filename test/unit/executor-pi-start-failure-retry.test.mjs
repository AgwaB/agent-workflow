// test-tier: integration
// A Pi worker that dies before answering: (a) the anthropic-auth extension could not record its use
// of its state folder (a concurrent start), (b) Pi exited 0 with no assistant message and provably
// nothing ran. Both are transient and go through the existing transient retry path; every other
// unmatched failure stays unknown (B3). Synthetic messages and fake worker status only.
import { withMaterializedRawHost } from "../helpers/raw-host-fixture.mjs";
import {
	assert,
	createPendingSingleTaskRun,
	join,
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

const setTaskRuntimeApiForTests = withMaterializedRawHost(setRawApi);

const STATE_FOLDER_RACE =
	"Failed to load extension: anthropic-auth could not record its use of its state folder, so it refuses to use that folder.";
const STATE_FOLDER_INVALID =
	"Failed to load extension: anthropic-auth could not use its state folder: the holder file there is invalid.";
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

let counter = 0;

/** The pending task's attempt ends failed with the Pi terminal event; refresh materializes it. */
async function failWithPiTerminal(cwd, item, event, { launchRetry } = {}) {
	counter += 1;
	const { run, task } = item;
	const runId = `run_pi_start_${counter}`;
	const attemptId = `attempt_pi_start_${counter}`;
	task.status = "running";
	task.statusDetail = "running";
	task.startedAt = new Date().toISOString();
	task.workerHandle = {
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
	writeFileSync(join(dir, "stderr.log"), "");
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
