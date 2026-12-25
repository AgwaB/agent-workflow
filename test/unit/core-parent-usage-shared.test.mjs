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
afterEach(() => {
	usage.resetParentUsageTrackingForTests();
	store.setRunLeaseTestHooksForTests();
});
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

/** Every write of this run's record fails while `work` runs. */
async function withFailingWrites(runId, work) {
	store.setRunLeaseTestHooksForTests({
		onBeforeAtomicRename: ({ file }) => {
			if (file.endsWith(join(runId, "parent-usage.json")))
				throw new Error("injected write failure");
		},
	});
	try {
		return await work();
	} finally {
		store.setRunLeaseTestHooksForTests();
	}
}

/** Another process of the session writes the run's wrap-up. */
function closeElsewhere(cwd, runId) {
	writeFileSync(
		join(runDir(cwd, runId), "parent-usage.json"),
		JSON.stringify({
			...record(cwd, runId),
			completedAt: new Date().toISOString(),
		}),
	);
}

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

/** Two tracked runs, `workflow_closed` with every write of its record failing in `sendFailing`. */
async function closedAndOpen() {
	const runIds = ["workflow_closed", "workflow_open"];
	const cwd = await project(...runIds);
	for (const runId of runIds)
		usage.beginParentUsageTracking(cwd, runId, "session-a");
	await usage.flushParentUsageTracking(cwd, "session-a");
	const send = (message) =>
		usage.recordParentSessionUsage(cwd, message, "session-a");
	return {
		cwd,
		send,
		sendFailing: (message) =>
			withFailingWrites("workflow_closed", () =>
				assert.rejects(send(message), /injected/),
			),
		assertCounted(expected, messages) {
			const records = runIds.map((runId) => record(cwd, runId));
			assert.deepEqual(
				records.map((r) => [r.assistantMessages, r.sharedMessages ?? 0]),
				expected,
			);
			assertAddsUp(records, messages);
			assert.ok(records[0].completedAt);
		},
	};
}

// 2026-12-26: a failed write was taken for a queued begin, so the closed run got a part and dropped it.
test("a run that another process closed takes no part, also with a failed write still waiting", async () => {
	const { cwd, send, sendFailing, assertCounted } = await closedAndOpen();
	const sent = [assistant(), assistant()];
	await sendFailing(sent[0]);
	writeRun(cwd, "workflow_closed", "completed");
	closeElsewhere(cwd, "workflow_closed");
	await send(sent[1]);
	assertCounted(
		[
			[1, 1],
			[2, 1],
		],
		sent,
	);
});

test("a part assigned before another process closed the run still counts", async () => {
	const { cwd, sendFailing, assertCounted } = await closedAndOpen();
	const wrapUp = assistant();
	writeRun(cwd, "workflow_closed", "completed");
	await sendFailing(wrapUp);
	closeElsewhere(cwd, "workflow_closed");
	await usage.flushParentUsageTracking(cwd, "session-a");
	assertCounted(
		[
			[1, 1],
			[1, 1],
		],
		[wrapUp],
	);
});

test("a run whose tracking begins again takes its part while the begin waits for its retry", async () => {
	const { cwd, send, sendFailing, assertCounted } = await closedAndOpen();
	const sent = [assistant(), assistant()];
	writeRun(cwd, "workflow_closed", "completed");
	await send(sent[0]);
	assert.ok(record(cwd, "workflow_closed").completedAt);
	await withFailingWrites("workflow_closed", async () => {
		usage.beginParentUsageTracking(cwd, "workflow_closed", "session-a");
		await assert.rejects(
			usage.flushParentUsageTracking(cwd, "session-a"),
			/injected/,
		);
	});
	await sendFailing(sent[1]);
	await usage.flushParentUsageTracking(cwd, "session-a");
	assertCounted(
		[
			[2, 2],
			[2, 2],
		],
		sent,
	);
});

// 2026-12-26: only the record on disk told that a run has the message, so a run that joined before the
// first write got a part of it, too.
for (const status of ["running", "completed"])
	test(`a message reported again before its first write counts once (run ${status}, another run joins)`, async () => {
		const cwd = await project("workflow_first", "workflow_joins");
		const message = assistant();
		const send = () =>
			usage.recordParentSessionUsage(cwd, message, "session-a");
		usage.beginParentUsageTracking(cwd, "workflow_first", "session-a");
		await usage.flushParentUsageTracking(cwd, "session-a");
		writeRun(cwd, "workflow_first", status);
		await withFailingWrites("workflow_first", () =>
			assert.rejects(send(), /injected/),
		);
		usage.beginParentUsageTracking(cwd, "workflow_joins", "session-a");
		await send();
		const records = ["workflow_first", "workflow_joins"].map((runId) =>
			record(cwd, runId),
		);
		assert.deepEqual(
			records.map((r) => r.assistantMessages),
			[1, 0],
		);
		assertAddsUp(records, [message]);
		assert.equal(!!records[0].completedAt, status === "completed");
	});

/** What each of `count` runs that share these messages records of their usage. */
async function divided(count, ...usages) {
	const runIds = Array.from({ length: count }, (_, i) => `workflow_${i}`);
	const cwd = await project(...runIds);
	for (const runId of runIds)
		usage.beginParentUsageTracking(cwd, runId, "session-a");
	for (const values of usages) {
		stamp += 1;
		await usage.recordParentSessionUsage(
			cwd,
			{ role: "assistant", content: [], usage: values, timestamp: stamp },
			"session-a",
		);
	}
	return runIds.map((runId) => record(cwd, runId));
}

// 2026-12-26: the total was divided on its own: {input 1, output 1, total 2} gave one run {1, 1, total 1}.
test("a run's part of a shared message adds up to its own total", async () => {
	const sent = [
		{ input: 1, output: 1, totalTokens: 2 },
		{ input: 5, output: 7, cacheRead: 11, cacheWrite: 2, totalTokens: 25 },
	];
	for (const count of [2, 3]) {
		const records = await divided(count, ...sent);
		for (const r of records)
			assert.equal(
				r.inputTokens +
					r.outputTokens +
					(r.cacheReadInputTokens ?? 0) +
					(r.cacheCreationInputTokens ?? 0),
				r.totalTokens,
			);
		assert.equal(
			records.reduce((total, r) => total + r.totalTokens, 0),
			27,
		);
	}
});

test("a total that is not the sum of all counts is divided completely, too", async () => {
	const totals = async (values) =>
		(await divided(2, values)).map((r) => r.totalTokens);
	// The source reports only a total.
	assert.deepEqual(await totals({ totalTokens: 7 }), [4, 3]);
	// It counts cached tokens as input: input and output are the total.
	assert.deepEqual(
		await totals({ input: 5, output: 1, cacheRead: 3, totalTokens: 6 }),
		[4, 2],
	);
	// It counts tokens that it reports nowhere else.
	assert.deepEqual(
		await totals({ input: 1, output: 1, totalTokens: 5 }),
		[4, 1],
	);
	// Less than its own counts: divided by itself.
	assert.deepEqual(
		await totals({ input: 5, output: 1, totalTokens: 3 }),
		[2, 1],
	);
});
