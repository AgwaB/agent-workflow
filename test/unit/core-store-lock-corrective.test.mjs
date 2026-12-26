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

test("a different owner's abandoned lock is restored and reclaimed on the next pass", () =>
	withProject("piwf-late-reclaim-", async (cwd) => {
		const runId = "workflow_late_reclaim";
		const dir = workflowRunDir(cwd, runId);
		const lockFile = join(dir, "supervisor.lock");
		mkdirSync(dir, { recursive: true });
		writeDeadLock(lockFile);
		let marker;
		setRunLeaseTestHooksForTests({
			async onAfterReclaimRename({ reclaimFile }) {
				// Another pass took over between the stale check and the rename.
				// It finishes while its lock is away and publishes its own marker.
				await assert.rejects(
					withRunLease(cwd, runId, async () => {
						const [owner] = readFileSync(lockFile, "utf8").split("\n");
						marker = `${lockFile}.abandoned-${owner}`;
						renameSync(lockFile, reclaimFile);
					}),
					/Lost supervisor lease/,
				);
				assert.ok(readFileSync(marker, "utf8"));
			},
		});
		assert.equal(await withRunLease(cwd, runId, async () => true), undefined);
		setRunLeaseTestHooksForTests(undefined);
		const [restored] = readFileSync(lockFile, "utf8").split("\n");
		assert.equal(readFileSync(marker, "utf8"), `${restored}\n`);
		assert.equal(await withRunLease(cwd, runId, async () => "taken"), "taken");
		await assert.rejects(fsp.readFile(marker), { code: "ENOENT" });
	}));

test("a delayed marker lookup cannot admit another driver while a live lock is away", () =>
	withProject("piwf-marker-window-", async (cwd) => {
		const runId = "workflow_marker_window";
		const dir = workflowRunDir(cwd, runId);
		const lockFile = join(dir, "supervisor.lock");
		mkdirSync(dir, { recursive: true });
		writeDeadLock(lockFile);
		const live = `live-owner\n${process.pid}\n${new Date().toISOString()}\n`;
		setRunLeaseTestHooksForTests({
			onAfterReclaimRename({ reclaimFile }) {
				writeFileSync(reclaimFile, live);
			},
		});
		const contend = () => withRunLease(cwd, runId, async () => "entered");
		const readFile = fsp.readFile;
		let contender;
		fsp.readFile = async (file, ...args) => {
			// Stall the taker's marker read until the competing pass finishes.
			if (file === `${lockFile}.abandoned-live-owner` && !contender) {
				contender = contend();
				await contender;
			}
			return readFile(file, ...args);
		};
		syncBuiltinESMExports();
		try {
			assert.equal(await withRunLease(cwd, runId, async () => true), undefined);
		} finally {
			fsp.readFile = readFile;
			syncBuiltinESMExports();
		}
		// If the taker restored immediately, the competitor arrives just after it.
		assert.equal(await (contender ?? contend()), undefined);
		assert.equal(readFileSync(lockFile, "utf8"), live);
	}));

test("a taker restores a different live lock if it cannot read that owner's marker", () =>
	withProject("piwf-unreadable-marker-", async (cwd) => {
		const runId = "workflow_unreadable_marker";
		const dir = workflowRunDir(cwd, runId);
		const lockFile = join(dir, "supervisor.lock");
		mkdirSync(dir, { recursive: true });
		writeDeadLock(lockFile);
		const live = `live-owner\n${process.pid}\n${new Date().toISOString()}\n`;
		mkdirSync(`${lockFile}.abandoned-live-owner`);
		setRunLeaseTestHooksForTests({
			onAfterReclaimRename({ reclaimFile }) {
				writeFileSync(reclaimFile, live);
			},
		});
		assert.equal(await withRunLease(cwd, runId, async () => true), undefined);
		assert.equal(readFileSync(lockFile, "utf8"), live);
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

test("a delayed stale snapshot cannot move a run lease now in use in this process", () =>
	withProject("piwf-live-after-snapshot-", async (cwd) => {
		const runId = "workflow_live_after_snapshot";
		const lock = join(workflowRunDir(cwd, runId), "supervisor.lock");
		mkdirSync(workflowRunDir(cwd, runId), { recursive: true });
		writeDeadLock(lock);
		const acting = Promise.withResolvers();
		const finish = Promise.withResolvers();
		let moved = false;
		let holder;
		setRunLeaseTestHooksForTests({
			onAfterReclaimRename() {
				moved = true;
			},
		});
		const readFile = fsp.readFile;
		let reads = 0;
		fsp.readFile = async (file, ...args) => {
			const contents = await readFile(file, ...args);
			if (file === lock && ++reads === 2) {
				// Even the taker's last read is stale by the time it returns.
				unlinkSync(lock);
				holder = withRunLease(cwd, runId, async () => {
					acting.resolve();
					await finish.promise;
					return "held";
				});
				await acting.promise;
			}
			return contents;
		};
		syncBuiltinESMExports();
		try {
			assert.equal(await withRunLease(cwd, runId, async () => true), undefined);
			assert.equal(moved, false, "a live driver's lock was moved");
		} finally {
			fsp.readFile = readFile;
			syncBuiltinESMExports();
			finish.resolve();
			assert.equal(await holder, "held");
		}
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
