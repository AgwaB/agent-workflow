// test-tier: integration
import { stateDir } from "../helpers/state-dir.mjs";
// New in agent-workflow (WP11a): the `agent-workflow` CLI (src/hosts/cli). In-process tests drive
// runAgentWorkflowCli with a captured io (argv parsing, exit codes, TTY vs non-TTY confirmation,
// the bounded wait loop, profiles); spawned tests run the real bin in fresh processes with the
// guarded test-executor hook (detach + later status, stop of a detached run, hook guards).
// No model or agent-CLI calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { workflowFixtureDescriptor } from "../helpers/workflow-executor-fixture.mjs";

const cli = await import("../../dist/hosts/cli/index.js");
const api = await import("../../dist/hosts/api.js");
const core = await import("../../dist/core/index.js");
const slots = await import("../../dist/core/launch-slots.js");

const BIN = fileURLToPath(
	new URL("../../src/hosts/cli/cli.mjs", import.meta.url),
);
const HOOK_MODULE = fileURLToPath(
	new URL("../helpers/host-test-executor.mjs", import.meta.url),
);

const ONE_STAGE = {
	schemaVersion: 1,
	name: "cli-one-stage",
	defaults: { agent: "reader", readOnly: true, tools: ["read"] },
	artifactGraph: {
		stages: [{ id: "a", type: "single", prompt: "Collect facts." }],
	},
};

let root;
let counter = 0;
const unregister = [];

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-host-cli-")));
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
});
after(async () => {
	for (const undo of unregister.splice(0)) undo();
	await rm(root, {
		recursive: true,
		force: true,
		maxRetries: 5,
		retryDelay: 50,
	});
});

async function project() {
	counter += 1;
	const cwd = join(root, `p${counter}`);
	await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
	await writeFile(
		join(cwd, ".agent-workflow", "agents", "reader.md"),
		"---\nname: reader\ndescription: reads and reports\ntools: read\n---\nYou read and report.\n",
	);
	await writeFile(
		join(cwd, "wf.json"),
		`${JSON.stringify(ONE_STAGE, null, 2)}\n`,
	);
	return cwd;
}

function fixture(config = {}) {
	counter += 1;
	const id = `test-cli-${counter}`;
	unregister.push(
		core.registerWorkflowExecutor(
			workflowFixtureDescriptor({
				...config,
				id,
				effectLog: join(root, `${id}-effects.jsonl`),
			}),
		),
	);
	return id;
}

/** Captured io for runAgentWorkflowCli. */
function capture(cwd, extra = {}) {
	const out = [];
	const err = [];
	const prompts = [];
	const io = {
		cwd,
		env: { ...process.env, AGENT_WORKFLOW_HOME: join(cwd, "home") },
		stdout: (text) => out.push(text),
		stderr: (text) => err.push(text),
		isTTY: false,
		...extra,
	};
	if (extra.answer !== undefined)
		io.prompt = async (question) => {
			prompts.push(question);
			return extra.answer;
		};
	return {
		io,
		prompts,
		out: () => out.join(""),
		err: () => err.join(""),
	};
}

async function runCli(cwd, argv, extra) {
	const captured = capture(cwd, extra);
	const code = await cli.runAgentWorkflowCli(argv, captured.io);
	return { code, ...captured };
}

