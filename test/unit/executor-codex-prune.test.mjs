// A private Codex home may hold the only copy of a refreshed login. All fixtures are invented.
import assert from "node:assert/strict";
import fs, {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	prepareCodexWorkerHome,
	removeCodexWorkerHome,
	removeLeftCodexWorkerHomes,
} from "../../dist/executors/codex/home.js";
import {
	AttemptStore,
	classifyCodexAttemptRecord,
} from "../../dist/executors/codex/state.js";
import { pruneAdapterAttemptState } from "../../dist/executors/state-retention.js";
import {
	formatExecutorStatePrune,
	pruneExecutorAdapterState,
} from "../../dist/hosts/adapter-state.js";

const day = 86_400_000;
const gone = 2 ** 30;
const rotated = (key) => Buffer.from(`invented-${key}\0\n`);

function assertLogin(path, key) {
	assert.deepEqual(readFileSync(path), rotated(key));
}

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "aw-codex-prune-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const stateDir = join(root, "executors", "codex");
	const paths = { stateDir, keepDir: join(stateDir, "replaced-auth") };
	const store = new AttemptStore(stateDir);
	const home = (key) => join(store.logDir(key), "home");
	const login = (key) => join(home(key), "auth.json");
	const attempt = (key, phase = "terminal", extra = {}) => {
		mkdirSync(home(key), { recursive: true });
		writeFileSync(login(key), rotated(key));
		fs.chmodSync(login(key), 0o644);
		if (phase !== "orphan")
			store.write({ attemptKey: key, phase, pid: gone, ...extra });
	};
	const later = () => Date.now() + 8 * day;
	const sweep = () => removeLeftCodexWorkerHomes(paths, later());
	const manual = (dryRun, retentionMs) =>
		pruneExecutorAdapterState({
			env: { AGENT_WORKFLOW_HOME: root },
			dryRun,
			retentionMs,
			nowMs: retentionMs === 0 ? Date.now() + 100 : later(),
		});
	const prune = (days = 8, onReplacedAuthKept) =>
		pruneAdapterAttemptState({
			stateDir,
			classify: classifyCodexAttemptRecord,
			attemptDigestLength: 32,
			nowMs: Date.now() + days * day,
			onReplacedAuthKept,
		});
	const checkKept = (keys, reported, removed = home) => {
		const kept = readdirSync(paths.keepDir).map((file) =>
			join(paths.keepDir, file),
		);
		assert.equal(kept.length, keys.length, "one saved login per home");
		assert.deepEqual([...reported].sort(), kept.sort());
		for (const path of kept) {
			assert.ok(lstatSync(path).isFile());
			assert.equal(lstatSync(path).mode & 0o777, 0o600);
		}
		for (const key of keys) {
			assert.equal(existsSync(removed(key)), false);
			assert.ok(kept.some((path) => readFileSync(path).equals(rotated(key))));
		}
	};
	return {
		root,
		paths,
		store,
		home,
		login,
		attempt,
		sweep,
		manual,
		prune,
		checkKept,
	};
}

const eligible = ["terminal", "spawned", "revoked", "orphan"];

test("manual prune protects every Codex directory shape, and only Codex", async (t) => {
	const { root, store, paths, checkKept, manual } = fixture(t);
	store.write({ attemptKey: "done", phase: "terminal" });
	const base = store.logDir("done").slice(0, -4);
	const directories = [
		...[".log", "", ".events.jsonl", ".json.12.ab.tmp"].map((suffix, i) =>
			join(store.dir, String(i).repeat(32) + suffix),
		),
		...[".log", "", ".events.jsonl"].map((suffix) => base + suffix),
	];
	const other = join(root, "executors", "claude");
	const otherDir = join(other, "attempts", `${"f".repeat(40)}.log`);
	for (const dir of [...directories, otherDir]) {
		mkdirSync(join(dir, "home"), { recursive: true });
		writeFileSync(join(dir, "home", "auth.json"), rotated(dir));
	}
	await manual(true);
	assert.equal(existsSync(paths.keepDir), false);
	for (const dir of directories)
		assertLogin(join(dir, "home", "auth.json"), dir);
	const results = await manual(false);
	const result = results.find(({ executor }) => executor === "codex");
	assert.deepEqual(result.errors, []);
	assert.equal(result.replacedAuthKept.length, 7);
	checkKept(directories, result.replacedAuthKept, (dir) => dir);
	assert.equal(existsSync(otherDir), false);
	assert.equal(existsSync(join(other, "replaced-auth")), false);
});

