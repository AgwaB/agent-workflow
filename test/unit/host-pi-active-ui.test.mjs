// test-tier: integration
// The widget lists the project's active runs, whoever started them (owner 2026-11-30), marks a run
// no process drives as stalled, and clears when none are active.
// Print/JSON shows nothing. Cancelling the TUI wait loader leaves the run running.
// Use a fixture executor and fake loader, without model or agent CLI calls.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { eventually, fakeCtx, fakePi } from "../helpers/pi-host-fake.mjs";
import { workflowFixtureDescriptor } from "../helpers/workflow-executor-fixture.mjs";

const api = await import("../../dist/hosts/api.js");
const ext = await import("../../dist/hosts/pi/extension.js");
const ui = await import("../../dist/hosts/pi/active-ui.js");
const core = await import("../../dist/core/index.js");
const slots = await import("../../dist/core/launch-slots.js");
const store = await import("../../dist/core/store.js");

let root;
let counter = 0;
const unregister = [];
const instances = [];

const SPEC = {
	schemaVersion: 1,
	name: "wp33-active",
	defaults: { agent: "reader", readOnly: true, tools: ["read"] },
	artifactGraph: {
		stages: [{ id: "a", type: "single", prompt: "Collect facts." }],
	},
};

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-wp33-active-ui-")));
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

async function project(stepDelayMs = 800) {
	counter += 1;
	const cwd = join(root, `p${counter}`);
	await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
	await writeFile(
		join(cwd, ".agent-workflow", "agents", "reader.md"),
		"---\nname: reader\ndescription: reads and reports\ntools: read\n---\nYou read and report.\n",
	);
	await writeFile(join(cwd, "wf.json"), `${JSON.stringify(SPEC)}\n`);
	const id = `test-wp33-ui-${counter}`;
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
	return { cwd, env, executor: id };
}

/** A fake Pi BorderedLoader: `cancel()` is the user pressing Escape. */
function fakeLoaders() {
	const created = [];
	const factory = async () => (_tui, _theme, label) => {
		const controller = new AbortController();
		const loader = {
			label,
			get signal() {
				return controller.signal;
			},
			onAbort: undefined,
			cancel() {
				controller.abort();
				loader.onAbort?.();
			},
		};
		created.push(loader);
		return loader;
	};
	return { created, factory };
}

function install(env, options = {}) {
	const pi = fakePi();
	ext.createAgentWorkflowPiExtension({ env, feedbackPollMs: 50, ...options })(
		pi,
	);
	instances.push({ pi });
	return { pi, command: pi.commands.get("aw") };
}

test("formatActiveWorkflowLines: progress, elapsed time, truncation and overflow", () => {
	const now = Date.parse("2026-10-28T10:00:00.000Z");
	const run = (index, extra = {}) => ({
		runId: `workflow_${index}`,
		name: `run-${index}`,
		status: "running",
		createdAt: "2026-10-28T09:58:30.000Z",
		taskSummary: { total: 4, completed: 1, running: 2, failed: 0 },
		...extra,
	});
	assert.deepEqual(ui.formatActiveWorkflowLines([], now), []);
	assert.deepEqual(ui.formatActiveWorkflowLines([run(1)], now), [
		"Active workflows",
		"● run-1 3/4 running · 1m",
	]);
	const long = run(2, { name: "x".repeat(40), createdAt: "bad" });
	assert.equal(
		ui.formatActiveWorkflowLines([long], now)[1],
		`● ${"x".repeat(27)}… 3/4 running`,
	);
	const lines = ui.formatActiveWorkflowLines(
		[1, 2, 3, 4, 5, 6, 7].map((index) => run(index)),
		now,
	);
	assert.equal(lines.length, 7);
	assert.equal(lines.at(-1), "… and 2 more");
	assert.equal(
		ui.formatActiveWorkflowLines([run(8, { stalled: true })], now)[1],
		"● run-8 3/4 stalled · 1m",
	);
});

