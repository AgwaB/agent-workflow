// 2026-12-24: the research-questions control schema caps `sources` (`maxItems`), and answers over the
// cap were rejected and the whole question redone. Both deep-research specs state the same cap in the
// research-questions prompt, read here from the schema (not hard-coded).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dir = join(root, "workflows/deep-research");

test("research-questions prompts state the schema's sources cap and which entries to keep", async () => {
	const schema = JSON.parse(
		await readFile(
			join(dir, "schemas/deep-research-research-questions-control.schema.json"),
			"utf8",
		),
	);
	const cap = schema.properties.sources.maxItems;
	assert.equal(typeof cap, "number");
	for (const file of ["spec.json", "tiered-verification.spec.json"]) {
		const spec = JSON.parse(await readFile(join(dir, file), "utf8"));
		const stage = spec.artifactGraph.stages.find(
			(candidate) => candidate.id === "research-questions",
		);
		assert.ok(stage, file);
		const prompt = stage.each.prompt;
		const stated = [
			...prompt.matchAll(/sources holds at most (\d+) entries/g),
		].map((match) => Number(match[1]));
		assert.deepEqual(stated, [cap], file);
		assert.match(
			prompt,
			/sources holds at most \d+ entries; keep the ones your extractedFacts and claims cite\./,
			file,
		);
	}
});
