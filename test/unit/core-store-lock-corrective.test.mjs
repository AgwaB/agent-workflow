import assert from "node:assert/strict";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsp, { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	acquireWorkflowTopologyLease,
	setRunLeaseTestHooksForTests,
	updateIndex,
	withRunLease,
	workflowRunDir,
	workflowsRoot,
} from "../../dist/core/store.js";

async function withProject(prefix, body) {
	const cwd = await mkdtemp(join(tmpdir(), prefix));
	try {
		await body(cwd);
	} finally {
		setRunLeaseTestHooksForTests(undefined);
		await rm(cwd, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	}
}

function age(file) {
	const old = new Date(Date.now() - 60_000);
	utimesSync(file, old, old);
}

function writeDeadLock(lockFile) {
	writeFileSync(lockFile, "dead-owner\n99999999\n2000-01-01T00:00:00.000Z\n");
	age(lockFile);
}

test("supervisor lock release preserves outcomes and abandons persistent failures", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "piwf-supervisor-lock-"));
	const runId = "workflow_supervisor_lock_corrective";
	try {
		let releaseAttempts = 0;
		setRunLeaseTestHooksForTests({
			onBeforeReleaseLockRename({ lockFile }) {
				if (!lockFile.endsWith("supervisor.lock")) return;
				releaseAttempts += 1;
				throw new Error("persistent supervisor release failure");
			},
		});

		assert.equal(
			await withRunLease(cwd, runId, async () => "caller-result"),
			"caller-result",
		);
		assert.equal(releaseAttempts, 3);

		// The abandonment marker makes the live-PID lock immediately reclaimable.
		setRunLeaseTestHooksForTests(undefined);
		assert.equal(
			await withRunLease(cwd, runId, async () => "replacement-owner"),
			"replacement-owner",
		);

		releaseAttempts = 0;
		setRunLeaseTestHooksForTests({
			onBeforeReleaseLockRename({ lockFile }) {
				if (!lockFile.endsWith("supervisor.lock")) return;
				releaseAttempts += 1;
				throw new Error("persistent supervisor release failure");
			},
		});
		await assert.rejects(
			() =>
				withRunLease(cwd, runId, async () => {
					throw new Error("caller failure");
				}),
			/caller failure/,
		);
		assert.equal(releaseAttempts, 3);
	} finally {
		setRunLeaseTestHooksForTests(undefined);
		await rm(cwd, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	}
});

test("index lock release preserves outcomes and abandons persistent failures", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "piwf-index-lock-"));
	try {
		let releaseAttempts = 0;
		setRunLeaseTestHooksForTests({
			onBeforeReleaseLockRename({ lockFile }) {
				if (!lockFile.endsWith("index.lock")) return;
				releaseAttempts += 1;
				throw new Error("persistent index release failure");
			},
		});

		const index = await updateIndex(cwd);
		assert.equal(index.schemaVersion, 1);
		assert.equal(releaseAttempts, 3);

		setRunLeaseTestHooksForTests(undefined);
		const replacement = await updateIndex(cwd);
		assert.equal(replacement.schemaVersion, 1);

		releaseAttempts = 0;
		setRunLeaseTestHooksForTests({
			onBeforeAtomicRename({ file }) {
				if (file.endsWith("index.json"))
					throw new Error("caller index failure");
			},
			onBeforeReleaseLockRename({ lockFile }) {
				if (!lockFile.endsWith("index.lock")) return;
				releaseAttempts += 1;
				throw new Error("persistent index release failure");
			},
		});
		await assert.rejects(() => updateIndex(cwd), /caller index failure/);
		assert.equal(releaseAttempts, 3);

		setRunLeaseTestHooksForTests(undefined);
		const secondReplacement = await updateIndex(cwd);
		assert.equal(secondReplacement.schemaVersion, 1);
	} finally {
		setRunLeaseTestHooksForTests(undefined);
		await rm(cwd, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 100,
		});
	}
});

