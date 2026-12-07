// test-tier: integration
import { stateDir } from "../helpers/state-dir.mjs";
// agent-workflow 2026-12-07: user tools — local stdio MCP servers the user registers in
// $AGENT_WORKFLOW_HOME/user-tools/v1/tools.json. A registered name a stage selects (or an `addTo`
// rule adds) reaches the worker only as its own injected MCP server, is read-only classified, is
// refused in safe mode on readOnly stages, and its declared evidence form feeds the web quote check.
// Real engine → task runner → durable worker → fixture executor; no model or CLI calls.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
const { readTaskWebReceipts } = await import(
	"../../dist/core/evidence-receipts.js"
);
const { validateWorkflowAction } = await import("../../dist/hosts/api.js");

let root;
const unregister = [];
const registryPath = userTools.userToolsPath();

before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-user-tools-")));
	slots.setWorkerLaunchControlsForTests({
		releaseDelayMs: 0,
		retryJitterMs: 0,
	});
});
afterEach(() => rmSync(registryPath, { force: true }));
after(async () => {
	for (const undo of unregister.splice(0)) undo();
	await rm(root, {
		recursive: true,
		force: true,
		maxRetries: 10,
		retryDelay: 100,
	});
});

function writeRegistry(document) {
	mkdirSync(dirname(registryPath), { recursive: true });
	writeFileSync(
		registryPath,
		typeof document === "string" ? document : JSON.stringify(document),
	);
}

const READER = {
	schema: "agent-workflow-user-tools-v1",
	tools: {
		browser_read: {
			command: "node",
			args: ["/abs/ego-read-mcp/server.mjs", "--hosts", "x.com"],
			evidence: "page-text",
		},
	},
};

async function project(name) {
	const cwd = join(root, name);
	await mkdir(join(cwd, ".agent-workflow", "agents"), { recursive: true });
	// The agent's own ceiling is `read, grep`: a registered tool is the user's grant, not the agent's.
	await writeFile(
		join(cwd, ".agent-workflow", "agents", "reader.md"),
		"---\nname: reader\ndescription: reads\ntools: read, grep\n---\nYou read and report.\n",
	);
	return cwd;
}

async function writeSpec(cwd, spec) {
	const path = join(cwd, "workflow.json");
	await writeFile(path, `${JSON.stringify(spec, null, 2)}\n`);
	return path;
}

function spec(name, stages) {
	return {
		schemaVersion: 1,
		name,
		defaults: { agent: "reader", readOnly: true },
		artifactGraph: {
			stages: stages.map(([id, tools], index) => ({
				id,
				type: "single",
				prompt: `Stage ${id}.`,
				tools,
				...(index === 0 ? {} : { from: stages[index - 1][0] }),
			})),
		},
	};
}

// Like the real adapters, the fixture declares a mapping of its native tools only: a user tool
// reaching the executor's mapping would be refused before launch as unmapped.
const NATIVE = Object.fromEntries(
	["read", "grep"].map((name) => [name, { type: "tool", names: [name] }]),
);

function fixture(name, extra = {}) {
	const effectLog = join(root, `${name}.jsonl`);
	const descriptor = workflowFixtureDescriptor({
		...extra,
		id: `wf-${name}`,
		effectLog,
		logLaunch: true,
		toolMapping: {
			executorId: `wf-${name}`,
			entries: {
				...NATIVE,
				workflow_artifact: {
					type: "mcp",
					server: "workflow_artifact",
					tool: "workflow_artifact",
				},
			},
		},
	});
	unregister.push(core.registerWorkflowExecutor(descriptor));
	return { id: descriptor.id, effectLog };
}

// The enabled-tools line of a worker's system prompt, as a list.
function enabledTools(submit) {
	const line =
		/Only these tools are enabled for this workflow task: ([^\n]*)\./.exec(
			submit.systemPrompt,
		);
	assert.ok(line, submit.systemPrompt);
	return line[1].split(", ");
}

function submitsByStage(run, effectLog) {
	const submits = readFixtureLog(effectLog).filter(
		(entry) => entry.type === "submit",
	);
	return Object.fromEntries(
		run.tasks.map((task) => [
			task.stageId ?? task.specId,
			submits.find((entry) => entry.attemptKey.includes(task.taskId)),
		]),
	);
}

