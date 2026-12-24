// `pinEffort`: a stage keeps its own effort against every value that covers several stages (`--effort`, a role, the
// project's "All tasks"). Only the user's saved setting for that very stage beats it. deep-research's `retranslate`
// (short translations, no tools) uses it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseArtifactGraphWorkflowSpec } from "../../dist/core/artifact-graph-schema.js";
import { compileWorkflow } from "../../dist/core/compiler.js";
import { applyWorkflowExecutionProfile } from "../../dist/core/execution-profile.js";
import { resolveExecutorEffort } from "../../dist/core/executor-model-id.js";
import { resolveRunExecutorSelection } from "../../dist/core/executor-registry.js";
import {
	planRoleExecution,
	workflowRoleLayers,
} from "../../dist/core/role-execution.js";
import { loadWorkflowSpec } from "../../dist/core/schema.js";

const cwd = process.cwd();
const EFFORTS = [undefined, "low", "high", "xhigh", "max"];
const DEEP_RESEARCH = [
	"workflows/deep-research/spec.json",
	"workflows/deep-research/tiered-verification.spec.json",
];

/** The role plan of a launch, in the engine's order, without probes or a run. */
function planned(authored, options = {}) {
	const applied = applyWorkflowExecutionProfile(authored, options.profile);
	const executor = resolveRunExecutorSelection({
		runFlag: options.executor ?? "pi",
	});
	return planRoleExecution({
		spec: applied.spec,
		executor,
		layers: workflowRoleLayers({
			spec: authored,
			...(options.profile ? { executionProfile: options.profile } : {}),
			...(options.roles
				? { userProfile: { name: "saved", roles: options.roles } }
				: {}),
		}),
		...(options.settings ? { projectSettings: options.settings } : {}),
	});
}

async function compile(authored, options = {}) {
	const plan = planned(authored, options);
	return compileWorkflow(plan.spec, {
		cwd,
		...(options.specPath ? { specPath: options.specPath } : {}),
		metadataOnly: true, // no warning scans
		task: "Compare two invented ferries.",
		runExecutor: plan.executor.id,
		...(options.effort ? { runtimeOverrides: { effort: options.effort } } : {}),
	});
}

const efforts = (compiled) =>
	Object.fromEntries(
		compiled.tasks
			.filter((task) => task.kind !== "support")
			.map((task) => [task.id, task.runtime.effort]),
	);

const models = (compiled) =>
	Object.fromEntries(
		compiled.tasks.map((task) => [task.id, task.runtime.model]),
	);

function withoutPins(spec) {
	return JSON.parse(
		JSON.stringify(spec, (key, value) =>
			key === "pinEffort" ? undefined : value,
		),
	);
}

const ROLES = {
	default: { model: "role-model", effort: "medium" },
	synthesis: { model: "role-model", effort: "high" },
	verification: { effort: "max" },
};
const SHARED = [
	{ roles: ROLES },
	{ settings: { defaults: { executor: "pi", effort: "xhigh" } } },
	{ roles: ROLES, settings: { defaults: { executor: "pi", effort: "xhigh" } } },
];

test("deep-research: retranslate runs at low whatever covers several stages; every other stage follows it", async () => {
	for (const path of DEEP_RESEARCH) {
		const { spec, specPath } = await loadWorkflowSpec(path, cwd);
		// Every declared profile alone, then every shared value under the default profile.
		const cases = [
			...[undefined, ...Object.keys(spec.executionProfiles ?? {})].map(
				(profile) => ({ profile }),
			),
			...SHARED.map((shared) => ({
				...shared,
				profile: spec.defaultExecutionProfile,
			})),
		];
		for (const shared of cases) {
			for (const effort of EFFORTS) {
				const options = { ...shared, effort, specPath };
				const label = JSON.stringify({ path, ...shared, effort });
				const pinned = await compile(spec, options);
				const unpinned = await compile(withoutPins(spec), options);
				const { "retranslate.item": retranslate, ...others } = efforts(pinned);
				const { "retranslate.item": lifted, ...expected } = efforts(unpinned);
				assert.equal(retranslate, "low", label);
				assert.equal(
					lifted,
					effort ??
						shared.settings?.defaults.effort ??
						shared.roles?.synthesis.effort ??
						"low",
					label,
				);
				assert.ok(Object.keys(others).length >= 5, label);
				assert.deepEqual(others, expected, label);
				// Only the effort is pinned: the model follows the role as before.
				assert.deepEqual(models(pinned), models(unpinned), label);
				if (shared.roles)
					assert.equal(models(pinned)["retranslate.item"], "role-model", label);
			}
		}
	}
});