// A taker moves a lock away to look at it, sees that its owner is alive and puts it back. The owner may finish while
// its lock is away; nobody may then be kept out by the lock of an owner that is gone.
for (const [when, hook] of [
	["before the taker looks again", "onAfterReclaimRename"],
	["just before the lock is put back", "onBeforeRestoreReclaimFile"],
])
	test(`a run lock whose owner finished while it was moved away is free again (${when})`, () =>
		withProject("piwf-released-run-lock-", async (cwd) => {
			const runId = "workflow_released_while_away";
			const dir = workflowRunDir(cwd, runId);
			const lockFile = join(dir, "supervisor.lock");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "supervisor.json"),
				JSON.stringify({ ownerId: "earlier-driver" }),
			);
			const stalled = Promise.withResolvers();
			const awake = Promise.withResolvers();
			const acting = Promise.withResolvers();
			const finish = Promise.withResolvers();
			let owner;
			const finishOwner = async () => {
				finish.resolve();
				assert.equal(
					(await owner).message.slice(0, 21),
					"Lost supervisor lease",
				);
			};
			setRunLeaseTestHooksForTests({
				async onBeforeHeartbeat() {
					// Only the owner stalls: its lock looks stale before its first heartbeat.
					setRunLeaseTestHooksForTests({
						async onAfterReclaimRename({ reclaimFile }) {
							// The owner published itself between the taker's look and its move.
							renameSync(reclaimFile, lockFile);
							awake.resolve();
							await acting.promise;
							renameSync(lockFile, reclaimFile);
							if (hook === "onAfterReclaimRename") await finishOwner();
						},
						async onBeforeRestoreReclaimFile() {
							if (hook === "onBeforeRestoreReclaimFile") await finishOwner();
						},
					});
					age(lockFile);
					stalled.resolve();
					await awake.promise;
				},
			});
			owner = withRunLease(cwd, runId, async () => {
				acting.resolve();
				await finish.promise;
			}).catch((error) => error);
			await stalled.promise;
			const taker = await withRunLease(cwd, runId, async () => "taken");
			setRunLeaseTestHooksForTests(undefined);
			assert.equal(
				taker ?? (await withRunLease(cwd, runId, async () => "taken")),
				"taken",
			);
			assert.equal(
				await withRunLease(cwd, runId, async () => "and released"),
				"and released",
			);
		}));

test("an index lock whose owner finished while a late taker had moved it away does not block later updates", () =>
	withProject("piwf-released-index-lock-", async (cwd) => {
		await updateIndex(cwd);
		const lockFile = join(workflowsRoot(cwd), "index.lock");
		writeDeadLock(lockFile);
		let moved = 0;
		setRunLeaseTestHooksForTests({
			// Another writer replaced the dead lock first, so the late taker moved that writer's lock.
			async onAfterReclaimRename({ reclaimFile }) {
				moved += 1;
				unlinkSync(reclaimFile);
				setRunLeaseTestHooksForTests({
					onBeforeReleaseLockRename() {
						setRunLeaseTestHooksForTests(undefined);
						renameSync(lockFile, reclaimFile);
					},
				});
				await updateIndex(cwd);
			},
		});
		assert.equal((await updateIndex(cwd)).schemaVersion, 1);
		assert.equal(moved, 1);
	}));

test("a lease that another owner's release moved away and put back does not outlive its owner", () =>
	withProject("piwf-released-retention-lock-", async (cwd) => {
		const lockFile = join(workflowsRoot(cwd), "retention.lock");
		const first = await acquireWorkflowTopologyLease(cwd);
		let second;
		setRunLeaseTestHooksForTests({
			async onBeforeReleaseLockRename({ ownerId }) {
				if (ownerId !== first.ownerId) return;
				unlinkSync(lockFile);
				second = await acquireWorkflowTopologyLease(cwd, 0);
			},
			onBeforeRestoreReclaimFile: () => second.release(),
		});
		await first.release();
		assert.ok(second);
		setRunLeaseTestHooksForTests(undefined);
		const third = await acquireWorkflowTopologyLease(cwd, 0);
		assert.ok(third, "the lock of a finished owner is free");
		await third.release();
	}));

test("a slow taker leaves the lock of a new owner in place", () =>
	withProject("piwf-late-taker-", async (cwd) => {
		const runId = "workflow_late_taker";
		const lockFile = join(workflowRunDir(cwd, runId), "supervisor.lock");
		mkdirSync(workflowRunDir(cwd, runId), { recursive: true });
		writeDeadLock(lockFile);
		const live = `new-owner\n${process.pid}\n${new Date().toISOString()}\n`;
		setRunLeaseTestHooksForTests({
			onAfterReclaimRename() {
				assert.fail("the new owner's lock was moved away");
			},
		});
		const readFile = fsp.readFile;
		fsp.readFile = (file, ...rest) => {
			// While the taker judges the dead owner, another driver takes over.
			if (String(file).endsWith(".abandoned-dead-owner"))
				writeFileSync(lockFile, live);
			return readFile(file, ...rest);
		};
		syncBuiltinESMExports();
		try {
			assert.equal(
				await withRunLease(cwd, runId, async () => "two drivers"),
				undefined,
			);
		} finally {
			fsp.readFile = readFile;
			syncBuiltinESMExports();
		}
		assert.equal(readFileSync(lockFile, "utf8"), live);
	}));