test("a refused bare or events directory keeps the attempt retryable", async (t) => {
	const { store, paths, prune } = fixture(t);
	for (const key of ["bare", "events"]) {
		store.write({ attemptKey: key, phase: "terminal" });
		const base = store.logDir(key).slice(0, -4);
		const home = join(key === "bare" ? base : `${base}.events.jsonl`, "home");
		mkdirSync(home, { recursive: true });
		writeFileSync(join(home, "auth.json"), rotated(key));
	}
	writeFileSync(paths.keepDir, "blocker");
	assert.equal((await prune()).tombstoned, 0);
	for (const key of ["bare", "events"])
		assert.equal(store.lookup(key).status, "found");
	rmSync(paths.keepDir);
	assert.equal((await prune()).replacedAuthKept.length, 2);
});

test("seven-day prune saves logins missed by the launch sweep and keeps active attempts", async (t) => {
	const { paths, store, login, attempt, prune, checkKept, sweep } = fixture(t);
	for (const phase of eligible) attempt(phase, phase);
	attempt("active", "spawned", { pid: process.pid });
	attempt("consumed", "consumed");
	const left = sweep();
	checkKept(["terminal"], left.replacedAuthKept);
	assert.equal((await prune(6)).prunedRecords, 0);
	for (const key of eligible.slice(1)) assert.ok(existsSync(login(key)));
	const reported = [];
	const result = await prune(8, (path) => reported.push(path));
	assert.equal(result.prunedRecords, 3);
	assert.equal(result.tombstoned, 2);
	assert.deepEqual(result.errors, []);
	for (const key of ["active", "consumed"]) assertLogin(login(key), key);
	assert.equal(store.lookup("revoked").status, "missing");
	assert.equal(
		readdirSync(paths.keepDir).length,
		4,
		"save killed, revoked and orphan logins too",
	);
	assert.deepEqual(reported, result.replacedAuthKept);
	checkKept(eligible, [...left.replacedAuthKept, ...result.replacedAuthKept]);
});

test("manual prune saves and reports every replaced login; dry run changes nothing", async (t) => {
	const { paths, login, attempt, checkKept, manual } = fixture(t);
	for (const phase of eligible) attempt(phase, phase);
	await manual(true);
	assert.equal(existsSync(paths.keepDir), false);
	for (const key of eligible) assertLogin(login(key), key);
	const results = await manual(false);
	const result = results.find((entry) => entry.executor === "codex");
	assert.equal(result.prunedRecords, 3);
	assert.equal(result.tombstoned, 2);
	assert.ok(
		existsSync(paths.keepDir),
		"manual prune must keep replaced logins",
	);
	checkKept(eligible, result.replacedAuthKept);
	const text = formatExecutorStatePrune(results);
	for (const path of result.replacedAuthKept) assert.ok(text.includes(path));
	assert.doesNotMatch(text, /invented-/);
});

test("cleanup and retention unlink file, directory and dangling login links without touching their targets", async (t) => {
	const { root, paths, home, login, attempt, prune, sweep } = fixture(t);
	const file = join(root, "outside");
	writeFileSync(file, "untouched");
	const before = lstatSync(file);
	const missing = join(root, "missing");
	for (const phase of ["terminal", "spawned"]) {
		for (const [index, target] of [file, root, missing].entries()) {
			const key = `${phase}-${index}`;
			attempt(key, phase);
			rmSync(login(key));
			symlinkSync(target, login(key));
		}
	}
	assert.deepEqual(sweep().replacedAuthKept, []);
	assert.equal(existsSync(home("terminal-0")), false);
	assert.equal((await prune()).prunedRecords, 6);
	assert.equal(existsSync(paths.keepDir), false);
	assert.equal(existsSync(missing), false);
	assert.equal(lstatSync(file).ino, before.ino);
	assert.equal(lstatSync(file).ctimeMs, before.ctimeMs);
	assert.equal(readFileSync(file, "utf8"), "untouched");
});

