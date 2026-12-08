// test-tier: integration
// Retained doctor API is read-only until an explicit fix; attached CLI resume waits for settlement.
// Executor fixtures and scratch configuration only: no model or agent-CLI calls.
import assert from "node:assert/strict";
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
import { after, afterEach, before, test } from "node:test";

import { workflowFixtureDescriptor } from "../helpers/workflow-executor-fixture.mjs";

const cli = await import("../../dist/hosts/cli/index.js");
const api = await import("../../dist/hosts/api.js");
const core = await import("../../dist/core/index.js");
const store = await import("../../dist/core/store.js");
const slots = await import("../../dist/core/launch-slots.js");

let root;
let counter = 0;
const unregister = [];

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-cli-wait-paths-")));
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
});
afterEach(() => {
	for (const undo of unregister.splice(0).reverse()) undo();
	core.resetExecutorProbeCacheForTests();
});
after(async () => {
	await rm(root, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
});

/** One in-process CLI call; `answers` script a terminal (undefined: no terminal). */
async function runCli(cwd, env, argv, answers) {
	const out = [];
	const err = [];
	const prompts = [];
	const code = await cli.runAgentWorkflowCli(argv, {
		cwd,
		env,
		stdout: (text) => out.push(text),
		stderr: (text) => err.push(text),
		isTTY: answers !== undefined,
		waitSliceMs: 2_000,
		...(answers === undefined
			? {}
			: {
					prompt: async (question) => {
						prompts.push(question);
						return answers.shift() ?? "";
					},
				}),
	});
	return { code, out: out.join(""), err: err.join(""), prompts };
}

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
		`${JSON.stringify({
			schemaVersion: 1,
			name: "cli-wait-paths",
			defaults: { agent: "reader", readOnly: true, tools: ["read"] },
			artifactGraph: {
				stages: [{ id: "a", type: "single", prompt: "Collect facts." }],
			},
		})}\n`,
	);
	const piDir = join(cwd, "pi-agent");
	await mkdir(piDir, { recursive: true });
	const env = {
		...process.env,
		AGENT_WORKFLOW_HOME: join(cwd, "home"),
		PI_CODING_AGENT_DIR: piDir,
	};
	return { cwd, env, webConfig: join(piDir, "web-search.json") };
}

function register(descriptor) {
	unregister.push(core.registerWorkflowExecutor(descriptor));
}

/** `pi` ready, but pi-web-access has fetch_content turned off; claude/codex not installed. */
function piWithWebToolOff(cwd, unavailable = true) {
	const missing = { installed: false, cliVersion: null, auth: "unknown" };
	for (const [id, probe] of Object.entries({
		pi: {
			installed: true,
			cliVersion: "1.1.0",
			auth: "ok",
			...(unavailable
				? { unavailableTools: { fetch_content: "turned off in pi-web-access" } }
				: {}),
		},
		claude: missing,
		codex: missing,
	}))
		register(
			workflowFixtureDescriptor({
				id,
				effectLog: join(cwd, `${id}-effects.jsonl`),
				probe,
			}),
		);
}

const OFF = { tools: { fetchContent: { enabled: false } }, keep: "untouched" };
const enabled = async (path) =>
	JSON.parse(await readFile(path, "utf8")).tools.fetchContent.enabled;

test("doctor API diagnoses without changing config; an explicit fix preserves unrelated keys", async () => {
	const { cwd, env, webConfig } = await project();
	await writeFile(webConfig, JSON.stringify(OFF));
	piWithWebToolOff(cwd, false);
	const none = await api.doctorAction({ cwd, env });
	assert.deepEqual(api.doctorFixes(none.data, env), []);
	for (const undo of unregister.splice(0).reverse()) undo();
	core.resetExecutorProbeCacheForTests();

	piWithWebToolOff(cwd);
	const report = await api.doctorAction({ cwd, env });
	const fixes = api.doctorFixes(report.data, env);
	assert.equal(fixes.length, 1);
	assert.equal(fixes[0].executor, "pi");
	assert.equal(fixes[0].tool, "fetch_content");
	assert.equal(
		await enabled(webConfig),
		false,
		"diagnosis must not apply a fix",
	);
	const fixed = await api.applyDoctorFix(fixes[0], env);
	assert.equal(fixed.changed, true);
	assert.equal(await enabled(webConfig), true);
	assert.equal(JSON.parse(await readFile(webConfig, "utf8")).keep, "untouched");
	assert.equal((await api.applyDoctorFix(fixes[0], env)).changed, false);

	const rejected = await runCli(cwd, env, ["doctor", "--fix", "--yes"]);
	assert.equal(rejected.code, 2);
	assert.match(rejected.err, /Unknown command "doctor"/);
});

test("CLI resume (attached) of a stopped run waits until the run settles; --json carries the wait", async () => {
	const { cwd, env } = await project();
	const executor = `test-cli-resume-${counter}`;
	register(
		workflowFixtureDescriptor({
			id: executor,
			effectLog: join(cwd, "effects.jsonl"),
			stepDelayMs: 1_500,
		}),
	);
	const ctx = { cwd, env };
	for (const json of [false, true]) {
		const launched = await api.runWorkflowAction(ctx, {
			workflow: "wf.json",
			task: `slow ${json}`,
			executor,
		});
		const runId = launched.data.runId;
		assert.equal(
			(await api.stopAction(ctx, { runId })).data.status,
			"interrupted",
		);
		const resumed = await runCli(cwd, env, [
			"resume",
			runId,
			...(json ? ["--json"] : []),
		]);
		assert.equal(resumed.code, 0, resumed.out + resumed.err);
		assert.equal((await store.readRunRecord(cwd, runId)).status, "completed");
		if (json) {
			const parsed = JSON.parse(resumed.out);
			assert.equal(parsed.action, "resume");
			assert.equal(parsed.data.runId, runId);
			assert.equal(parsed.data.wait.status, "completed");
			assert.ok(parsed.data.resetTaskIds.length >= 1);
		} else {
			// The resume text first, then the settled wait.
			assert.match(resumed.out, /resum/i);
			assert.match(resumed.out, /completed/);
		}
	}
});