test("deep-research: low is each executor's own low for retranslate", async () => {
	const { spec, specPath } = await loadWorkflowSpec(DEEP_RESEARCH[0], cwd);
	for (const executor of ["pi", "codex", "claude", "antigravity"]) {
		const compiled = await compile(spec, {
			executor,
			effort: "xhigh",
			profile: "medium",
			specPath,
		});
		assert.deepEqual(
			resolveExecutorEffort(executor, efforts(compiled)["retranslate.item"]),
			{ value: "low", changed: false },
			executor,
		);
	}
});

const stage = (id, extra = {}) => ({
	id,
	type: "single",
	profileRole: "synthesis",
	prompt: "Describe an invented harbour.",
	...extra,
});
const graph = (stages) => ({
	schemaVersion: 1,
	name: "pin-effort",
	defaults: { agent: "researcher", tools: ["read"], readOnly: true },
	artifactGraph: { stages },
});
const PINNED = graph([
	stage("write", { effort: "medium" }),
	stage("translate", { effort: "low", pinEffort: true, from: "write" }),
]);

test("the pin beats values shared by several stages; the stage's own saved effort beats the pin", async () => {
	const all = { executor: "pi", effort: "high" };
	const slot = (value) => ({ translate: { executor: "pi", ...value } });
	const roles = {
		default: { effort: "high" },
		synthesis: { effort: "high" },
	};
	// [settings, the unpinned stage without a run-wide effort, the pinned stage]
	for (const [settings, write, translate] of [
		[{}, "medium", "low"],
		[{ roles }, "high", "low"],
		[{ roles: { "agent:researcher": { effort: "max" } } }, "max", "low"],
		[{ settings: { defaults: all } }, "high", "low"],
		[{ roles, settings: { defaults: all } }, "high", "low"],
		[{ settings: { slots: slot({ effort: "minimal" }) } }, "medium", "minimal"],
		[
			{
				roles,
				settings: { defaults: all, slots: slot({ effort: "minimal" }) },
			},
			"high",
			"minimal",
		],
		// A saved setting without an effort (what a dashboard preset writes for a pinned stage) says nothing about it.
		[
			{ roles, settings: { defaults: all, slots: slot({ model: "m" }) } },
			"high",
			"low",
		],
	]) {
		for (const effort of [undefined, "low", "xhigh", "max"]) {
			assert.deepEqual(
				efforts(await compile(PINNED, { ...settings, effort })),
				{ "write.main": effort ?? write, "translate.main": translate },
				JSON.stringify({ ...settings, effort }),
			);
		}
	}
});

test("a declared profile's override for the stage is its own effort; the profile's roles are not", async () => {
	const spec = {
		...structuredClone(PINNED),
		executionProfiles: { plain: {}, deep: { translate: { effort: "medium" } } },
		executionProfileRoles: {
			plain: { synthesis: { effort: "high" } },
			deep: { synthesis: { effort: "high" } },
		},
	};
	for (const [profile, expected] of [
		["plain", "low"],
		["deep", "medium"],
	])
		for (const effort of [undefined, "xhigh"])
			assert.deepEqual(
				efforts(await compile(spec, { profile, effort })),
				{ "write.main": effort ?? "high", "translate.main": expected },
				`${profile} ${effort}`,
			);
});