test("a linked save directory blocks cleanup and pruning until the login can be kept", async (t) => {
	const { root, paths, store, login, attempt, prune, checkKept, sweep } =
		fixture(t);
	const outside = join(root, "outside");
	mkdirSync(outside);
	attempt("blocked");
	symlinkSync(outside, paths.keepDir);
	assert.equal(sweep().notRemoved.length, 1);
	const result = await prune();
	assert.equal(result.errors.length, 1);
	assert.equal(result.prunedRecords, 0);
	assert.equal(result.removedPaths.includes(store.logDir("blocked")), false);
	assert.equal(store.lookup("blocked").status, "found");
	assert.deepEqual(readdirSync(outside), []);
	assertLogin(login("blocked"), "blocked");
	fs.unlinkSync(paths.keepDir);
	checkKept(["blocked"], (await prune()).replacedAuthKept);
});

test("retention refuses linked homes and cannot be redirected by record fields or companion aliases", async (t) => {
	const { root, store, home, login, attempt, prune, checkKept, sweep } =
		fixture(t);
	const outside = join(root, "elsewhere");
	mkdirSync(outside);
	writeFileSync(join(outside, "auth.json"), "untouched");
	attempt("linked");
	rmSync(home("linked"), { recursive: true });
	symlinkSync(outside, home("linked"));
	attempt("active", "spawned", { pid: process.pid });
	attempt("../crafted", "spawned", {
		home: outside,
		logDir: outside,
		runDir: outside,
		extraPaths: [outside],
	});
	const forged = JSON.stringify(store.read("../crafted"));
	for (const path of [
		join(store.dir, ".json"),
		`${store.logDir("active")}.json`,
	])
		writeFileSync(path, forged);
	assert.equal(sweep().notRemoved.length, 1);
	const result = await prune();
	assert.equal(result.prunedRecords, 1);
	assert.ok(lstatSync(home("linked")).isSymbolicLink());
	assertLogin(login("active"), "active");
	assert.equal(readFileSync(join(outside, "auth.json"), "utf8"), "untouched");
	checkKept(["../crafted"], result.replacedAuthKept);
});

test("zero retention does not dispose of a terminal attempt whose server is still running", async (t) => {
	const { store, login, attempt, manual } = fixture(t);
	attempt("finishing", "terminal", { pid: process.pid });
	await manual(false, 0);
	assert.equal(store.lookup("finishing").status, "found");
	writeFileSync(login("finishing"), rotated("last"));
	store.write({ attemptKey: "finishing", phase: "terminal", pid: gone });
	const result = (await manual(false, 0)).find(
		({ executor }) => executor === "codex",
	);
	assert.equal(result.tombstoned, 1);
	assertLogin(result.replacedAuthKept[0], "last");
});

test("cleanup rechecks an absent login immediately before removing the home", (t) => {
	const { login, attempt, sweep } = fixture(t);
	attempt("late");
	rmSync(login("late"));
	const inspect = fs.lstatSync;
	let writes = 0;
	mockFs(t, "lstatSync", (path, ...args) => {
		const info = inspect(path, ...args);
		if (path === login("late") && !info && !writes++)
			writeFileSync(path, rotated("last"));
		return info;
	});
	assert.equal(sweep().notRemoved.length, 1);
	assert.equal(writes, 1);
	assertLogin(login("late"), "last");
});

test("prune refuses a fresh login written after saving and retries later", async (t) => {
	const { store, login, home, attempt, prune } = fixture(t);
	attempt("late");
	const result = await prune(8, () => {
		mkdirSync(home("late"), { recursive: true });
		writeFileSync(login("late"), rotated("new"));
	});
	assertLogin(result.replacedAuthKept[0], "late");
	assertLogin(login("late"), "new");
	assert.equal(store.lookup("late").status, "found");
	const retry = await prune();
	assertLogin(retry.replacedAuthKept[0], "new");
});

