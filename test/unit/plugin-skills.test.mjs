// New in agent-workflow (WP14/WP15): the skills shipped in the Claude Code / Codex plugin. Every
// skill is present with valid front matter, the tool names they use exist on the host MCP server,
// the agent-workflow skill covers every tool and the 45 s wait cap, no Pi-only names survive the
// adaptation, and every `../../reference/…` path a skill names exists in the plugin.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import * as plugins from "../../tools/release/plugins.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const pluginDir = join(root, plugins.PLUGIN_DIR);
const hostServer = await import("../../dist/mcp/host-server/index.js");
const hostApi = await import("../../dist/hosts/api.js");
const toolNames = hostServer.HOST_MCP_TOOLS.map((tool) => tool.name);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function skill(name) {
	return readFileSync(join(pluginDir, "skills", name, "SKILL.md"), "utf8");
}

function frontMatter(text) {
	const match = text.match(/^---\n([\s\S]*?)\n---\n/);
	assert.ok(match, "front matter");
	const fields = {};
	for (const line of match[1].split("\n")) {
		const index = line.indexOf(":");
		if (index > 0)
			fields[line.slice(0, index).trim()] = line.slice(index + 1).trim();
	}
	return fields;
}

test("the plugin ships the agent-workflow, workflow-guide and execution-router skills", () => {
	assert.deepEqual([...plugins.PLUGIN_SKILLS].sort(), [
		"agent-workflow",
		"aw",
		"execution-router",
		"workflow-guide",
	]);
	for (const name of plugins.PLUGIN_SKILLS) {
		const fields = frontMatter(skill(name));
		assert.equal(fields.name, name);
		assert.ok(fields.description.length > 40, name);
	}
	assert.equal(
		skill("agent-workflow"),
		readFileSync(join(root, "skills/agent-workflow/SKILL.md"), "utf8"),
	);
	assert.ok(
		existsSync(
			join(
				pluginDir,
				"skills/workflow-guide/scaffolds/fixed-inventory/initialize.mjs",
			),
		),
	);
});

test("skill tool names are the host MCP server's tools", () => {
	assert.deepEqual([...toolNames].sort(), [
		"workflow_agents",
		// Auto starts the top recommendation without asking.
		"workflow_auto",
		// 2026-10-30: the launch preflight without a run.
		"workflow_check",
		"workflow_dashboard",
		"workflow_doctor",
		"workflow_dynamic",
		"workflow_inspect",
		"workflow_list",
		"workflow_logs",
		"workflow_notices",
		"workflow_profile",
		"workflow_project_settings",
		"workflow_prune",
		"workflow_resume",
		"workflow_roles",
		"workflow_run",
		"workflow_show",
		"workflow_status",
		"workflow_stop",
		"workflow_supervise",
		"workflow_validate",
		"workflow_wait",
	]);
	// `workflow_artifact` is the worker-side artifact tool named in authoring guidance.
	const known = new Set([...toolNames, "workflow_artifact"]);
	for (const name of plugins.PLUGIN_SKILLS) {
		for (const [used] of skill(name).matchAll(/(?<![\w-])workflow_[a-z]+\b/g))
			assert.ok(known.has(used), `${name}: unknown tool ${used}`);
	}
	const main = skill("agent-workflow");
	for (const tool of toolNames)
		assert.match(main, new RegExp(`\`${tool}\``), tool);
	assert.match(
		main,
		new RegExp(
			`Leave \`timeoutMs\` out\\*\\*: .*up to 30 min .*at most ${hostApi.HOST_WAIT_MAX_TIMEOUT_MS / 1000} s per call`,
		),
	);
	assert.match(main, /stillRunning/);
	assert.match(main, /`free` is the default/);
	// Host-visible names (Claude Code plugin prefix, `mcp add` and Codex form).
	assert.match(
		main,
		new RegExp(
			`mcp__plugin_${plugins.PLUGIN_NAME}_${hostServer.HOST_MCP_SERVER_NAME}__<tool>`,
		),
	);
	assert.match(
		main,
		new RegExp(`mcp__${hostServer.HOST_MCP_SERVER_NAME}__<tool>`),
	);
	// WP18b (live 4b): Codex shows the server name with hyphens as underscores.
	assert.match(
		main,
		new RegExp(
			`mcp__${hostServer.HOST_MCP_SERVER_NAME.replaceAll("-", "_")}__<tool>`,
		),
	);
});

test("plugin skills carry no Pi-only names and the router stays recommendation-only", () => {
	for (const name of plugins.PLUGIN_SKILLS)
		assert.doesNotMatch(skill(name), plugins.PI_ONLY_SKILL_TEXT, name);
	const router = skill("execution-router");
	assert.match(router, /bounded read-only discovery/i);
	assert.match(router, /`workflow_list` tool/);
	assert.match(
		router,
		/Never invoke `workflow_run`, `workflow_dynamic`, `workflow_auto`, `workflow_wait`, `workflow_stop`, `workflow_validate`/,
	);
	assert.match(router, /\*\*No execution performed\.\*\*/);
	const guide = skill("workflow-guide");
	assert.match(guide, /MCP `workflow_validate/);
	assert.match(
		guide,
		new RegExp(
			`npx -y --package=${plugins.PACKAGE_NAME}@${pkg.version.replaceAll(".", "\\.")} agent-workflow`,
		),
	);
});

test("every ../../reference path named by a plugin skill exists", () => {
	let count = 0;
	for (const name of plugins.PLUGIN_SKILLS) {
		const skillDir = join(pluginDir, "skills", name);
		for (const [, path] of skill(name).matchAll(/`(\.\.\/\.\.\/[^`<\s]+)`/g)) {
			count += 1;
			assert.ok(existsSync(join(skillDir, path)), `${name}: ${path}`);
		}
	}
	assert.ok(count >= 6);
	for (const workflow of plugins.REFERENCE_WORKFLOWS)
		assert.equal(
			readFileSync(
				join(pluginDir, "reference/workflows", workflow, "spec.json"),
				"utf8",
			),
			readFileSync(join(root, "workflows", workflow, "spec.json"), "utf8"),
		);
});

