import { stateDir } from "../helpers/state-dir.mjs";
// New in agent-workflow (WP19 round 6, stage-2 re-review): the Pi queue-end tombstone directory
// is written and pruned only when it is physically `<cwd>/.agent-workflow/pi-feedback-queue-ends`
// (no symlinked ancestor), and pruning removes only positively identified tombstones and writer
// temp files — never another `.json`. Deferred catch-up deliveries share the five-message
// catch-up cap with immediate ones.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const feedback = await import("../../dist/hosts/pi/feedback.js");
const { readRunRecord, workflowRunPath } = await import(
	"../../dist/core/store.js"
);
const { fakeCtx, fakePi } = await import("../helpers/pi-host-fake.mjs");

const QUEUE_END_SCHEMA = "agent-workflow-pi-feedback-queue-end-v1";
let counter = 0;

async function temp(t, prefix = "aw-wp19r6-") {
	feedback.resetFeedbackDeliveryStateForTests();
	const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), prefix)));
	t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
	return dir;
}

async function runAt(cwd, sessionId = "A") {
	const runId = `workflow_r6_${process.pid}_${++counter}`;
	const dir = join(stateDir(cwd), ".agent-workflow", "workflows", runId);
	await fs.mkdir(dir, { recursive: true });
	const at = new Date().toISOString();
	await fs.writeFile(
		join(dir, "run.json"),
		JSON.stringify({
			runId,
			status: "completed",
			name: "r6 test",
			createdAt: at,
			updatedAt: at,
			tasks: [],
			taskSummary: {
				total: 0,
				completed: 0,
				failed: 0,
				interrupted: 0,
				pending: 0,
				running: 0,
				blocked: 0,
				skipped: 0,
			},
		}),
	);
	await feedback.bindFeedbackAudience(cwd, runId, sessionId, "tool");
	return readRunRecord(cwd, runId);
}

const deliver = (pi, ctx, run) =>
	feedback.deliverCompletion(pi, ctx, run, { triggerTurn: false });

test("a symlinked queue-ends directory: shutdown deletes nothing outside", async (t) => {
	const cwd = await temp(t);
	const outside = await temp(t, "aw-wp19r6-outside-");
	const sentinel = join(outside, "valuable.json");
	await fs.writeFile(sentinel, JSON.stringify({ important: "keep me" }));
	const ctx = fakeCtx(cwd, { sessionId: "A", history: [] });
	const run = await runAt(cwd);
	await deliver(fakePi(), ctx, run);
	await fs.symlink(
		outside,
		join(stateDir(cwd), ".agent-workflow", "pi-feedback-queue-ends"),
	);
	await feedback.endFeedbackQueueLifetime(ctx, "quit");
	assert.equal(
		await fs.readFile(sentinel, "utf8"),
		JSON.stringify({ important: "keep me" }),
	);
	assert.deepEqual(await fs.readdir(outside), ["valuable.json"]);
});

test("a symlinked .agent-workflow ancestor: tombstones never prune outside JSON", async (t) => {
	const cwd = await temp(t);
	const outside = await temp(t, "aw-wp19r6-outside-state-");
	await fs.symlink(outside, join(stateDir(cwd), ".agent-workflow"));
	const dir = join(outside, "pi-feedback-queue-ends");
	await fs.mkdir(dir);
	const sentinel = join(dir, "unrelated.json");
	await fs.writeFile(sentinel, '{"important":true}');
	const ctx = fakeCtx(cwd, { sessionId: "A", history: [] });
	const run = await runAt(cwd);
	await deliver(fakePi(), ctx, run);
	await feedback.endFeedbackQueueLifetime(ctx, "new");
	assert.equal(await fs.readFile(sentinel, "utf8"), '{"important":true}');
});