test("widget lists the project's active runs, including another session's, keeps the footer entry and clears when done", async () => {
	// A long step keeps both runs active until the widget (1 s refresh) has shown them, also under
	// load (with 800 ms the runs could finish first).
	const { cwd, env, executor } = await project(5_000);
	const { command } = install(env);
	const ctx = fakeCtx(cwd);
	await command.handler(`run wf.json "first" --executor ${executor}`, ctx);
	await command.handler(`run wf.json "second" --executor ${executor}`, ctx);
	// Another session's run in the same project is listed too (no completion for this session).
	const other = install(env);
	await other.command.handler(
		`run wf.json "foreign" --executor ${executor}`,
		fakeCtx(cwd, { sessionId: "session-b" }),
	);
	await eventually(
		() => (ctx.widgets.get("agent-workflow-active") ?? []).length === 4,
		"three active runs in the widget",
	);
	const lines = ctx.widgets.get("agent-workflow-active");
	assert.equal(lines[0], "Active workflows");
	for (const line of lines.slice(1))
		assert.match(line, /^● wp33-active [01]\/1 (running|pending) · \d+s$/);
	const call = ctx.widgetCalls.find((entry) => entry.lines !== undefined);
	assert.deepEqual(call.options, { placement: "belowEditor" });
	assert.match(
		ctx.footer.get("agent-workflow"),
		/^aw: wp33-active \d\/1 running \+2 more$/,
	);
	await eventually(
		() =>
			!ctx.widgets.has("agent-workflow-active") &&
			!ctx.footer.has("agent-workflow"),
		"widget and footer cleared",
	);
	assert.equal(ctx.widgetCalls.at(-1).lines, undefined);
});

test("a session that started nothing shows a run started outside Pi, without a completion message", async () => {
	const { cwd, env, executor } = await project(2_000);
	const { pi } = install(env);
	const ctx = fakeCtx(cwd);
	for (const handler of pi.handlers.get("session_start") ?? [])
		await handler({}, ctx);
	// As the shell CLI or a detached resume would: no Pi session audience.
	await api.runWorkflowAction(
		{ cwd, env },
		{ workflow: "wf.json", task: "outside", executor },
	);
	await eventually(
		() =>
			(ctx.widgets.get("agent-workflow-active") ?? []).some((line) =>
				/^● wp33-active [01]\/1 (running|pending)/.test(line),
			),
		"the outside run in the widget",
	);
	assert.match(ctx.footer.get("agent-workflow") ?? "", /^aw: wp33-active /);
	await eventually(
		() => !ctx.widgets.has("agent-workflow-active"),
		"widget cleared when the run settles",
	);
	assert.equal(
		pi.messages.length,
		0,
		"no completion for a run it did not start",
	);
});

test("TUI: the run shows in the pi-subagent-style widget, with no footer entry", async () => {
	const { cwd, env, executor } = await project(2_000);
	const { pi } = install(env);
	const ctx = fakeCtx(cwd, { mode: "tui" });
	const listeners = new Set();
	ctx.ui.onTerminalInput = (handler) => {
		listeners.add(handler);
		return () => listeners.delete(handler);
	};
	const tui = { requestRender: () => undefined };
	const render = () => {
		const content = ctx.widgets.get("agent-workflow-active");
		return typeof content === "function" ? content(tui, {}).render(100) : [];
	};
	for (const handler of pi.handlers.get("session_start") ?? [])
		await handler({}, ctx);
	await api.runWorkflowAction(
		{ cwd, env },
		{ workflow: "wf.json", task: "tui", executor },
	);
	await eventually(
		() => /^ {2}\S 1 workflow running {2}↓ to select$/.test(render()[0] ?? ""),
		"the summary line",
	);
	assert.equal(listeners.size, 1, "↓ opens the list");
	assert.equal(
		ctx.footer.has("agent-workflow"),
		false,
		"no footer entry in the TUI",
	);
	await eventually(
		() =>
			/^ {2}● 1 workflow finished · 1 done {2}↓ to select$/.test(
				render()[0] ?? "",
			),
		"the settled run stays briefly",
	);
	assert.equal(ctx.footer.has("agent-workflow"), false);
});

