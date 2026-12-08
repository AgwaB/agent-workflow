// Exercise the registered Pi command, not a second parser or a source-text snapshot.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AW_ACTIONS,
	AW_HELP,
	awArgumentCompletions,
} from "../../dist/hosts/pi/command.js";
import { createAgentWorkflowPiExtension } from "../../dist/hosts/pi/extension.js";
import { fakeCtx, fakePi } from "../helpers/pi-host-fake.mjs";

const ACTIONS = [
	"list",
	"status",
	"dashboard",
	"run",
	"dynamic",
	"auto",
	"stop",
	"resume",
];
const REMOVED = [
	"help",
	"validate",
	"check",
	"roles",
	"agents",
	"profile",
	"show",
	"inspect",
	"logs",
	"prune",
	"notices",
	"new",
	"rehearse",
	"doctor",
	"watch",
	"engine",
	"supervise",
	"notify-check",
	"statusline",
	"host-command",
];

function install() {
	const calls = [];
	const api = new Proxy(
		{},
		{
			get(_target, name) {
				if (name === "registerTestExecutorFromEnv")
					return async () => undefined;
				return async (...args) => {
					calls.push({ name, args });
					throw new Error(`Unexpected host API call: ${String(name)}`);
				};
			},
		},
	);
	const pi = fakePi();
	createAgentWorkflowPiExtension({ api, env: { ...process.env } })(pi);
	return { calls, command: pi.commands.get("aw") };
}

async function invoke(command, args, ctx) {
	if (ctx.hasUI) {
		await command.handler(args, ctx);
		return ctx.notes.at(-1);
	}
	const out = [];
	const err = [];
	const stdout = process.stdout.write;
	const stderr = process.stderr.write;
	process.stdout.write = (chunk) => {
		out.push(String(chunk));
		return true;
	};
	process.stderr.write = (chunk) => {
		err.push(String(chunk));
		return true;
	};
	try {
		await command.handler(args, ctx);
	} finally {
		process.stdout.write = stdout;
		process.stderr.write = stderr;
	}
	return {
		message: (err.length ? err : out).join("").trimEnd(),
		type: err.length ? "error" : "info",
	};
}

test("Pi named actions, root completions and help expose exactly eight commands", () => {
	assert.deepEqual([...AW_ACTIONS].sort(), [...ACTIONS].sort());
	assert.deepEqual(
		[...AW_HELP.matchAll(/^\s+\/aw (\w+)\b/gm)].map((match) => match[1]).sort(),
		[...ACTIONS].sort(),
	);
	const completions = awArgumentCompletions("");
	assert.deepEqual(install().command.getArgumentCompletions(""), completions);
	assert.deepEqual(
		completions.map((item) => item.value).sort(),
		[...ACTIONS].sort(),
	);
	assert.equal(new Set(completions.map((item) => item.value)).size, 8);
	assert.deepEqual(
		completions.map((item) => item.label),
		completions.map((item) => item.value),
	);
	for (const action of REMOVED) {
		assert.equal(awArgumentCompletions(action), null, action);
		assert.doesNotMatch(AW_HELP, new RegExp(`/aw ${action}(?:\\s|$)`), action);
	}
	assert.doesNotMatch(install().command.description, /\/aw help|\bvalidate\b/);
});

test("bare /aw outside the TUI prints help without reading or changing run state", async () => {
	for (const mode of ["rpc", "json"]) {
		const { calls, command } = install();
		const ctx = fakeCtx(process.cwd(), { mode, hasUI: mode === "rpc" });
		const note = await invoke(command, "", ctx);
		assert.equal(note?.message, AW_HELP);
		assert.equal(note?.type, "info");
		assert.deepEqual(calls, []);
	}
});

test("real Pi handler refuses every removed named action in TUI, RPC and no-UI modes", async () => {
	const originalExitCode = process.exitCode;
	try {
		for (const mode of ["tui", "rpc", "json"]) {
			for (const action of REMOVED) {
				const { calls, command } = install();
				const ctx = fakeCtx(process.cwd(), {
					mode,
					hasUI: mode !== "json",
					custom: mode === "tui",
				});
				for (const args of [action, `${action} extra`]) {
					const note = await invoke(command, args, ctx);
					assert.equal(note?.type, "error", `${mode}: ${args}`);
					assert.match(
						note?.message ?? "",
						/Unknown \/aw action/,
						`${mode}: ${args}`,
					);
				}
				assert.ok(
					calls.every((call) => call.name === "statusAction"),
					`${mode}: ${action} cannot dispatch an action`,
				);
				assert.equal(
					ctx.customs.length,
					0,
					"no removed command opens a board or picker",
				);
			}
		}
	} finally {
		process.exitCode = originalExitCode;
	}
});

test("real Pi handler rejects malformed eight-command arguments before invoking the host API", async () => {
	const bad = [
		"list extra",
		"list --bogus",
		"status a b",
		"status --bogus",
		"dashboard a b",
		"dashboard --bogus",
		"stop",
		"stop a b",
		"stop r --bogus",
		"resume",
		"resume a b",
		"resume r --json",
		"run",
		"run wf",
		"dynamic",
		"auto",
	];
	for (const action of ["run wf task", "dynamic task", "auto task"])
		for (const flag of ["--bogus", "--json", "--timeout 1"])
			bad.push(`${action} ${flag}`);
	const { calls, command } = install();
	const ctx = fakeCtx(process.cwd(), { mode: "rpc" });
	for (const args of bad) {
		await command.handler(args, ctx);
		assert.equal(ctx.notes.at(-1)?.type, "error", args);
		assert.match(
			ctx.notes.at(-1)?.message ?? "",
			/Usage:|Missing|Unknown (?:workflow )?option|Unexpected|does not accept/,
			args,
		);
	}
	assert.deepEqual(calls, [], "bad arguments must never reach an action");
});
