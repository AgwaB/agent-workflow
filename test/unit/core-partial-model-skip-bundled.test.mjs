// test-tier: integration
// agent-workflow 2026-11-23: with every model task failing, the bundled spec-review and deep-research still end in their
// support renderer, and it reads a skipped source like a failed one: the report and verdict are the same bytes as when
// the partial model stage failed. spec-review's candidate-findings (every source failed) is now skipped with a plain
// reason.
// 2026-12-24: deep-research's normalize-claims and final-audit still ran a model after a failed plan, because the support
// helper before each one completed on an empty packet. Those helpers now fail with the plan's failure, so both stages
// are skipped; every run whose plan completed is unchanged.
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stateDir } from "../helpers/state-dir.mjs";
import {
	readFixtureLog,
	workflowFixtureDescriptor,
} from "../helpers/workflow-executor-fixture.mjs";

const core = await import("../../dist/core/index.js");
const engine = await import("../../dist/core/engine.js");
const slots = await import("../../dist/core/launch-slots.js");
const { sampleFromSchema } = await import("../../dist/core/schema-sample.js");

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
let root;
const unregister = [];
before(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "aw-partial-bundled-")));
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
		maxRetries: 10,
		retryDelay: 100,
	});
});

async function runAllFailing(name) {
	const cwd = join(root, name);
	await mkdir(join(cwd, ".agent-workflow"), { recursive: true });
	await cp(join(repo, "workflows", name), join(cwd, "workflow"), {
		recursive: true,
	});
	const effectLog = join(root, `${name}.jsonl`);
	const id = `wf-bundled-${name}`;
	unregister.push(
		core.registerWorkflowExecutor(
			workflowFixtureDescriptor({
				id,
				effectLog,
				failures: { "*": [{ class: "permanent", message: "refused" }] },
				capabilities: {
					webTools: { level: "native", source: "declared" },
				},
			}),
		),
	);
	const started = await engine.runWorkflowSpec(
		join(cwd, "workflow", "spec.json"),
		cwd,
		{ task: "check the bundled renderers", executor: id },
	);
	const run = await engine.waitForRun(cwd, started.runId, 240_000);
	return { cwd, run, effectLog };
}

const bySpec = (run, specId) =>
	run.tasks.find((task) => task.specId === specId);
const summary = (run) =>
	JSON.stringify(
		run.tasks.map((task) => [task.specId, task.status, task.statusDetail]),
	);
const taskFile = (cwd, task, name) =>
	join(dirname(join(stateDir(cwd), task.files.result)), name);

test("spec-review: every model task failing skips candidate-findings and still renders the report and verdict", async () => {
	const { cwd, run, effectLog } = await runAllFailing("spec-review");
	const candidates = bySpec(run, "candidate-findings.main");
	assert.equal(candidates?.status, "skipped", summary(run));
	assert.equal(candidates.statusDetail, "skipped_every_input_failed");
	assert.equal(
		candidates.lastMessage,
		"skipped: every input failed (extract-spec failed, map-implementation failed, inspect-tests failed)",
	);
	assert.equal(
		readFixtureLog(effectLog).some((entry) =>
			JSON.stringify(entry).includes("candidate-findings.main"),
		),
		false,
	);
	// The partition helper counts the skipped source as non-completed, like a failed one.
	const partition = bySpec(run, "partition-findings.main");
	assert.equal(partition?.status, "completed", summary(run));
	const control = JSON.parse(
		await readFile(taskFile(cwd, partition, "control.json"), "utf8"),
	);
	assert.equal(control.sourceStatusSummary.completed, 0);
	assert.ok(
		control.sourceStatusSummary.partialFailures.some(
			(row) => row.stageId === "candidate-findings" && row.status === "skipped",
		),
	);
	// The final renderer declares the review could not finish and still writes the report and verdict.
	const final = bySpec(run, "final.main");
	assert.equal(final?.statusDetail, "support_declared_failed", summary(run));
	const report = await readFile(
		taskFile(cwd, final, "final-report.md"),
		"utf8",
	);
	assert.ok(report.trim().length > 200, "a non-blank report");
	const verdict = JSON.parse(
		await readFile(taskFile(cwd, final, "control.json"), "utf8"),
	);
	assert.ok(verdict && typeof verdict === "object");
});

