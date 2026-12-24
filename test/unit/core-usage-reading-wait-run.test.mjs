// test-tier: integration
// The Pi auth extension has no account usage reading, whole run: engine → task runner → durable worker
// → fixture executor. The task that failed twice waits; the other tasks of the same run and model keep
// launching meanwhile. The 60 s wait is not waited for: the test rewrites its persisted end.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	readFixtureLog,
	workflowFixtureDescriptor,
} from "../helpers/workflow-executor-fixture.mjs";

const core = await import("../../dist/core/index.js");
const engine = await import("../../dist/core/engine.js");
const format = await import("../../dist/core/engine-format.js");
const slots = await import("../../dist/core/launch-slots.js");
const store = await import("../../dist/core/store.js");

const WAITING = {
	class: "transient",
	message:
		"Sticky-balanced routing is waiting for current OAuth quota snapshots",
};
// Task 1 fails twice; the others run one after another, so some of them launch during its wait.
const CHAIN = ["b", "c", "d", "e"];

test("a task waiting for a usage reading holds back no other task of its run", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "aw-reading-")));
	const effectLog = join(root, "effects.jsonl");
	const cwd = join(root, "project");
	const unregister = core.registerWorkflowExecutor(
		workflowFixtureDescriptor({
			id: "wf-reading",
			effectLog,
			failures: { "task-1": [WAITING, WAITING] },
		}),
	);
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
	try {
		await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
		await writeFile(
			join(cwd, ".agent-workflow", "agents", "reader.md"),
			"---\nname: reader\ndescription: reads\ntools: read\n---\nYou read and report.\n",
		);
		const specPath = join(cwd, "workflow.json");
		await writeFile(
			specPath,
			JSON.stringify({
				schemaVersion: 1,
				name: "reading-wait",
				defaults: {
					agent: "reader",
					readOnly: true,
					tools: ["read"],
					model: "reading/model-1",
				},
				artifactGraph: {
					stages: [
						{ id: "a", type: "single", after: [], prompt: "Work a." },
						...CHAIN.map((id, i) => ({
							id,
							type: "single",
							after: i === 0 ? [] : [CHAIN[i - 1]],
							prompt: `Work ${id}.`,
						})),
					],
				},
			}),
		);
		const { runId } = await engine.runWorkflowSpec(specPath, cwd, {
			task: "no usage reading",
			executor: "wf-reading",
		});
		/** Submits of the other tasks between the start of task 1's wait and its planned end. */
		const launchedDuringWait = ({ nextEligibleAt }) => {
			const end = Date.parse(nextEligibleAt);
			return readFixtureLog(effectLog).filter(
				(entry) =>
					entry.type === "submit" &&
					entry.attemptKey.split(":")[2] !== "task-1" &&
					entry.at > end - 60_000 &&
					entry.at < end,
			).length;
		};
		const seen = new AbortController();
		await assert.rejects(
			engine.waitForRun(cwd, runId, 120_000, {
				waitSignal: seen.signal,
				onWaitProgress: ({ tasks: [{ launchRetry }] }) => {
					if (launchRetry?.nextEligibleAt && launchedDuringWait(launchRetry))
						seen.abort();
				},
			}),
			() => seen.signal.aborted,
			"another task launched while task 1 waited",
		);
		const run = await store.readRunRecord(cwd, runId);
		const [first] = run.tasks;
		assert.equal(first.status, "pending");
		assert.equal(first.launchRetry.attempts, 2);
		assert.equal(first.launchRetry.reason, "transient");
		assert.equal(first.launchRetry.retryAfterMs, 60_000);
		assert.match(first.launchRetry.message, /no current account usage reading/);
		// What a person sees in `status` meanwhile.
		const status = format.formatHumanRunStatus(run);
		assert.match(status, /retry at .*no current account usage reading yet/);
		assert.doesNotMatch(status, /rate.limit/i);
		// The minute is over: the task launches again and the run completes.
		first.launchRetry.nextEligibleAt = new Date().toISOString();
		await store.writeRunRecord(cwd, run);
		const done = await engine.waitForRun(cwd, runId, 120_000);
		assert.equal(done.status, "completed");
		assert.equal(done.tasks[0].launchRetry.attempts, 2);
	} finally {
		slots.setWorkerLaunchControlsForTests(undefined);
		unregister();
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	}
});
