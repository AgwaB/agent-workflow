// test-tier: integration
// The claim gate inside real runs (no model): the task given at launch names a
// file outside the run folder; the task a controller writes for a nested run
// does not. Synthetic data only.
import assert from "node:assert/strict";
import {
	cp,
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { workflowFixtureDescriptor } from "../helpers/workflow-executor-fixture.mjs";

const core = await import("../../dist/core/index.js");
const engine = await import("../../dist/core/engine.js");
const { readDynamicEvents } = await import("../../dist/core/dynamic-events.js");

const HELPERS = fileURLToPath(
	new URL("../../workflows/deep-research/helpers", import.meta.url),
);

test("the launch task names a file; a nested run's task does not", async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "aw-named-run-")));
	const cwd = join(root, "project");
	const notes = join(root, "out", "notes.md");
	const results = join(root, "results");
	const agents = join(cwd, ".agent-workflow", "agents");
	for (const dir of [agents, results, join(root, "out")])
		await mkdir(dir, { recursive: true });
	await writeFile(
		join(agents, "reader.md"),
		"---\nname: reader\ndescription: reads and reports\ntools: read\n---\nYou report.\n",
	);
	await writeFile(notes, "line one\nline two states the fact\n");

	const child = join(cwd, "child");
	await cp(HELPERS, join(child, "helpers"), { recursive: true });
	// The gate with the context the engine really passes to a helper.
	await writeFile(
		join(child, "helpers", "audit.mjs"),
		`import { writeFileSync } from "node:fs";
import claimGate from "./claim-evidence-gate.mjs";
export default async function audit({ context }) {
	const { sourceStatuses, ...rest } = context;
	const file = ${JSON.stringify(notes)};
	const { auditedClaims: [claim] } = await claimGate({
		sources: {
			"sanitize-claims": { claimInventory: { verificationCandidates: [{ id: "c", claim: "x", sourceRefs: [file] }] } },
			"verify-claims": { id: "c", status: "verified", evidence: [{ file, lineStart: 2, quote: "line two states the fact" }] },
		},
		context: rest,
	});
	writeFileSync(${JSON.stringify(results)} + "/" + context.runId + ".json", JSON.stringify({
		status: claim.status, reason: claim.localQuoteGate[0].reason ?? null, task: context.runtimeTask,
	}));
	return { schema: "audit-v1", digest: "audited" };
}
`,
	);
	const spec = (name, stage) =>
		JSON.stringify({
			schemaVersion: 1,
			name,
			defaults: { agent: "reader", readOnly: true, tools: ["read"] },
			artifactGraph: { stages: [stage] },
		});
	await writeFile(
		join(child, "spec.json"),
		spec("child", { id: "audit", support: { uses: "./helpers/audit.mjs" } }),
	);
	await writeFile(
		join(cwd, "controller.mjs"),
		`export default async (ctx) => {
	const nested = await ctx.workflow("child", { task: ${JSON.stringify(`Read ${notes}`)} });
	return { control: { digest: "done", nested } };
};
`,
	);
	await writeFile(
		join(cwd, "spec.json"),
		spec("parent", {
			id: "parent",
			type: "dynamic",
			dynamic: {
				uses: "./controller.mjs",
				budget: { maxNestedWorkflowDepth: 1 },
				workflows: { child: { uses: "./child/spec.json" } },
			},
		}),
	);

	const id = "wf-named-files";
	const unregister = core.registerWorkflowExecutor(
		workflowFixtureDescriptor({ id, effectLog: join(root, "effects.jsonl") }),
	);
	t.after(async () => {
		unregister();
		await rm(root, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	});
	const run = async (specPath, task) => {
		const started = await engine.runWorkflowSpec(specPath, cwd, {
			task,
			executor: id,
		});
		const done = await engine.waitForRun(cwd, started.runId, 90_000);
		assert.equal(done.status, "completed");
		return done.runId;
	};
	const result = async (runId) =>
		JSON.parse(await readFile(join(results, `${runId}.json`), "utf8"));

	const task = `Read ${notes}`;
	const direct = await run(join(child, "spec.json"), task);
	assert.deepEqual(await result(direct), {
		status: "verified",
		reason: null,
		task,
	});

	const parent = await run(join(cwd, "spec.json"), "Check the notes.");
	const events = await readDynamicEvents(cwd, parent);
	const nested = events.find((event) => event.type === "workflow.started")
		.payload.runId;
	assert.deepEqual(await result(nested), {
		status: "partially_supported",
		reason: "path escapes workflow cwd",
		task,
	});
});
