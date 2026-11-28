// test-tier: integration
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, watchFile, unwatchFile } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const host = new URL("../../dist/hosts/api.js", import.meta.url);
const engine = new URL("../../dist/core/engine.js", import.meta.url);
const store = new URL("../../dist/core/store.js", import.meta.url);
const entry = new URL("../../dist/hosts/cli/index.js", import.meta.url);
const executorHook = new URL(
	"../../dist/hosts/test-executor.js",
	import.meta.url,
);
const executor = fileURLToPath(
	new URL("../helpers/host-test-executor.mjs", import.meta.url),
);

async function readWhen(t, path, predicate = Boolean) {
	const { promise, resolve, reject } = Promise.withResolvers();
	const check = () =>
		readFile(path, "utf8").then(
			(text) => {
				if (predicate(text)) resolve(text);
			},
			(error) => {
				if (error.code !== "ENOENT") reject(error);
			},
		);
	watchFile(path, { interval: 30 }, check);
	const abort = () => reject(t.signal.reason);
	t.signal.addEventListener("abort", abort, { once: true });
	try {
		void check();
		return await promise;
	} finally {
		unwatchFile(path, check);
		t.signal.removeEventListener("abort", abort);
	}
}

const model = (id, extra = {}) => ({
	id,
	type: "single",
	prompt: "Collect facts.",
	...extra,
});
const support = { id: "slow", support: { uses: "./helpers/barrier.mjs" } };
const approval = model("approval", {
	approvalMode: "on-request",
	tools: ["read", "edit"],
});
const independentSupport = { ...support, after: [] };