test("argv parsing and exit codes: help/version 0, usage errors 2, failures 1", async () => {
	const cwd = await project();
	for (const argv of [[], ["--help"], ["-h"], ["run", "--help"]]) {
		const result = await runCli(cwd, argv);
		assert.equal(result.code, 0, argv.join(" "));
		assert.match(result.out(), /Usage: agent-workflow/);
	}
	assert.doesNotMatch((await runCli(cwd, ["--help"])).out(), /\bwait\b/);
	for (const flag of ["--version", "-v"]) {
		const version = await runCli(cwd, [flag]);
		assert.equal(version.code, 0);
		assert.match(version.out(), /^\d+\.\d+\.\d+/);
	}
	for (const [argv, pattern] of [
		[["bogus"], /Unknown command "bogus"/],
		[["list", "--bogus"], /Unknown option --bogus/],
		[["list", "--limit", "x"], /--limit requires a non-negative integer/],
		[["run"], /Usage: agent-workflow run/],
		[["run", "wf.json"], /Missing task/],
		[["dynamic"], /Missing task/],
		[["run", "wf.json", "t", "--executor"], /--executor requires a value/],
		[
			["run", "wf.json", "t", "--executor", "a", "--executor=b"],
			/Duplicate option --executor/,
		],
		[
			["run", "wf.json", "t", "--permission-mode", "yolo"],
			/must be "free" or "safe"/,
		],
		[["run", "wf.json", "t", "--effort", "turbo"], /Invalid effort level/],
		[
			["run", "wf.json", "t", "--effort", "low", "--effort", "high"],
			/Duplicate option --effort/,
		],
		// The old --thinking / --reasoning spellings are not aliases.
		[["run", "wf.json", "t", "--thinking", "low"], /Unknown option --thinking/],
		[
			["run", "wf.json", "t", "--reasoning", "low"],
			/Unknown option --reasoning/,
		],
		[
			["run", "wf.json", "t", "--allow-unverified", "a b"],
			/invalid capability key/,
		],
		[
			["run", "wf.json", "t", "--detach", "--timeout", "5s"],
			/cannot be combined/,
		],
		[
			["run", "wf.json", "t", "--timeout", "soon"],
			/--timeout requires a duration/,
		],
		[["run", "wf.json", "t", "--timeout", "10ms"], /between 1s/],
	]) {
		const result = await runCli(cwd, argv);
		assert.equal(result.code, 2, `${argv.join(" ")}: ${result.err()}`);
		assert.match(result.err(), pattern, argv.join(" "));
	}
	await writeFile(join(cwd, "bad.json"), "{}");
	const invalid = await runCli(cwd, [
		"run",
		"bad.json",
		"task",
		"--executor",
		fixture(),
		"--json",
	]);
	assert.equal(invalid.code, 1, invalid.out() + invalid.err());
	assert.equal(JSON.parse(invalid.out()).ok, false);
	const missing = await runCli(cwd, ["status", "workflow_missing"]);
	assert.equal(missing.code, 1);
	assert.match(missing.err(), /not found/);
	const jsonUsage = await runCli(cwd, ["run", "wf.json", "--json"]);
	assert.equal(jsonUsage.code, 2);
	assert.deepEqual(JSON.parse(jsonUsage.out()), {
		action: "run",
		ok: false,
		outcome: "usage",
		error: 'Missing task. Usage: agent-workflow run <workflow> "<task>"',
	});
	const refused = await runCli(cwd, [
		"run",
		"wf.json",
		"t",
		"--executor",
		"no-such-executor",
	]);
	assert.equal(refused.code, 1);
	assert.match(refused.out(), /^Not started: executor "no-such-executor"/);
	const listed = await runCli(cwd, ["list", "--json"]);
	assert.equal(listed.code, 0);
	const parsed = JSON.parse(listed.out());
	assert.equal(parsed.action, "list");
	assert.equal(parsed.ok, true);
	assert.ok(parsed.data.workflows.some((row) => row.name === "deep-review"));
});

test("run: foreground run waits until terminal; task words join; --json combines launch and wait", async () => {
	const cwd = await project();
	const id = fixture();
	const result = await runCli(cwd, [
		"run",
		"wf.json",
		"collect",
		"the",
		"facts",
		"--executor",
		id,
		"--json",
	]);
	assert.equal(result.code, 0, result.err());
	const parsed = JSON.parse(result.out());
	assert.equal(parsed.action, "run");
	assert.equal(parsed.outcome, "completed");
	assert.equal(parsed.data.wait.terminal, true);
	const compiled = JSON.parse(
		readFileSync(
			join(
				stateDir(cwd),
				".agent-workflow",
				"workflows",
				parsed.data.runId,
				"compiled.json",
			),
			"utf8",
		),
	);
	assert.equal(compiled.task, "collect the facts");
	const text = await runCli(cwd, [
		"run",
		"wf.json",
		"--executor",
		id,
		"--",
		"--literal task",
	]);
	assert.equal(text.code, 0, text.err());
	assert.match(
		text.out(),
		/Capability check .*accepted[\s\S]*Workflow started: cli-one-stage/,
	);
	assert.match(text.err(), /Waiting for workflow_/);
});

