// test-tier: integration
import { stateDir } from "../helpers/state-dir.mjs";
// 2026-11-05 (owner: wait in code, wake the host once; live checks internal host-wake-20261105):
// the Claude Code plugin's completion monitor runs `notify-check --follow --session <id>` for its
// session: it reports only the runs that session launched (the MCP server records the link) and keeps
// a stamp alive, and a launch from a session with a live monitor tells the agent to end its turn
// instead of calling workflow_wait. `--run` follows one run and exits once it has settled.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on } from "node:events";
import { realpathSync } from "node:fs";
import fs, {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import {
	killLiveChild,
	killTrackedProcess,
	trackProcess,
} from "../helpers/process-cleanup.mjs";

const service = await import("../../dist/hosts/cli/service.js");
const mcpTools = await import("../../dist/mcp/host-server/tools.js");
const notify = await import("../../dist/hosts/notify-check.js");
const hostApi = await import("../../dist/hosts/api.js");
const launch = await import("../../dist/hosts/launch.js");
const runs = await import("../../dist/hosts/runs.js");
const store = await import("../../dist/core/store.js");
const engine = await import("../../dist/core/engine.js");
const plugins = await import("../../tools/release/plugins.mjs");
const SESSION = "6f391173-db3f-4427-95fa-b09adc22b84f";
const OTHER = "0a1b2c3d-0000-4000-8000-000000000000";

let root;
let counter = 0;
before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-monitor-wake-")));
});
after(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function project() {
	counter += 1;
	const cwd = join(root, `p${counter}`);
	await mkdir(cwd, { recursive: true });
	await mkdir(join(stateDir(cwd), ".agent-workflow", "notify-check"), {
		recursive: true,
	});
	return cwd;
}

/** A run record whose one task is running or completed. */
async function writeRun(cwd, runId, status) {
	const dir = join(stateDir(cwd), ".agent-workflow", "workflows", runId);
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "run.json"),
		JSON.stringify({
			runId,
			name: "deep-review",
			type: "workflow",
			status,
			createdAt: new Date(Date.now() - 60_000).toISOString(),
			updatedAt: new Date().toISOString(),
			tasks: [
				{
					taskId: "task-1",
					specId: "a.main",
					displayName: "a.main",
					status,
					statusDetail: status,
					files: {
						systemPrompt: "",
						taskPrompt: "",
						output: "",
						stderr: "",
						result: "",
					},
				},
			],
			taskSummary: {
				total: 1,
				completed: status === "completed" ? 1 : 0,
				failed: 0,
				interrupted: 0,
				pending: 0,
				running: status === "running" ? 1 : 0,
				blocked: 0,
				skipped: 0,
			},
		}),
	);
}

async function follow(cwd, runId, onTick) {
	const out = [];
	const err = [];
	let ticks = 0;
	const code = await service.runServiceProcess(
		[
			"notify-check",
			"--follow",
			"--run",
			runId,
			"--interval",
			"1",
			"--host",
			"claude-code",
		],
		{
			cwd,
			env: process.env,
			stdout: (text) => out.push(text),
			stderr: (text) => err.push(text),
			isTTY: false,
			sleep: async () => {
				ticks += 1;
				if (ticks > 20) throw new Error("did not exit");
				await onTick?.(ticks);
			},
		},
	);
	return { code, out, err: err.join(""), ticks };
}