test("registry parsing: a valid file, a missing file, and errors that name the file and field", async () => {
	assert.equal(await userTools.loadUserTools(), undefined);
	const parsed = userTools.parseUserTools(JSON.stringify(READER), "/r.json");
	const tool = parsed.tools.get("browser_read");
	assert.equal(tool.mcpTool, "browser_read");
	assert.equal(tool.evidence, "page-text");
	assert.deepEqual(tool.addTo, []);
	const bad = (document, pattern) =>
		assert.throws(
			() => userTools.parseUserTools(JSON.stringify(document), "/r.json"),
			(error) =>
				error instanceof userTools.UserToolsError &&
				error.message.startsWith("/r.json: ") &&
				pattern.test(error.message),
		);
	const tools = (entries) => ({ schema: READER.schema, tools: entries });
	bad({ tools: {} }, /schema must be "agent-workflow-user-tools-v1"/);
	bad(
		tools({ "Browser-Read": { command: "node" } }),
		/tools\.Browser-Read: a tool name/,
	);
	bad(tools({ fetch_content: { command: "node" } }), /built-in workflow tool/);
	bad(tools({ reader: { command: "" } }), /tools\.reader\.command must be/);
	bad(
		tools({ reader: { command: "node", env: {} } }),
		/tools\.reader: unknown field env/,
	);
	bad(
		tools({ reader: { command: "node", evidence: "page" } }),
		/tools\.reader\.evidence must be one of/,
	);
	bad(
		tools({ reader: { command: "node", addTo: [{ workflow: "w" }] } }),
		/tools\.reader\.addTo\[0\]\.alongside must be a tool name/,
	);
	assert.throws(
		() => userTools.parseUserTools("{", "/r.json"),
		/\/r\.json: not valid JSON/,
	);
	// The server may start in a project checkout: a relative program path would run its file.
	bad(
		tools({ reader: { command: "./bin/server" } }),
		/tools\.reader\.command must be a program name found on PATH or an absolute path/,
	);
	// Two tools that render the same MCP name would share one evidence form (review finding 2).
	bad(
		tools({
			a: { command: "node", mcpTool: "b__c", evidence: "summary" },
			a__b: { command: "node", mcpTool: "c", evidence: "page-text" },
		}),
		/tools\.a__b: its MCP tool name mcp__a__b__c is also the name of tools\.a/,
	);
});

test("a selected user tool reaches the worker as its own MCP server, never as a native tool", async () => {
	writeRegistry(READER);
	const cwd = await project("selected");
	const { id, effectLog } = fixture("selected");
	const specPath = await writeSpec(
		cwd,
		spec("user-tools-selected", [
			["a", ["read", "browser_read"]],
			["b", ["read"]],
		]),
	);
	const started = await engine.runWorkflowSpec(specPath, cwd, {
		task: "read the thread",
		executor: id,
		permissionMode: "free",
	});
	const run = await engine.waitForRun(cwd, started.runId, 60_000);
	assert.equal(run.status, "completed", JSON.stringify(run.tasks, null, 2));
	const { a, b } = submitsByStage(run, effectLog);
	assert.deepEqual(
		a.tools.filter((tool) => tool !== "workflow_artifact"),
		["read"],
	);
	assert.deepEqual(
		a.mcpServerSpecs.filter((server) => server.name === "browser_read"),
		[
			{
				name: "browser_read",
				command: "node",
				args: ["/abs/ego-read-mcp/server.mjs", "--hosts", "x.com"],
			},
		],
	);
	assert.ok(enabledTools(a).includes("mcp__browser_read__browser_read"));
	assert.equal(enabledTools(a).includes("browser_read"), false);
	assert.match(
		a.systemPrompt,
		/User tools registered on this machine: mcp__browser_read__browser_read\. Read each one's description/,
	);
	assert.equal(b.mcpServers.includes("browser_read"), false);
	assert.doesNotMatch(b.systemPrompt, /browser_read/);
	assert.deepEqual(run.userToolEvidence, {
		mcp__browser_read__browser_read: {
			tool: "browser_read",
			form: "page-text",
		},
	});
	assert.match(
		run.capabilityNegotiation.preview,
		/user tools \(.*tools\.json\): browser_read on a\.main; each runs as its own MCP server/,
	);
});