test("a project run no process drives is shown as stalled", async () => {
	const { cwd, env } = await project();
	const old = new Date(Date.now() - 60 * 60_000).toISOString();
	const index = store.workflowIndexPath(cwd);
	await mkdir(dirname(index), { recursive: true });
	await writeFile(
		index,
		`${JSON.stringify({
			schemaVersion: 1,
			updatedAt: old,
			runs: [
				{
					runId: "workflow_stalled_000001",
					name: "orphan",
					type: "artifact-graph",
					status: "running",
					taskSummary: {
						total: 2,
						pending: 1,
						running: 1,
						completed: 0,
						failed: 0,
						blocked: 0,
						skipped: 0,
						interrupted: 0,
					},
					createdAt: old,
					updatedAt: old,
					runJson: "workflow_stalled_000001/run.json",
				},
			],
		})}\n`,
	);
	const { pi } = install(env);
	const ctx = fakeCtx(cwd);
	for (const handler of pi.handlers.get("session_start") ?? [])
		await handler({}, ctx);
	await eventually(
		() => ctx.widgets.has("agent-workflow-active"),
		"the stalled run in the widget",
	);
	assert.deepEqual(ctx.widgets.get("agent-workflow-active"), [
		"Active workflows",
		"● orphan 1/2 stalled · 1h",
	]);
	assert.equal(ctx.footer.get("agent-workflow"), "aw: orphan 0/2 stalled");
});

test("print/JSON mode shows no widget, no status and no loader", async () => {
	const { cwd, env, executor } = await project(100);
	const loaders = fakeLoaders();
	const { command } = install(env, { foregroundLoader: loaders.factory });
	const ctx = fakeCtx(cwd, { hasUI: false, custom: true });
	const write = process.stdout.write;
	process.stdout.write = () => true;
	try {
		await command.handler(`run wf.json "headless" --executor ${executor}`, ctx);
		const runId = (await api.statusAction({ cwd, env })).data.runs[0].runId;
		await ui.withForegroundLoader(
			ctx,
			`Waiting for ${runId}`,
			(signal) =>
				api.waitAction(
					{ cwd, env, host: "pi" },
					{ runId, signal, timeoutMs: 10_000 },
				),
			loaders.factory,
		);
	} finally {
		process.stdout.write = write;
	}
	assert.equal(ctx.widgetCalls.length, 0);
	assert.equal(ctx.statuses.length, 0);
	assert.equal(ctx.customs.length, 0);
	assert.equal(loaders.created.length, 0);
});

test("the internal TUI loader cancels only its wait, not the run", async () => {
	const { cwd, env, executor } = await project(1_500);
	const loaders = fakeLoaders();
	const { command } = install(env, { foregroundLoader: loaders.factory });
	const ctx = fakeCtx(cwd, { mode: "tui", custom: true });
	await command.handler(`run wf.json "loader" --executor ${executor}`, ctx);
	const runId = (await api.statusAction({ cwd, env })).data.runs[0].runId;
	const wait = () =>
		ui.withForegroundLoader(
			ctx,
			`Waiting for ${runId}`,
			(signal) =>
				api.waitAction(
					{ cwd, env, host: "pi" },
					{ runId, signal, timeoutMs: 10_000 },
				),
			loaders.factory,
		);
	const waiting = wait();
	await eventually(() => loaders.created.length === 1, "the loader");
	assert.match(loaders.created[0].label, new RegExp(`^Waiting for ${runId}`));
	assert.equal(ctx.customs.length, 1);
	loaders.created[0].cancel();
	assert.equal(await waiting, ui.FOREGROUND_CANCELLED);
	assert.equal(
		(await api.statusAction({ cwd, env }, { runId })).data.run.status,
		"running",
		"the run continues",
	);
	// Not cancelled: the loader closes with the internal wait result.
	const result = await wait();
	assert.equal(loaders.created.length, 2);
	assert.equal(result.data.terminal, true);
	assert.match(result.text, /task-1 done/, "the wait result");
	assert.equal(
		(await api.statusAction({ cwd, env }, { runId })).data.run.status,
		"completed",
	);
});

test("RPC mode (no TUI) waits without a loader", async () => {
	const { cwd, env, executor } = await project(100);
	const loaders = fakeLoaders();
	const { command } = install(env, { foregroundLoader: loaders.factory });
	const ctx = fakeCtx(cwd, { mode: "rpc", custom: true });
	await command.handler(`run wf.json "rpc" --executor ${executor}`, ctx);
	const runId = (await api.statusAction({ cwd, env })).data.runs[0].runId;
	const result = await ui.withForegroundLoader(
		ctx,
		`Waiting for ${runId}`,
		(signal) =>
			api.waitAction(
				{ cwd, env, host: "pi" },
				{ runId, signal, timeoutMs: 10_000 },
			),
		loaders.factory,
	);
	assert.equal(loaders.created.length, 0);
	assert.equal(ctx.customs.length, 0);
	assert.match(result.text, /task-1 done/, "the wait result");
});