test("notify-check --follow --run: prints the one run's line when it settles and exits by itself", async () => {
	const cwd = await project();
	await writeRun(cwd, "workflow_mine", "running");
	await writeRun(cwd, "workflow_other", "running");
	const result = await follow(cwd, "workflow_mine", async (tick) => {
		if (tick === 1) await writeRun(cwd, "workflow_other", "completed");
		if (tick === 2) await writeRun(cwd, "workflow_mine", "completed");
	});
	assert.equal(result.code, 0, result.err);
	assert.equal(result.out.length, 1);
	assert.match(result.out[0], /workflow_mine\) finished/);
	assert.doesNotMatch(result.out.join(""), /workflow_other/);
	// Already reported (here by the run above): exits at once, prints nothing.
	const again = await follow(cwd, "workflow_mine");
	assert.equal(again.code, 0);
	assert.deepEqual(again.out, []);
	assert.equal(again.ticks, 0);
	// The other run was not consumed by the filtered follower.
	const all = await service.runServiceProcess(
		["notify-check", "--host", "claude-code"],
		{
			cwd,
			env: process.env,
			stdout: (text) => result.out.push(text),
			stderr: () => {},
			isTTY: false,
		},
	);
	assert.equal(all, 0);
	assert.match(result.out.at(-1), /workflow_other\) finished/);
	// An unknown run is a usage error.
	const missing = await service.runServiceProcess(
		["notify-check", "--follow", "--run", "workflow_nope"],
		{ cwd, env: process.env, stdout: () => {}, stderr: () => {}, isTTY: false },
	);
	assert.equal(missing, 2);
});

test("--session: only the runs this session launched; the monitor stamp says the monitor is alive", async () => {
	const cwd = await project();
	await writeRun(cwd, "workflow_mine", "completed");
	await writeRun(cwd, "workflow_theirs", "completed");
	await notify.recordRunHostSession(cwd, "workflow_mine", SESSION);
	await notify.recordRunHostSession(cwd, "workflow_theirs", OTHER);
	assert.equal(await notify.hostSessionMonitorAlive(cwd, SESSION), false);
	const checked = await notify.notifyCheck(cwd, {
		host: "claude-code",
		session: SESSION,
	});
	assert.deepEqual(
		checked.data.notifications.map((row) => row.runId),
		["workflow_mine"],
	);
	assert.equal(await notify.hostSessionMonitorAlive(cwd, SESSION), true);
	assert.equal(await notify.hostSessionMonitorAlive(cwd, OTHER), false);
	assert.equal(
		await notify.hostSessionMonitorAlive(
			cwd,
			SESSION,
			Date.now() + notify.MONITOR_ALIVE_MS + 1_000,
		),
		false,
	);
	// The other session's run is still there for its own monitor (or the prompt hook).
	const theirs = await notify.notifyCheck(cwd, {
		host: "claude-code",
		session: OTHER,
	});
	assert.deepEqual(
		theirs.data.notifications.map((row) => row.runId),
		["workflow_theirs"],
	);
	assert.equal(
		await service.runServiceProcess(["notify-check", "--session", "../x"], {
			cwd,
			env: process.env,
			stdout: () => {},
			stderr: () => {},
			isTTY: false,
		}),
		2,
	);
});

