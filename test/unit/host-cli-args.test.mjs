import { stateDir } from "../helpers/state-dir.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileWorkflow } from "../../dist/core/compiler.js";
import { parseWorkflow } from "../../dist/core/schema.js";
import * as store from "../../dist/core/store.js";
import {
	listWorkflowsAction,
	inspectAction,
	parseSuperviseArgs,
	parseWorkflowDynamicArgs,
	parseWorkflowPruneArgs,
	parseWorkflowRunArgs,
	pruneAction,
	resolveWorkflowExecutionProfileForLaunch,
	selectWorkflowExecutionProfile,
	superviseAction,
} from "../../dist/hosts/api.js";

const CLI = fileURLToPath(
	new URL("../../src/hosts/cli/cli.mjs", import.meta.url),
);
const ROOT = mkdtempSync(join(tmpdir(), "aw-host-cli-args-"));
const previousHome = process.env.AGENT_WORKFLOW_HOME;
after(() => {
	if (previousHome === undefined) delete process.env.AGENT_WORKFLOW_HOME;
	else process.env.AGENT_WORKFLOW_HOME = previousHome;
	rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

let counter = 0;
function scratch(prefix) {
	counter += 1;
	const dir = join(ROOT, `${prefix}-${counter}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}
const cli = (cwd, args) =>
	spawnSync(process.execPath, [CLI, ...args], {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
	});

// ---- argument parsers (surface-regressions, review-core-fixes, execution-profiles, router) ----

test("slash options fail closed and command whitespace is consistent", () => {
	for (const option of [
		"--model",
		"--profile",
		"--effort",
		"--reasoning",
		"--model=",
		"--profile=",
		"--typo",
	])
		assert.throws(
			() => parseWorkflowRunArgs(`run deep-research "task" ${option}`),
			/option|value|Unsupported|Unknown/i,
			option,
		);
	assert.throws(
		() => parseWorkflowRunArgs('run deep-research "task" --model --detach'),
		/value/i,
	);
	// Changed (WP11a): dynamic runs accept --profile (saved user profiles); was rejected.
	assert.equal(
		parseWorkflowDynamicArgs('dynamic --profile high "task"').profile,
		"high",
	);
	for (const space of ["\t", "\n", " "]) {
		assert.equal(
			parseWorkflowRunArgs(`run${space}deep-research "task"`).specPath,
			"deep-research",
		);
		assert.equal(
			parseWorkflowDynamicArgs(`dynamic${space}"task"`).task,
			"task",
		);
	}
	assert.equal(
		parseWorkflowRunArgs('run deep-research "literal --unknown text"').task,
		"literal --unknown text",
	);
	assert.throws(
		() => parseWorkflowRunArgs('run deep-research "unterminated'),
		/Unterminated/,
	);
});

const conflicts = [
	"--model A --model B",
	"--profile low --profile high",
	"--effort low --effort high",
	"--route --no-route",
];

test("IR1-08 duplicate selectors and retired routing flags reject in every position, literals remain literal", () => {
	for (const opts of conflicts)
		for (const input of [
			`run ${opts} deep-review "task"`,
			`run deep-review "task" ${opts}`,
		])
			assert.throws(
				() => parseWorkflowRunArgs(input),
				/duplicate|conflict|no longer supported/i,
				input,
			);
	for (const input of [
		'run --model A deep-review "task" --model B',
		'run --route deep-review "task" --no-route',
		'dynamic --model A "task" --model B',
	])
		assert.throws(
			() =>
				input.startsWith("run")
					? parseWorkflowRunArgs(input)
					: parseWorkflowDynamicArgs(input),
			/duplicate|conflict|no longer supported/i,
		);
	assert.equal(
		parseWorkflowRunArgs(
			'run deep-review "--route --no-route --model A --model B"',
		).task,
		"--route --no-route --model A --model B",
	);
});

test("--profile parses from leading, trailing, and equals forms; quoted stays literal", () => {
	assert.equal(
		parseWorkflowRunArgs('run --profile eco profile-target "Task"').profile,
		"eco",
	);
	assert.equal(
		parseWorkflowRunArgs('run --profile=eco profile-target "Task"').profile,
		"eco",
	);
	assert.equal(
		parseWorkflowRunArgs('run profile-target "Task" --profile eco').profile,
		"eco",
	);
	assert.equal(
		parseWorkflowRunArgs('run profile-target "Keep --profile eco inside"')
			.profile,
		undefined,
	);
});

test("explicit run and dynamic reject retired routing flags while preserving quoted task text", () => {
	assert.throws(
		() => parseWorkflowRunArgs('run --route target "task"'),
		/use agent-workflow auto/i,
	);
	assert.throws(
		() => parseWorkflowDynamicArgs('dynamic --no-route "task"'),
		/use agent-workflow auto/i,
	);
	assert.equal(
		parseWorkflowRunArgs('run target "literal --route is task text"').task,
		"literal --route is task text",
	);
	assert.equal(
		parseWorkflowDynamicArgs('dynamic "literal --no-route is task text"').task,
		"literal --no-route is task text",
	);
});

// ---- launch profile resolution (execution-profiles, workflow-user-profiles) ----

function output() {
	return { analysis: { required: true }, refs: { required: true } };
}

function profileSpec(overrides = {}) {
	return {
		schemaVersion: 1,
		name: "profile-target",
		defaults: { agent: "unit-scout", readOnly: true, tools: ["read"] },
		executionProfiles: {
			"cost conscious": {
				one: { model: "profile/model", effort: "low" },
				two: { effort: "high" },
			},
			identity: {},
		},
		artifactGraph: {
			stages: [
				{
					id: "one",
					type: "single",
					effort: "high",
					output: output(),
					prompt: "Step one.",
				},
				{
					id: "two",
					type: "single",
					effort: "xhigh",
					output: output(),
					prompt: "Step two.",
				},
			],
		},
		...overrides,
	};
}

function writeProfileSpec(cwd, spec) {
	const dir = join(cwd, ".agent-workflow", "workflows", "profile-target");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
}

test("profile selection is explicit-first, default-aware, and supports base selection", async () => {
	const cwd = scratch("execution-profiles");
	writeProfileSpec(
		cwd,
		profileSpec({
			defaultExecutionProfile: "cost conscious",
			executionProfiles: { "cost conscious": {}, zebra: {}, alpha: {} },
		}),
	);
	assert.equal(
		await selectWorkflowExecutionProfile("profile-target", cwd, undefined),
		"cost conscious",
	);
	assert.equal(
		await selectWorkflowExecutionProfile(
			"profile-target",
			cwd,
			"zebra",
			async () => {
				throw new Error("must not prompt");
			},
		),
		"zebra",
	);
	let options;
	assert.equal(
		await selectWorkflowExecutionProfile(
			"profile-target",
			cwd,
			undefined,
			async (_title, choices) => {
				options = choices;
				return choices[1];
			},
		),
		"alpha",
	);
	assert.deepEqual(options, [
		"Profile: cost conscious",
		"Profile: alpha",
		"Profile: zebra",
		"Base (no profile)",
	]);
	assert.equal(
		await selectWorkflowExecutionProfile(
			"profile-target",
			cwd,
			undefined,
			async (_title, choices) => choices.at(-1),
		),
		undefined,
		"interactive callers can explicitly run the base spec despite a default",
	);
	writeProfileSpec(
		cwd,
		profileSpec({ executionProfiles: { zebra: {}, alpha: {} } }),
	);
	assert.equal(
		await selectWorkflowExecutionProfile("profile-target", cwd, undefined),
		undefined,
	);
	assert.equal(
		await selectWorkflowExecutionProfile(
			"profile-target",
			cwd,
			undefined,
			async (_title, choices) => {
				assert.deepEqual(choices, [
					"Profile: alpha",
					"Profile: zebra",
					"Base (no profile)",
				]);
				return "Base (no profile)";
			},
		),
		undefined,
	);
	writeProfileSpec(cwd, profileSpec({ executionProfiles: undefined }));
	assert.equal(
		await selectWorkflowExecutionProfile("profile-target", cwd, undefined),
		undefined,
	);
});

function roleStage(id, profileRole) {
	return { id, type: "single", profileRole, prompt: id, output: output() };
}

function roleSpec(name = "role-profile") {
	return {
		schemaVersion: 1,
		name,
		defaults: { agent: "scout", readOnly: true, tools: ["read"] },
		artifactGraph: {
			stages: [
				roleStage("plan", "planning"),
				roleStage("research", "research-execution"),
				roleStage("synthesize", "synthesis"),
				roleStage("verify", "verification"),
				roleStage("judge", "final-judgment"),
			],
		},
	};
}

function setup(name) {
	const root = scratch(name);
	const agentDir = join(root, "agent-home");
	const workflowPath = join(root, "workflow", "spec.json");
	mkdirSync(dirname(workflowPath), { recursive: true });
	process.env.AGENT_WORKFLOW_HOME = agentDir;
	return { root, agentDir, workflowPath };
}

function writeSpec(path, spec) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(spec, null, 2)}\n`);
}

test("launch precedence is explicit, then the declared selector", async () => {
	const { workflowPath } = setup("launch-precedence");
	const spec = roleSpec();
	writeSpec(workflowPath, spec);
	let selected = 0;
	const explicit = await resolveWorkflowExecutionProfileForLaunch(
		workflowPath,
		dirname(workflowPath),
		"declared-fast",
		{
			select: async () => {
				selected += 1;
				return undefined;
			},
		},
	);
	assert.deepEqual(explicit, { executionProfile: "declared-fast" });
	assert.equal(selected, 0);

	// 2026-11-02: no saved per-workflow Pi TUI profile store any more; without declared profiles
	// there is nothing to choose.
	const chosen = await resolveWorkflowExecutionProfileForLaunch(
		workflowPath,
		dirname(workflowPath),
		undefined,
		{
			loadedWorkflow: { spec, specPath: workflowPath },
			select: async () => {
				selected += 1;
				return undefined;
			},
		},
	);
	assert.deepEqual(chosen, {});
	assert.equal(selected, 0);
});

// ---- inspect (workflow-authoring-gates) ----

test("inspectAction failures + results falls back to every task result on a clean run", async () => {
	const cwd = scratch("inspect-flags");
	const runDir = join(
		stateDir(cwd),
		".agent-workflow",
		"workflows",
		"workflow_gate",
	);
	await mkdir(join(runDir, "tasks", "task-1"), { recursive: true });
	await writeFile(
		join(runDir, "tasks", "task-1", "result.md"),
		"FINAL RESULT BODY\n",
	);
	await writeFile(
		join(runDir, "run.json"),
		`${JSON.stringify({
			runId: "workflow_gate",
			name: "unit",
			type: "artifact-graph",
			status: "completed",
			tasks: [
				{
					taskId: "task-1",
					status: "completed",
					statusDetail: "completed",
					files: {
						result:
							".agent-workflow/workflows/workflow_gate/tasks/task-1/result.md",
					},
				},
			],
		})}\n`,
	);
	const combined = await inspectAction(
		{ cwd },
		{ runId: "workflow_gate", failures: true, results: true },
	);
	assert.equal(combined.ok, true, combined.text);
	assert.match(combined.text, /failures: none \(showing every task result\)/);
	assert.match(combined.text, /FINAL RESULT BODY/);
	const failuresOnly = await inspectAction(
		{ cwd },
		{ runId: "workflow_gate", failures: true },
	);
	assert.equal(failuresOnly.ok, true, failuresOnly.text);
	assert.doesNotMatch(failuresOnly.text, /task-1/);
	assert.doesNotMatch(failuresOnly.text, /showing every task result/);
});

test("inspectAction failures + results keeps failure-only listing when a task failed", async () => {
	const cwd = scratch("inspect-failures");
	const runDir = join(
		stateDir(cwd),
		".agent-workflow",
		"workflows",
		"workflow_fail",
	);
	await mkdir(join(runDir, "tasks", "task-2"), { recursive: true });
	await writeFile(
		join(runDir, "tasks", "task-2", "result.md"),
		"FAILED BODY\n",
	);
	await writeFile(
		join(runDir, "run.json"),
		`${JSON.stringify({
			runId: "workflow_fail",
			name: "unit",
			type: "artifact-graph",
			status: "failed",
			tasks: [
				{ taskId: "task-1", status: "completed", statusDetail: "completed" },
				{
					taskId: "task-2",
					status: "failed",
					statusDetail: "failed",
					files: {
						result:
							".agent-workflow/workflows/workflow_fail/tasks/task-2/result.md",
					},
				},
			],
		})}\n`,
	);
	const result = await inspectAction(
		{ cwd },
		{ runId: "workflow_fail", failures: true, results: true },
	);
	assert.equal(result.ok, true, result.text);
	assert.match(result.text, /task-2: failed/);
	assert.match(result.text, /FAILED BODY/);
	assert.doesNotMatch(result.text, /task-1/);
	assert.doesNotMatch(result.text, /showing every task result/);
});

// ---- prune (review-runtime-retention-depth, review-core-fixes) ----

const exists = (path) =>
	stat(path).then(
		() => true,
		() => false,
	);

test("RR-02 pruneAction rejects mirror validation failure and preserves primary and mirror evidence", async () => {
	const cwd = scratch("rr02");
	const parent = "workflow_parent";
	const timestamp = "2026-01-01T00:00:00.000Z";
	const dir = join(stateDir(cwd), ".agent-workflow", "workflows", parent);
	await mkdir(join(dir, "dynamic"), { recursive: true });
	await writeFile(
		join(dir, "run.json"),
		JSON.stringify({
			schemaVersion: 1,
			runId: parent,
			createdAt: timestamp,
			updatedAt: timestamp,
			tasks: [
				{
					taskId: `${parent}-task`,
					specId: "adaptive.controller",
					status: "completed",
				},
			],
		}),
	);
	const outside = join(cwd, "mirror-evidence");
	await mkdir(outside);
	await writeFile(join(outside, "evidence"), "recover me");
	const mirror = join(stateDir(cwd), ".agent-workflow", "worker-runs", parent);
	await mkdir(join(mirror, ".."), { recursive: true });
	await symlink(outside, mirror);
	await store.updateIndex(cwd);
	const result = await pruneAction({ cwd }, { keep: 0, yes: true });
	assert.equal(result.ok, false, result.text);
	const summary = result.data;
	assert.ok(summary.error);
	assert.equal(summary.runs[0].detached, false);
	assert.equal(await exists(dir), true);
	assert.equal(await readFile(join(mirror, "evidence"), "utf8"), "recover me");
	assert.equal((await store.readIndex(cwd)).runs[0].runId, parent);
});

test("IR1-08 pruneAction and its parser share safe integers and duplicate scalar rejection", async () => {
	const cwd = scratch("ir108-prune");
	for (const args of [
		["--keep", "9007199254740992"],
		["--keep", ""],
		["--keep", "1.5"],
		["--keep", "1", "--keep", "2"],
		["--older-than", "1", "--older-than", "2"],
		["--older-than", " "],
	]) {
		assert.throws(() => parseWorkflowPruneArgs(args), JSON.stringify(args));
		await assert.rejects(
			pruneAction({ cwd }, { argv: args }),
			JSON.stringify(args),
		);
	}
	for (const value of ["9007199254740991", "0"])
		assert.equal(
			(await pruneAction({ cwd }, { argv: ["--keep", value] })).outcome,
			"success",
		);
});

// ---- supervise (surface-regressions, review-core-fixes, unlimited-supervisor) ----

test("retained supervise parser rejects invalid numeric and unknown options", () => {
	for (const args of [
		["--all", "--poll-ms"],
		["--all", "--max-runtime-ms", "garbage"],
		["--all", "--max-runtime-ms", "Infinity"],
		["--all", "--poll-ms", "1.5"],
		["--all", "--poll-ms", "-1"],
		["--all", "--poll-ms", ""],
		["--all", "workflow_x"],
		["--all", "--poll-ms", "250", "--poll-ms", "300"],
		["--all", "--max-runtime-ms", "1000", "--max-runtime-ms", "2000"],
	])
		assert.throws(
			() => parseSuperviseArgs(args),
			/requires|argument|exclusive|Duplicate/i,
		);
});

test("public CLI rejects invalid numeric and unknown options before store access", () => {
	const cwd = scratch("cli-options");
	for (const args of [
		["list", "--limit", "9007199254740992"],
		["list", "--offset", " "],
		["status", "workflow_x", "--typo"],
		["run", "spec.json", "task", "--timeout", "soon"],
		["resume", "workflow_x", "--timeout", "1s", "--detach"],
	]) {
		const result = cli(cwd, args);
		assert.equal(result.status, 2, args.join(" "));
		assert.match(
			result.stderr,
			/requires|argument|option|cannot|exclusive|Duplicate/i,
		);
	}
});

async function localRun(
	cwd,
	behavior = 'throw new Error("local failure")',
	dynamic = false,
) {
	const specPath = join(cwd, "spec.json");
	await writeFile(
		join(cwd, "helper.mjs"),
		`export default async()=>{${behavior}}`,
	);
	const spec = parseWorkflow({
		schemaVersion: 1,
		name: "local-only",
		artifactGraph: {
			stages: [
				dynamic
					? {
							id: "fixture",
							type: "dynamic",
							dynamic: {
								uses: "./helper.mjs",
							},
						}
					: { id: "fixture", support: { uses: "./helper.mjs" } },
			],
		},
	});
	await writeFile(specPath, JSON.stringify(spec));
	const compiled = await compileWorkflow(spec, {
		cwd,
		specPath,
		task: "local support only",
	});
	const { run } = await store.createWorkflowRunRecord(cwd, compiled, specPath);
	await store.writeStaticRunArtifacts(cwd, run, compiled, spec);
	await store.writeRunRecord(cwd, run);
	return run;
}

test("retained superviseAction reports scheduler failures", async () => {
	const cwd = scratch("supervise-failed");
	const run = await localRun(cwd);
	const result = await superviseAction(
		{ cwd },
		{ all: true, maxRuntimeMs: 5000 },
	);
	assert.equal((await store.readRunRecord(cwd, run.runId)).status, "failed");
	assert.equal(result.ok, false, result.text);
});

test("retained superviseAction reports blocked runs; mixed failure takes precedence", async () => {
	const cwd = scratch("supervise-blocked");
	const run = await localRun(
		cwd,
		'return {status: "blocked", blockers: ["external access unavailable"]}',
		true,
	);
	const result = await superviseAction(
		{ cwd },
		{ all: true, maxRuntimeMs: 5000 },
	);
	assert.equal((await store.readRunRecord(cwd, run.runId)).status, "blocked");
	// Changed (WP11a): blocked exits 1 (was 2); the structured result keeps "blocked".
	assert.equal(result.ok, false, result.text);
	const blockedAgain = scratch("supervise-blocked-api");
	await localRun(
		blockedAgain,
		'return {status: "blocked", blockers: ["external access unavailable"]}',
		true,
	);
	assert.equal(
		(
			await superviseAction(
				{ cwd: blockedAgain },
				{ all: true, maxRuntimeMs: 5000 },
			)
		).data.result,
		"blocked",
	);
	const mixed = scratch("supervise-mixed");
	await localRun(
		mixed,
		'return {status: "blocked", blockers: ["external access unavailable"]}',
		true,
	);
	await localRun(mixed);
	assert.equal(
		(await superviseAction({ cwd: mixed }, { all: true, maxRuntimeMs: 5000 }))
			.data.result,
		"failed",
	);
	const mixedApi = scratch("supervise-mixed-api");
	await localRun(
		mixedApi,
		'return {status: "blocked", blockers: ["external access unavailable"]}',
		true,
	);
	await localRun(mixedApi);
	assert.equal(
		(
			await superviseAction(
				{ cwd: mixedApi },
				{ all: true, maxRuntimeMs: 5000 },
			)
		).data.result,
		"failed",
	);
});

test("supervise completed/empty batches succeed and historical failures do not contaminate later batches", async () => {
	const cwd = scratch("supervise-batches");
	assert.equal((await superviseAction({ cwd }, { all: true })).ok, true);
	await localRun(cwd);
	assert.equal((await superviseAction({ cwd }, { all: true })).ok, false);
	await localRun(cwd, 'return {control:{},analysis:"done",refs:[]}');
	const result = await superviseAction(
		{ cwd },
		{ all: true, maxRuntimeMs: 5000 },
	);
	assert.equal(result.ok, true, result.text);
});

for (const [name, rounds, maxRuntimeMs, expected] of [
	["finite default retains supervisor deadline", 2, undefined, "timeout"],
	[
		"unlimited loop removes implicit supervisor deadline",
		null,
		undefined,
		"completed",
	],
	[
		"explicit zero removes finite workflow supervisor deadline",
		2,
		0,
		"completed",
	],
	[
		"explicit finite supervisor override still applies to unlimited loop",
		null,
		1000,
		"timeout",
	],
])
	test(name, async () => {
		const cwd = scratch("unlimited-supervisor");
		const run = await localRun(
			cwd,
			'return {control:{},analysis:"done",refs:[]}',
		);
		await writeFile(
			store.compiledWorkflowPath(cwd, run.runId),
			JSON.stringify({
				stages: [{ id: "trials", type: "loop", maxRounds: rounds }],
			}),
		);
		// Advance only this supervisor's clock beyond the former four-hour cutoff per reading.
		let clock = 0;
		let calls = 0;
		const lines = [];
		const result = await superviseAction(
			{ cwd },
			{
				runId: run.runId,
				pollMs: 250,
				...(maxRuntimeMs === undefined ? {} : { maxRuntimeMs }),
				onLog: (line) => lines.push(line),
				testHooks: {
					now: () => ++clock * 18_000_000,
					sleep: async () => undefined,
					schedule: async () => {
						if (++calls !== 2) return;
						const file = store.workflowRunPath(cwd, run.runId);
						const record = JSON.parse(readFileSync(file, "utf8"));
						for (const task of record.tasks) {
							task.status = "completed";
							task.statusDetail = "completed";
						}
						record.status = "completed";
						writeFileSync(file, JSON.stringify(record));
					},
				},
			},
		);
		assert.equal(result.data.result, expected, lines.join("\n"));
		if (expected === "completed") {
			assert.match(lines[0], /runtime unlimited/);
			assert.match(lines.at(-1), new RegExp(`done: ${run.runId} completed`));
		} else assert.match(lines.at(-1), /giving up after --max-runtime-ms/);
	});

// ---- list paging (review-core-fixes IR1-09) ----

test("IR1-09 actual long-path catalog pages bound serialized content AND details and recover all rows", async (t) => {
	const cwd = scratch("ir109");
	let agentRoot = scratch("ir109-agent");
	// Linux supports paths >3KB; Darwin has a smaller PATH_MAX. The same test runs on both.
	for (let i = 0; i < (process.platform === "linux" ? 30 : 5); i++)
		agentRoot = join(agentRoot, `${i}-${"d".repeat(96)}`);
	const workflows = join(agentRoot, "workflows");
	await mkdir(workflows, { recursive: true });
	// The user workflow root ($AGENT_WORKFLOW_HOME/workflows); Pi's directory is no longer read.
	const previous = process.env.AGENT_WORKFLOW_HOME;
	process.env.AGENT_WORKFLOW_HOME = agentRoot;
	t.after(() => {
		if (previous === undefined) delete process.env.AGENT_WORKFLOW_HOME;
		else process.env.AGENT_WORKFLOW_HOME = previous;
	});
	const paths = new Set();
	for (let i = 0; i < 35; i++) {
		const stem = `longcatalog-${String(i).padStart(3, "0")}-${"x".repeat(230)}`;
		const path = join(workflows, `${stem}.json`);
		paths.add(path);
		await writeFile(
			path,
			JSON.stringify({
				schemaVersion: 1,
				name: stem,
				description: "D".repeat(100000),
				defaults: {
					agent: `agent-${"a".repeat(120)}`,
					readOnly: true,
					tools: ["read"],
				},
				artifactGraph: {
					stages: [{ id: "one", type: "single", prompt: "Work." }],
				},
			}),
		);
	}
	let offset = 0;
	const seen = new Set();
	do {
		const result = await listWorkflowsAction(
			{ cwd },
			{ query: "longcatalog-", offset, limit: 20 },
		);
		for (const value of [result.text, result.data]) {
			const serialized = JSON.stringify(value);
			assert.ok(
				Buffer.byteLength(serialized) <= 50 * 1024,
				`${Buffer.byteLength(serialized)} bytes`,
			);
			assert.ok(serialized.split("\n").length <= 2000);
		}
		assert.ok(result.text.split("\n").length <= 2000);
		assert.ok(result.data.workflows.length > 0);
		assert.equal(result.data.total, 35);
		for (const row of result.data.workflows) {
			assert.ok(paths.has(row.specPath));
			assert.ok(!seen.has(row.specPath));
			seen.add(row.specPath);
		}
		if (result.data.nextOffset !== undefined)
			assert.equal(
				result.data.nextOffset,
				offset + result.data.workflows.length,
			);
		offset = result.data.nextOffset;
	} while (offset !== undefined);
	assert.equal(seen.size, 35);
});

test("workflow_list execution bounds huge metadata and provides actionable continuation", async (t) => {
	const cwd = scratch("list-bounds");
	const previousHome = process.env.AGENT_WORKFLOW_HOME;
	process.env.AGENT_WORKFLOW_HOME = join(cwd, "home");
	t.after(() => {
		if (previousHome === undefined) delete process.env.AGENT_WORKFLOW_HOME;
		else process.env.AGENT_WORKFLOW_HOME = previousHome;
	});
	await mkdir(join(cwd, "workflows"), { recursive: true });
	for (let i = 0; i < 80; i++)
		await writeFile(
			join(cwd, "workflows", `catalog-${i}.json`),
			JSON.stringify({
				schemaVersion: 1,
				name: `catalog-${i}`,
				description: "X".repeat(100000),
				artifactGraph: {
					stages: [{ id: "fixture", support: { uses: "./helper.mjs" } }],
				},
			}),
		);
	for (const params of [
		{ offset: -1, limit: 20 },
		{ offset: null, limit: 20 },
		{ limit: Number.POSITIVE_INFINITY },
		{ limit: 0 },
		{ limit: 21 },
		{ query: 42, limit: 20 },
	])
		await assert.rejects(() => listWorkflowsAction({ cwd }, params), /list/);
	const result = await listWorkflowsAction({ cwd }, { limit: 20 });
	const text = result.text;
	assert.match(text, /catalog-/);
	assert.ok(result.data.workflows.length > 0);
	assert.ok(Buffer.byteLength(text) <= 50 * 1024);
	assert.ok(text.split("\n").length <= 2000);
	assert.match(text, /omitted/i);
	assert.match(text, /offset|query|read .*spec/i);
	const next = await listWorkflowsAction(
		{ cwd },
		{ offset: result.data.nextOffset, query: "catalog-", limit: 20 },
	);
	assert.ok(next.data.workflows.length > 0);
	assert.notEqual(next.data.workflows[0].name, result.data.workflows[0].name);
});