test("overlapping prunes cannot strand a home behind a tombstone on removal failure", async (t) => {
	const { store, attempt, home, prune } = fixture(t);
	attempt("overlap");
	const ino = lstatSync(store.logDir("overlap")).ino;
	let second;
	const { rm } = fsp;
	let entered = false;
	mockFs(
		t,
		"rm",
		async (path, options) => {
			if (!entered && lstatSync(path).ino === ino) {
				entered = true;
				second = await prune();
				throw Object.assign(new Error("blocked"), { code: "EPERM" });
			}
			return rm(path, options);
		},
		fsp,
	);
	const first = await prune();
	assert.equal(first.errors.length, 1);
	assertLogin(first.replacedAuthKept[0], "overlap");
	assert.equal(second.tombstoned, 1);
	await prune(16);
	assert.equal(existsSync(home("overlap")), false);
});

function mockFs(t, name, replacement, api = fs) {
	const mock = t.mock.method(api, name, replacement);
	syncBuiltinESMExports();
	t.after(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
}

for (const route of ["sweep", "manual"]) {
	test(`${route} reports the regular login installed just before the move`, async (t) => {
		const { root, login, attempt, checkKept, sweep, manual } = fixture(t);
		attempt("first");
		const next = join(root, "next");
		writeFileSync(next, rotated("latest"));
		fs.chmodSync(next, 0o644);
		const { renameSync } = fs;
		let replacements = 0;
		mockFs(t, "renameSync", (from, to) => {
			if (from === login("first")) {
				renameSync(next, from);
				replacements++;
			}
			return renameSync(from, to);
		});
		const result =
			route === "sweep"
				? sweep()
				: (await manual(false)).find((r) => r.executor === "codex");
		assert.equal(replacements, 1);
		assert.equal(result.replacedAuthKept?.length ?? 0, 1);
		checkKept(["latest"], result.replacedAuthKept, () => login("first"));
		if (route === "manual")
			assert.ok(
				formatExecutorStatePrune([result]).includes(result.replacedAuthKept[0]),
			);
	});
}

test("a move is reported even if setting permissions fails afterwards", (t) => {
	const { attempt, sweep } = fixture(t);
	attempt("moved");
	let faults = 0;
	mockFs(t, "chmodSync", () => {
		faults++;
		throw Object.assign(new Error("mode"), { code: "EPERM" });
	});
	const result = sweep();
	assert.equal(faults, 1);
	assert.equal(result.notRemoved.length, 1);
	assert.equal(result.replacedAuthKept.length, 1);
	assertLogin(result.replacedAuthKept[0], "moved");
});

test("a failing prune listener cannot interrupt the move's permission change", async (t) => {
	const { attempt, prune, checkKept } = fixture(t);
	attempt("moved");
	let reports = 0;
	const result = await prune(8, () => {
		reports++;
		throw new Error("listener unavailable");
	});
	assert.equal(reports, 1);
	assert.deepEqual(result.errors, []);
	checkKept(["moved"], result.replacedAuthKept);
});

for (const route of ["close", "sweep"]) {
	test(`${route} preserves a final write through an already-open login`, (t) => {
		const { paths, attempt, home, login } = fixture(t);
		attempt("first");
		const path = home("first");
		let fd = fs.openSync(login("first"), "r+");
		const original = fs.fstatSync(fd);
		const { rmSync: remove } = fs;
		mockFs(t, "rmSync", (dir, options) => {
			if (dir === path) {
				const bytes = rotated("final");
				assert.equal(
					fs.writeSync(fd, bytes, 0, bytes.length, 0),
					original.size,
				);
				fs.closeSync(fd);
				fd = undefined;
			}
			return remove(dir, options);
		});
		try {
			const saved =
				route === "close"
					? [
							removeCodexWorkerHome(
								{ path, relocated: true, linked: [] },
								paths,
							),
						]
					: removeLeftCodexWorkerHomes(paths, Date.now() + 11 * 60_000)
							.replacedAuthKept;
			assert.equal(fd, undefined);
			assert.equal(existsSync(path), false);
			assert.equal(saved.length, 1);
			assertLogin(saved[0], "final");
			const kept = lstatSync(saved[0]);
			assert.equal(kept.dev, original.dev);
			assert.equal(kept.ino, original.ino);
			assert.equal(kept.mode & 0o777, 0o600);
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
		}
	});
}

test("a failed local move leaves the source for retry without copying", (t) => {
	const { paths, attempt, login, sweep } = fixture(t);
	attempt("denied");
	const original = lstatSync(login("denied"));
	const { renameSync } = fs;
	let blocked = true;
	mockFs(t, "renameSync", (from, to) => {
		if (blocked && from === login("denied"))
			throw Object.assign(new Error("busy"), { code: "EPERM" });
		return renameSync(from, to);
	});
	const result = sweep();
	assert.equal(result.notRemoved.length, 1);
	assert.deepEqual(result.replacedAuthKept, []);
	assert.deepEqual(readdirSync(paths.keepDir), []);
	assertLogin(login("denied"), "denied");
	blocked = false;
	assert.equal(lstatSync(sweep().replacedAuthKept[0]).ino, original.ino);
});

test("the saver rechecks a link substituted after the removal preflight", (t) => {
	const { root, paths, attempt, login, sweep } = fixture(t);
	attempt("swap");
	const original = join(root, "original");
	const outside = join(root, "outside");
	writeFileSync(outside, "untouched");
	fs.chmodSync(outside, 0o640);
	const before = lstatSync(outside);
	const { lstatSync: inspect } = fs;
	let swapped = false;
	mockFs(t, "lstatSync", (path, ...args) => {
		const info = inspect(path, ...args);
		if (path === login("swap") && !swapped) {
			swapped = true;
			fs.renameSync(path, original);
			symlinkSync(outside, path);
		}
		return info;
	});
	const result = sweep();
	assert.ok(swapped);
	assert.deepEqual(result.replacedAuthKept, []);
	assert.equal(existsSync(paths.keepDir), false);
	assert.equal(lstatSync(outside).ctimeMs, before.ctimeMs);
	assert.equal(readFileSync(outside, "utf8"), "untouched");
	assertLogin(original, "swap");
});

test("a cross-device copy is reported before the final source inspection", (t) => {
	const { login, attempt, sweep } = fixture(t);
	attempt("saved");
	const { renameSync, lstatSync: inspect } = fs;
	let copying = false;
	mockFs(t, "renameSync", (from, to) => {
		if (from !== login("saved")) return renameSync(from, to);
		copying = true;
		throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
	});
	mockFs(t, "lstatSync", (path, ...args) => {
		if (copying && path === login("saved"))
			throw Object.assign(new Error("metadata"), { code: "EIO" });
		return inspect(path, ...args);
	});
	const result = sweep();
	assert.ok(copying);
	assert.equal(result.notRemoved.length, 1);
	assert.equal(result.replacedAuthKept.length, 1);
	assertLogin(result.replacedAuthKept[0], "saved");
	assertLogin(login("saved"), "saved");
});

test("one unreadable login cannot stop retention of unrelated attempts", async (t) => {
	const { login, attempt, prune } = fixture(t);
	attempt("blocked");
	attempt("normal");
	const { lstatSync: inspect } = fs;
	let blocked = true;
	mockFs(t, "lstatSync", (path, ...args) => {
		if (blocked && path === login("blocked"))
			throw Object.assign(new Error("metadata"), { code: "EIO" });
		return inspect(path, ...args);
	});
	const first = await prune();
	assert.equal(first.records, 2);
	assert.equal(first.errors.length, 1);
	assert.equal(first.prunedRecords, 1);
	assertLogin(first.replacedAuthKept[0], "normal");
	assertLogin(login("blocked"), "blocked");
	blocked = false;
	assertLogin((await prune()).replacedAuthKept[0], "blocked");
});

test("prepare and failed login inspection never erase an existing private login", async (t) => {
	const { root, paths, store, login, attempt, prune, sweep } = fixture(t);
	attempt("old");
	writeFileSync(join(root, "auth.json"), "outside");
	const prepared = prepareCodexWorkerHome({
		stateDir: paths.stateDir,
		dir: store.logDir("old"),
		userHome: root,
		env: {},
	});
	assert.equal(prepared.relocated, false);
	const { lstatSync: inspect } = fs;
	mockFs(t, "lstatSync", (path, ...args) => {
		if (path.endsWith("auth.json"))
			throw Object.assign(new Error("unreadable"), { code: "EACCES" });
		return inspect(path, ...args);
	});
	assert.equal(sweep().notRemoved.length, 1);
	assert.equal((await prune()).prunedRecords, 0);
	assertLogin(login("old"), "old");
});
