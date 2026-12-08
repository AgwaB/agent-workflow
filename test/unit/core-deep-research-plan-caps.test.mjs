// 2026-11-30: a depth=max deep-research plan failed with `$.factSlots: array length must be <= 64`.
// The cap was only in the control schema, so the planner could not know it. The plan prompt must state
// the schema's own factSlots cap, in every bundled deep-research spec.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { compileWorkflow } from "../../dist/core/compiler.js";
import { loadWorkflowSpec } from "../../dist/core/schema.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

for (const name of ["spec.json", "tiered-verification.spec.json"]) {
	test(`deep-research ${name}: the plan prompt states the schema's factSlots cap`, async () => {
		const specPath = join(repoRoot, "workflows/deep-research", name);
		const loaded = await loadWorkflowSpec(specPath, repoRoot);
		const plan = loaded.spec.artifactGraph.stages.find(
			(stage) => stage.id === "plan",
		);
		const schema = JSON.parse(
			await readFile(
				join(dirname(specPath), plan.output.controlSchema),
				"utf8",
			),
		);
		const cap = schema.properties.factSlots.maxItems;
		assert.equal(typeof cap, "number");
		const compiled = await compileWorkflow(loaded.spec, {
			cwd: repoRoot,
			specPath,
			task: "Compare many vendors across many dimensions.",
			inputs: { depth: "max" },
		});
		const prompt = compiled.tasks.find(
			(task) => task.stageId === "plan",
		).compiledPrompt;
		assert.ok(
			prompt.includes(`at most ${cap} factSlots in total`),
			`plan prompt must state the factSlots cap of ${cap}`,
		);
	});
}