test("deep-research: every model task failing launches the plan only", async () => {
	const { cwd, run, effectLog } = await runAllFailing("deep-research");
	assertStoppedAfterPlan(
		run,
		effectLog,
		"executor run failed: executor_permanent",
	);
	const final = bySpec(run, "final.main");
	JSON.parse(await readFile(taskFile(cwd, final, "control.json"), "utf8"));
});

/**
 * The specs' model stages behind the plan are skipped, and the run names the plan failure. `why` is what the
 * message gives as its cause; the plan's own status is `failed` unless given.
 */
function assertStoppedAfterPlan(
	run,
	effectLog,
	why,
	{ planStatus = "failed", runStatus = "failed" } = {},
) {
	assert.deepEqual([...new Set(launched(run, effectLog))], ["plan.main"]);
	assert.equal(run.status, runStatus, summary(run));
	assert.equal(bySpec(run, "plan.main").status, planStatus, summary(run));
	assert.equal(
		bySpec(run, "research-questions.item").statusDetail,
		"skipped_after_dependency_failure",
	);
	const reason = `Nothing was researched: the plan stage did not complete (${why})`;
	// A declared reason is cut to 200 characters by the engine.
	const shown =
		reason.length > 200 ? `${reason.slice(0, 199).trimEnd()}…` : reason;
	for (const [specId, statusDetail, lastMessage] of [
		["normalize-input-packet.main", "support_failed", reason],
		["final-audit-packet.main", "support_failed", reason],
		[
			"final.main",
			"support_declared_failed",
			`support declared failed: ${shown}`,
		],
	]) {
		const task = bySpec(run, specId);
		assert.equal(task.status, "failed", summary(run));
		assert.equal(task.statusDetail, statusDetail, summary(run));
		assert.equal(task.lastMessage, lastMessage);
	}
	for (const [specId, inputs] of [
		[
			"normalize-claims.main",
			`plan ${planStatus}, research-questions skipped, normalize-input-packet failed`,
		],
		["final-audit.main", "final-audit-packet failed"],
	]) {
		const task = bySpec(run, specId);
		assert.equal(task.status, "skipped", summary(run));
		assert.equal(task.statusDetail, "skipped_every_input_failed");
		assert.equal(task.lastMessage, `skipped: every input failed (${inputs})`);
	}
}

const launched = (run, effectLog) =>
	readFixtureLog(effectLog)
		.filter((entry) => entry.type === "submit")
		.map(
			(entry) =>
				run.tasks.find((task) => task.taskId === entry.attemptKey.split(":")[2])
					?.specId,
		);

const RESEARCH_SCHEMAS = join(repo, "workflows", "deep-research", "schemas");
async function control(name, fields = {}) {
	const schema = JSON.parse(
		await readFile(
			join(RESEARCH_SCHEMAS, `deep-research-${name}-control.schema.json`),
			"utf8",
		),
	);
	const sample = sampleFromSchema(schema, { arrayItems: 0 });
	assert.equal(sample.valid, true, name);
	return { ...sample.value, ...fields };
}

