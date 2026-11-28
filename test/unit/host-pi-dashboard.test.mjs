// test-tier: integration
import {
	listRegisteredProjects,
	projectId,
} from "../../dist/core/state-location.js";
import { stateDir } from "../helpers/state-dir.mjs";
// WP43b: `/aw dashboard [<run>]` in the Pi host opens the local web dashboard through a one-time
// launch URL handed to the browser only; the note the user sees never carries the session token or
// the launch key. Uses a real dashboard server (discovery on) and a recorder in place of a browser.
import assert from "node:assert/strict";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const ext = await import("../../dist/hosts/pi/extension.js");
const api = await import("../../dist/hosts/api.js");
const { startDashboardServer } = await import(
	"../helpers/dashboard-server.mjs"
);

let root;
before(async () => {
	root = await mkdtemp(join(tmpdir(), "aw-pi-dashboard-"));
});
after(() =>
	rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
);

function fakePi() {
	const commands = new Map();
	return {
		commands,
		tools: new Map(),
		registerCommand: (name, spec) => commands.set(name, spec),
		registerTool: () => {},
		on: () => {},
		events: { on: () => {}, emit: () => {} },
		getModelRegistry: () => ({ getAvailable: () => [] }),
		getThinkingLevel: () => "medium",
	};
}
function fakeCtx(cwd) {
	const notes = [];
	return {
		cwd,
		hasUI: true,
		mode: "rpc",
		model: { provider: "anthropic", id: "claude-test" },
		modelRegistry: { getAvailable: () => [] },
		notes,
		ui: {
			notify: (message, type) => notes.push({ message, type }),
			confirm: async () => true,
			select: async () => undefined,
		},
	};
}

test("/aw dashboard opens a launch URL in the browser (open mode: no credential; --auth: one-time token) and never shows secrets", {
	timeout: 20_000,
}, async (t) => {
	const cwd = join(root, "p1");
	await mkdir(cwd, { recursive: true });
	await mkdir(join(stateDir(cwd), ".agent-workflow"), { recursive: true });
	const log = join(root, "opened.log");
	const recorder = join(root, "browser.sh");
	await writeFile(recorder, `#!/bin/sh\necho "$1" >> ${JSON.stringify(log)}\n`);
	await chmod(recorder, 0o755);
	process.env.AGENT_WORKFLOW_HOME = join(root, "home");
	const env = {
		...process.env,
		AGENT_WORKFLOW_HOME: join(root, "home"),
		BROWSER: recorder,
	};
	// WP43d default (open): the opened URL carries only a launch id and sets no cookie.
	const open = await startDashboardServer({ cwd, env, discovery: true });
	t.after(() => open.close());
	const pi = fakePi();
	ext.createAgentWorkflowPiExtension({ api, env })(pi);
	const command = pi.commands.get("aw");
	// The shared dashboard has never seen this other project, and it has no runs.
	const fresh = join(root, "first-open");
	await mkdir(fresh);
	assert.ok(
		!(await listRegisteredProjects()).some(({ id }) => id === projectId(fresh)),
	);
	const ctx = fakeCtx(fresh);
	await command.handler("dashboard", ctx);
	let openRecorded = "";
	for (let i = 0; i < 30 && !openRecorded; i++) {
		await new Promise((r) => setTimeout(r, 100));
		openRecorded = await readFile(log, "utf8").catch(() => "");
	}
	assert.match(
		openRecorded.trim(),
		new RegExp(
			`^http://127\\.0\\.0\\.1:${open.port}/\\?launch=[A-Za-z0-9_-]{24}&project=[a-z0-9-]+$`,
		),
	);
	const landed = await fetch(openRecorded.trim(), { redirect: "manual" });
	assert.equal(landed.status, 302);
	assert.equal(landed.headers.get("set-cookie"), null);
	assert.equal(landed.headers.get("location"), `/?project=${projectId(fresh)}`);
	const workflows = await fetch(
		new URL(`/api/projects/${projectId(fresh)}/workflows`, openRecorded.trim()),
	);
	assert.equal(workflows.status, 200);
	assert.ok(
		(await workflows.json()).data.workflows.some(
			({ name }) => name === "deep-review",
		),
	);
	const runs = await fetch(
		new URL(`/api/projects/${projectId(fresh)}/runs`, openRecorded.trim()),
	);
	assert.equal(runs.status, 200);
	assert.deepEqual((await runs.json()).runs, []);
	assert.match(ctx.notes.at(-1)?.message ?? "", /Opened the dashboard/);
	await open.close();
	await rm(log, { force: true });
	const server = await startDashboardServer({
		cwd,
		env,
		discovery: true,
		auth: true,
	});
	t.after(() => server.close());
	const authCtx = fakeCtx(cwd);
	await command.handler("dashboard", authCtx);
	// The recorder is a detached shell; give it a moment to write.
	let recorded = "";
	// The BROWSER stand-in writes asynchronously: poll up to 15 s (3 s was too short under load).
	for (let i = 0; i < 150 && !recorded; i++) {
		await new Promise((r) => setTimeout(r, 100));
		recorded = await readFile(log, "utf8").catch(() => "");
	}
	const note = authCtx.notes.at(-1)?.message ?? "";
	assert.match(
		note,
		/Opened the dashboard in your browser \(127\.0\.0\.1:\d+\)\./,
		note,
	);
	assert.doesNotMatch(note, /token=|launchKey/);
	const opened = recorded.trim().split("\n");
	assert.equal(opened.length, 1);
	assert.match(
		opened[0],
		new RegExp(
			`^http://127\\.0\\.0\\.1:${server.port}/\\?token=[A-Za-z0-9_-]{43}&project=[a-z0-9-]+$`,
		),
	);
	assert.notEqual(
		opened[0],
		server.url,
		"a one-time launch token, not the session token",
	);
	const first = await fetch(opened[0], { redirect: "manual" });
	assert.equal(first.status, 302);
	assert.equal(first.headers.get("location"), `/?project=${projectId(cwd)}`);
	assert.equal(
		(await fetch(opened[0], { redirect: "manual" })).status,
		401,
		"single use",
	);
	await command.handler("dashboard a b", ctx);
	assert.match(ctx.notes.at(-1).message, /Usage: \/aw dashboard/);
});