test("the plugin's monitor command: waits for runs, then prints this session's line (dev CLI, real shell)", async (t) => {
	const cwd = await project();
	const monitor = plugins.claudeCompletionMonitor(
		plugins.devCliLaunch(process.cwd()),
	);
	assert.equal(monitor.name, "run-completion");
	const start = (env) => {
		const child = spawn("/bin/sh", ["-c", monitor.command], {
			cwd,
			env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		t.after(() => killLiveChild(child));
		return child;
	};
	// No session id (older Claude Code): exits at once.
	const none = start({ CLAUDE_CODE_SESSION_ID: "" });
	assert.equal(await new Promise((done) => none.on("exit", done)), 0);
	await writeRun(cwd, "workflow_mine", "completed");
	await writeRun(cwd, "workflow_theirs", "completed");
	await notify.recordRunHostSession(cwd, "workflow_mine", SESSION);
	await notify.recordRunHostSession(cwd, "workflow_theirs", OTHER);
	const child = start({ CLAUDE_CODE_SESSION_ID: SESSION });
	let out = "";
	const line = await new Promise((done, fail) => {
		const timer = setTimeout(() => fail(new Error(`no line: ${out}`)), 60_000);
		t.after(() => clearTimeout(timer));
		child.stdout.on("data", (chunk) => {
			out += chunk;
			if (out.includes("\n")) {
				clearTimeout(timer);
				done(out);
			}
		});
	});
	child.kill();
	assert.match(
		line,
		/^agent-workflow: workflow "deep-review" \(run workflow_mine\) finished/,
	);
	assert.doesNotMatch(line, /workflow_theirs/);
});

test("a launch's next step: end the turn when this Claude Code session's monitor is alive, else workflow_wait", async () => {
	const cwd = await project();
	let detached = false;
	const api = new Proxy(
		{},
		{
			get(_, name) {
				if (name === "registerTestExecutorFromEnv")
					return async () => undefined;
				if (name === "runWorkflowAction")
					return async () => ({
						action: "run",
						ok: true,
						outcome: "running",
						text: "Workflow started: deep-review",
						data: {
							runId: "workflow_launched",
							status: "running",
							name: "deep-review",
							...(detached
								? { detached: { pid: process.pid, logPath: "x" } }
								: {}),
						},
					});
				return undefined;
			},
		},
	);
	const call = {
		protocolVersion: "2025-06-18",
		clientCapabilities: {},
		signal: new AbortController().signal,
		sendRequest: async () => ({}),
		sendNotification: async () => undefined,
	};
	const text = async (host, env = {}) =>
		(
			await mcpTools
				.createHostMcpService({
					root: cwd,
					host,
					env: { ...process.env, ...env },
					api,
				})
				.call("workflow_run", { workflow: "deep-review", task: "t" }, call)
		).content
			.map((part) => part.text)
			.join("\n");
	const WAIT =
		/Then call workflow_wait \{"runId":"workflow_launched"\} and repeat while stillRunning is true\./;
	// No monitor yet: wait as before, but the launch is linked to the session.
	assert.match(
		await text("claude-code", { CLAUDE_CODE_SESSION_ID: SESSION }),
		WAIT,
	);
	await writeRun(cwd, "workflow_launched", "running");
	await writeFile(store.compiledWorkflowPath(cwd, "workflow_launched"), "{}");
	await notify.notifyCheck(cwd, { host: "claude-code", session: SESSION });
	const monitored = await text("claude-code", {
		CLAUDE_CODE_SESSION_ID: SESSION,
	});
	assert.match(
		monitored,
		/completion monitor \(from the plugin\) reports the run when it has finished: end your turn now and do not call workflow_wait/,
	);
	assert.doesNotMatch(monitored, /notify-check|node |runtime limit/);
	detached = true;
	assert.equal(
		await text("claude-code", { CLAUDE_CODE_SESSION_ID: SESSION }),
		`${monitored} Exception: if no message has arrived when you are next active after the supervisor's 4 h runtime limit (runs with an unlimited loop are exempt), call workflow_wait {"runId":"workflow_launched"} to continue the run, reusing the same cwd if supplied.`,
	);
	// Another session, or another host: wait with either driver.
	for (const mode of [true, false]) {
		detached = mode;
		const other = await text("claude-code", { CLAUDE_CODE_SESSION_ID: OTHER });
		const codex = await text("codex", { CLAUDE_CODE_SESSION_ID: SESSION });
		for (const reply of [other, codex]) {
			assert.match(reply, WAIT);
			assert.doesNotMatch(reply, /runtime limit/);
		}
	}
});

function startSupervisor(t, cwd, runId) {
	const { pid } = launch.spawnDetachedSupervisor(cwd, runId, {
		...process.env,
		AGENT_WORKFLOW_HOST_WAKE: "0",
		// A hard file timeout kills the runner's group without running after hooks.
		AGENT_WORKFLOW_CONTAIN_DETACHED_SUPERVISOR: "1",
	});
	trackProcess(pid);
	let stopped = false;
	const stop = async () => {
		if (!stopped) stopped = await killTrackedProcess(pid);
		assert.ok(stopped, "could not verify supervisor cleanup");
	};
	t.after(stop);
	return { pid, stop };
}

test("a Claude duplicate qualifies a promised result only for a live supervisor", async (t) => {
	const cwd = await project();
	const runId = "workflow_duplicate";
	await writeRun(cwd, runId, "running");
	const compiled = store.compiledWorkflowPath(cwd, runId);
	await writeFile(compiled, "{}");
	const duplicate = async (session = SESSION) => {
		const service = mcpTools.createHostMcpService({
			root: cwd,
			host: "claude-code",
			env: { ...process.env, CLAUDE_CODE_SESSION_ID: session },
			api: {
				...hostApi,
				runWorkflowAction: async () => ({
					action: "run",
					ok: true,
					outcome: "existing",
					text: "Already running",
					data: { runId, duplicateOf: runId, status: "running" },
				}),
			},
		});
		const reply = await service.call(
			"workflow_run",
			{ workflow: "deep-review", task: "t" },
			{
				protocolVersion: "2025-06-18",
				clientCapabilities: {},
				signal: new AbortController().signal,
				sendRequest: async () => ({}),
				sendNotification: async () => undefined,
			},
		);
		assert.equal(reply.isError, false);
		return reply.content[0].text;
	};
	await notify.notifyCheck(cwd, { host: "claude-code", session: SESSION });
	const unknown = await duplicate();
	assert.match(unknown, /completion monitor .*end your turn now/);
	assert.doesNotMatch(unknown, /runtime limit/);
	engine.watchRun(cwd, runId);
	try {
		assert.equal(await duplicate(), unknown);
	} finally {
		await engine.settleRunWork(cwd, runId);
	}
	startSupervisor(t, cwd, runId);
	const unmonitored = await duplicate(OTHER);
	assert.match(unmonitored, /Then call workflow_wait/);
	assert.doesNotMatch(unmonitored, /runtime limit/);
	const supervised = await duplicate();
	assert.equal(
		supervised,
		`${unknown} Exception: if no message has arrived when you are next active after the supervisor's 4 h runtime limit (runs with an unlimited loop are exempt), call workflow_wait {"runId":"${runId}"} to continue the run, reusing the same cwd if supplied.`,
	);
	await writeFile(
		compiled,
		JSON.stringify({ stages: [{ type: "loop", maxRounds: null }] }),
	);
	assert.equal(await duplicate(), supervised);

	// Fail only canonicalization after the settlement reread, not delivery or the action.
	const record = store.workflowRunPath(cwd, runId);
	let afterRead = false;
	let failedLookup = false;
	const readOriginal = fs.readFile;
	const read = t.mock.method(fs, "readFile", async (file, ...args) => {
		const bytes = await readOriginal(file, ...args);
		if (file === record) afterRead = true;
		return bytes;
	});
	const native = realpathSync.native;
	const lookup = t.mock.method(realpathSync, "native", (path, ...args) => {
		if (afterRead && path === cwd) {
			failedLookup = true;
			throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
		}
		return native(path, ...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(await duplicate(), unknown);
		assert.ok(failedLookup);
	} finally {
		lookup.mock.restore();
		read.mock.restore();
		syncBuiltinESMExports();
	}
});

// 2026-12-25: the wait's own next step said "there is no completion push to this chat" in a session that
// the monitor or the Codex queue reports to, and asked for a wait nobody needs.
test("a wait that ran out in a session that gets the result by itself: end the turn, else wait again", async (t) => {
	const cwd = await project();
	const runId = "workflow_waited";
	await writeRun(cwd, runId, "running");
	const dir = store.workflowRunDir(cwd, runId);
	const run = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
	await writeFile(
		join(dir, "run.json"),
		JSON.stringify({ ...run, launch: { source: "mcp:codex" } }),
	);
	// The supervisor stays: it cannot schedule this stand-in workflow. Neither can a wait, so it is faked.
	await writeFile(join(dir, "compiled.json"), "{}");
	const api = {
		...hostApi,
		waitAction: async () => ({
			action: "wait",
			ok: true,
			outcome: "running",
			data: { runId, status: "running", stillRunning: true },
			text: "Workflow still running",
		}),
	};
	const wait = async (host, env = {}, meta = undefined) =>
		(
			await mcpTools
				.createHostMcpService({
					root: cwd,
					host,
					env: { ...process.env, CLAUDE_CODE_SESSION_ID: SESSION, ...env },
					api,
				})
				.call(
					"workflow_wait",
					{ runId, timeoutMs: 1_000 },
					{
						protocolVersion: "2025-06-18",
						clientCapabilities: {},
						signal: new AbortController().signal,
						sendRequest: async () => ({}),
						sendNotification: async () => undefined,
						...(meta ? { meta } : {}),
					},
				)
		).content[0].text;
	const PUSHED = new RegExp(
		`Next: end your turn; the line "agent-workflow: workflow … \\(run ${runId}\\) finished — …" arrives in this session when the run has finished\\. Call workflow_wait \\{"runId":"${runId}"\\} again only if the user asked you to wait here\\.`,
	);
	const AGAIN =
		/Next: call workflow_wait \{"runId":"workflow_waited"\} again\..*there may be no completion push to this chat\.$/;
	const thread = (trigger) => ({
		"x-codex-turn-metadata": { thread_id: SESSION, turn_trigger: trigger },
	});
	const codex = (trigger, env) => wait("codex", env, thread(trigger));
	const supervisor = startSupervisor(t, cwd, runId);
	try {
		// Not linked to the session.
		assert.match(await codex("user"), AGAIN);
		await notify.recordRunHostSession(cwd, runId, SESSION);
		// Codex: the detached supervisor this server started queues the result into the linked thread.
		const queued = await codex("user");
		assert.match(queued, PUSHED);
		assert.match(await codex("exec"), AGAIN);
		assert.match(await codex("user", { AGENT_WORKFLOW_HOST_WAKE: "0" }), AGAIN);
		// Claude Code: only a live monitor reports it.
		assert.match(await wait("claude-code"), AGAIN);
		await notify.notifyCheck(cwd, { host: "claude-code", session: SESSION });
		const monitored = await wait("claude-code");
		assert.match(monitored, PUSHED);
		const limit = ` Exception: if no message has arrived when you are next active after the supervisor's 4 h runtime limit (runs with an unlimited loop are exempt), call workflow_wait {"runId":"${runId}"} to continue the run, reusing the same cwd if supplied.`;
		assert.deepEqual(
			[queued, monitored].map((text) => text.slice(-limit.length)),
			[limit, limit],
		);
		assert.match(
			await wait("claude-code", { CLAUDE_CODE_SESSION_ID: OTHER }),
			AGAIN,
		);
		assert.match(await wait("generic"), AGAIN);
	} finally {
		await supervisor.stop();
	}
	// Nothing drives the run any more: it would not finish without a wait. The fresh heartbeat of another
	// live process is no proof: a wait that has ended in another host leaves one.
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && PUSHED.test(await codex("user")))
		await new Promise((done) => setTimeout(done, 50));
	await writeFile(
		join(dir, "supervisor.json"),
		JSON.stringify({
			schemaVersion: 1,
			ownerId: `${process.ppid}-test`,
			pid: process.ppid,
			updatedAt: new Date().toISOString(),
		}),
	);
	await notify.notifyCheck(cwd, { host: "claude-code", session: SESSION });
	assert.match(await codex("user"), AGAIN);
	assert.match(await wait("claude-code"), AGAIN);
	engine.watchRun(cwd, runId);
	try {
		const attached = await wait("claude-code");
		assert.match(attached, PUSHED);
		assert.doesNotMatch(attached, /runtime limit/);
	} finally {
		await engine.settleRunWork(cwd, runId);
	}
});

// 2026-12-26: an ended supervisor was recognized only by its process id, so another process that got the
// id later made a wait say that the supervisor still drives the run.
test("an ended supervisor does not drive the run, also when its process id is in use again", async (t) => {
	const cwd = await project();
	const runId = "workflow_reused";
	await writeRun(cwd, runId, "running");
	await writeFile(
		join(store.workflowRunDir(cwd, runId), "compiled.json"),
		"{}",
	);
	const end = async ({ pid, stop }) => {
		await stop();
		const deadline = Date.now() + 10_000;
		while (store.isProcessAlive(pid)) {
			assert.ok(Date.now() < deadline, "the supervisor ended");
			await new Promise((done) => setTimeout(done, 20));
		}
	};
	const first = startSupervisor(t, cwd, runId);
	const second = startSupervisor(t, cwd, runId);
	// The end of an earlier supervisor says nothing about the one started after it.
	await end(first);
	assert.equal(launch.detachedSupervisorPid(cwd, runId), second.pid);
	assert.equal(runs.runDriver(cwd, runId), "supervisor");
	await end(second);
	const kill = process.kill.bind(process);
	const reused = t.mock.method(process, "kill", (pid, signal) =>
		pid === second.pid && signal === 0 ? true : kill(pid, signal),
	);
	assert.equal(store.isProcessAlive(second.pid), true);
	assert.equal(runs.runDriver(cwd, runId), undefined);
	assert.equal(launch.detachedSupervisorPid(cwd, runId), undefined);
	reused.mock.restore();
});

async function readMonitorPid(stdout) {
	let line = "";
	for await (const [chunk] of on(stdout, "data", { close: ["end", "close"] })) {
		line += chunk;
		const end = line.indexOf("\n");
		if (end < 0) continue;
		const text = line.slice(0, end);
		if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)))
			return Number(text);
		break;
	}
	throw new Error("invalid or incomplete monitor pid");
}