async function fixture(t, { stages = [support], layout = "plain" } = {}) {
	const root = await mkdtemp(join(tmpdir(), "aw-detached-support-"));
	const cwd = layout === "plain" ? root : join(root, "nested");
	const project = layout === "cli-subdirectory" ? root : cwd;
	if (layout !== "plain") {
		await mkdir(cwd);
		await mkdir(join(root, ".git"));
	}
	const started = join(project, "started");
	const released = join(project, "released");
	await mkdir(join(project, "helpers"));
	// Leave the host-selected nested directory without a project marker.
	const agents = join(
		layout === "host-nested"
			? join(cwd, "user-state")
			: join(project, ".agent-workflow"),
		"agents",
	);
	await mkdir(agents, { recursive: true });
	await writeFile(
		join(agents, "reader.md"),
		"---\nname: reader\ndescription: Reads\ntools: read, edit\n---\nRead and report.\n",
	);
	await writeFile(
		join(project, "spec.json"),
		JSON.stringify({
			schemaVersion: 1,
			name: "detach-fixture",
			defaults: { agent: "reader", tools: ["read"] },
			artifactGraph: { stages },
		}),
	);
	await writeFile(
		join(project, "helpers/barrier.mjs"),
		`
import { existsSync, watch, writeFileSync } from "node:fs";
export default async () => {
	if (process.env.AW_FAIL_SUPPORT === "1") throw new Error("fail before the barrier");
	const released = ${JSON.stringify(released)};
	await new Promise((done, fail) => {
		const check = () => { if (existsSync(released)) { watcher.close(); done(); } };
		const watcher = watch(${JSON.stringify(project)}, check);
		watcher.on("error", fail);
		writeFileSync(${JSON.stringify(started)}, String(process.pid), { flag: "wx" });
		check();
	});
	return { ok: true };
};
`,
	);
	const release = () => writeFile(released, "");
	t.after(release);
	function launch(argv, extraEnv = {}) {
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import { runAgentWorkflowCli } from ${JSON.stringify(entry.href)};
const abort = new AbortController();
const publication = Promise.withResolvers();
const stopIntent = Promise.withResolvers();
const publicationHook = process.env.AW_PUBLICATION_HOOK;
const abortAtRelease = publicationHook === "abort-release";
const abortAtPublication = !abortAtRelease && publicationHook?.startsWith("abort");
process.on("message", (message) => {
	if (message === "abort") { abort.abort(); publication.resolve(); }
	if (message === "release-stop-intent") stopIntent.resolve();
});
if (process.env.AW_STATUS_CLOCK_OFFSET) {
	const now = Date.now;
	Date.now = () => now() + Number(process.env.AW_STATUS_CLOCK_OFFSET);
}
if (process.env.AW_PUBLICATION_HOOK) {
	const { setRunLeaseTestHooksForTests } = await import(${JSON.stringify(store.href)});
	const { existsSync, mkdirSync } = await import("node:fs");
	const { basename, dirname, join } = await import("node:path");
	setRunLeaseTestHooksForTests({
		async onAfterAtomicRename({ file }) {
			if (!abortAtPublication || basename(file) !== "run.json") return;
			let releasing = false;
			setRunLeaseTestHooksForTests({
				onBeforeReleaseLockRename({ lockFile }) {
					if (lockFile === join(dirname(file), "supervisor.lock")) releasing = true;
				},
				async onBeforeAtomicRename({ file }) {
					if (publicationHook === "abort" && releasing && basename(file) === "stop-intent.json")
						await stopIntent.promise;
					if (process.env.AW_PUBLICATION_HOOK === "abort-fail" && basename(file) === "run.json")
						throw new Error("injected stop write failure");
				},
			});
			process.send({ runFile: file });
			await publication.promise;
		},
		async onBeforeReleaseLockRename({ lockFile }) {
			const runFile = join(dirname(lockFile), "run.json");
			if (basename(lockFile) !== "supervisor.lock" || !existsSync(runFile)) return;
			if (process.env.AW_PUBLICATION_HOOK === "break-log") {
				mkdirSync(join(dirname(lockFile), "supervise.log"), { recursive: true });
				return;
			}
			if (abortAtRelease) {
				setRunLeaseTestHooksForTests();
				process.send({ runFile });
				await publication.promise;
				return;
			}
			process.send({ lockFile });
			await new Promise(() => {});
		},
	});
}
let stdout = "", stderr = "";
let code;
if (process.env.AW_DIRECT_HOST === "1") {
	const { runWorkflowAction } = await import(${JSON.stringify(host.href)});
	const { registerTestExecutorFromEnv } = await import(${JSON.stringify(executorHook.href)});
	await registerTestExecutorFromEnv(process.env);
	const env = { ...process.env };
	if (env.AW_HOST_HOME) env.AGENT_WORKFLOW_HOME = env.AW_HOST_HOME;
	const result = await runWorkflowAction({ cwd: process.cwd(), host: process.env.AW_HOST_ID ?? "generic", env }, {
		workflow: "spec.json", task: "probe", executor: "test-fixture", detach: true,
		...(abortAtPublication || abortAtRelease ? { signal: abort.signal } : {}),
	});
	code = result.ok ? 0 : 1;
	stdout = JSON.stringify(result);
	stderr = result.text;
} else {
	code = await runAgentWorkflowCli(process.argv.slice(1), {
		cwd: process.cwd(), env: process.env, stdout: (s) => stdout += s,
		stderr: (s) => stderr += s, isTTY: false,
	});
}
process.send({ code, stdout, stderr });
`,
				"--",
				...argv,
			],
			{
				cwd,
				env: {
					...process.env,
					...(layout === "host-nested"
						? { AGENT_WORKFLOW_HOME: "user-state" }
						: {}),
					AGENT_WORKFLOW_TEST_EXECUTOR_MODULE: executor,
					AGENT_WORKFLOW_TEST_EXECUTOR_ACK: "test-only",
					AW_HOST_TEST_EFFECT_LOG: join(project, "effects.jsonl"),
					...extraEnv,
				},
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			},
		);
		const exit = once(child, "exit");
		const message = once(child, "message").then(([response]) => response);
		const result = Promise.race([
			message,
			exit.then((state) => {
				assert.fail(
					`launcher exited before responding: ${JSON.stringify(state)}`,
				);
			}),
		]);
		void result.catch(() => undefined);
		const kill = async () => {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			return exit;
		};
		t.after(kill);
		return {
			pid: child.pid,
			kill,
			result,
			releaseStopIntent: () => child.send("release-stop-intent"),
			abort: () => {
				const response = Promise.race([
					once(child, "message").then(([message]) => message),
					exit.then((state) =>
						assert.fail(
							`launcher exited after abort: ${JSON.stringify(state)}`,
						),
					),
				]);
				child.send("abort");
				return response;
			},
		};
	}
	return {
		launch,
		cwd,
		release,
		helperStarted: () => existsSync(started),
		helperPid: async () => Number(await readWhen(t, started)),
		runArgs: [
			"run",
			"spec.json",
			"probe",
			"--executor",
			"test-fixture",
			"--json",
		],
	};
}

function supervisorLog(t, path) {
	return readWhen(t, path, (text) =>
		/(\bdone:|^Error:|not found|unknown run)/im.test(text),
	);
}

for (const command of ["run", "resume", "blocked run"]) {
	test(`${command} --detach: only the supervisor runs the held support stage`, async (t) => {
		const blocked = command === "blocked run";
		const f = await fixture(
			t,
			blocked ? { stages: [approval, independentSupport] } : {},
		);
		let args = f.runArgs;
		if (command === "resume") {
			const first = await f.launch(args, { AW_FAIL_SUPPORT: "1" }).result;
			assert.equal(first.code, 1, first.stderr);
			const data = JSON.parse(first.stdout).data;
			assert.equal(data.status, "failed");
			args = ["resume", data.runId, "--json"];
		}
		const launcher = f.launch([...args, "--detach"]);
		const first = await Promise.race([f.helperPid(), launcher.result]);
		if (first === launcher.pid) {
			assert.ok(blocked, "detached helper ran in the launcher");
			await f.release(); // On main, show the missing supervisor after the launcher returns.
		}
		const { stdout, stderr } =
			typeof first === "number" ? await launcher.result : first;
		const { data } = JSON.parse(stdout);
		assert.ok(data?.detached, stdout + stderr);
		const helperPid =
			typeof first === "number"
				? first
				: await Promise.race([
						f.helperPid(),
						supervisorLog(t, data.detached.logPath).then((log) =>
							assert.fail(`supervisor exited before helper dispatch:\n${log}`),
						),
					]);
		assert.notEqual(
			helperPid,
			launcher.pid,
			"detached helper ran in the launcher",
		);
		assert.equal(data.status, blocked ? "blocked" : "running");
		assert.equal(data.taskSummary.pending, 1);
		assert.equal(data.detached.pid, helperPid);
		if (command === "run") {
			const again = await f.launch(["resume", data.runId, "--detach", "--json"])
				.result;
			assert.equal(again.code, 0, again.stdout + again.stderr);
			const repeated = JSON.parse(again.stdout).data;
			assert.deepEqual(repeated.resetTaskIds, []);
			assert.equal(
				repeated.detached,
				undefined,
				"a live lease must prevent a competing supervisor",
			);
			assert.equal(await f.helperPid(), helperPid);
			const active = await f.launch(["status", data.runId, "--json"]).result;
			assert.equal(JSON.parse(active.stdout).data.run.live, true);
		}
		if (blocked) {
			const snapshot = await f.launch(["status", data.runId, "--json"]).result;
			assert.equal(JSON.parse(snapshot.stdout).data.run.live, true);
		}
		assert.deepEqual(await launcher.kill(), [null, "SIGKILL"]);
		await f.release();
		const { logPath } = data.detached;
		assert.ok(
			(await supervisorLog(t, logPath)).includes(
				`done: ${data.runId} ${blocked ? "blocked" : "completed"}`,
			),
		);
		if (blocked) {
			const run = JSON.parse(
				await readFile(join(dirname(logPath), "run.json"), "utf8"),
			);
			assert.deepEqual(
				run.tasks.map(({ specId, status, statusDetail }) => [
					specId,
					status,
					statusDetail,
				]),
				[
					["approval.main", "blocked", "pending_approval"],
					["slow.main", "completed", "support_completed"],
				],
			);
		}
	});
}

test("foreground run still executes and waits for the support stage in the launcher", async (t) => {
	const f = await fixture(t);
	const child = f.launch(f.runArgs);
	assert.equal(await f.helperPid(), child.pid);
	await f.release();
	const { code, stdout, stderr } = await child.result;
	assert.equal(code, 0, stderr);
	assert.equal(JSON.parse(stdout).data.status, "completed");
});

for (const command of ["run", "run with loop", "resume"]) {
	test(`${command}: resume recovers a still-running publication whose launcher dies before spawn`, async (t) => {
		const f = await fixture(
			t,
			command === "run with loop"
				? {
						stages: [
							support,
							{
								id: "cycle",
								after: ["slow"],
								type: "loop",
								maxRounds: 2,
								until: { stage: "check", path: "$.digest", exists: true },
								stages: [
									model("work", { readOnly: true }),
									model("check", { readOnly: true }),
								],
							},
						],
					}
				: {},
		);
		let args = f.runArgs;
		if (command === "resume") {
			const first = JSON.parse(
				(await f.launch(args, { AW_FAIL_SUPPORT: "1" }).result).stdout,
			).data;
			assert.equal(first.status, "failed");
			args = ["resume", first.runId];
		}
		const launcher = f.launch([...args, "--detach"], {
			AW_PUBLICATION_HOOK: "pause",
		});
		const { lockFile, stdout, stderr } = await launcher.result;
		assert.ok(
			lockFile,
			`expected the publication barrier, not a command result: ${stdout ?? ""}${stderr ?? ""}`,
		);
		const dir = dirname(lockFile);
		const runId = basename(dir);
		assert.deepEqual(await launcher.kill(), [null, "SIGKILL"]);
		await assert.rejects(readFile(join(dir, "supervise.log")), {
			code: "ENOENT",
		});
		// Advance only this dead lease past the ordinary reclaim grace.
		await utimes(lockFile, new Date(0), new Date(0));
		assert.equal(f.helperStarted(), false);
		// Status only diagnoses a missing driver after the launch grace, before the
		// separate driver-lost cutoff. Advance the observer's clock, not the record.
		const status = await f.launch(["status", runId], {
			AW_STATUS_CLOCK_OFFSET: "60000",
		}).result;
		assert.match(status.stdout, /no live driver/);
		const published = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
		assert.equal(
			published.status,
			"running",
			"only orphaned still-running runs use recovery",
		);
		const recovery = await f.launch(["resume", runId, "--detach", "--json"])
			.result;
		assert.equal(recovery.code, 0, recovery.stderr + recovery.stdout);
		const data = JSON.parse(recovery.stdout).data;
		assert.equal(data.runId, runId);
		assert.deepEqual(
			data.resetTaskIds,
			[],
			"recovering a publication must not reset or replay tasks",
		);
		assert.ok(data.detached, recovery.stdout);
		assert.equal(await f.helperPid(), data.detached.pid);
		const continued = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
		assert.equal(continued.createdAt, published.createdAt);
		assert.deepEqual(
			continued.tasks.map((task) => task.taskId),
			published.tasks.map((task) => task.taskId),
		);
		await f.release();
		assert.match(
			await supervisorLog(t, data.detached.logPath),
			new RegExp(`done: ${runId} completed`),
		);
		const final = await f.launch(["status", runId, "--json"]).result;
		assert.equal(final.code, 0, final.stderr);
		const { run } = JSON.parse(final.stdout).data;
		assert.equal(run.runId, runId);
		assert.equal(run.status, "completed");
	});
}

test("retained supervisor API can drive a blocked publication without resetting its approval", async (t) => {
	const f = await fixture(t, { stages: [approval, independentSupport] });
	const launcher = f.launch([...f.runArgs, "--detach"], {
		AW_PUBLICATION_HOOK: "pause",
	});
	const { lockFile, stdout, stderr } = await launcher.result;
	assert.ok(lockFile, `${stdout ?? ""}${stderr ?? ""}`);
	const dir = dirname(lockFile);
	const runId = basename(dir);
	assert.deepEqual(await launcher.kill(), [null, "SIGKILL"]);
	await utimes(lockFile, new Date(0), new Date(0));
	assert.equal(f.helperStarted(), false);
	const status = await f.launch(["status", runId], {
		AW_STATUS_CLOCK_OFFSET: "60000",
	}).result;
	assert.match(status.stdout, /no live driver/);
	const list = await f.launch(["status"], { AW_STATUS_CLOCK_OFFSET: "60000" })
		.result;
	assert.match(list.stdout, /no live driver/);
	const published = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
	assert.equal(published.status, "blocked");
	// Public resume's orphan-recovery path is only for still-running runs. Preserve the
	// blocked/pending scheduler coverage via the retained typed API, not a hidden CLI alias.
	const { superviseAction } = await import(host.href);
	const driving = superviseAction(
		{ cwd: f.cwd },
		{ runId, pollMs: 250, maxRuntimeMs: 20_000, signal: t.signal },
	);
	assert.equal(await f.helperPid(), process.pid);
	await f.release();
	const result = await driving;
	assert.equal(result.data.result, "blocked", result.text);
	const run = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
	assert.deepEqual(
		run.tasks.map(({ status, statusDetail }) => [status, statusDetail]),
		[
			["blocked", "pending_approval"],
			["completed", "support_completed"],
		],
	);
	const settled = await f.launch(["status", runId], {
		AW_STATUS_CLOCK_OFFSET: "60000",
	}).result;
	assert.doesNotMatch(settled.stdout, /no live driver/);
});

for (const [host, detach] of [
	["cli", true],
	["pi", true],
	["cli", false],
]) {
	test(`${host}: recover a published run after spawn failure (${detach ? "detached" : "foreground"})`, async (t) => {
		const f = await fixture(t, {
			stages: [model("collect", { readOnly: true })],
		});
		const failedLauncher = f.launch([...f.runArgs, "--detach"], {
			AW_PUBLICATION_HOOK: "break-log",
			...(host === "pi" ? { AW_DIRECT_HOST: "1", AW_HOST_ID: "pi" } : {}),
		});
		const { code, stdout } = await failedLauncher.result;
		await failedLauncher.kill(); // The IPC fixture deliberately keeps the process alive until stopped.
		assert.equal(code, 1);
		const { data } = JSON.parse(stdout);
		assert.match(data.detachError, /Could not start detached supervisor/);
		assert.ok(
			data.detachError.includes(
				`${host === "pi" ? "/aw" : "agent-workflow"} resume ${data.runId}`,
			),
			data.detachError,
		);
		assert.doesNotMatch(
			data.detachError,
			/agent-workflow wait\b|\/aw (?:wait|supervise)\b/,
		);
		assert.equal(data.detached, undefined);
		// Repair only the deliberately broken fixture log destination before retrying.
		const { workflowRunDir } = await import(store.href);
		await rm(join(workflowRunDir(f.cwd, data.runId), "supervise.log"), {
			recursive: true,
		});
		const supervised = await f.launch([
			"resume",
			data.runId,
			...(detach ? ["--detach"] : []),
			"--json",
		]).result;
		assert.equal(supervised.code, 0, supervised.stdout + supervised.stderr);
		const recovered = JSON.parse(supervised.stdout).data;
		assert.deepEqual(recovered.resetTaskIds, []);
		if (detach) {
			assert.ok(recovered.detached, supervised.stdout);
			assert.match(
				await supervisorLog(t, recovered.detached.logPath),
				new RegExp(`done: ${data.runId} completed`),
			);
		} else {
			assert.equal(recovered.detached, undefined);
			assert.equal(recovered.wait.status, "completed");
		}
		const final = await f.launch(["status", data.runId, "--json"]).result;
		assert.equal(JSON.parse(final.stdout).data.run.status, "completed");
	});
}

for (const [name, layout, env] of [
	[
		"CLI from a subdirectory with a relative home",
		"cli-subdirectory",
		{ AGENT_WORKFLOW_HOME: "state-home" },
	],
	["host-selected nested project", "host-nested", { AW_DIRECT_HOST: "1" }],
	[
		"host environment with a different state home",
		"plain",
		{ AW_DIRECT_HOST: "1", AW_HOST_HOME: "other-state-home" },
	],
]) {
	test(`${name}: supervisor reads the same run store`, async (t) => {
		const f = await fixture(t, {
			layout,
			stages: [model("collect", { readOnly: true })],
		});
		const { code, stdout, stderr } = await f.launch(
			[...f.runArgs, "--detach"],
			env,
		).result;
		assert.equal(code, 0, stderr);
		const { data } = JSON.parse(stdout);
		assert.ok(data.detached, stdout);
		const log = await supervisorLog(t, data.detached.logPath);
		assert.match(log, new RegExp(`done: ${data.runId} completed`));
	});
}

for (const [label, stages] of [
	["pending helper", [support]],
	["permission block", [approval]],
]) {
	test(`an abort at publication stops the exact run before a waiter dispatches: ${label}`, async (t) => {
		const f = await fixture(t, { stages });
		const launcher = f.launch(f.runArgs, {
			AW_DIRECT_HOST: "1",
			AW_PUBLICATION_HOOK: "abort",
		});
		const { runFile } = await launcher.result;
		assert.ok(runFile, "expected the publication barrier");
		const runId = basename(dirname(runFile));
		const { waitForRun } = await import(engine.href);
		const observed = Promise.withResolvers();
		const waiting = waitForRun(f.cwd, runId, 10_000, {
			onWaitProgress: observed.resolve,
		});
		await observed.promise;
		await f.release();
		const response = launcher.abort();
		// If the launcher tries the old post-lease stop-intent path, hold that
		// write until the competing wait has had a chance to dispatch.
		const [waited, { stdout }] = await Promise.all([
			waiting.finally(launcher.releaseStopIntent),
			response,
		]);
		if (label === "pending helper") assert.equal(waited.status, "interrupted");
		const { data } = JSON.parse(stdout);
		assert.equal(data.runId, runId);
		assert.equal(data.detached, undefined);
		const run = JSON.parse(await readFile(runFile, "utf8"));
		assert.equal(run.status, "interrupted");
		assert.equal(run.tasks[0].statusDetail, "workflow_stopped");
		assert.equal(f.helperStarted(), false);
	});
}

test("a failed stop write reports the published run ID and fences a later waiter", async (t) => {
	const f = await fixture(t);
	const launcher = f.launch(f.runArgs, {
		AW_DIRECT_HOST: "1",
		AW_PUBLICATION_HOOK: "abort-fail",
	});
	const { runFile } = await launcher.result;
	assert.ok(runFile, "expected the publication barrier");
	const runId = basename(dirname(runFile));
	const { code, stdout } = await launcher.abort();
	assert.equal(code, 1, stdout);
	const result = JSON.parse(stdout);
	assert.equal(result.outcome, "failed");
	assert.equal(result.data.runId, runId);
	assert.equal(result.data.detached, undefined);
	assert.match(result.text, new RegExp(runId));
	assert.match(result.text, /injected stop write failure/);
	assert.doesNotMatch(result.text, /before the run was published/);
	const run = JSON.parse(await readFile(runFile, "utf8"));
	assert.equal(run.tasks[0].status, "pending");
	await f.release();
	const { waitForRun } = await import(engine.href);
	const waited = await waitForRun(f.cwd, runId, 10_000);
	assert.equal(f.helperStarted(), false);
	assert.equal(waited.status, "interrupted");
	assert.equal(waited.tasks[0].statusDetail, "workflow_stopped");
});

test("an abort during publication-lease release stops a permission-only run", async (t) => {
	const f = await fixture(t, { stages: [approval] });
	const launcher = f.launch(f.runArgs, {
		AW_DIRECT_HOST: "1",
		AW_PUBLICATION_HOOK: "abort-release",
	});
	const { runFile } = await launcher.result;
	assert.ok(runFile, "expected the lease release barrier");
	assert.equal(JSON.parse(await readFile(runFile, "utf8")).status, "blocked");
	const { stdout } = await launcher.abort();
	const { data } = JSON.parse(stdout);
	assert.equal(data.runId, basename(dirname(runFile)));
	assert.equal(data.detached, undefined);
	assert.equal(data.status, "interrupted");
	const run = JSON.parse(await readFile(runFile, "utf8"));
	assert.equal(run.tasks[0].statusDetail, "workflow_stopped");
});

test("an abort at lease release does not cancel a successful handoff", async (t) => {
	const f = await fixture(t);
	const launcher = f.launch(f.runArgs, {
		AW_DIRECT_HOST: "1",
		AW_PUBLICATION_HOOK: "abort-release",
	});
	const { runFile } = await launcher.result;
	assert.ok(runFile, "expected the lease release barrier");
	const { stdout } = await launcher.abort();
	const { data } = JSON.parse(stdout);
	assert.ok(data.detached, stdout);
	assert.equal(await f.helperPid(), data.detached.pid);
	await f.release();
	assert.match(
		await supervisorLog(t, data.detached.logPath),
		new RegExp(`done: ${data.runId} completed`),
	);
});

test("a detached resume with a failed spawn never says it scheduled work", async (t) => {
	const f = await fixture(t);
	const first = await f.launch(f.runArgs, { AW_FAIL_SUPPORT: "1" }).result;
	const { runId } = JSON.parse(first.stdout).data;
	const resumed = await f.launch(["resume", runId, "--detach"], {
		AW_PUBLICATION_HOOK: "break-log",
	}).result;
	assert.equal(resumed.code, 1);
	assert.match(
		resumed.stdout,
		new RegExp(`Could not start detached supervisor for ${runId}`),
	);
	assert.doesNotMatch(resumed.stdout, /and scheduled remaining work/);
});
