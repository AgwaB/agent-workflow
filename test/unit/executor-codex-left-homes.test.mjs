// test-tier: integration
// 2026-12-24: a durable worker exits as soon as its result is recorded, often before the Codex app-server does, so
// the `close` listener that removes the attempt's private CODEX_HOME never ran and 34 MiB stayed per attempt until
// the 7-day prune. A later launch removes such homes; everything recovery reads stays. Temp dirs and a fake
// app-server only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
	CODEX_RAW_TRANSCRIPT,
	createCodexExecutor,
} from "../../dist/executors/codex/index.js";
import {
	AttemptStore,
	classifyCodexAttemptRecord,
	processAlive,
} from "../../dist/executors/codex/state.js";
import { pruneAdapterAttemptState } from "../../dist/executors/state-retention.js";
import { drain } from "../../dist/sdk/conformance/index.js";
import {
	createAuthorityGate,
	defaultApprovalPolicy,
} from "../../dist/sdk/index.js";

const FAKE_CODEX = fileURLToPath(
	new URL(
		"../fixtures/executors/codex/fake-echo-app-server.mjs",
		import.meta.url,
	),
);
const dist = (path) => new URL(`../../dist/${path}`, import.meta.url).href;

/** Like runtime/workers/durable-worker.ts: observe to the terminal event, then `process.exit`. */
const WORKER = `
import { createCodexExecutor } from ${JSON.stringify(dist("executors/codex/index.js"))};
import { createAuthorityGate, defaultApprovalPolicy } from ${JSON.stringify(dist("sdk/index.js"))};
const { config, cwd, env, attemptKey } = JSON.parse(process.argv[1]);
const executor = createCodexExecutor(config);
const ref = await executor.submit({
	attemptKey, cwd, env, prompt: "hi", tools: [], readOnly: true, mcpServers: [],
	authority: createAuthorityGate({ attemptKey }).authority,
	deadlineMs: Date.now() + 60_000,
	isolation: { inherit: false },
	approvalPolicy: defaultApprovalPolicy(),
});
for await (const event of executor.observe(ref))
	if (event.type === "completed" || event.type === "failed") process.exit(0);
`;

test("a home whose worker exited before its app-server goes with a later launch; recovery evidence stays", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "aw-codex-left-"));
	t.after(() =>
		rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
	);
	const codexPath = join(dir, "codex");
	await writeFile(
		codexPath,
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CODEX)} "$@"\n`,
		{ mode: 0o755 },
	);
	const userHome = join(dir, "user-codex");
	await mkdir(userHome);
	await writeFile(join(userHome, "auth.json"), "{}");
	const stateDir = join(dir, "state");
	const config = { codexPath, stateDir };
	const env = { CODEX_HOME: userHome, FAKE_CODEX_LINGER_MS: "700" };
	const store = new AttemptStore(stateDir);
	const homeOf = (attemptKey) => join(store.logDir(attemptKey), "home");

	await promisify(execFile)(process.execPath, [
		"--input-type=module",
		"-e",
		WORKER,
		JSON.stringify({ config, cwd: dir, env, attemptKey: "first" }),
	]);
	const { record } = store.lookup("first");
	assert.equal(record.phase, "terminal");
	assert.ok(existsSync(homeOf("first")), "the worker was gone before `close`");
	const deadline = Date.now() + 30_000;
	while (processAlive(record.pid) && Date.now() < deadline)
		await new Promise((r) => setTimeout(r, 20));
	assert.equal(processAlive(record.pid), false);
	const events = store.events("first");
	assert.equal(events.at(-1).type, "completed");
	// Two attempts that ended an hour ago; the home of the second one cannot be deleted.
	const ended = { ...record, updatedAt: record.updatedAt - 3_600_000 };
	const recordPath = (key) => store.logDir(key).replace(/log$/, "json");
	await writeFile(recordPath("first"), JSON.stringify(ended));
	await mkdir(homeOf("stuck"), { recursive: true });
	await writeFile(
		recordPath("stuck"),
		JSON.stringify({ ...ended, attemptKey: "stuck" }),
	);

	const executor = createCodexExecutor(config);
	const { rmSync } = fs;
	const recordedWhileDeleting = [];
	const mock = t.mock.method(fs, "rmSync", (path, options) => {
		if (path === homeOf("first"))
			recordedWhileDeleting.push(store.lookup("second").record);
		if (path === homeOf("stuck"))
			throw Object.assign(new Error("not permitted"), { code: "EPERM" });
		return rmSync(path, options);
	});
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
	const ref = await executor.submit({
		attemptKey: "second",
		authority: createAuthorityGate({ attemptKey: "second" }).authority,
		cwd: dir,
		prompt: "hi",
		tools: [],
		readOnly: true,
		mcpServers: [],
		deadlineMs: Date.now() + 60_000,
		env,
		isolation: { inherit: false },
		approvalPolicy: defaultApprovalPolicy(),
	});
	assert.equal(existsSync(homeOf("first")), false, "removed by the launch");
	// The deletion blocks: a worker killed during it must already be on record, or reconcile answers `unknown`.
	assert.deepEqual(
		recordedWhileDeleting.map((r) => [r.phase, r.ref, r.pid > 0]),
		[["spawned", ref, true]],
	);
	const transcript = await readFile(
		join(store.logDir("second"), CODEX_RAW_TRANSCRIPT),
		"utf8",
	);
	assert.deepEqual(
		transcript
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter(({ dir, msg }) => dir === "meta" && msg.leftHomes)
			.map(({ msg }) => msg.leftHomes),
		[
			{
				notRemoved: [
					{ attempt: basename(store.logDir("stuck")), reason: "EPERM" },
				],
				replacedAuthKept: [],
			},
		],
	);
	assert.ok(existsSync(homeOf("second")), "a running attempt keeps its home");
	const { terminal } = await drain(executor, ref, { timeoutMs: 15_000 });
	assert.equal(terminal.type, "completed");
	while (existsSync(homeOf("second")) && Date.now() < deadline)
		await new Promise((r) => setTimeout(r, 20));
	assert.equal(existsSync(homeOf("second")), false, "removed on `close`");
	assert.equal(await readFile(join(userHome, "auth.json"), "utf8"), "{}");

	// Another process still recovers the first attempt from its record and event log.
	const other = createCodexExecutor(config);
	assert.deepEqual(await other.reconcile("first"), { found: record.ref });
	assert.deepEqual(
		(await drain(other, record.ref, { timeoutMs: 15_000 })).events,
		events,
	);

	// After the retention window only the launch evidence is left.
	await pruneAdapterAttemptState({
		stateDir,
		classify: classifyCodexAttemptRecord,
		attemptDigestLength: 32,
		nowMs: Date.now() + 8 * 86_400_000,
	});
	assert.deepEqual(
		(await readdir(store.dir)).map((name) => name.replace(/^\w+/, "")),
		[".json", ".json", ".json"],
	);
	assert.equal((await other.reconcile("first")).unknown, true);
});