test("degraded launches never prompt on terminal or non-terminal CLI hosts", async () => {
	const cwd = await project();
	const id = fixture({
		capabilities: {
			contextIsolation: {
				level: "emulated",
				source: "probed",
				warning: "global AGENTS.md loaded",
			},
		},
	});
	for (const isTTY of [true, false]) {
		const out = await runCli(
			cwd,
			[
				"run",
				"wf.json",
				`task-${isTTY}`,
				"--executor",
				id,
				"--permission-mode",
				"safe",
				"--json",
			],
			{ isTTY, answer: "n" },
		);
		assert.equal(out.code, 0, out.err());
		assert.deepEqual(out.prompts, []);
		const capability = JSON.parse(out.out()).data.capability;
		assert.match(capability.preview, /global AGENTS.md loaded/);
		assert.equal(capability.confirmation, undefined);
		assert.equal(capability.degradations.length, 1);
	}
});

const PUBLIC_COMMANDS = [
	"list",
	"status",
	"dashboard",
	"run",
	"dynamic",
	"auto",
	"stop",
	"resume",
];
const REMOVED_COMMANDS = [
	"help",
	"validate",
	"check",
	"rehearse",
	"new",
	"roles",
	"agents",
	"profile",
	"show",
	"inspect",
	"logs",
	"approve",
	"prune",
	"notices",
	"supervise",
	"wait",
	"watch",
	"statusline",
	"notify-check",
	"doctor",
	"project-settings",
];

test("the public command set is exactly eight commands; only shell flags provide help", async () => {
	const cwd = await project();
	const help = await runCli(cwd, ["--help"]);
	assert.deepEqual(
		[...help.out().matchAll(/^  ([a-z][a-z-]*)\b/gm)].map((match) => match[1]),
		PUBLIC_COMMANDS,
	);
	for (const command of PUBLIC_COMMANDS) {
		for (const flag of ["--help", "-h"]) {
			const result = await runCli(cwd, [command, flag]);
			assert.equal(result.code, 0, `${command} ${flag}: ${result.err()}`);
			assert.match(
				result.out(),
				new RegExp(`Usage: agent-workflow ${command}\\b`),
			);
		}
	}
	for (const command of REMOVED_COMMANDS) {
		for (const tail of [
			[],
			["workflow_x"],
			["--help"],
			["-h"],
			["--version"],
			["--json"],
		]) {
			const argv = [command, ...tail];
			const result = await runCli(cwd, argv);
			assert.equal(result.code, 2, argv.join(" "));
			const diagnostic = tail.includes("--json")
				? JSON.parse(result.out()).error
				: result.err();
			assert.ok(
				diagnostic.includes(`Unknown command "${command}"`),
				`${argv.join(" ")}: ${diagnostic}`,
			);
			if (tail.includes("--json")) {
				const parsed = JSON.parse(result.out());
				assert.equal(parsed.ok, false);
				assert.equal(parsed.outcome, "usage");
			}
		}
	}
	for (const argv of [
		["help", "run"],
		["help", "wait"],
		["help", "bogus"],
	]) {
		const result = await runCli(cwd, argv);
		assert.equal(result.code, 2);
		assert.match(result.err(), /Unknown command "help"/);
	}
	assert.equal(
		existsSync(join(cwd, "home")),
		false,
		"help and rejected commands must not create a run store",
	);
});

test("run: --timeout returns still running; foreground run repeats bounded waits until terminal", async () => {
	const cwd = await project();
	const id = fixture({ stepDelayMs: 1_000 });
	const bounded = await runCli(cwd, [
		"run",
		"wf.json",
		"slow bounded",
		"--executor",
		id,
		"--timeout",
		"1s",
		"--json",
	]);
	assert.equal(bounded.code, 1);
	const boundedJson = JSON.parse(bounded.out());
	assert.equal(boundedJson.data.wait.stillRunning, true);
	assert.equal(boundedJson.data.wait.terminal, false);
	assert.equal(boundedJson.outcome, "running");
	// Finish the first run before cleanup; the internal API retains bounded-wait support.
	const settled = await api.waitAction(
		{ cwd, env: { ...process.env, AGENT_WORKFLOW_HOME: join(cwd, "home") } },
		{ runId: boundedJson.data.runId, timeoutMs: 10_000 },
	);
	assert.equal(settled.data.terminal, true, settled.text);

	const looped = await runCli(
		cwd,
		["run", "wf.json", "slow foreground", "--executor", id],
		{ waitSliceMs: 1_000 },
	);
	assert.equal(looped.code, 0, looped.err());
	assert.ok(
		(
			looped.err().match(/still running after a 1000ms wait; waiting again/g) ??
			[]
		).length >= 1,
		looped.err(),
	);
	assert.match(looped.out(), /analysis/);
});

