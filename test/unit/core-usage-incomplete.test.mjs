// A total never silently leaves out known spend: known attempt values are summed, an attempt without
// a value marks the total incomplete, and an attempt that made no model request is not unknown spend.
// Synthetic records only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	formatHumanRunOutcome,
	formatRun,
} from "../../dist/core/engine-format.js";
import { recordTerminalParentWorkerChildEvent } from "../../dist/core/parent-child-events.js";
import { setTaskRuntimeApiForTests } from "../../dist/core/runtime-port.js";
import * as store from "../../dist/core/store.js";
import { recordTerminalTaskObservability } from "../../dist/core/task-observability.js";
import { buildWorkflowRunMetrics } from "../../dist/core/workflow-metrics.js";
import {
	projectRun,
	projectRunSummary,
} from "../../dist/hosts/dashboard/projection.js";
import { waitAction } from "../../dist/hosts/runs.js";

const AT = "2026-12-24T00:00:00.000Z";
const reported = (cost, total = 100) => ({
	metadata: {
		usage: {
			input: total - 20,
			output: 10,
			cached: 10,
			cacheWrite: 0,
			total,
			cost,
			source: cost === null ? "unknown" : "estimated",
			events: 1,
		},
	},
});
const noRequest = {
	metadata: {
		usage: {
			input: 0,
			output: 0,
			cached: 0,
			cacheWrite: 0,
			total: 0,
			cost: 0,
			source: "estimated",
			events: 1,
		},
	},
};
// The executor ran, but the attempt ended without a usage report.
const unknown = {
	metadata: { executor: { id: "pi", ref: {}, authority: "released" } },
};
const refused = (executor) => ({ metadata: { executor } });

function task(taskId, results = [], extra = {}) {
	const record = {
		taskId,
		specId: `${taskId}.main`,
		stageId: taskId,
		displayName: taskId,
		agent: "worker",
		status: "completed",
		statusDetail: "completed",
		kind: "single",
		runtime: { approvalMode: "never" },
		cwd: "/tmp/usage",
		worktree: { enabled: false, path: null, branch: null },
		workerTaskId: taskId,
		files: {},
		...extra,
	};
	for (const [index, workerResult] of results.entries())
		recordTerminalTaskObservability({
			task: record,
			snapshot: {
				runId: `run_${taskId}_${index}`,
				attemptId: `attempt_${taskId}_${index}`,
				status: "completed",
			},
			workerResult,
			startedAt: AT,
			completedAt: AT,
		});
	return record;
}

function run(tasks, extra = {}) {
	return {
		schemaVersion: 1,
		runId: "workflow_usage_incomplete",
		name: "usage-incomplete",
		type: "workflow",
		status: "completed",
		taskSummary: {
			total: tasks.length,
			pending: 0,
			running: 0,
			completed: tasks.length,
			blocked: 0,
			failed: 0,
			skipped: 0,
			interrupted: 0,
		},
		cwd: "/tmp/usage",
		createdAt: AT,
		updatedAt: AT,
		specPath: "spec.json",
		tasks,
		...extra,
	};
}

async function persisted(t, record) {
	const cwd = mkdtempSync(join(tmpdir(), "usage-incomplete-"));
	t.after(() =>
		rmSync(cwd, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		}),
	);
	await store.writeRunRecord(cwd, record);
	return store.readRunRecord(cwd, record.runId);
}

function dashboard(record) {
	const status = { ...record, reportArtifacts: [] };
	return {
		run: projectRun(status, { run: record }),
		cost: projectRunSummary(status, { run: record }).cost,
	};
}

test("all attempts known: the totals are the plain sums, nothing is marked", async (t) => {
	const one = task("one", [reported(0.5), reported(0.25)]);
	assert.equal(one.usage.costUsd, 0.75);
	assert.equal(one.usage.aggregate.totalTokens, 200);
	assert.equal(one.usage.incomplete, undefined);
	assert.equal(one.usage.aggregate.incomplete, undefined);
	const record = await persisted(t, run([one, task("two", [reported(1)])]));
	assert.equal(record.usage.costUsd, 1.75);
	assert.equal(record.usage.totalTokens, 300);
	assert.equal("incomplete" in record.usage, false);
	assert.match(formatHumanRunOutcome(record), /cost \$1\.75 ·/);
	assert.doesNotMatch(formatHumanRunOutcome(record), /\(incomplete\)/);
	assert.doesNotMatch(formatRun(record), /\(incomplete\)/);
	assert.deepEqual(dashboard(record).cost, {
		costUsd: 1.75,
		agentsReporting: 2,
		agentTotal: 2,
	});
});