test("pruning removes only positively identified tombstones, never other JSON", async (t) => {
	const cwd = await temp(t);
	const dir = join(stateDir(cwd), ".agent-workflow", "pi-feedback-queue-ends");
	await fs.mkdir(dir, { recursive: true });
	const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
	// Unrelated files a user (or another tool) put there, including an old, tombstone-named one
	// with foreign content and an unparseable one.
	await fs.writeFile(join(dir, "notes.json"), '{"endedAt":"2000-01-01"}');
	await fs.writeFile(join(dir, "foreign.json"), "not json");
	await fs.writeFile(
		join(dir, "otherlifetime.json"),
		JSON.stringify({ schema: "someone-else", endedAt: longAgo }),
	);
	// A real, expired tombstone of ours.
	await fs.writeFile(
		join(dir, "expiredlifetime.json"),
		JSON.stringify({
			schema: QUEUE_END_SCHEMA,
			queueLifetime: "expiredlifetime",
			endedAt: longAgo,
		}),
	);
	const ctx = fakeCtx(cwd, { sessionId: "A", history: [] });
	const run = await runAt(cwd);
	await deliver(fakePi(), ctx, run);
	await feedback.endFeedbackQueueLifetime(ctx, "quit");
	const names = (await fs.readdir(dir)).sort();
	assert.ok(names.includes("notes.json"), names.join(","));
	assert.ok(names.includes("foreign.json"), names.join(","));
	assert.ok(names.includes("otherlifetime.json"), names.join(","));
	assert.ok(
		!names.includes("expiredlifetime.json"),
		`expired tombstone kept: ${names.join(",")}`,
	);
	// This shutdown's own tombstone was written.
	assert.ok(
		names.some(
			(name) =>
				!["notes.json", "foreign.json", "otherlifetime.json"].includes(name),
		),
		names.join(","),
	);
});

test("a late catch-up adds only the last update and age to the completion message", async (t) => {
	const cwd = await temp(t);
	const run = await runAt(cwd);
	const history = [];
	const pi = fakePi({ history });
	const ctx = fakeCtx(cwd, { sessionId: "A", history });
	const tracker = new feedback.PiRunFeedback(pi, {
		now: () => Date.parse(run.updatedAt) + 4 * 24 * 60 * 60 * 1000,
	});
	t.after(() => tracker.stop());
	const ordinary = await feedback.completionMessage(cwd, run, {
		instruct: false,
	});
	assert.doesNotMatch(ordinary.content, /Last update:|Settled:/);
	await tracker.restore(ctx);
	assert.equal(pi.messages.length, 1);
	const [{ message, options }] = pi.messages;
	const line = `Last update: ${run.updatedAt} (4 days ago)`;
	assert.ok(message.content.split("\n").includes(line));
	assert.equal(message.content.replace(`${line}\n`, ""), ordinary.content);
	assert.deepEqual(options, { triggerTurn: false });
	assert.equal(ctx.notes[0].message, ordinary.notice);
	tracker.stop();
	await tracker.restore(ctx);
	assert.equal(pi.messages.length, 1);
});

test("an ordinary result is dated starting at ten minutes, never for invalid or future updates", async (t) => {
	const cwd = await temp(t);
	const pi = fakePi();
	const ctx = fakeCtx(cwd, { sessionId: "A" });
	const now = Date.parse("2026-12-27T08:00:00Z");
	for (const age of [0, 599_999, 600_000, 600_001, -86_400_000, Number.NaN]) {
		const run = await runAt(cwd);
		run.updatedAt = Number.isNaN(age)
			? "invalid"
			: new Date(now - age).toISOString();
		const ordinary = await feedback.completionMessage(cwd, run, {
			instruct: true,
		});
		assert.equal(
			await feedback.deliverCompletion(pi, ctx, run, {
				triggerTurn: true,
				now,
			}),
			"delivered",
		);
		const { message, options } = pi.messages.at(-1);
		const line = `Last update: ${run.updatedAt} (10 minutes ago)\n`;
		assert.equal(message.content.includes(line), age >= 600_000);
		assert.equal(message.content.replace(line, ""), ordinary.content);
		assert.equal(options.triggerTurn, true);
	}
});