test("each workflow guide points to byte-identical, copyable helper sources", () => {
	for (const [guideDir, helperDir] of [
		["skills/workflow-guide", "dist/core/helper-library"],
		["plugins/pi/skills/workflow-guide", "dist/core/helper-library"],
		[
			`${plugins.PLUGIN_DIR}/skills/workflow-guide`,
			`${plugins.PLUGIN_DIR}/reference/helpers`,
		],
	]) {
		const guide = readFileSync(join(root, guideDir, "SKILL.md"), "utf8");
		const path = guide.match(/Copy `([^`]+\/<helper>\.mjs)`/)?.[1];
		assert.ok(path, guideDir);
		assert.ok(Buffer.byteLength(guide) <= 44_000, guideDir);
		for (const helper of [
			"coverage-gate",
			"evidence-gate",
			"evidence-locate",
			"graph-edges",
			"key-normalize",
			"keyed-join",
			"render-report",
		]) {
			const file = `${helper}.mjs`;
			const actual = join(root, guideDir, path.replace("<helper>", helper));
			assert.equal(actual, join(root, helperDir, file));
			assert.deepEqual(
				readFileSync(actual),
				readFileSync(join(root, "src/core/helper-library", file)),
			);
		}
	}
});

test("the adaptation fails loudly when the source skill text changes", () => {
	assert.throws(
		() => plugins.adaptExecutionRouter("unrelated text"),
		/expected source text not found/,
	);
	assert.throws(
		() => plugins.adaptWorkflowGuide("# Workflow Guide\n\nnothing", "0.0.0"),
		/expected source text not found/,
	);
});

test("completion guidance names the wait tool to use after the supervisor limit", () => {
	const fallback =
		"Exception: if no promised message has arrived when you are next active after the supervisor's stated runtime limit (runs with an unlimited loop are exempt), call `workflow_wait {runId}` to continue the run (for MCP, reuse the same `cwd` if supplied; for hook commands, call from the run's project root).";
	const hosts = readFileSync(join(root, "docs/hosts.md"), "utf8");
	for (const text of [
		skill("agent-workflow"),
		readFileSync(join(root, "skills/agent-workflow/SKILL.md"), "utf8"),
		readFileSync(join(root, "docs/usage.md"), "utf8"),
		readFileSync(join(pluginDir, "reference/docs/usage.md"), "utf8"),
	])
		assert.ok(text.includes(fallback));
	assert.equal(hosts.split(fallback).length - 1, 2);
	assert.ok(
		hosts.includes(
			"Exception: if no promised message has arrived when you are next active after the supervisor's stated runtime limit (runs with an unlimited loop are exempt), call `aw_wait {runId}` to continue the run.",
		),
	);
});

// WP39b O6: Claude Code prefixes `UserPromptSubmit` output ("UserPromptSubmit hook success: "), so
// the notify-check line does not start the turn's context; the guidance must say "containing".
test("the completion-check line is described as a line containing agent-workflow:, not starting with it", () => {
	for (const [where, text] of [
		["server instructions", hostServer.HOST_MCP_INSTRUCTIONS],
		["plugin skill", skill("agent-workflow")],
		[
			"source skill",
			readFileSync(join(root, "skills", "agent-workflow", "SKILL.md"), "utf8"),
		],
	]) {
		const flat = text.replace(/\s+/g, " ");
		assert.match(flat, /a line containing [`"]?agent-workflow:/i, where);
		assert.doesNotMatch(flat, /at the start of a later turn/, where);
	}
});

test("fix-loop authoring guidance describes the code tester and model-only loop forcing", async () => {
	const guide = readFileSync(
		join(root, "skills/workflow-guide/SKILL.md"),
		"utf8",
	);
	const manual = readFileSync(join(root, "docs/extending.md"), "utf8");
	for (const text of [
		guide,
		manual,
		skill("workflow-guide"),
		readFileSync(
			join(root, plugins.PI_SKILLS_DIR, "workflow-guide/SKILL.md"),
			"utf8",
		),
	]) {
		assert.match(text, /writer → code test → report/u);
		assert.match(text, /support\.options\.command/u);
		assert.match(text, /Git-derived/u);
		assert.match(text, /model-decided loops/u);
		assert.doesNotMatch(
			text,
			/writer and checker agents|a loop cannot contain a code step/iu,
		);
	}
	assert.ok(Buffer.byteLength(guide) <= 44000);
	const { COMMAND_HELP } = await import("../../dist/hosts/help.js");
	assert.match(COMMAND_HELP.rehearse, /model-decided loops/u);
	assert.doesNotMatch(COMMAND_HELP.rehearse, /every loop's until/u);
});