test("an attempt that made no model request is not unknown spend and hides nothing", async (t) => {
	for (const [name, first] of [
		["the executor reported zero usage", noRequest],
		["launch refused", refused({ id: "pi", authority: "unconsumed" })],
		["authority revoked", refused({ id: "pi", authority: "revoked" })],
		["proven absent", refused({ id: "pi", reconcile: "absent" })],
	]) {
		const one = task("one", [first, reported(3.5)]);
		assert.equal(one.usage.costUsd, 3.5, name);
		assert.equal(one.usage.totalTokens, 100, name);
		assert.equal(one.usage.incomplete, undefined, name);
		assert.equal(one.usage.attempts[0].unavailable, undefined, name);
		const record = await persisted(t, run([one]));
		assert.equal(record.usage.costUsd, 3.5, name);
		assert.equal("incomplete" in record.usage, false, name);
		assert.equal(buildWorkflowRunMetrics(record).totals.usage.costUsd, 3.5);
	}
});

test("a launch that may have happened is not proven free", () => {
	for (const executor of [
		{ id: "pi", ref: {}, authority: "unconsumed" },
		{ id: "pi", authority: "released" },
		{ id: "pi", reconcile: "unknown" },
		undefined,
	]) {
		const one = task("one", [refused(executor), reported(3.5)]);
		assert.equal(one.usage.attempts[0].unavailable, true);
		assert.equal(one.usage.incomplete, true);
	}
});

test("one attempt unknown after requests: known values are summed and every total is marked", async (t) => {
	const one = task("one", [unknown, reported(3.5)]);
	assert.equal(one.usage.costUsd, 3.5);
	assert.equal(one.usage.aggregate.costUsd, 3.5);
	assert.equal(one.usage.incomplete, true);
	assert.equal(one.usage.aggregate.incomplete, true);
	const record = await persisted(t, run([one, task("two", [reported(1)])]));
	assert.equal(record.usage.costUsd, 4.5);
	assert.equal(record.usage.totalTokens, 200);
	assert.equal(record.usage.tasksReporting, 2);
	assert.equal(record.usage.incomplete, true);
	// The strict totals stay unknown; only the observed ones carry a partial sum.
	const { usage } = buildWorkflowRunMetrics(record).totals;
	assert.equal(usage.costUsd, null);
	assert.equal(usage.observed.costUsd, 4.5);
	assert.ok(usage.observed.incompleteMetrics.includes("costUsd"));
	assert.match(
		formatHumanRunOutcome(record),
		/Usage: 200 tokens \(incomplete\) · .* · cost \$4\.5 \(incomplete\) · 2\/2 tasks reporting/,
	);
	assert.match(formatRun(record), /tokens=200 \(incomplete\), /);
	assert.match(formatRun(record), /cost=4\.5 \(incomplete\), /);
	const shown = dashboard(record);
	assert.deepEqual(shown.cost, {
		costUsd: 4.5,
		agentsReporting: 2,
		agentTotal: 2,
		incomplete: true,
	});
	assert.equal(shown.run.usage.costIncomplete, true);
	assert.equal(shown.run.usage.tokensIncomplete, true);
	assert.equal(shown.run.tasks[0].usage.costUsd, 3.5);
	assert.equal(shown.run.tasks[0].usage.costIncomplete, true);
	assert.equal("costIncomplete" in shown.run.tasks[1].usage, false);
});

test("all attempts unknown: the cost stays null, never 0", async (t) => {
	const one = task("one", [unknown, unknown]);
	assert.equal(one.usage.costUsd, undefined);
	assert.equal(one.usage.incomplete, true);
	const record = await persisted(t, run([one]));
	assert.equal(record.usage.costUsd, null);
	assert.equal(record.usage.tasksReporting, 0);
	assert.equal(record.usage.incomplete, true);
	assert.doesNotMatch(formatHumanRunOutcome(record), /\$|cost/);
	assert.deepEqual(dashboard(record).cost, {
		costUsd: null,
		agentsReporting: 0,
		agentTotal: 1,
	});
});

test("tokens without a price say so: no $0 from an attempt that never launched", async (t) => {
	const record = await persisted(
		t,
		run([
			task("one", [
				refused({ id: "codex", authority: "unconsumed" }),
				reported(null),
			]),
			task("two", [noRequest]),
		]),
	);
	assert.equal(record.usage.costUsd, null);
	assert.equal(record.usage.totalTokens, 100);
	const text = formatHumanRunOutcome(record);
	assert.match(
		text,
		/Usage: 100 tokens · .* cost unknown \(no price reported\)/,
	);
	assert.doesNotMatch(text, /\$0/);
	assert.match(formatRun(record), /cost=unknown,/);
	const { cost } = dashboard(record);
	assert.equal(cost.costUsd, null);
	assert.equal(cost.unpriced, true);
});

test("priced and unpriced tasks: the priced sum is marked, the tokens are complete", async (t) => {
	const record = await persisted(
		t,
		run([task("one", [reported(null)]), task("two", [reported(2)])]),
	);
	assert.equal(record.usage.costUsd, 2);
	assert.equal(record.usage.incomplete, true);
	assert.match(
		formatHumanRunOutcome(record),
		/Usage: 200 tokens · .* cost \$2 \(incomplete\)/,
	);
	const { run: shown } = dashboard(record);
	assert.equal(shown.usage.costIncomplete, true);
	assert.equal("tokensIncomplete" in shown.usage, false);
});