test("addTo adds the tool only to the named workflow's stages that already have `alongside`", async () => {
	writeRegistry({
		...READER,
		tools: {
			browser_read: {
				...READER.tools.browser_read,
				addTo: [{ workflow: "user-tools-addto", alongside: "grep" }],
			},
		},
	});
	const cwd = await project("addto");
	const { id, effectLog } = fixture("addto");
	const stages = [
		["a", ["read"]],
		["b", ["read", "grep"]],
	];
	const specPath = await writeSpec(cwd, spec("user-tools-addto", stages));
	const validated = await validateWorkflowAction(
		{ cwd },
		{ workflow: specPath },
	);
	assert.match(validated.text, /user tools \(.*\): browser_read on b\.main;/);
	const started = await engine.runWorkflowSpec(specPath, cwd, {
		task: "t",
		executor: id,
		permissionMode: "free",
	});
	const run = await engine.waitForRun(cwd, started.runId, 60_000);
	assert.equal(run.status, "completed", JSON.stringify(run.tasks, null, 2));
	const { a, b } = submitsByStage(run, effectLog);
	assert.equal(a.mcpServers.includes("browser_read"), false);
	assert.deepEqual(
		b.tools.filter((tool) => tool !== "workflow_artifact"),
		["read", "grep"],
	);
	assert.ok(b.mcpServers.includes("browser_read"));
	assert.ok(enabledTools(b).includes("mcp__browser_read__browser_read"));

	// Another workflow with the same stages gets nothing: addTo names the workflow.
	const otherPath = join(cwd, "other.json");
	await writeFile(otherPath, JSON.stringify(spec("other-workflow", stages)));
	const other = await engine.waitForRun(
		cwd,
		(
			await engine.runWorkflowSpec(otherPath, cwd, {
				task: "t",
				executor: id,
				permissionMode: "free",
			})
		).runId,
		60_000,
	);
	assert.equal(other.status, "completed");
	assert.equal(other.userToolEvidence, undefined);
	assert.doesNotMatch(other.capabilityNegotiation.preview, /user tools/);
});

test("safe mode, unregistered names and an invalid registry refuse before anything starts", async () => {
	const cwd = await project("refusals");
	const { id, effectLog } = fixture("refusals");
	const specPath = await writeSpec(
		cwd,
		spec("user-tools-refusals", [["a", ["read", "browser_read"]]]),
	);
	const launch = (mode = "free") =>
		engine.runWorkflowSpec(specPath, cwd, {
			task: "t",
			executor: id,
			permissionMode: mode,
		});
	// No registry: browser_read is an unknown tool, refused by the agent's ceiling as before.
	await assert.rejects(launch(), /browser_read/);
	writeRegistry(READER);
	await assert.rejects(
		launch("safe"),
		(error) =>
			error.code === "CAPABILITY_REFUSED" &&
			/safe mode refuses them on readOnly tasks \(a\.main: browser_read\)/.test(
				error.message,
			),
	);
	writeRegistry({ ...READER, tools: { browser_read: { command: 1 } } });
	await assert.rejects(
		launch(),
		new RegExp(
			`${registryPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: tools\\.browser_read\\.command must be a non-empty string`,
		),
	);
	assert.equal(
		readFixtureLog(effectLog).filter((entry) => entry.type === "submit").length,
		0,
	);
});

test("a user tool's declared evidence form makes its output a page capture for the quote check", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "aw-user-tool-receipts-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const dir = join(
		stateDir(cwd),
		".agent-workflow",
		"worker-runs",
		"run-1",
		"task-1",
		"run_1",
		"attempts",
		"attempt_a",
	);
	await mkdir(dir, { recursive: true });
	const name = "mcp__browser_read__browser_read";
	const call = (callId, status, extra) => ({
		type: "tool_call",
		name,
		kind: "other",
		status,
		callId,
		...extra,
	});
	await writeFile(
		join(dir, "exec-events.jsonl"),
		[
			call("c1", "running", { input: { url: "https://x.com/u/status/1" } }),
			call("c1", "completed", { output: "Original post text, 2026-12-01." }),
			call("c2", "running", {
				input: { urls: ["https://x.com/a", "https://x.com/b"] },
			}),
			call("c2", "completed", { output: "Two pages https://x.com/a" }),
		]
			.map((event) => JSON.stringify(event))
			.join("\n"),
	);
	// Without the run's evidence forms the MCP call is not a receipt (as before).
	assert.deepEqual(await readTaskWebReceipts(cwd, "run-1", "task-1"), []);
	const receipts = await readTaskWebReceipts(cwd, "run-1", "task-1", {
		[name]: "page-text",
	});
	assert.deepEqual(
		receipts.map((receipt) => [receipt.form, receipt.targets]),
		[
			["page-text", ["x.com/u/status/1"]],
			["search-results", ["x.com/a", "x.com/b"]],
		],
	);
});