/** deep-research with synthetic answers: no fact, claim or source; `plan` and `questions` as given per attempt. */
async function runResearch(
	name,
	{ spec = "spec.json", plan, questions, failures, planFailures, mode },
) {
	const cwd = join(root, name);
	await mkdir(join(cwd, ".agent-workflow"), { recursive: true });
	const bundle = join(repo, "workflows", "deep-research");
	await cp(bundle, join(cwd, "workflow"), { recursive: true });
	const { stages } = JSON.parse(
		await readFile(join(bundle, spec), "utf8"),
	).artifactGraph;
	// Task ids are positional: one per stage, then the foreach items in the order they are materialized.
	const idOf = (stageId) =>
		`task-${stages.findIndex((stage) => stage.id === stageId) + 1}`;
	const finalAudit = stages.find((stage) => stage.id === "final-audit");
	const effectLog = join(root, `${name}.jsonl`);
	const id = `wf-research-${name}`;
	unregister.push(
		core.registerWorkflowExecutor(
			workflowFixtureDescriptor({
				id,
				effectLog,
				capabilities: { webTools: { level: "native", source: "declared" } },
				reads: finalAudit.inputPolicy.requiredReads.map(
					({ count: _count, ...read }) => read,
				),
				...(mode ? { mode } : {}),
				failures: {
					[idOf("plan")]: planFailures ?? [],
					...Object.fromEntries(
						(failures ?? []).map((index) => [
							`task-${stages.length + 1 + index}`,
							[{ class: "permanent", message: "refused" }],
						]),
					),
				},
				controlSequence: {
					[idOf("plan")]: plan,
					[idOf("normalize-claims")]: [
						await control("normalize-claims", {
							factSlotCoverage: [
								{
									slotId: "slot-a",
									status: "missing",
									gapReason: "Not found.",
								},
							],
						}),
					],
					[idOf("final-audit")]: [
						await control("final-synthesis-v2", {
							inputIntegrity: { status: "complete" },
						}),
					],
					...Object.fromEntries(
						await Promise.all(
							(questions ?? []).map(async (questionId, index) => [
								`task-${stages.length + 1 + index}`,
								[await control("research-questions", { questionId })],
							]),
						),
					),
				},
			}),
		),
	);
	const started = await engine.runWorkflowSpec(
		join(cwd, "workflow", spec),
		cwd,
		{ task: "check a failed plan", executor: id },
	);
	const run = await engine.waitForRun(cwd, started.runId, 240_000);
	return { cwd, run, effectLog };
}

const planOf = (questions) =>
	control("plan", {
		factSlots: [{ id: "slot-a", label: "A" }],
		researchQuestions: questions.map((id) => ({ id, question: `Ask ${id}` })),
	});

for (const spec of ["spec.json", "tiered-verification.spec.json"])
	test(`deep-research ${spec}: a plan that ends without an answer stops every later model stage, and resume runs them`, async () => {
		const questions = ["rq-001"];
		const { cwd, run, effectLog } = await runResearch(`no-plan-${spec}`, {
			spec,
			plan: ["", await planOf(questions)],
			questions,
		});
		assertStoppedAfterPlan(
			run,
			effectLog,
			"executor produced no final assistant output",
		);
		const status = await engine.formatRunStatus(cwd, run.runId);
		assert.match(
			status,
			/Needs attention:\n {2}• plan\.main [^\n]*\n {4}executor produced no final assistant output\n/u,
		);

		await engine.resumeRun(cwd, run.runId);
		const resumed = await engine.waitForRun(cwd, run.runId, 240_000);
		assert.equal(resumed.status, "completed", summary(resumed));
		assert.deepEqual(launched(resumed, effectLog), [
			"plan.main",
			"plan.main",
			"research-questions.rq-001",
			"normalize-claims.main",
			"final-audit.main",
		]);
	});

test("deep-research: a cancelled plan worker stops every later model stage, and resume runs them", async () => {
	const questions = ["rq-001"];
	const { cwd, run, effectLog } = await runResearch("plan-cancelled", {
		plan: [await planOf(questions)],
		planFailures: [{ class: "cancelled", message: "revoked" }],
		questions,
	});
	// The failed code stages outrank the interrupted plan in the run status.
	assertStoppedAfterPlan(run, effectLog, "executor run was cancelled", {
		planStatus: "interrupted",
	});
	await engine.resumeRun(cwd, run.runId);
	const resumed = await engine.waitForRun(cwd, run.runId, 240_000);
	assert.equal(resumed.status, "completed", summary(resumed));
	assert.deepEqual(launched(resumed, effectLog), [
		"plan.main",
		"plan.main",
		"research-questions.rq-001",
		"normalize-claims.main",
		"final-audit.main",
	]);
});