test("the monitor pid can span two chunks", async () => {
	const stdout = new PassThrough();
	const pid = readMonitorPid(stdout);
	stdout.write("4567");
	stdout.end("8\n");
	assert.equal(await pid, 45678);
});

test("the monitor pid must be a complete line with a positive safe integer", async () => {
	for (const line of [
		"4567",
		"\n",
		"0\n",
		"-1\n",
		"1.2\n",
		"1e3\n",
		"9007199254740992\n",
	]) {
		const stdout = new PassThrough();
		const pid = readMonitorPid(stdout);
		stdout.end(line);
		await assert.rejects(pid, /monitor pid/);
	}
});

// 2026-11-05 (live: a Claude Code session killed with SIGKILL left its monitor running under launchd):
// the monitor stops when the process that started it is gone, in the shell wait and in the CLI.
test("the plugin's monitor command exits when the Claude Code process that started it is killed", async (t) => {
	const monitor = plugins.claudeCompletionMonitor(
		plugins.devCliLaunch(process.cwd()),
	);
	const alive = (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (const withRuns of [false, true]) {
		const cwd = await project();
		if (withRuns)
			await mkdir(join(stateDir(cwd), ".agent-workflow", "workflows"), {
				recursive: true,
			});
		// A stand-in for Claude Code: starts the monitor through sh -c, prints its pid, waits.
		const parent = spawn(
			process.execPath,
			[
				"-e",
				`const { spawn } = require("node:child_process");
				const child = spawn("/bin/sh", ["-c", process.env.MONITOR_COMMAND], { stdio: "ignore" });
				process.stdout.write(String(child.pid) + "\\n");
				setInterval(() => {}, 1000);`,
			],
			{
				cwd,
				env: {
					...process.env,
					MONITOR_COMMAND: monitor.command,
					CLAUDE_CODE_SESSION_ID: SESSION,
					CLAUDE_PROJECT_DIR: cwd,
				},
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		t.after(() => killLiveChild(parent));
		const child = await readMonitorPid(parent.stdout);
		trackProcess(child);
		t.after(async () => {
			assert.ok(
				await killTrackedProcess(child),
				"could not verify monitor cleanup",
			);
		});
		await new Promise((done) => setTimeout(done, 1_500));
		assert.equal(alive(child), true, "monitor running while its parent lives");
		parent.kill("SIGKILL");
		const deadline = Date.now() + 15_000;
		while (alive(child) && Date.now() < deadline)
			await new Promise((done) => setTimeout(done, 250));
		assert.equal(
			alive(child),
			false,
			`orphaned monitor still running (${withRuns ? "CLI" : "shell wait"})`,
		);
	}
});

test("notify-check --follow stops once its parent is gone", async () => {
	const cwd = await project();
	let checks = 0;
	const code = await service.runServiceProcess(
		["notify-check", "--follow", "--host", "claude-code"],
		{
			cwd,
			env: process.env,
			stdout: () => {},
			stderr: () => {},
			isTTY: false,
			parentAlive: () => checks < 2,
			sleep: async () => {
				checks += 1;
				if (checks > 10) throw new Error("did not stop");
			},
		},
	);
	assert.equal(code, 0);
	assert.equal(checks, 2);
});