test("saved profiles remain available to launches through the host API", async () => {
	const cwd = await project();
	const ctx = capture(cwd).io;
	const invoke = (request) => api.profileAction(ctx, request);
	const set = await invoke({
		op: "set",
		name: "fast",
		values: {
			executor: "codex",
			effort: "high",
			permissionMode: "safe",
			strictCapabilities: ["readOnly", "contextIsolation"],
		},
		makeDefault: true,
	});
	assert.equal(set.ok, true, set.text);
	const profile = (await invoke({ op: "show" })).data.profile;
	assert.equal(profile.name, "fast");
	assert.equal(profile.executor, "codex");
	assert.equal(profile.effort, "high");
	assert.equal(profile.permissionMode, "safe");
	assert.deepEqual(profile.strictCapabilities, [
		"readOnly",
		"contextIsolation",
	]);
	assert.equal(
		(await invoke({ op: "set", name: "fast", unset: ["effort"] })).ok,
		true,
	);
	assert.equal(
		(await invoke({ op: "show", name: "fast" })).data.profile.effort,
		undefined,
	);
	assert.match((await invoke({ op: "list" })).text, /fast \(default\)/);
	assert.equal((await invoke({ op: "default", name: null })).ok, true);
	assert.match(
		(await invoke({ op: "show" })).text,
		/No default profile is set/,
	);
	assert.equal((await invoke({ op: "default", name: "fast" })).ok, true);
	assert.equal((await invoke({ op: "delete", name: "fast" })).ok, true);
	await assert.rejects(
		invoke({ op: "delete", name: "fast" }),
		api.HostUsageError,
	);
	assert.deepEqual(
		JSON.parse(
			readFileSync(
				join(cwd, "home", "user-profiles", "v1", "profiles.json"),
				"utf8",
			),
		),
		{
			schema: "agent-workflow-user-profiles-v1",
			profiles: {},
		},
	);
});

/** Spawn the real bin in a fresh process. */
function bin(cwd, args, env = {}) {
	return new Promise((resolveRun, reject) => {
		const child = spawn(process.execPath, [BIN, ...args], {
			cwd,
			env: {
				...process.env,
				AGENT_WORKFLOW_HOME: join(cwd, "home"),
				AGENT_WORKFLOW_CONTAIN_DETACHED_SUPERVISOR: "1",
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", reject);
		child.once("exit", (code) => resolveRun({ code, stdout, stderr }));
	});
}

function hookEnv(cwd, config) {
	return {
		AGENT_WORKFLOW_TEST_EXECUTOR_MODULE: HOOK_MODULE,
		AGENT_WORKFLOW_TEST_EXECUTOR_ACK: "test-only",
		AW_HOST_TEST_EFFECT_LOG: join(cwd, "effects.jsonl"),
		...(config ? { AW_HOST_TEST_EXECUTOR_CONFIG: JSON.stringify(config) } : {}),
	};
}

async function eventually(check, what, timeoutMs = 20_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolveSleep) => setTimeout(resolveSleep, 100));
	}
	assert.fail(`timed out waiting for ${what}`);
}

test("run: help and JSON flags following -- are task text", async () => {
	const cwd = await project();
	const id = fixture();
	const printed = await runCli(cwd, [
		"run",
		"wf.json",
		"--executor",
		id,
		"--",
		"--json",
	]);
	assert.equal(printed.code, 0, printed.err());
	assert.match(printed.out(), /Workflow started/);
	const result = await runCli(cwd, [
		"run",
		"wf.json",
		"--executor",
		id,
		"--json",
		"--",
		"--help",
		"-h",
	]);
	assert.equal(result.code, 0, result.err());
	assert.equal(JSON.parse(result.out()).outcome, "completed");
});

