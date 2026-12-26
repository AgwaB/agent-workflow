// test-tier: integration
// New in agent-workflow (WP37 item 2, parity §3.2 "resume right after stop"): an attached
// (in-process) supervisor can still hold the run's supervisor lease for a moment after `stop` has
// interrupted the run. `resume` then waits a bounded time for the lease instead of refusing at once,
// and refuses with an actionable message (run id, "try again in a few seconds") when the lease is not
// released in time. It never takes a live lease (B3): the lease here is held by a live owner.
// A launch or resume whose first scheduling pass loses the lease reports the run and keeps driving it.
// The watcher tries a pass again when it found the lease held, also when its next tick overlaps that pass.
// Lost leases never end the watch, and a tick of the watcher from before a stop does not end the next one.
// A pass that fails is made again by the watcher, more and more rarely, and never ends the watch.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import fsp, { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
	readFixtureLog,
	workflowFixtureDescriptor,
} from "../helpers/workflow-executor-fixture.mjs";

const core = await import("../../dist/core/index.js");
const engine = await import("../../dist/core/engine.js");
const store = await import("../../dist/core/store.js");
const slots = await import("../../dist/core/launch-slots.js");

let root;
const unregister = [];
let counter = 0;

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-wp37-resume-")));
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
});
after(async () => {
	engine.setResumeAfterStopLeaseWaitForTests(undefined);
	for (const undo of unregister.splice(0)) undo();
	slots.setWorkerLaunchControlsForTests({});
	await rm(root, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
});

async function project(
	config = {},
	stages = [{ id: "a", type: "single", prompt: "Collect facts." }],
) {
	counter += 1;
	const cwd = join(root, `p${counter}`);
	await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
	await writeFile(
		join(cwd, ".agent-workflow", "agents", "reader.md"),
		"---\nname: reader\ndescription: reads\ntools: read\n---\nRead.\n",
	);
	const specPath = join(cwd, "spec.json");
	await writeFile(
		specPath,
		JSON.stringify({
			schemaVersion: 1,
			name: `wp37-resume-${counter}`,
			defaults: { agent: "reader", readOnly: true, tools: ["read"] },
			artifactGraph: { stages },
		}),
	);
	const id = `wp37-resume-${counter}`;
	unregister.push(
		core.registerWorkflowExecutor(
			workflowFixtureDescriptor({
				id,
				effectLog: join(root, `${id}-effects.jsonl`),
				...config,
			}),
		),
	);
	return { cwd, specPath, id, effectLog: join(root, `${id}-effects.jsonl`) };
}

/** A run interrupted by `stop` whose own supervisor has let go of the lease. */
async function stoppedRun() {
	const { cwd, specPath, id, effectLog } = await project({
		stepDelayMs: 1_500,
	});
	const started = await engine.runWorkflowSpec(specPath, cwd, {
		task: "slow",
		executor: id,
	});
	const stopped = await engine.stopRun(cwd, started.runId);
	assert.equal(stopped.run.status, "interrupted");
	await waitForLeaseFree(cwd, started.runId);
	return { cwd, runId: started.runId, effectLog };
}

async function waitForLeaseFree(cwd, runId) {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if ((await store.withRunLease(cwd, runId, async () => true)) === true)
			return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`lease of ${runId} was never released`);
}

/** Holds the run lease (a live owner, like the stopped supervisor shutting down) for `ms`. */
/** Holds the run lease until `release()` (2026-11-10: not for a fixed time); `held` resolves true after it. */
async function holdLease(cwd, runId) {
	let acquired;
	const ready = new Promise((resolve) => {
		acquired = resolve;
	});
	let release;
	const released = new Promise((resolve) => {
		release = resolve;
	});
	const held = store.withRunLease(cwd, runId, async () => {
		acquired(true);
		await released;
		return true;
	});
	assert.equal(await Promise.race([ready, held]), true);
	return { held, release };
}

/**
 * `onPass` runs inside the second run lease taken from now on: the first scheduling pass of a launch
 * (after the initialization) or of a resume (after the reset).
 */