test("a stage selecting only user tools needs no agent tools ceiling", async () => {
	writeRegistry(READER);
	const cwd = await project("no-ceiling");
	await writeFile(
		join(cwd, ".agent-workflow", "agents", "plain.md"),
		"---\nname: plain\ndescription: no tools ceiling\n---\nYou report.\n",
	);
	const { id, effectLog } = fixture("no-ceiling");
	const document = spec("user-tools-no-ceiling", [["a", ["browser_read"]]]);
	document.defaults.agent = "plain";
	const specPath = await writeSpec(cwd, document);
	const run = await engine.waitForRun(
		cwd,
		(
			await engine.runWorkflowSpec(specPath, cwd, {
				task: "t",
				executor: id,
				permissionMode: "free",
			})
		).runId,
		60_000,
	);
	assert.equal(run.status, "completed", JSON.stringify(run.tasks, null, 2));
	const { a } = submitsByStage(run, effectLog);
	assert.equal(a.tools.includes("browser_read"), false);
	assert.ok(a.mcpServers.includes("browser_read"));
	// Without the registry the same spec is refused: plain declares no ceiling.
	rmSync(registryPath, { force: true });
	await assert.rejects(
		engine.runWorkflowSpec(specPath, cwd, {
			task: "t",
			executor: id,
			permissionMode: "free",
		}),
		/does not declare a tools authority ceiling/,
	);
});

test("safe mode also refuses user tools on a stage negotiation forces readOnly", async () => {
	writeRegistry(READER);
	const cwd = await project("forced");
	// A coarse tool allowlist makes safe mode force a writable stage readOnly when the spec allows it.
	const { id, effectLog } = fixture("forced", {
		capabilities: {
			toolAllowlist: { level: "native", source: "declared", detail: "coarse" },
		},
	});
	const document = spec("user-tools-forced", [["a", ["read", "browser_read"]]]);
	document.defaults.readOnly = false;
	document.defaults.worktreePolicy = "off";
	document.allowReadOnlyDowngrade = true;
	const specPath = await writeSpec(cwd, document);
	const launch = (tools) =>
		writeSpec(cwd, {
			...document,
			artifactGraph: {
				stages: [{ ...document.artifactGraph.stages[0], tools }],
			},
		}).then(() =>
			engine.runWorkflowSpec(specPath, cwd, {
				task: "t",
				executor: id,
				permissionMode: "safe",
				allowSharedCheckoutWrites: true,
			}),
		);
	// Without the user tool the stage is forced readOnly and runs.
	const plain = await launch(["read"]);
	assert.deepEqual(plain.capabilityNegotiation.forcedReadOnly, ["a.main"]);
	await engine.waitForRun(cwd, plain.runId, 60_000);
	const before = readFixtureLog(effectLog).filter(
		(entry) => entry.type === "submit",
	).length;
	await assert.rejects(
		launch(["read", "browser_read"]),
		(error) =>
			error.code === "CAPABILITY_REFUSED" &&
			/safe mode refuses them on readOnly tasks \(a\.main: browser_read\)/.test(
				error.message,
			),
	);
	assert.equal(
		readFixtureLog(effectLog).filter((entry) => entry.type === "submit").length,
		before,
	);
});

test("evidence forms count only for tasks that had the tool; safe mode refuses readOnly tasks with one", () => {
	const evidence = {
		mcp__browser_read__browser_read: {
			tool: "browser_read",
			form: "page-text",
		},
		mcp__legacy__legacy: "summary",
	};
	assert.deepEqual(
		userTools.userToolFormsForTask(evidence, ["read", "browser_read"]),
		{
			mcp__browser_read__browser_read: "page-text",
			mcp__legacy__legacy: "summary",
		},
	);
	// A task without the user tool (for example one whose inherited host tool has the same name) earns nothing.
	assert.deepEqual(userTools.userToolFormsForTask(evidence, ["read"]), {
		mcp__legacy__legacy: "summary",
	});
	const task = (readOnly) => ({
		id: "s.main",
		runtime: {
			toolProviders: {
				browser_read: userTools.userToolProvider({
					name: "browser_read",
					command: "node",
					args: [],
					mcpTool: "browser_read",
					addTo: [],
				}),
			},
		},
		safety: {
			capability: readOnly ? "read-only" : "write",
			readOnlyDeclared: readOnly,
		},
	});
	assert.equal(
		userTools.userToolSafeModeRefusal("free", task(true)),
		undefined,
	);
	assert.equal(
		userTools.userToolSafeModeRefusal("safe", task(false)),
		undefined,
	);
	assert.equal(
		userTools.userToolSafeModeRefusal("safe", task(true)),
		"s.main: browser_read",
	);
	// Forced readOnly at launch (a coarse tool allowlist) counts too: the last gate before submit.
	assert.equal(
		userTools.userToolSafeModeRefusal("safe", task(false), true),
		"s.main: browser_read",
	);
});
