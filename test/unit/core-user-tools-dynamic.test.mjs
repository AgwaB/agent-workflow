// test-tier: integration
import { stateDir } from "../helpers/state-dir.mjs";
// agent-workflow 2026-12-08 (owner "ㄱㄱ"): user tools for workers a dynamic controller generates
// (`ctx.agent`). The dynamic stage keeps a copy of the registry from launch; a worker gets the
// registered tools it requests (the agent's ceiling does not cover them) and those `addTo` adds
// alongside a tool it has, each as its own MCP server. Safe mode refuses them on a readOnly worker.
// Real engine on a fixture executor; no model or CLI calls.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, test } from "node:test";

import {
	readFixtureLog,
	workflowFixtureDescriptor,
} from "../helpers/workflow-executor-fixture.mjs";

const core = await import("../../dist/core/index.js");
const engine = await import("../../dist/core/engine.js");
const slots = await import("../../dist/core/launch-slots.js");
const userTools = await import("../../dist/core/user-tools.js");

let root;
let counter = 0;
const unregister = [];
const registryPath = userTools.userToolsPath();

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-user-tools-dyn-")));
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
});
afterEach(() => rmSync(registryPath, { force: true }));
after(async () => {
	for (const undo of unregister.splice(0)) undo();
	slots.setWorkerLaunchControlsForTests({});
	await rm(root, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
});

const WORKFLOW = "user-tools-dynamic";

function writeRegistry(addTo = []) {
	mkdirSync(dirname(registryPath), { recursive: true });
	writeFileSync(
		registryPath,
		JSON.stringify({
			schema: "agent-workflow-user-tools-v1",
			tools: {
				browser_read: {
					command: "node",
					args: ["/abs/server.mjs"],
					evidence: "page-text",
					addTo,
				},
			},
		}),
	);
}

/** Run a workflow whose controller asks `ctx.agent(request)`; report what came back and ran. */
async function generate(request, options = {}) {
	counter += 1;
	const cwd = join(root, `p${counter}`);
	await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
	await writeFile(
		join(cwd, ".agent-workflow/agents/reader.md"),
		"---\nname: reader\ndescription: reads\ntools: read\n---\nRead.\n",
	);
	await mkdir(join(cwd, "helpers"), { recursive: true });
	await writeFile(
		join(cwd, "helpers/controller.mjs"),
		`export default async function controller(ctx) {
	let outcome;
	try {
		await ctx.agent(${JSON.stringify({ id: "w1", agent: "reader", prompt: "Work.", ...request })});
		outcome = { ok: true };
	} catch (error) {
		outcome = { ok: false, error: String(error?.message ?? error) };
	}
	return { control: { schema: "dynamic-controller-result-v1", summary: "done" }, analysis: JSON.stringify(outcome), refs: [] };
}
`,
	);
	await writeFile(
		join(cwd, "wf.json"),
		JSON.stringify({
			schemaVersion: 1,
			name: WORKFLOW,
			defaults: { agent: "reader", readOnly: true, tools: ["read"] },
			artifactGraph: {
				stages: [
					{ id: "prep", type: "single", prompt: "Collect facts." },
					{
						id: "adaptive",
						type: "dynamic",
						dynamic: {
							uses: "./helpers/controller.mjs",
							permissions: {
								allowDynamicRoles: true,
								allowDynamicTools: true,
							},
						},
					},
				],
			},
		}),
	);
	const effectLog = join(cwd, "effects.jsonl");
	const id = `wf-dyn-${counter}`;
	unregister.push(
		core.registerWorkflowExecutor(
			workflowFixtureDescriptor({
				id,
				effectLog,
				logLaunch: true,
				...(options.stepDelayMs === undefined
					? {}
					: { stepDelayMs: options.stepDelayMs }),
				toolMapping: {
					executorId: id,
					entries: {
						read: { type: "tool", names: ["read"] },
						workflow_artifact: {
							type: "mcp",
							server: "workflow_artifact",
							tool: "workflow_artifact",
						},
					},
				},
			}),
		),
	);
	const started = await engine.runWorkflowSpec(join(cwd, "wf.json"), cwd, {
		task: "generate",
		executor: id,
		permissionMode: options.permissionMode ?? "free",
	});
	options.afterLaunch?.();
	const run = await engine.waitForRun(cwd, started.runId, 60_000);
	const controller = run.tasks.find(
		(task) => task.specId === "adaptive.controller",
	);
	const output = readFileSync(
		join(stateDir(cwd), controller.files.output),
		"utf8",
	);
	const outcome = JSON.parse(
		/<analysis>\s*([\s\S]*?)\s*<\/analysis>/u.exec(output)[1],
	);
	const generatedSubmits = readFixtureLog(effectLog)
		.filter((entry) => entry.type === "submit")
		.slice(1); // the first submit is the planned `prep` stage
	return { run, outcome, generatedSubmits };
}

const MCP_NAME = "mcp__browser_read__browser_read";

function assertGotUserTool(submit) {
	assert.equal(submit.tools.includes("browser_read"), false);
	assert.ok(submit.mcpServers.includes("browser_read"), submit.mcpServers);
	assert.match(
		submit.systemPrompt,
		new RegExp(`User tools registered on this machine: ${MCP_NAME}\\.`),
	);
}

test("a generated worker gets a user tool it requests, outside its agent's ceiling", async () => {
	writeRegistry();
	const { run, outcome, generatedSubmits } = await generate({
		tools: ["read", "browser_read"],
	});
	assert.deepEqual(outcome, { ok: true });
	assert.equal(run.status, "completed", JSON.stringify(run.tasks, null, 2));
	assert.equal(generatedSubmits.length, 1);
	assertGotUserTool(generatedSubmits[0]);
	assert.deepEqual(run.userToolEvidence, {
		[MCP_NAME]: { tool: "browser_read", form: "page-text" },
	});
	assert.ok(
		run.capabilityNegotiation.notices.some((notice) =>
			/browser_read for workers adaptive\.controller generates/.test(notice),
		),
		JSON.stringify(run.capabilityNegotiation.notices),
	);
	// Without a registry the same request is refused as before: reader does not declare it.
	rmSync(registryPath);
	const refused = await generate({ tools: ["read", "browser_read"] });
	assert.equal(refused.outcome.ok, false);
	assert.match(
		refused.outcome.error,
		/dynamic agent requested tools not declared by reader: browser_read/,
	);
	assert.equal(refused.generatedSubmits.length, 0);
});

test("addTo reaches generated workers whose tools include `alongside`, from the launch's copy", async () => {
	writeRegistry([{ workflow: WORKFLOW, alongside: "read" }]);
	// The registry is removed while `prep` runs: the worker is generated after that, from the copy.
	const { run, outcome, generatedSubmits } = await generate(
		{},
		{ stepDelayMs: 300, afterLaunch: () => rmSync(registryPath) },
	);
	assert.deepEqual(outcome, { ok: true });
	assert.equal(run.status, "completed", JSON.stringify(run.tasks, null, 2));
	assertGotUserTool(generatedSubmits[0]);

	// A rule for another workflow adds nothing.
	writeRegistry([{ workflow: "other", alongside: "read" }]);
	const other = await generate({});
	assert.deepEqual(other.outcome, { ok: true });
	assert.equal(
		other.generatedSubmits[0].mcpServers.includes("browser_read"),
		false,
	);
});

test("safe mode refuses a user tool on a readOnly generated worker, before any submit", async () => {
	writeRegistry();
	const { outcome, generatedSubmits } = await generate(
		{ tools: ["read", "browser_read"] },
		{ permissionMode: "safe" },
	);
	assert.equal(outcome.ok, false);
	assert.match(
		outcome.error,
		/safe mode refuses them on readOnly tasks \(adaptive\.w1: browser_read\)/,
	);
	assert.equal(generatedSubmits.length, 0);
});
