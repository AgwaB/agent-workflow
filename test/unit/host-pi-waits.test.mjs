// test-tier: integration
// Pi tools support long waits: default 30 minutes, maximum four hours.
// Cancellation stops only the wait. Awaited results are not delivered
// again; unsettled runs remain tracked. MCP keeps a 45-second cap. Fixture executor only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { eventually, fakeCtx, fakePi } from "../helpers/pi-host-fake.mjs";
import { workflowFixtureDescriptor } from "../helpers/workflow-executor-fixture.mjs";

const api = await import("../../dist/hosts/api.js");
const ext = await import("../../dist/hosts/pi/extension.js");
const core = await import("../../dist/core/index.js");
const launch = await import("../../dist/hosts/launch.js");
const slots = await import("../../dist/core/launch-slots.js");
const engine = await import("../../dist/core/engine.js");
const store = await import("../../dist/core/store.js");

let root;
let counter = 0;
const unregister = [];
const instances = [];

const SPEC = {
	schemaVersion: 1,
	name: "wp28-pi-waits",
	defaults: { agent: "reader", readOnly: true, tools: ["read"] },
	artifactGraph: {
		stages: [{ id: "a", type: "single", prompt: "Collect facts." }],
	},
};

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-wp28-pi-waits-")));
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
});
after(async () => {
	for (const { pi } of instances)
		for (const handler of pi.handlers.get("session_shutdown") ?? [])
			await handler({}, undefined);
	for (const undo of unregister.splice(0)) undo();
	await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function project(stepDelayMs = 200) {
	counter += 1;
	const cwd = join(root, `p${counter}`);
	await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
	await writeFile(
		join(cwd, ".agent-workflow", "agents", "reader.md"),
		"---\nname: reader\ndescription: reads and reports\ntools: read\n---\nYou read and report.\n",
	);
	await writeFile(join(cwd, "wf.json"), `${JSON.stringify(SPEC)}\n`);
	const id = `test-wp28-wait-${counter}`;
	unregister.push(
		core.registerWorkflowExecutor(
			workflowFixtureDescriptor({
				id,
				stepDelayMs,
				effectLog: join(root, `${id}-effects.jsonl`),
			}),
		),
	);
	const env = { ...process.env, AGENT_WORKFLOW_HOME: join(cwd, "home") };
	return { cwd, env, executor: id, ctx: { cwd, env } };
}

/** The extension over a recording wrapper of the real host API (stubs replace single actions). */
function install(env, stubs = {}) {
	const calls = [];
	const wrapped = {};
	for (const [name, value] of Object.entries(api)) {
		if (typeof value !== "function") continue;
		wrapped[name] = (...args) => {
			if (/Action$/.test(name)) calls.push({ name, request: args[1] });
			return (stubs[name] ?? value)(...args);
		};
	}
	const pi = fakePi();
	ext.createAgentWorkflowPiExtension({
		api: wrapped,
		env,
		feedbackPollMs: 50,
	})(pi);
	instances.push({ pi });
	return {
		pi,
		calls,
		tracker: ext.piRunFeedbackForTests(pi),
		tool: (name) => pi.tools.get(name),
		command: pi.commands.get("aw"),
	};
}

const completionMessages = (pi, runId) =>
	pi.messages.filter(
		(entry) =>
			entry.message.customType === "agent-workflow-completion" &&
			entry.message.details?.runId === runId,
	);

test("host API: long waits default to 30 min and cap at 4 h; the 45 s bound stays the default", async () => {
	assert.equal(api.HOST_LONG_WAIT_DEFAULT_TIMEOUT_MS, 1_800_000);
	assert.equal(api.HOST_LONG_WAIT_MAX_TIMEOUT_MS, 14_400_000);
	assert.equal(api.boundedWaitTimeout(undefined, true), 1_800_000);
	assert.equal(api.boundedWaitTimeout(90_000, true), 90_000);
	assert.equal(api.boundedWaitTimeout(20_000_000, true), 14_400_000);
	assert.equal(api.boundedWaitTimeout(10, true), 1_000);
	// MCP and internal foreground CLI waits: unchanged.
	assert.equal(api.boundedWaitTimeout(undefined), 45_000);
	assert.equal(api.boundedWaitTimeout(90_000), 45_000);

	const { ctx, executor } = await project(150);
	const launched = await api.runWorkflowAction(ctx, {
		workflow: "wf.json",
		task: "host api long wait",
		executor,
	});
	const waited = await api.waitAction(ctx, {
		runId: launched.data.runId,
		longWait: true,
		timeoutMs: 90_000,
	});
	assert.equal(waited.data.terminal, true, waited.text);
	assert.equal(waited.data.timeoutMs, 90_000);
});

test("aw_run awaitTerminal: one call returns the terminal result; it is not delivered again", async () => {
	const { cwd, env, executor } = await project(150);
	const { tool, calls, tracker, pi } = install(env);
	const ctx = fakeCtx(cwd);
	const updates = [];
	const result = await tool("aw_run").execute(
		"r",
		{ workflow: "wf.json", task: "await it", executor, awaitTerminal: true },
		new AbortController().signal,
		(update) => updates.push(update),
		ctx,
	);
	assert.equal(result.details.terminal, true, result.content[0].text);
	assert.equal(result.details.outcome, "completed");
	assert.equal(result.details.stillRunning, false);
	assert.equal(result.details.timeoutMs, 1_800_000, "30 min default");
	const runId = result.details.runId;
	assert.equal(result.details.launch.runId, runId);
	assert.equal(result.details.launch.status, "running");
	const wait = calls.find((call) => call.name === "waitAction");
	assert.equal(wait.request.longWait, true);
	assert.equal(wait.request.timeoutMs, undefined);
	assert.ok(updates.length > 0, "progress through onUpdate");
	// The text is the wait result (the same as a later aw_wait).
	const direct = await api.waitAction(
		{ cwd, env, host: "pi" },
		{ runId, timeoutMs: 1_000 },
	);
	assert.equal(result.content[0].text, direct.text);
	// The tool result was the delivery: no tracking, no follow-up message.
	assert.deepEqual(tracker.trackedRunIds(), []);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(completionMessages(pi, runId).length, 0);
});

test("aw_run awaitTerminal with a short timeout returns stillRunning and tracks the run for delivery", async () => {
	const { cwd, env, executor } = await project(1_500);
	const { tool, tracker, pi } = install(env);
	const ctx = fakeCtx(cwd);
	const result = await tool("aw_run").execute(
		"r",
		{
			workflow: "wf.json",
			task: "await briefly",
			executor,
			awaitTerminal: true,
			timeoutMs: 1_000,
		},
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.details.stillRunning, true, result.content[0].text);
	assert.equal(result.details.timeoutMs, 1_000);
	// 2026-12-25: the text said "wait again to keep driving it", although the run goes on by itself.
	assert.match(result.content[0].text, IN_SESSION);
	assert.match(result.content[0].text, MESSAGE_FOLLOWS);
	const runId = result.details.runId;
	assert.deepEqual(tracker.trackedRunIds(), [runId]);
	await eventually(
		() => completionMessages(pi, runId).length === 1,
		"completion delivery after the wait ended first",
	);
	assert.equal(completionMessages(pi, runId)[0].options.triggerTurn, true);
});

const IN_SESSION =
	/\(waited 1000ms; this Pi process keeps driving the run while it is open\)\n/;
const SUPERVISOR =
	/\(waited 1000ms; its detached supervisor keeps driving the run\)\n/;
const UNKNOWN_DRIVER =
	/\(waited 1000ms; wait again for the result: that also drives the run if no other process does\)$/;
const MESSAGE_FOLLOWS =
	/\nA completion message comes to this session when the run settles, and starts your next turn; wait again only if you need the result before that\.$/;
const NO_TURN_FOLLOWS =
	/\nThe user started this run: its completion message is shown in this session but does not start a turn for you\. Wait again if you still have to use the result\.$/;
const NO_MESSAGE =
	/\nNo completion message comes to you for this run: wait again if you still have to use the result\.$/;

test("a wait on a run the user started with /aw run does not promise a message that wakes the model", async () => {
	const { cwd, env, executor, ctx: apiCtx } = await project(3_000);
	const { tool, command, pi } = install(env);
	const ctx = fakeCtx(cwd);
	await command.handler(`run wf.json by-the-user --executor ${executor}`, ctx);
	const { runId } = (await api.statusAction(apiCtx)).data.runs[0];
	const result = await tool("aw_wait").execute(
		"w",
		{ runId, timeoutMs: 1_000 },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.details.stillRunning, true, result.content[0].text);
	assert.match(result.content[0].text, IN_SESSION);
	assert.match(result.content[0].text, NO_TURN_FOLLOWS);
	await eventually(
		() => completionMessages(pi, runId).length === 1,
		"the completion message",
	);
	assert.equal(completionMessages(pi, runId)[0].options.triggerTurn, false);
});

test("the text of a wait that ran out names what drives the run and whether a message follows", async (t) => {
	const { cwd, env, executor, ctx: apiCtx } = await project(20_000);
	const { tool, tracker } = install(env);
	const wait = async (runId, ctx = fakeCtx(cwd)) => {
		const result = await tool("aw_wait").execute(
			"w",
			{ runId, timeoutMs: 1_000 },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(result.details.stillRunning, true, result.content[0].text);
		return result.content[0].text;
	};
	// Launched outside this session (no completion message comes to it), watched by this process.
	const { runId } = (
		await api.runWorkflowAction(apiCtx, {
			workflow: "wf.json",
			task: "not launched here",
			executor,
		})
	).data;
	assert.match(await wait(runId), IN_SESSION);
	assert.match(await wait(runId), NO_MESSAGE);
	// Print mode: the process, and with it the run, ends with the answer.
	assert.match(
		await wait(runId, fakeCtx(cwd, { hasUI: false, mode: "print" })),
		/\nThis Pi process ends with your answer \(print mode\), and nothing drives the run after that: wait again to finish it\.$/,
	);
	assert.match(
		await wait(runId, fakeCtx(cwd, { hasUI: false, mode: "json" })),
		/\nThis Pi process ends with your answer \(JSON mode\), and nothing drives the run after that: wait again to finish it\.$/,
	);
	// A fresh heartbeat of another live process: a driver, or only a wait that has ended there. 2026-12-25:
	// it was taken for a driver, so a run whose supervisor was dead kept nobody waiting for it.
	await engine.settleRunWork(cwd, runId);
	const driver = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e3)"]);
	try {
		writeFileSync(
			store.supervisorPath(cwd, runId),
			JSON.stringify({
				schemaVersion: 1,
				ownerId: `${driver.pid}-test`,
				pid: driver.pid,
				updatedAt: new Date().toISOString(),
			}),
		);
		assert.match(await wait(runId), UNKNOWN_DRIVER);
		assert.match(
			await wait(runId, fakeCtx(cwd, { hasUI: false })),
			UNKNOWN_DRIVER,
		);
	} finally {
		const gone = once(driver, "exit");
		driver.kill("SIGKILL");
		await gone;
	}
	// The detached supervisor this process started, until it is gone.
	const { pid } = launch.spawnDetachedSupervisor(cwd, runId, env);
	try {
		assert.match(await wait(runId), SUPERVISOR);
		const printMode = await wait(runId, fakeCtx(cwd, { hasUI: false }));
		assert.match(printMode, SUPERVISOR);
		assert.match(printMode, NO_MESSAGE);
		for (const startsTurn of [true, false]) {
			await t.test(
				`tracked detached run (startsTurn=${startsTurn})`,
				async (s) => {
					s.mock.method(tracker, "tracked", () => [{ cwd, runId, startsTurn }]);
					const text = await wait(runId);
					const limit = ` Exception: if no message has arrived when you are next active after the supervisor's 4 h runtime limit (runs with an unlimited loop are exempt), call aw_wait {"runId":"${runId}"} to continue the run.`;
					assert.ok(text.endsWith(limit), text);
					assert.match(
						text.slice(0, -limit.length),
						startsTurn ? MESSAGE_FOLLOWS : NO_TURN_FOLLOWS,
					);
				},
			);
		}
	} finally {
		process.kill(pid, "SIGKILL");
	}
	await eventually(() => !store.isProcessAlive(pid), "the supervisor's end");
	assert.match(await wait(runId), UNKNOWN_DRIVER);
	await api.stopAction(apiCtx, { runId });
});

test("a wait that loses the run lease to another driver goes on instead of failing", async () => {
	const { cwd, env, executor } = await project(1_500);
	const events = [];
	// Another driver owns the lock now, and is gone already (dead pid, old heartbeat).
	const takeOver = (lockFile) => {
		const old = new Date(Date.now() - 60_000);
		writeFileSync(lockFile, `other-driver\n99999999\n${old.toISOString()}\n`);
		utimesSync(lockFile, old, old);
	};
	const { tool, tracker, pi } = install(env, {
		waitAction: async (...args) => {
			const { runId } = args[1];
			// Only the wait drives the run from here, so every lost lease is the wait's.
			await engine.settleRunWork(cwd, runId);
			const lockFile = join(
				store.workflowRunDir(cwd, runId),
				"supervisor.lock",
			);
			store.setRunLeaseTestHooksForTests({
				onBeforeHeartbeat({ name }) {
					if (name !== "run" || events.length >= 4) return;
					events.push("lost");
					takeOver(lockFile);
				},
				// The other side of the same race: the reclaimed lock cannot be put back.
				onAfterReclaimRename({ reclaimFile }) {
					if (events.length !== 1) return;
					events.push("not-restored");
					writeFileSync(reclaimFile, "returned-driver\n99999999\n\n");
					takeOver(lockFile);
				},
			});
			return api.waitAction(...args);
		},
	});
	const ctx = fakeCtx(cwd);
	try {
		const result = await tool("aw_run").execute(
			"r",
			{
				workflow: "wf.json",
				task: "lease handover",
				executor,
				awaitTerminal: true,
				timeoutMs: 120_000,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.deepEqual(events, ["lost", "not-restored", "lost", "lost"]);
		assert.equal(result.details.terminal, true, result.content[0].text);
		assert.equal(result.details.outcome, "completed");
		assert.deepEqual(tracker.trackedRunIds(), []);
		assert.equal(completionMessages(pi, result.details.runId).length, 0);
	} finally {
		store.setRunLeaseTestHooksForTests(undefined);
	}
});

test("cancelling aw_wait or an awaited launch cancels only the wait", async () => {
	const { cwd, env, executor, ctx: apiCtx } = await project(1_000);
	const { tool, tracker, pi } = install(env);
	const ctx = fakeCtx(cwd);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 300);
	await assert.rejects(
		tool("aw_run").execute(
			"r",
			{
				workflow: "wf.json",
				task: "cancel wait",
				executor,
				awaitTerminal: true,
			},
			controller.signal,
			undefined,
			ctx,
		),
	);
	const runId = (await api.statusAction(apiCtx)).data.runs[0].runId;
	assert.deepEqual(tracker.trackedRunIds(), [runId], "tracked after a cancel");
	assert.equal(
		(await api.statusAction(apiCtx, { runId })).data.run.status,
		"running",
	);

	const second = new AbortController();
	setTimeout(() => second.abort(), 200);
	await assert.rejects(
		tool("aw_wait").execute("w", { runId }, second.signal, undefined, ctx),
	);
	assert.equal(
		(await api.statusAction(apiCtx, { runId })).data.run.status,
		"running",
	);

	// WP33: the cancelled waits leave the run tracked: it reports back by itself (an aw_wait
	// that received the settled result would be its presentation instead, see WP33 tests).
	await eventually(
		() => completionMessages(pi, runId).length === 1,
		"the cancelled awaited launch still reports back",
	);
	assert.equal(
		(await api.statusAction(apiCtx, { runId })).data.run.status,
		"completed",
	);
});

test("aw_dynamic awaitTerminal waits for the launched run and validates its parameters", async () => {
	const { cwd, env, executor, ctx: apiCtx } = await project(100);
	const finished = await api.runWorkflowAction(apiCtx, {
		workflow: "wf.json",
		task: "finished before",
		executor,
	});
	await api.waitAction(apiCtx, {
		runId: finished.data.runId,
		longWait: true,
		timeoutMs: 60_000,
	});
	const { tool, calls } = install(env, {
		runDynamicAction: async () => ({
			action: "dynamic",
			ok: true,
			outcome: "running",
			data: {
				mode: "direct-dynamic",
				runId: finished.data.runId,
				status: "running",
			},
			text: "Dynamic workflow started",
		}),
	});
	const ctx = fakeCtx(cwd);
	const dynamic = tool("aw_dynamic");
	assert.ok(dynamic.parameters.properties.awaitTerminal);
	assert.equal(dynamic.parameters.properties.timeoutMs.maximum, 14_400_000);
	const result = await dynamic.execute(
		"d",
		{ task: "dynamic await", awaitTerminal: true, timeoutMs: 5_000 },
		undefined,
		undefined,
		ctx,
	);
	assert.equal(result.details.terminal, true);
	assert.equal(result.details.launch.mode, "direct-dynamic");
	const wait = calls.filter((call) => call.name === "waitAction").at(-1);
	assert.deepEqual(
		{ ...wait.request, signal: undefined },
		{
			runId: finished.data.runId,
			longWait: true,
			timeoutMs: 5_000,
			signal: undefined,
		},
	);

	for (const [name, params, pattern] of [
		[
			"aw_dynamic",
			{ task: "t", awaitTerminal: true, detach: true },
			/mutually exclusive/,
		],
		[
			"aw_run",
			{ workflow: "wf.json", task: "t", timeoutMs: 5_000 },
			/requires awaitTerminal=true/,
		],
		[
			"aw_run",
			{ workflow: "wf.json", task: "t", awaitTerminal: "yes" },
			/awaitTerminal must be a boolean/,
		],
		[
			"aw_run",
			{
				workflow: "wf.json",
				task: "t",
				awaitTerminal: true,
				timeoutMs: 20_000_000,
			},
			/timeoutMs must be an integer from 1000 to 14400000/,
		],
		[
			"aw_wait",
			{ runId: "workflow_x", timeoutMs: 500 },
			/timeoutMs must be an integer/,
		],
	])
		await assert.rejects(
			tool(name).execute("bad", params, undefined, undefined, ctx),
			pattern,
		);
});

test("/aw refuses wait and its help topic without invoking the wait API", async () => {
	const { cwd, env } = await project();
	const { command, calls } = install(env);
	const ctx = fakeCtx(cwd);
	for (const args of [
		"wait",
		"wait workflow_x",
		"wait workflow_x 2m",
		"wait workflow_x --timeout 90s",
	]) {
		await command.handler(args, ctx);
		assert.equal(ctx.notes.at(-1).type, "error", args);
		assert.match(ctx.notes.at(-1).message, /Unknown \/aw action "wait"/, args);
	}
	// 2026-11-29: `help` is not one of the eight commands either; help is `--help`.
	await command.handler("help wait", ctx);
	assert.equal(ctx.notes.at(-1).type, "error");
	assert.match(ctx.notes.at(-1).message, /Unknown \/aw action "help"/);
	assert.equal(
		calls.some((call) => call.name === "waitAction"),
		false,
	);
	for (const args of ["--help", "-h"]) {
		await command.handler(args, ctx);
		assert.equal(ctx.notes.at(-1).type, "info", args);
		assert.doesNotMatch(ctx.notes.at(-1).message, /\/aw wait\b/);
	}
});