test("restore dates an old block with pending work but not a recent or future result", async (t) => {
	const cwd = await temp(t);
	const now = Date.parse("2026-12-27T08:00:00Z");
	const pi = fakePi();
	const tracker = new feedback.PiRunFeedback(pi, { now: () => now });
	t.after(() => tracker.stop());
	for (const age of [599_999, -86_400_000, 600_000]) {
		const run = await runAt(cwd);
		run.updatedAt = new Date(now - age).toISOString();
		if (age === 600_000) {
			run.tasks = [
				{
					taskId: "approval",
					specId: "approval",
					status: "blocked",
					files: {},
				},
				{ taskId: "work", specId: "work", status: "pending", files: {} },
			];
		}
		await fs.writeFile(workflowRunPath(cwd, run.runId), JSON.stringify(run));
	}
	await tracker.restore(fakeCtx(cwd, { sessionId: "A" }));
	assert.equal(pi.messages.length, 3);
	const [future, recent, blocked] = pi.messages;
	for (const entry of [future, recent])
		assert.doesNotMatch(entry.message.content, /Last update:|Settled:/);
	assert.equal(blocked.message.details.status, "blocked");
	assert.equal(blocked.message.details.taskSummary.pending, 1);
	assert.doesNotMatch(blocked.message.content, /Settled:/);
	assert.ok(
		blocked.message.content.includes(
			"Last update: 2026-12-27T07:50:00.000Z (10 minutes ago)",
		),
	);
});

async function queueForAnotherOwner(cwd, writer, writerCtx, run) {
	assert.equal(await deliver(writer, writerCtx, run), "delivered");
	const file = feedback.feedbackReceiptPath(
		cwd,
		run.runId,
		feedback.feedbackEpoch(run),
	);
	const receipt = JSON.parse(await fs.readFile(file, "utf8"));
	// Sent by another live Pi process into its (still alive) queue.
	await fs.writeFile(
		file,
		JSON.stringify({
			...receipt,
			pid: process.ppid,
			processId: "other-owner",
			host: hostname(),
		}),
	);
}

async function deliverReplacement(t, delay) {
	const cwd = await temp(t);
	const run = await runAt(cwd);
	const ctx = fakeCtx(cwd, { sessionId: "A", history: [] });
	await queueForAnotherOwner(cwd, fakePi(), ctx, run);
	feedback.resetFeedbackDeliveryStateForTests();
	const pi = fakePi();
	let clock = Date.now();
	const tracker = new feedback.PiRunFeedback(pi, { now: () => clock });
	t.after(() => tracker.stop());
	await tracker.restore(ctx);
	assert.equal(pi.messages.length, 0);
	assert.deepEqual(tracker.trackedRunIds(), [run.runId]);
	for (const status of ["running", "completed"]) {
		clock += 60_000;
		const updatedAt = new Date(clock).toISOString();
		const tasks = [{ taskId: "work", specId: "work", status, files: {} }];
		await fs.writeFile(
			workflowRunPath(cwd, run.runId),
			JSON.stringify({ ...run, updatedAt, tasks }),
		);
		if (status === "completed") clock += delay;
		await tracker.tick();
		assert.equal(pi.messages.length, status === "running" ? 0 : 1);
	}
	assert.equal(pi.messages[0].options.triggerTurn, false);
	return pi.messages[0].message.content;
}

test("a deferred catch-up dates only an old replacement epoch", async (t) => {
	assert.doesNotMatch(await deliverReplacement(t, 0), /Last update:|Settled:/);
	assert.match(
		await deliverReplacement(t, 60 * 60_000),
		/^Last update: .+ \(1 hour ago\)$/m,
	);
});

test("deferred catch-up deliveries share the five-message catch-up cap", async (t) => {
	const cwd = await temp(t);
	const writerCtx = fakeCtx(cwd, { sessionId: "A", history: [] });
	const writer = fakePi();
	for (let i = 0; i < 6; i += 1) {
		const run = await runAt(cwd);
		await queueForAnotherOwner(cwd, writer, writerCtx, run);
	}
	feedback.resetFeedbackDeliveryStateForTests();
	const history = [];
	const pi = fakePi({ history });
	const ctx = fakeCtx(cwd, { sessionId: "A", history });
	let clock = Date.now();
	const tracker = new feedback.PiRunFeedback(pi, { now: () => clock });
	t.after(() => tracker.stop());
	await tracker.restore(ctx);
	assert.equal(pi.messages.length, 0);
	clock += 11 * 60_000;
	await tracker.tick();
	assert.ok(
		pi.messages.length <= 5,
		`sent ${pi.messages.length} catch-up messages, limit 5`,
	);
	assert.ok(pi.messages.length >= 1);
	for (const message of pi.messages) {
		assert.notEqual(message.options?.triggerTurn, true);
		assert.match(
			message.message.content,
			/^Last update: .+ \(11 minutes ago\)$/m,
		);
	}
});