test("a stopped worker whose usage was never read marks the total, also after a resume", async (t) => {
	const handle = { runId: "run_stopped", attemptId: "attempt_stopped" };
	const stopped = task("one", [], {
		status: "interrupted",
		statusDetail: "workflow_stopped",
		workerHandle: handle,
	});
	const first = await persisted(
		t,
		run([stopped, task("two", [reported(1)])], { status: "interrupted" }),
	);
	assert.equal(first.usage.costUsd, 1);
	assert.equal(first.usage.incomplete, true);
	const resumed = task("one", [reported(2)], {
		resumeEvents: [
			{
				at: AT,
				fromStatus: "interrupted",
				fromStatusDetail: "workflow_stopped",
				workerRunId: handle.runId,
				workerAttemptId: handle.attemptId,
			},
		],
	});
	const second = await persisted(t, run([resumed]));
	assert.equal(second.usage.costUsd, 2);
	assert.equal(second.usage.incomplete, true);
	// A worker still at work, a code step and a task that never started are not missing usage.
	const live = buildWorkflowRunMetrics(
		run([
			task("one", [reported(2)]),
			task("two", [], { status: "running", workerHandle: handle }),
			task("three", [], { kind: "support" }),
			task("four", [], { status: "skipped" }),
		]),
	).totals.usage.observed;
	assert.equal(live.costUsd, 2);
	assert.deepEqual(live.incompleteMetrics, []);
});

test("a record of an older engine shows the dropped task's cost and the mark", () => {
	// Before 2026-12-24: null task totals next to a known attempt, and a roll-up without the task.
	const one = task("one", [unknown, reported(3.5)]);
	for (const values of [one.usage, one.usage.aggregate])
		Object.assign(values, { costUsd: null, totalTokens: null });
	const record = run([one, task("two", [reported(1)])], {
		usage: {
			source: "task-rollup",
			capturedAt: AT,
			taskCount: 2,
			tasksReporting: 1,
			totalTokens: 100,
			costUsd: 1,
		},
	});
	assert.match(formatHumanRunOutcome(record), /cost \$4\.5 \(incomplete\)/);
	const shown = dashboard(record);
	assert.equal(shown.cost.costUsd, 4.5);
	assert.equal(shown.cost.incomplete, true);
	assert.equal(shown.run.usage.costUsd, 4.5);
	assert.equal(shown.run.usage.total, 200);
	assert.equal(shown.run.usage.tasksReporting, 2);
	const usage = store.shownRunUsage(record);
	assert.equal(usage.costUsd, 4.5);
	assert.equal(usage.incomplete, true);
	assert.equal(usage.capturedAt, AT);
	assert.equal(record.usage.costUsd, 1, "the record itself is not rewritten");
	// Nothing missing: the stored roll-up is returned as it is.
	const complete = run([task("one", [reported(1)])], { usage: record.usage });
	assert.equal(store.shownRunUsage(complete), record.usage);
});

test("a host wait result carries the marked total, also for a record of an older engine", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "usage-incomplete-wait-"));
	t.after(() =>
		rmSync(cwd, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		}),
	);
	const record = run([
		task("one", [unknown, reported(3.5)]),
		task("two", [reported(1)]),
	]);
	await store.writeRunRecord(cwd, record);
	const wait = async () =>
		(await waitAction({ cwd }, { runId: record.runId, timeoutMs: 1000 })).data
			.usage;
	const usage = await wait();
	assert.equal(usage.costUsd, 4.5);
	assert.equal(usage.incomplete, true);
	const { incomplete, ...old } = usage;
	writeFileSync(
		store.workflowRunPath(cwd, record.runId),
		JSON.stringify({ ...record, usage: { ...old, costUsd: 1 } }),
	);
	assert.deepEqual(await wait(), usage);
});

test("a parent worker's child event carries the mark with a partial sum only", async (t) => {
	const env = {
		AGENT_WORKFLOW_PARENT_WORKER_CWD: "/tmp/parent",
		AGENT_WORKFLOW_PARENT_WORKER_RUNS_DIR: "runs",
		AGENT_WORKFLOW_PARENT_WORKER_RUN_ID: "parent_run",
	};
	const events = [];
	const before = Object.fromEntries(
		Object.keys(env).map((key) => [key, process.env[key]]),
	);
	Object.assign(process.env, env);
	setTaskRuntimeApiForTests({
		async recordWorkerChildEvent(event) {
			events.push(event);
		},
	});
	t.after(() => {
		setTaskRuntimeApiForTests(undefined);
		for (const [key, value] of Object.entries(before))
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
	});
	for (const results of [
		[unknown, reported(3.5)],
		[reported(3.5)],
		[unknown],
	]) {
		const one = task("one", results);
		await recordTerminalParentWorkerChildEvent(run([one]), one, {});
	}
	assert.equal(events[0].usage.costUsd, 3.5);
	assert.equal(events[0].usage.incomplete, true);
	assert.equal("incomplete" in events[1].usage, false);
	assert.equal("usage" in events[2], false);
});