test("deep-research: a plan whose executor state is unknown stops every later model stage and stays blocked", async () => {
	const { run, effectLog } = await runResearch("plan-unknown", {
		plan: [await planOf(["rq-001"])],
		mode: "crash-after-consume",
	});
	const { lastMessage, statusDetail } = bySpec(run, "plan.main");
	assert.equal(statusDetail, "executor_needs_decision");
	assert.match(lastMessage, /^executor reconcile could not prove whether /u);
	assertStoppedAfterPlan(
		run,
		effectLog,
		lastMessage.replace(/\s+/gu, " ").slice(0, 500),
		{ planStatus: "blocked", runStatus: "blocked" },
	);
});

test("deep-research: a plan whose output stays invalid stops every later model stage without quoting the repair prompt", async () => {
	const { run, effectLog } = await runResearch("plan-invalid", {
		plan: [{ schema: "nope" }],
	});
	assert.match(bySpec(run, "plan.main").lastMessage, /^Validation error: /u);
	assert.equal(launched(run, effectLog).length, 3, "the repair budget");
	assertStoppedAfterPlan(run, effectLog, "its output did not pass validation");
});

for (const [name, questions, failures, status] of [
	["finds nothing", ["rq-001"], [], "completed"],
	["fails for one of two questions", ["rq-001", "rq-002"], [1], "failed"],
	["fails for every question", ["rq-001"], [0], "failed"],
])
	test(`deep-research: with a completed plan, research that ${name} still reaches the later model stages`, async () => {
		const { cwd, run, effectLog } = await runResearch(
			`planned-${questions.length}-${failures.length}`,
			{ plan: [await planOf(questions)], questions, failures },
		);
		assert.deepEqual(
			launched(run, effectLog).sort(),
			[
				"final-audit.main",
				"normalize-claims.main",
				"plan.main",
				...questions.map((id) => `research-questions.${id}`),
			],
			summary(run),
		);
		assert.equal(run.status, status, summary(run));
		for (const [index, questionId] of questions.entries())
			assert.equal(
				bySpec(run, `research-questions.${questionId}`).status,
				failures.includes(index) ? "failed" : "completed",
				summary(run),
			);
		for (const specId of [
			"normalize-input-packet.main",
			"normalize-claims.main",
			"final-audit-packet.main",
			"final-audit.main",
		])
			assert.equal(bySpec(run, specId).status, "completed", summary(run));
		// The render writes the report either way; an unanswered question makes it declare the run failed.
		const final = bySpec(run, "final.main");
		assert.equal(final.status, status, summary(run));
		const report = await readFile(
			taskFile(cwd, final, "final-report.md"),
			"utf8",
		);
		assert.ok(report.trim().length > 200, "a non-blank report");
	});

test("deep-research: a failed plan whose questions were still researched keeps the packet", async () => {
	const { default: normalizeInputPacket } = await import(
		"../../workflows/deep-research/helpers/normalize-input-packet.mjs"
	);
	const context = {
		sourceStatuses: [
			{ source: "plan.main", stageId: "plan", status: "failed" },
			{
				source: "research-questions.rq-001",
				stageId: "research-questions",
				status: "completed",
			},
		],
	};
	const { packet } = await normalizeInputPacket({
		sources: { "research-questions.rq-001": { questionId: "rq-001" } },
		context,
	});
	assert.equal(packet.research.sourceCount, 1);
	await assert.rejects(
		normalizeInputPacket({ sources: {}, context }),
		/^Error: Nothing was researched: the plan stage did not complete$/u,
	);
});