test("resume rejects a malformed timeout before changing a failed run or submitting work", async () => {
	const cwd = await project();
	const env = hookEnv(cwd, {
		failures: { "*": [{ class: "permanent", message: "fixture" }] },
	});
	const failed = await bin(
		cwd,
		["run", "wf.json", "first", "--executor", "test-fixture", "--json"],
		env,
	);
	const { outcome, data } = JSON.parse(failed.stdout);
	assert.equal(outcome, "failed");
	const invalid = await bin(
		cwd,
		["resume", data.runId, "--timeout", "1x", "--json"],
		env,
	);
	assert.equal(invalid.code, 2, invalid.stderr);
	assert.equal(JSON.parse(invalid.stdout).outcome, "usage");
	const status = await bin(cwd, ["status", data.runId, "--json"], env);
	assert.equal(JSON.parse(status.stdout).data.run.status, "failed");
	const effects = (await readFile(env.AW_HOST_TEST_EFFECT_LOG, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(effects.filter((entry) => entry.type === "submit").length, 1);
});

for (const action of ["run", "resume"]) {
	test(`${action} --timeout: a local helper survives CLI exit and finishes exactly once`, async () => {
		const cwd = await project();
		const env = hookEnv(
			cwd,
			action === "resume"
				? {
						failures: {
							"task-1": [{ class: "permanent", message: "fixture" }],
						},
					}
				: {},
		);
		const marker = join(cwd, "events");
		const release = join(cwd, "release");
		await writeFile(
			join(cwd, "slow.mjs"),
			`
			import { appendFile } from "node:fs/promises";
			import { existsSync } from "node:fs";
			export default async () => {
				await appendFile(${JSON.stringify(marker)}, "start\\n");
				for (let i = 0; !existsSync(${JSON.stringify(release)}); i++) {
					if (i > 400) throw Error("no release");
					await new Promise(resolve => setTimeout(resolve, 50));
				}
				await appendFile(${JSON.stringify(marker)}, "finish\\n");
				return {schema:"out-v1",status:"completed",digest:"Done"};
			};
		`,
		);
		await writeFile(
			join(cwd, "wf.json"),
			JSON.stringify({
				...ONE_STAGE,
				artifactGraph: {
					stages: [
						...ONE_STAGE.artifactGraph.stages,
						{ id: "local", from: "a", support: { uses: "./slow.mjs" } },
						{
							id: "last",
							type: "reduce",
							from: ["local"],
							prompt: "Summarize.",
						},
					],
				},
			}),
		);
		let args = [
			"run",
			"wf.json",
			"bounded helper",
			"--executor",
			"test-fixture",
		];
		if (action === "resume") {
			const failed = JSON.parse(
				(await bin(cwd, [...args, "--json"], env)).stdout,
			);
			assert.equal(failed.outcome, "failed");
			args = ["resume", failed.data.runId];
		}
		const timed = await bin(cwd, [...args, "--timeout", "1s", "--json"], env);
		await writeFile(release, "ok");
		assert.equal(timed.code, 1, timed.stderr);
		const { data, outcome } = JSON.parse(timed.stdout);
		assert.equal(outcome, "running");
		assert.equal(data.wait.stillRunning, true);
		assert.ok(
			data.detached?.pid,
			"the process that owns scheduling must outlive the CLI",
		);
		await eventually(
			() =>
				existsSync(data.detached.logPath) &&
				readFileSync(data.detached.logPath, "utf8").includes(
					`done: ${data.runId} completed`,
				),
			"the supervisor to complete the downstream stage without another driver",
		);
		assert.equal(await readFile(marker, "utf8"), "start\nfinish\n");
	});
}

test("detach: the bin returns a running run; fresh processes read progress and terminal status", async () => {
	const cwd = await project();
	const env = hookEnv(cwd);
	const launched = await bin(
		cwd,
		[
			"run",
			"wf.json",
			"detached task",
			"--executor",
			"test-fixture",
			"--detach",
			"--json",
		],
		env,
	);
	assert.equal(launched.code, 0, launched.stderr);
	assert.match(launched.stderr, /test executor "test-fixture" registered/);
	const data = JSON.parse(launched.stdout).data;
	assert.equal(data.status, "running");
	assert.equal(typeof data.detached.pid, "number");
	const status = await bin(cwd, ["status", data.runId, "--json"], env);
	assert.equal(status.code, 0, status.stderr);
	assert.equal(JSON.parse(status.stdout).data.run.runId, data.runId);
	await eventually(async () => {
		const current = await bin(cwd, ["status", data.runId, "--json"], env);
		assert.equal(current.code, 0, current.stderr);
		return JSON.parse(current.stdout).data.run.status === "completed";
	}, "the detached run to complete");
	const final = await bin(cwd, ["status", data.runId, "--json"], env);
	assert.equal(final.code, 0, final.stderr);
	assert.equal(JSON.parse(final.stdout).data.run.status, "completed");
	const log = data.detached.logPath;
	await eventually(
		() =>
			existsSync(log) &&
			readFileSync(log, "utf8").includes(`done: ${data.runId} completed`),
		"the detached supervisor to finish",
	);
});

test("stop: a fresh process stops a running detached run; its supervisor exits", async () => {
	const cwd = await project();
	const env = hookEnv(cwd, { stepDelayMs: 2_000 });
	const launched = await bin(
		cwd,
		[
			"run",
			"wf.json",
			"long task",
			"--executor",
			"test-fixture",
			"--detach",
			"--json",
		],
		env,
	);
	assert.equal(launched.code, 0, launched.stderr);
	const { runId, detached } = JSON.parse(launched.stdout).data;
	const stopped = await bin(cwd, ["stop", runId, "--json"], env);
	assert.equal(stopped.code, 0, stopped.stderr);
	assert.equal(JSON.parse(stopped.stdout).data.status, "interrupted");
	const status = await bin(cwd, ["status", runId, "--json"], env);
	assert.equal(JSON.parse(status.stdout).data.run.status, "interrupted");
	await eventually(
		() =>
			existsSync(detached.logPath) &&
			/done: \S+ interrupted/.test(readFileSync(detached.logPath, "utf8")),
		"the detached supervisor to observe the stop",
	);
});

test("test-executor hook: guarded by an explicit ack, an absolute path and a test- id", async () => {
	const cwd = await project();
	const noAck = await bin(cwd, ["list"], {
		AGENT_WORKFLOW_TEST_EXECUTOR_MODULE: HOOK_MODULE,
		AW_HOST_TEST_EFFECT_LOG: join(cwd, "effects.jsonl"),
	});
	assert.equal(noAck.code, 2);
	assert.match(
		noAck.stderr,
		/AGENT_WORKFLOW_TEST_EXECUTOR_ACK is not "test-only"/,
	);
	const relative = await bin(cwd, ["list"], {
		AGENT_WORKFLOW_TEST_EXECUTOR_MODULE: "helper.mjs",
		AGENT_WORKFLOW_TEST_EXECUTOR_ACK: "test-only",
	});
	assert.equal(relative.code, 2);
	assert.match(relative.stderr, /must be an absolute path/);
	const shadow = join(cwd, "shadow.mjs");
	await writeFile(
		shadow,
		`export const testExecutorDescriptor = { id: "pi", version: "0.1.0", contractVersion: "0.1.0", module: ${JSON.stringify(shadow)}, config: null };\n`,
	);
	const shadowing = await bin(cwd, ["list"], {
		AGENT_WORKFLOW_TEST_EXECUTOR_MODULE: shadow,
		AGENT_WORKFLOW_TEST_EXECUTOR_ACK: "test-only",
	});
	assert.equal(shadowing.code, 2);
	assert.match(shadowing.stderr, /must start with "test-"/);
	const unhooked = await bin(cwd, [
		"run",
		"wf.json",
		"t",
		"--executor",
		"test-fixture",
	]);
	assert.equal(unhooked.code, 1);
	assert.match(
		unhooked.stdout,
		/executor "test-fixture" from run flag is unknown/,
	);
	assert.doesNotMatch(unhooked.stderr, /registered/);
});

test("terminal completion strips controls without changing JSON or the stored summary", async () => {
	const cwd = await project();
	const summary = "First line\nSecond\tline\x1b\x07\x08\r\x7f\x9b end.";
	const id = fixture({
		controlSequence: {
			"task-1": [
				{
					schema: "stage-control-v1",
					digest: "Complete",
					completionSummaryMarkdown: summary,
				},
			],
		},
	});
	const foreground = await runCli(cwd, [
		"run",
		"wf.json",
		"collect facts",
		"--executor",
		id,
	]);
	assert.equal(foreground.code, 0, foreground.err());
	const runId = foreground.out().match(/workflow_[a-z\d]+_[a-f\d]{6}/u)?.[0];
	assert.ok(runId);
	assert.match(foreground.out(), /First line\nSecond\tline/);
	assert.doesNotMatch(foreground.out(), /[\x07\x08\r\x1b\x7f\x9b]/u);
	const machine = await runCli(cwd, [
		"run",
		"wf.json",
		"collect facts for JSON",
		"--executor",
		id,
		"--json",
	]);
	assert.equal(machine.code, 0, machine.err());
	assert.ok(
		JSON.stringify(JSON.parse(machine.out()).data.wait).includes(
			JSON.stringify(summary),
		),
	);
	const stored = JSON.parse(
		await readFile(
			join(
				stateDir(cwd),
				".agent-workflow",
				"workflows",
				runId,
				"tasks",
				"task-1",
				"control.json",
			),
			"utf8",
		),
	);
	assert.equal(stored.completionSummaryMarkdown, summary);
});