test("the launch notes name the effort a pinned stage did not take, and only then", () => {
	const warnings = (options) =>
		planned(PINNED, options).roleExecution.warnings ?? [];
	const all = (effort) => ({ defaults: { executor: "pi", effort } });
	const note = (effort) => [
		`translate: runs at effort low, not ${effort} (pinEffort)`,
	];
	assert.deepEqual(
		warnings({ roles: { synthesis: { effort: "high" } } }),
		note("high"),
	);
	assert.deepEqual(warnings({ settings: all("xhigh") }), note("xhigh"));
	assert.deepEqual(warnings({ settings: all("low") }), []);
	assert.deepEqual(warnings({}), []);
	assert.deepEqual(
		warnings({
			settings: {
				...all("xhigh"),
				slots: { translate: { executor: "pi", effort: "medium" } },
			},
		}),
		[],
	);
});

test("the pin covers each.effort and stages inside dag and loop containers", async () => {
	const spec = graph([
		{
			id: "box",
			type: "dag",
			stages: [stage("inner", { effort: "low", pinEffort: true })],
		},
		{
			id: "items",
			type: "foreach",
			profileRole: "synthesis",
			from: { source: "box", path: "$.items" },
			effort: "high",
			pinEffort: true,
			each: { prompt: "Name ${item}.", effort: "minimal" },
		},
		{
			id: "rounds",
			type: "loop",
			maxRounds: 2,
			until: { stage: "check", path: "$.done", equals: true },
			stages: [stage("check", { effort: "low", pinEffort: true })],
		},
	]);
	const compiled = await compile(spec, { effort: "max" });
	const levels = efforts(compiled);
	assert.equal(levels["box.inner.main"], "low");
	assert.equal(levels["items.item"], "minimal");
	const [round] = compiled.stages.find(
		(record) => record.id === "rounds",
	).childTemplates;
	assert.equal(round.runtime.effort, "low");
	assert.deepEqual(compiled.notices, [
		'stage box.inner runs at effort "low", not the run-wide "max" (pinEffort)',
		'stage items runs at effort "minimal", not the run-wide "max" (pinEffort)',
		'stage rounds.check runs at effort "low", not the run-wide "max" (pinEffort)',
	]);
	assert.equal(
		(await compile(PINNED, { effort: "low" })).notices,
		undefined,
		"nothing to say when both are the same",
	);
});

test("pinEffort is a boolean on a single, foreach or reduce stage that sets an effort", () => {
	const issues = (value) => {
		try {
			parseArtifactGraphWorkflowSpec(value);
			return [];
		} catch (error) {
			return error.issues
				.filter((issue) => issue.path.endsWith(".pinEffort"))
				.map((issue) => `${issue.path}: ${issue.message}`);
		}
	};
	const at = "$.artifactGraph.stages[0].pinEffort";
	const only =
		"is only valid on single/foreach/reduce stages, not support/dynamic/dag/loop stages";
	assert.deepEqual(issues(PINNED), []);
	assert.deepEqual(issues(graph([stage("a", { pinEffort: false })])), []);
	assert.deepEqual(
		issues(graph([stage("a", { effort: "low", pinEffort: "low" })])),
		[`${at}: must be a boolean`],
	);
	assert.deepEqual(issues(graph([stage("a", { pinEffort: true })])), [
		`${at}: needs an effort on the same stage`,
	]);
	assert.deepEqual(
		issues(
			graph([
				{ id: "box", type: "dag", pinEffort: true, stages: [stage("a")] },
			]),
		),
		[`${at}: ${only}`],
	);
	assert.deepEqual(
		issues(
			graph([{ id: "code", support: { uses: "./x.mjs" }, pinEffort: true }]),
		),
		[`${at}: ${only}`],
	);
});