function atFirstPass(onPass) {
	let leases = 0;
	store.setRunLeaseTestHooksForTests({
		onBeforeHeartbeat({ cwd, runId, name, initial }) {
			if (name !== "run" || !initial) return;
			leases += 1;
			if (leases === 2)
				onPass(join(store.workflowRunDir(cwd, runId), "supervisor.lock"));
		},
	});
}

/** The first pass loses the lease to a live holder, which keeps it over the watcher's first pass too. */
function loseFirstPass() {
	let lock;
	let watcherPasses = 0;
	atFirstPass((lockFile) => {
		lock = lockFile;
		writeFileSync(
			lock,
			`other-driver\n${process.pid}\n${new Date().toISOString()}\n`,
		);
	});
	engine.setSupervisorTickForTests({
		hook: async () => {
			watcherPasses += 1;
			if (watcherPasses === 2) rmSync(lock);
		},
	});
	return { lost: () => lock !== undefined };
}

function clearLeaseHooks() {
	store.setRunLeaseTestHooksForTests(undefined);
	engine.setSupervisorTickForTests(undefined);
}

/** Reads the record only, so nothing but the run's own watcher can move it. */
async function completedByWatcher(cwd, runId) {
	const deadline = Date.now() + 30_000;
	for (;;) {
		const run = await store.readRunRecord(cwd, runId);
		if (run.status !== "running" || Date.now() > deadline) {
			assert.equal(run.status, "completed");
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

const submitCount = (effectLog) =>
	readFixtureLog(effectLog).filter((entry) => entry.type === "submit").length;

test("a launch whose first pass loses the lease returns the running run and drives it", async () => {
	const { cwd, specPath, id, effectLog } = await project();
	const lease = loseFirstPass();
	try {
		const started = await engine.runWorkflowSpec(specPath, cwd, {
			task: "launch handover",
			executor: id,
		});
		assert.equal(lease.lost(), true);
		assert.equal(started.status, "running");
		await completedByWatcher(cwd, started.runId);
		assert.equal(submitCount(effectLog), 1);
	} finally {
		clearLeaseHooks();
	}
});

test("a resume whose first pass loses the lease returns the running run and drives it", async () => {
	const { cwd, runId, effectLog } = await stoppedRun();
	await engine.settleRunWork(cwd, runId);
	const submitsBefore = submitCount(effectLog);
	const lease = loseFirstPass();
	try {
		const resumed = await engine.resumeRun(cwd, runId);
		assert.equal(lease.lost(), true);
		assert.equal(resumed.run.status, "running");
		assert.equal(resumed.resetTaskIds.length, 1);
		await completedByWatcher(cwd, runId);
		assert.equal(submitCount(effectLog), submitsBefore + 1);
	} finally {
		clearLeaseHooks();
	}
});

const TWO_STAGES = [
	{ id: "a", type: "single", prompt: "Collect facts." },
	{ id: "b", type: "single", prompt: "Use the facts.", from: "a" },
];

test("a due stage starts although the next watcher tick overlaps the pass that found the lease held", async () => {
	const { cwd, specPath, id, effectLog } = await project({}, TWO_STAGES);
	let overlapped = false;
	engine.setSupervisorTickForTests({
		pollIntervalMs: 500,
		hook: async (_phase, runId) => {
			if (overlapped) return;
			const { tasks } = await store.readRunRecord(cwd, runId);
			if (tasks[0].status !== "completed" || tasks[1].status !== "pending")
				return;
			overlapped = true;
			// The refresh of the next tick takes the lease first and ends after this pass gave up.
			await new Promise((refreshing) => {
				store.setRunLeaseTestHooksForTests({
					async onBeforeHeartbeat({ name, initial }) {
						if (name !== "run" || !initial) return;
						store.setRunLeaseTestHooksForTests(undefined);
						refreshing();
						await new Promise((resolve) => setTimeout(resolve, 150));
					},
				});
			});
		},
	});
	try {
		const started = await engine.runWorkflowSpec(specPath, cwd, {
			task: "overlapping ticks",
			executor: id,
		});
		await completedByWatcher(cwd, started.runId);
		assert.equal(overlapped, true);
		assert.equal(submitCount(effectLog), 2);
	} finally {
		clearLeaseHooks();
	}
});

/** Calls `onLease` with the lock file of each lease the watcher takes from now on, before it is used. */
function atWatcherLeases(onLease) {
	store.setRunLeaseTestHooksForTests({
		onBeforeHeartbeat({ cwd, runId, name, initial }) {
			if (name === "run" && initial)
				onLease(join(store.workflowRunDir(cwd, runId), "supervisor.lock"));
		},
	});
}

test("the watcher keeps driving a run when three ticks in a row lose the lease", async () => {
	const { cwd, specPath, id, effectLog } = await project({}, TWO_STAGES);
	engine.setSupervisorTickForTests({ pollIntervalMs: 200 });
	try {
		const started = await engine.runWorkflowSpec(specPath, cwd, {
			task: "lost refreshes",
			executor: id,
		});
		// Two per tick: the refresh and the pass.
		let lost = 0;
		atWatcherLeases((lock) => {
			if (lost === 6) return;
			lost += 1;
			rmSync(lock);
		});
		await completedByWatcher(cwd, started.runId);
		assert.equal(lost, 6);
		assert.equal(submitCount(effectLog), 2);
	} finally {
		clearLeaseHooks();
	}
});

test("the watcher still gives up when three ticks in a row fail with another error", async () => {
	const { cwd, specPath, id } = await project({}, TWO_STAGES);
	engine.setSupervisorTickForTests({ pollIntervalMs: 200 });
	try {
		const started = await engine.runWorkflowSpec(specPath, cwd, {
			task: "failing refreshes",
			executor: id,
		});
		let failed = 0;
		atWatcherLeases(() => {
			failed += 1;
			throw new Error("no space left on device");
		});
		const deadline = Date.now() + 30_000;
		while (engine.isRunWatched(cwd, started.runId) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(engine.isRunWatched(cwd, started.runId), false);
		assert.ok(failed >= 3, `gave up after ${failed}`);
		clearLeaseHooks();
		const run = await engine.waitForRun(cwd, started.runId, 60_000);
		assert.equal(run.status, "completed");
	} finally {
		clearLeaseHooks();
	}
});

// The watcher interval is unref'd. On Node 22 the test runner doesn't keep the loop alive
// while we wait for a tick, so the hang guard also stands in for the host's live handle.
async function waitForTick(promise) {
	const timeout = Promise.withResolvers();
	const timer = setTimeout(
		() => timeout.reject(new Error("timed out waiting for a watcher tick")),
		30_000,
	);
	try {
		await Promise.race([promise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Stops (or `end`s) and resumes a run while ticks of its first watcher are under way, and lets them end after
 * that. `onTickStat(call, real, at)` answers the reads of the run's file date that a tick starts and ends with.
 */
async function resumeUnderOldTicks(
	onTickStat,
	{ config = {}, end = engine.stopRun } = {},
) {
	const { cwd, specPath, id, effectLog } = await project(
		{ stepDelayMs: 500, cancelPromptly: true, ...config },
		TWO_STAGES,
	);
	const at = {
		underWay: Promise.withResolvers(),
		stopped: Promise.withResolvers(),
		ending: Promise.withResolvers(),
		resumed: Promise.withResolvers(),
	};
	const stat = fsp.stat;
	let calls = 0;
	engine.setSupervisorTickForTests({ pollIntervalMs: 100 });
	try {
		const { runId } = await engine.runWorkflowSpec(specPath, cwd, {
			task: "old ticks",
			executor: id,
		});
		fsp.stat = (...args) => {
			// The writers of the record read its date, too.
			if (!new Error().stack.includes("readRunMtimeMs")) return stat(...args);
			calls += 1;
			return onTickStat(calls, () => stat(...args), at);
		};
		syncBuiltinESMExports();
		await waitForTick(at.underWay.promise);
		await end(cwd, runId);
		const submitsBefore = submitCount(effectLog);
		at.isStopped = true;
		at.stopped.resolve();
		await waitForTick(at.ending.promise);
		await engine.resumeRun(cwd, runId);
		at.resumed.resolve();
		await completedByWatcher(cwd, runId);
		const started = readFixtureLog(effectLog)
			.filter((entry) => entry.type === "submit")
			.slice(submitsBefore)
			.map((entry) => entry.attemptKey.split(":")[2]);
		assert.equal(new Set(started).size, started.length, "no task ran twice");
	} finally {
		at.resumed.resolve();
		fsp.stat = stat;
		syncBuiltinESMExports();
		clearLeaseHooks();
	}
}

test("a tick that read the stopped run does not end the watch of the resumed run", () =>
	resumeUnderOldTicks(async (_call, real, at) => {
		if (at.isStopped) {
			at.ending.resolve();
			await at.resumed.promise;
			return real();
		}
		// No tick reads the run before the stop, so none competes with it for the lease either.
		const date = await real();
		at.underWay.resolve();
		await at.stopped.promise;
		return date;
	}));

/** Three ticks fail once the run was resumed. */
async function failAfterResume(call, real, at) {
	if (call === 3) {
		at.underWay.resolve();
		at.ending.resolve();
	}
	await at.resumed.promise;
	if (call <= 3) throw new Error("i/o error");
	return real();
}

test("ticks from before a stop that fail do not end the watch of the resumed run", () =>
	resumeUnderOldTicks(failAfterResume));

test("ticks from before a resume do not end its watch when the run had failed on its own", () =>
	resumeUnderOldTicks(failAfterResume, {
		config: {
			failures: { "task-1": [{ class: "permanent", message: "refused" }] },
		},
		end: async (cwd, runId) => {
			// No tick has ended, so the first watcher is still there.
			const run = await engine.waitForRun(cwd, runId, 60_000);
			assert.equal(run.status, "failed");
			assert.equal(engine.isRunWatched(cwd, runId), true);
		},
	}));

test("a pass that found the lease held is repeated, an unchanged run gets no further pass", async () => {
	const { cwd, specPath, id } = await project({}, TWO_STAGES);
	let passes = 0;
	engine.setSupervisorTickForTests({
		pollIntervalMs: 200,
		hook: async (_phase, runId) => {
			const run = await store.readRunRecord(cwd, runId);
			const [first, second] = run.tasks;
			if (first.status !== "completed") return;
			passes += 1;
			const lock = join(store.workflowRunDir(cwd, runId), "supervisor.lock");
			if (passes > 1) {
				rmSync(lock, { force: true });
				return;
			}
			// A launch without an answer yet: the run stays active, and nothing changes in it.
			second.status = "running";
			second.statusDetail = "launch_ack_pending";
			second.startedAt = new Date().toISOString();
			await store.writeRunRecord(cwd, run);
			writeFileSync(
				lock,
				`other-driver\n${process.pid}\n${new Date().toISOString()}\n`,
			);
		},
	});
	try {
		const started = await engine.runWorkflowSpec(specPath, cwd, {
			task: "unchanged run",
			executor: id,
		});
		const deadline = Date.now() + 20_000;
		let seen;
		do {
			seen = passes;
			await new Promise((resolve) => setTimeout(resolve, 1_500));
		} while ((passes < 2 || passes !== seen) && Date.now() < deadline);
		assert.ok(passes >= 2, "the pass that found the lease held was repeated");
		assert.equal(passes, seen, "passes stopped");
		const { status, tasks } = await store.readRunRecord(cwd, started.runId);
		assert.deepEqual([status, tasks[1].status], ["running", "running"]);
		await engine.settleRunWork(cwd, started.runId);
	} finally {
		clearLeaseHooks();
	}
});

/**
 * A run whose passes call `onPass(n, cwd, runId)` while stage b is due, once `reached()`. A pass that sees stage a end
 * by itself starts stage b past `onPass`: then with another run.
 */
async function runWithDueStage(onPass, reached) {
	for (let attempt = 1; ; attempt += 1) {
		const { cwd, specPath, id, effectLog } = await project({}, TWO_STAGES);
		const secondStage = async (runId) => {
			const { tasks } = await store.readRunRecord(cwd, runId);
			return tasks[0].status === "completed" ? tasks[1].status : undefined;
		};
		let passes = 0;
		engine.setSupervisorTickForTests({
			pollIntervalMs: 100,
			hook: async (_phase, runId) => {
				if ((await secondStage(runId)) !== "pending") return;
				passes += 1;
				await onPass(passes, cwd, runId);
			},
		});
		const { runId } = await engine.runWorkflowSpec(specPath, cwd, {
			task: "failing passes",
			executor: id,
		});
		const deadline = Date.now() + 30_000;
		let stage;
		do {
			await new Promise((resolve) => setTimeout(resolve, 20));
			stage = await secondStage(runId).catch(() => stage);
			if (reached() || Date.now() > deadline) return { cwd, runId, effectLog };
		} while (stage === undefined || stage === "pending");
		await engine.settleRunWork(cwd, runId);
		assert.ok(attempt < 5, "stage b always started past the hook");
	}
}

const failedPass = (code) =>
	Object.assign(new Error(`${code}: the pass failed`), { code });

for (const code of ["EMFILE", "ENOENT"])
	test(`a due stage starts although the pass for it failed once with ${code}`, async () => {
		let failed = 0;
		try {
			const { cwd, runId, effectLog } = await runWithDueStage(
				() => {
					if (failed > 0) return;
					failed += 1;
					throw failedPass(code);
				},
				() => failed === 1,
			);
			await completedByWatcher(cwd, runId);
			assert.equal(submitCount(effectLog), 2);
		} finally {
			clearLeaseHooks();
		}
	});

/** `answer(read)` answers the reads of the run's file date: a watcher tick starts and ends with one. */
function onDateRead(answer) {
	const stat = fsp.stat;
	fsp.stat = (...args) => {
		const read = () => stat(...args);
		// The writers of the record read its date, too.
		return new Error().stack.includes("readRunMtimeMs") ? answer(read) : read();
	};
	syncBuiltinESMExports();
	return () => {
		fsp.stat = stat;
		syncBuiltinESMExports();
	};
}

test("a pass that keeps failing after a failed refresh is made again at growing distances, and the run stays watched", async () => {
	let failRefresh = false;
	let failed = 0;
	let healed = false;
	let dateReads = 0;
	const restore = onDateRead(async (read) => {
		dateReads += 1;
		if (!failRefresh) return read();
		failRefresh = false;
		throw failedPass("EIO");
	});
	try {
		const { cwd, runId, effectLog } = await runWithDueStage(
			(pass, dir, id) => {
				if (healed) return;
				const lock = join(store.workflowRunDir(dir, id), "supervisor.lock");
				if (pass === 1) {
					// This pass finds the lease held, and the next refresh fails.
					writeFileSync(
						lock,
						`other-driver\n${process.pid}\n${new Date().toISOString()}\n`,
					);
					failRefresh = true;
					failed = 0;
					return;
				}
				if (pass === 2) {
					rmSync(lock, { force: true });
					dateReads = 0;
				}
				failed += 1;
				throw failedPass("EMFILE");
			},
			() => failed === 4,
		);
		assert.equal(failed, 4, "the failed pass is made again");
		// At least 3, 7 and 15 ticks without a pass between the four.
		assert.ok(dateReads >= 50, `only ${dateReads / 2} ticks`);
		assert.equal(engine.isRunWatched(cwd, runId), true);
		healed = true;
		await completedByWatcher(cwd, runId);
		assert.equal(submitCount(effectLog), 2);
	} finally {
		restore();
		clearLeaseHooks();
	}
});

test("passes that change the run and fail do not end its watch, and what they write asks for no further pass", async () => {
	let failed = 0;
	let healed = false;
	let writers = 0;
	let ending = false;
	let dateReads = 0;
	const restore = onDateRead(async (read) => {
		dateReads += 1;
		if (ending) {
			// The failed pass itself.
			ending = false;
			const date = await read();
			setImmediate(() => {
				writers -= 1;
			});
			return date;
		}
		// A tick beside a pass would take what it wrote for a change by somebody else.
		while (writers > 0) await new Promise((resolve) => setTimeout(resolve, 5));
		return read();
	});
	try {
		const { cwd, runId, effectLog } = await runWithDueStage(
			async (pass, dir, id) => {
				if (healed) return;
				if (pass === 1) failed = 0;
				writers += 1;
				await store.writeRunRecord(dir, await store.readRunRecord(dir, id));
				failed += 1;
				if (failed === 3) dateReads = 0;
				ending = true;
				throw failedPass("EIO");
			},
			() => failed === 4,
		);
		assert.equal(failed, 4, `the watcher gave up after ${failed}`);
		assert.ok(dateReads >= 15, `only ${dateReads} date reads`);
		assert.equal(engine.isRunWatched(cwd, runId), true);
		healed = true;
		await completedByWatcher(cwd, runId);
		assert.equal(submitCount(effectLog), 2);
	} finally {
		restore();
		clearLeaseHooks();
	}
});

/** Drive just this watcher's interval by hand, and await the whole tick, including a refused lease. */
async function watchPendingRun(t, onPass) {
	const { cwd, specPath, id, effectLog } = await project();
	const { runId } = await engine.runWorkflowSpec(specPath, cwd, {
		task: "pending stage",
		executor: id,
		deferScheduling: true,
	});
	let passes = 0;
	engine.setSupervisorTickForTests({
		pollIntervalMs: 600_000,
		hook: async (_phase, watchedId) => {
			if (watchedId === runId) await onPass(++passes, cwd, runId);
		},
	});
	t.after(async () => {
		clearLeaseHooks();
		await engine.settleRunWork(cwd, runId);
	});
	const interval = t.mock.method(globalThis, "setInterval");
	engine.watchRun(cwd, runId);
	const [tick] = interval.mock.calls[0].arguments;
	interval.mock.restore();
	return {
		tick,
		passes: () => passes,
		async withLeaseHeld(action) {
			const lease = await holdLease(cwd, runId);
			try {
				await action();
			} finally {
				lease.release();
				await lease.held;
			}
		},
		async startsOnNextTick() {
			const before = passes;
			assert.equal(submitCount(effectLog), 0);
			await tick();
			assert.equal(passes, before + 1, "a pass was due on the next tick");
			assert.equal(submitCount(effectLog), 1);
		},
	};
}

test("a failed pass does not put off the pass that an overlapping tick left due", async (t) => {
	const fail = Promise.withResolvers();
	const run = await watchPendingRun(t, async (pass) => {
		if (pass !== 1) return;
		await fail.promise;
		throw failedPass("EMFILE");
	});
	await run.withLeaseHeld(async () => {
		// Both ticks see the initial change. Let the one that finds the lease held finish first.
		const ticks = [run.tick(), run.tick()];
		try {
			await Promise.race(ticks);
		} finally {
			fail.resolve();
		}
		await Promise.all(ticks);
	});
	assert.equal(run.passes(), 2);
	await run.startsOnNextTick();
});

test("a held lease resets the count of passes that write and fail", async (t) => {
	let failures = 0;
	const run = await watchPendingRun(t, async (pass, cwd, runId) => {
		if (pass === 2 || pass > 4) return;
		await store.writeRunRecord(cwd, await store.readRunRecord(cwd, runId));
		failures += 1;
		throw failedPass("EIO");
	});
	await run.tick();
	await run.withLeaseHeld(run.tick);
	await run.tick();
	await run.tick();
	assert.equal(failures, 3);
	// Only two failures since the held lease, so no backoff yet.
	await run.startsOnNextTick();
});

test("any other error of the first pass still fails the launch or resume", async () => {
	const fail = () => {
		throw new Error("no space left on device");
	};
	const { cwd, specPath, id } = await project();
	const stopped = await stoppedRun();
	await engine.settleRunWork(stopped.cwd, stopped.runId);
	try {
		atFirstPass(fail);
		await assert.rejects(
			engine.runWorkflowSpec(specPath, cwd, { task: "fails", executor: id }),
			/no space left on device/,
		);
		atFirstPass(fail);
		await assert.rejects(
			engine.resumeRun(stopped.cwd, stopped.runId),
			/no space left on device/,
		);
	} finally {
		clearLeaseHooks();
	}
});

test("resume right after stop waits for the stopped supervisor's lease, then resumes", async () => {
	// The holder lets go once resume is waiting for it (the deadline only guards a hang).
	let polls = 0;
	let lease;
	engine.setResumeAfterStopLeaseWaitForTests({
		timeoutMs: 60_000,
		pollMs: 50,
		onPoll: () => {
			polls += 1;
			lease?.release();
		},
	});
	const { cwd, runId } = await stoppedRun();
	lease = await holdLease(cwd, runId);
	const resumed = await engine.resumeRun(cwd, runId);
	assert.equal(
		await lease.held,
		true,
		"the lease holder finished its own work",
	);
	assert.ok(polls >= 1, "resume waited for the lease");
	assert.ok(resumed.resetTaskIds.length >= 1);
	assert.notEqual(resumed.run.status, "interrupted");
	const run = await engine.waitForRun(cwd, runId, 60_000);
	assert.equal(run.status, "completed");
});

test("resume after stop refuses with an actionable message when the lease is not released in time", async () => {
	let polls = 0;
	engine.setResumeAfterStopLeaseWaitForTests({
		timeoutMs: 300,
		pollMs: 50,
		onPoll: () => {
			polls += 1;
		},
	});
	const { cwd, runId } = await stoppedRun();
	const lease = await holdLease(cwd, runId);
	await assert.rejects(engine.resumeRun(cwd, runId), (error) => {
		assert.equal(
			error.message,
			`Cannot resume ${runId} yet: the previous supervisor is still shutting down; try again in a few seconds`,
		);
		return true;
	});
	assert.ok(polls >= 1, "resume waited for the lease before it refused");
	// The live lease was never taken: its holder finishes normally, and the run is unchanged.
	lease.release();
	assert.equal(await lease.held, true);
	const run = await store.readRunRecord(cwd, runId);
	assert.equal(run.status, "interrupted");
	// Once the lease is free, the same resume goes through.
	const resumed = await engine.resumeRun(cwd, runId);
	assert.ok(resumed.resetTaskIds.length >= 1);
	assert.equal(
		(await engine.waitForRun(cwd, runId, 60_000)).status,
		"completed",
	);
});

test("a held lease on a run that was not stopped is refused at once (no wait)", async () => {
	let polls = 0;
	engine.setResumeAfterStopLeaseWaitForTests({
		timeoutMs: 5_000,
		pollMs: 50,
		onPoll: () => {
			polls += 1;
		},
	});
	const { cwd, specPath, id } = await project({ mode: "crash-after-consume" });
	const started = await engine.runWorkflowSpec(specPath, cwd, {
		task: "crash after consume",
		executor: id,
	});
	const blocked = await engine.waitForRun(cwd, started.runId, 60_000);
	assert.equal(blocked.status, "blocked");
	await waitForLeaseFree(cwd, started.runId);
	const lease = await holdLease(cwd, started.runId);
	await assert.rejects(
		engine.resumeRun(cwd, started.runId),
		/Could not acquire supervisor lease for .*; another supervisor may be active/u,
	);
	// 2026-11-10: counted, not timed (was "< 1.5 s").
	assert.equal(polls, 0, "refused without waiting for the lease");
	lease.release();
	assert.equal(await lease.held, true);
});

// agent-workflow 2026-11-04 (live: a stopped blocked run stayed blocked under "Needs you"): stop
// abandons a blocked run — its blocked task is interrupted and the run leaves the blocked state.
test("stop abandons a blocked run: the blocked task is interrupted and the run is no longer blocked", async () => {
	const { cwd, specPath, id } = await project({ mode: "crash-after-consume" });
	const started = await engine.runWorkflowSpec(specPath, cwd, {
		task: "crash after consume, then stop",
		executor: id,
	});
	const blocked = await engine.waitForRun(cwd, started.runId, 60_000);
	assert.equal(blocked.status, "blocked");
	const blockedTaskIds = blocked.tasks
		.filter((task) => task.status === "blocked")
		.map((task) => task.taskId);
	assert.ok(blockedTaskIds.length > 0);
	await waitForLeaseFree(cwd, started.runId);
	const stopped = await engine.stopRun(cwd, started.runId);
	assert.deepEqual(
		stopped.interruptedTaskIds.sort(),
		[...blockedTaskIds].sort(),
	);
	const run = await store.readRunRecord(cwd, started.runId);
	assert.equal(run.status, "interrupted");
	for (const taskId of blockedTaskIds) {
		const task = run.tasks.find((candidate) => candidate.taskId === taskId);
		assert.deepEqual(
			[task.status, task.statusDetail],
			["interrupted", "workflow_stopped"],
		);
		// 2026-11-23: the blocked task keeps the time its work ended; waiting is not work.
		assert.equal(
			task.completedAt,
			blocked.tasks.find((candidate) => candidate.taskId === taskId)
				.completedAt,
		);
	}
});
