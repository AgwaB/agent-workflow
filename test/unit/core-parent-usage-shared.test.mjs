import { stateDir } from "../helpers/state-dir.mjs";
// 2026-12-25: a parent message that ends while several runs of its session are tracked was added to
// each of them in full, so their figures added up to more than the session cost. It is divided now.
// Synthetic records; no agent CLI, no model call.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const usage = await import("../../dist/core/workflow-parent-usage.js");
const store = await import("../../dist/core/store.js");

const roots = [];
afterEach(() => usage.resetParentUsageTrackingForTests());
after(async () => {
	for (const root of roots)
		await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const runDir = (cwd, runId) =>
	join(stateDir(cwd), ".agent-workflow", "workflows", runId);

function writeRun(cwd, runId, status) {
	const dir = runDir(cwd, runId);
	mkdirSync(dir, { recursive: true });
	const at = new Date().toISOString();
	writeFileSync(
		join(dir, "run.json"),
		JSON.stringify({
			runId,
			name: "wf",
			type: "workflow",
			createdAt: at,
			updatedAt: at,
			tasks: [
				{
					taskId: "task-1",
					specId: "a",
					status,
					statusDetail: status,
					runtime: {},
					files: {},
				},
			],
		}),
	);
}

async function project(...runIds) {
	const cwd = realpathSync(await mkdtemp(join(tmpdir(), "aw-usage-shared-")));
	roots.push(cwd);
	for (const runId of runIds) writeRun(cwd, runId, "running");
	await store.updateIndex(cwd, runIds);
	return cwd;
}

const record = (cwd, runId) =>
	JSON.parse(readFileSync(join(runDir(cwd, runId), "parent-usage.json")));

const KEYS = [
	"inputTokens",
	"outputTokens",
	"totalTokens",
	"cacheReadInputTokens",
	"cacheCreationInputTokens",
];
let stamp = 0;
/** Token counts that do not divide by two or three. */
function assistant() {
	stamp += 1;
	const [input, output, cacheRead, cacheWrite] = [
		3 + 6 * stamp + 1,
		6 * stamp + 1,
		60_000 * stamp + 5,
		stamp % 2,
	];
	return {
		role: "assistant",
		content: [],
		usage: {
			input,
			output,
			cacheRead,
			cacheWrite,
			totalTokens: input + output + cacheRead + cacheWrite,
			cost: { total: 0.1 * stamp + 0.007 },
		},
		timestamp: stamp,
	};
}

/** The runs' records add up to the messages: tokens exactly, cost within 1e-9. */
function assertAddsUp(records, messages) {
	const sum = (values) => values.reduce((total, value) => total + value, 0);
	const of = {
		inputTokens: (u) => u.input,
		outputTokens: (u) => u.output,
		totalTokens: (u) => u.totalTokens,
		cacheReadInputTokens: (u) => u.cacheRead,
		cacheCreationInputTokens: (u) => u.cacheWrite,
	};
	for (const key of KEYS) {
		for (const r of records)
			assert.ok(Number.isInteger(r[key] ?? 0), `${key} is an integer`);
		assert.equal(
			sum(records.map((r) => r[key] ?? 0)),
			sum(messages.map((m) => of[key](m.usage))),
			key,
		);
	}
	const cost = sum(records.map((r) => r.costUsd ?? 0));
	assert.ok(
		Math.abs(cost - sum(messages.map((m) => m.usage.cost.total))) < 1e-9,
		`cost ${cost}`,
	);
}

test("messages of overlapping runs are divided: two, then three runs, one settling while the others go on", async () => {
	const cwd = await project("workflow_a", "workflow_b", "workflow_c");
	const sent = [];
	const send = async () => {
		sent.push(assistant());
		await usage.recordParentSessionUsage(cwd, sent.at(-1), "session-a");
	};
	usage.beginParentUsageTracking(cwd, "workflow_a", "session-a");
	await send(); // a
	usage.beginParentUsageTracking(cwd, "workflow_b", "session-a");
	await send(); // a, b
	await send(); // a, b
	usage.beginParentUsageTracking(cwd, "workflow_c", "session-a");
	await send(); // a, b, c
	// b settles; the message that ends now is its wrap-up and still a message of a and c.
	writeRun(cwd, "workflow_b", "completed");
	await send(); // a, b, c
	await send(); // a, c
	writeRun(cwd, "workflow_a", "failed");
	writeRun(cwd, "workflow_c", "blocked");
	await send(); // a, c: both wrap-ups
	const outside = assistant();
	await usage.recordParentSessionUsage(cwd, outside, "session-a");

	const [a, b, c] = ["workflow_a", "workflow_b", "workflow_c"].map((runId) =>
		record(cwd, runId),
	);
	assertAddsUp([a, b, c], sent);
	assert.deepEqual(
		[a, b, c].map((r) => [r.assistantMessages, r.sharedMessages]),
		[
			[7, 6],
			[4, 4],
			[4, 4],
		],
	);
	assert.ok(a.completedAt && b.completedAt && c.completedAt);
	assert.equal(new Set([a, b, c].flatMap((r) => r.messageIds)).size, 7);
});

test("a run alone gets whole messages and no shared count", async () => {
	const cwd = await project("workflow_alone");
	const sent = [assistant(), assistant()];
	usage.beginParentUsageTracking(cwd, "workflow_alone", "session-a");
	for (const message of sent)
		await usage.recordParentSessionUsage(cwd, message, "session-a");
	const alone = record(cwd, "workflow_alone");
	assertAddsUp([alone], sent);
	assert.equal(alone.assistantMessages, 2);
	assert.equal("sharedMessages" in alone, false);
});

test("a run that does not count the message takes no part of it", async () => {
	const cwd = await project("workflow_own", "workflow_foreign", "workflow_new");
	// Owned by another session: tracking it here writes nothing.
	usage.beginParentUsageTracking(cwd, "workflow_foreign", "session-b");
	await usage.flushParentUsageTracking(cwd, "session-b", true);
	usage.beginParentUsageTracking(cwd, "workflow_foreign", "session-a");
	usage.beginParentUsageTracking(cwd, "workflow_own", "session-a");
	// Not in the run index any more.
	usage.beginParentUsageTracking(cwd, "workflow_gone", "session-a");
	const first = assistant();
	await usage.recordParentSessionUsage(cwd, first, "session-a");
	assertAddsUp([record(cwd, "workflow_own")], [first]);
	assert.equal("sharedMessages" in record(cwd, "workflow_own"), false);
	assert.equal(record(cwd, "workflow_foreign").assistantMessages, 0);
	// A message one run already has (a replay in the same session) is not counted again for another.
	usage.beginParentUsageTracking(cwd, "workflow_new", "session-a");
	await usage.recordParentSessionUsage(cwd, first, "session-a");
	assertAddsUp(
		[record(cwd, "workflow_own"), record(cwd, "workflow_new")],
		[first],
	);
});

test("a part that could not be written keeps its size until the next message writes it", async () => {
	const cwd = await project("workflow_a", "workflow_busy");
	const sent = [assistant(), assistant()];
	for (const runId of ["workflow_a", "workflow_busy"])
		usage.beginParentUsageTracking(cwd, runId, "session-a");
	await usage.flushParentUsageTracking(cwd, "session-a");
	// The busy run settles, and its wrap-up message cannot be written at first.
	writeRun(cwd, "workflow_busy", "completed");
	const lease = await store.acquireRunFileLease(
		cwd,
		"workflow_busy",
		"parent-usage",
		0,
	);
	await assert.rejects(
		usage.recordParentSessionUsage(cwd, sent[0], "session-a"),
		/busy/,
	);
	await lease.release();
	await usage.recordParentSessionUsage(cwd, sent[1], "session-a");
	const [a, busy] = ["workflow_a", "workflow_busy"].map((r) => record(cwd, r));
	assertAddsUp([a, busy], sent);
	assert.deepEqual([a.assistantMessages, busy.assistantMessages], [2, 1]);
	assert.ok(busy.completedAt);
});

test("tracking begins again after the run settled and went on: later messages count once", async () => {
	const cwd = await project("workflow_again");
	const sent = [assistant(), assistant(), assistant(), assistant()];
	const send = (message) =>
		usage.recordParentSessionUsage(cwd, message, "session-a");
	usage.beginParentUsageTracking(cwd, "workflow_again", "session-a");
	await send(sent[0]);
	writeRun(cwd, "workflow_again", "blocked");
	await send(sent[1]); // wrap-up
	writeRun(cwd, "workflow_again", "running");
	await send(assistant()); // continued elsewhere, nobody waits: not counted
	usage.beginParentUsageTracking(cwd, "workflow_again", "session-a");
	usage.beginParentUsageTracking(cwd, "workflow_again", "session-a");
	await send(sent[2]);
	assert.equal(record(cwd, "workflow_again").completedAt, undefined);
	writeRun(cwd, "workflow_again", "completed");
	await send(sent[3]); // wrap-up
	await send(assistant());
	const again = record(cwd, "workflow_again");
	assertAddsUp([again], sent);
	assert.equal(again.assistantMessages, 4);
	assert.ok(again.completedAt);
});
