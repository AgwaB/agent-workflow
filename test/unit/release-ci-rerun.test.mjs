// The rule of .github/workflows/ci-rerun.yml (tools/release/ci-rerun.mjs): a CI run whose only problem is a job that
// GitHub never gave a machine is started again, at most three times; a job that ran and did not pass stays red.
// The job records have the fields and values GitHub returned for such runs on 2026-12-23 and 24; ids are made up.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
	decideRerun,
	neverGotMachine,
	PAUSES_MINUTES,
	rerunIfNoMachineCame,
} from "../../tools/release/ci-rerun.mjs";

const read = (path) =>
	readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const MINUTE = 60_000;
const START = Date.parse("2026-01-05T17:49:50Z");
const iso = (ms) => new Date(ms).toISOString();

const passed = (name) => ({
	name,
	status: "completed",
	conclusion: "success",
	runner_id: 1000002065,
	runner_name: "GitHub Actions 1000002065",
	steps: Array.from({ length: 12 }, (_, i) => ({ number: i + 1 })),
	completed_at: iso(START + 22 * MINUTE),
});
const ranAndFailed = { ...passed("macos"), conclusion: "failure" };
const noMachine = (start = START) => ({
	...passed("macos"),
	conclusion: "cancelled",
	runner_id: 0,
	runner_name: "",
	steps: [],
	completed_at: iso(start + 15 * MINUTE),
});
const ubuntu = [passed("ubuntu 22"), passed("ubuntu 26")];
const ciRun = (fields = {}) => ({
	path: ".github/workflows/ci.yml",
	event: "push",
	status: "completed",
	conclusion: "failure",
	run_number: 173,
	run_attempt: 1,
	head_branch: "main",
	head_repository: { id: 1 },
	...fields,
});

test("a run that only lacked a machine is repeated, 5, 60 and 120 minutes after GitHub gave up", () => {
	const gaveUp = START + 15 * MINUTE;
	const jobs = [...ubuntu, noMachine()];
	assert.deepEqual(
		[1, 2, 3].map(
			(run_attempt) =>
				(decideRerun(ciRun({ run_attempt }), jobs).notBefore - gaveUp) / MINUTE,
		),
		[5, 60, 120],
	);
	assert.equal(
		decideRerun(ciRun(), [noMachine(), noMachine(), ...ubuntu]).rerun,
		true,
	);
	for (const run_attempt of [4, 5, 50])
		assert.deepEqual(decideRerun(ciRun({ run_attempt }), jobs), {
			rerun: false,
			reason: `no machine came in ${run_attempt} attempts`,
		});
});

test("a job that ran and did not pass is never repeated, also next to one without a machine", () => {
	const real = [
		ranAndFailed,
		{ ...ranAndFailed, conclusion: "timed_out" },
		// Cancelled after it had started: a machine, steps.
		{ ...ranAndFailed, conclusion: "cancelled" },
		// Each sign of a machine alone is enough, and so is a record that does not say.
		{ ...noMachine(), steps: [{ number: 1 }] },
		{ ...noMachine(), runner_id: 1000002065 },
		{ ...noMachine(), runner_name: "GitHub Actions 1000002065" },
		{ ...noMachine(), steps: undefined },
		{ ...noMachine(), runner_id: undefined },
		{ ...noMachine(), conclusion: "failure" },
		{ ...noMachine(), conclusion: "skipped" },
		{ ...noMachine(), conclusion: null },
	];
	for (const job of real) {
		assert.equal(neverGotMachine(job), false, JSON.stringify(job));
		for (const jobs of [
			[...ubuntu, job],
			[...ubuntu, noMachine(), job],
		])
			assert.deepEqual(decideRerun(ciRun(), jobs), {
				rerun: false,
				reason: "1 job(s) ran and did not pass",
			});
	}
});

test("a run that a person or a newer push cancelled, that passed, still runs or is not CI is left alone", () => {
	const jobs = [...ubuntu, noMachine()];
	for (const fields of [
		{ conclusion: "cancelled" },
		{ conclusion: "success" },
		{ conclusion: "action_required" },
		{ status: "in_progress", conclusion: null },
		{ path: ".github/workflows/publish.yml" },
	])
		assert.equal(
			decideRerun(ciRun(fields), jobs).rerun,
			false,
			JSON.stringify(fields),
		);
	assert.equal(decideRerun(ciRun(), ubuntu).rerun, false);
	assert.equal(decideRerun(ciRun(), []).rerun, false);
});

/**
 * GitHub with a clock: each attempt ends 25 minutes after its start; `machineAt` is when machines are back. The tests
 * can set `fails` (which requests get no answer) and `record` (fields that change in the run's record).
 */
function github({
	machineAt = Infinity,
	run = {},
	newerRuns = [],
	attempt = 1,
	total = 3,
	companions = ubuntu,
	job = {},
} = {}) {
	const state = {
		now: START,
		attempt,
		requests: [],
		fails: () => false,
		record: {},
		startedAt: START,
		reruns: [],
		log: [],
	};
	const ended = () => state.now >= state.startedAt + 25 * MINUTE;
	const gotMachine = () => state.startedAt >= machineAt;
	const current = () =>
		ciRun({
			...run,
			run_attempt: state.attempt,
			...(ended()
				? { conclusion: gotMachine() ? "success" : "failure" }
				: { status: "in_progress", conclusion: null }),
			...state.record,
		});
	const start = () => {
		state.attempt += 1;
		state.startedAt = state.now;
	};
	const api = async (method, path) => {
		state.requests.push(method);
		if (state.fails(method)) throw new Error(`${method}: HTTP 502`);
		if (method === "POST") {
			assert.equal(path, "actions/runs/7/rerun-failed-jobs");
			assert.ok(ended(), "GitHub refuses a rerun of a run that has not ended");
			start();
			state.reruns.push((state.now - START) / MINUTE);
			return {};
		}
		if (path === "actions/runs/7") return current();
		if (path.startsWith("actions/workflows/ci.yml/runs?")) {
			state.query = path;
			return { workflow_runs: [current(), ...newerRuns] };
		}
		assert.equal(
			path,
			`actions/runs/7/attempts/${state.attempt}/jobs?per_page=100`,
		);
		const macos = gotMachine() ? passed("macos") : noMachine(state.startedAt);
		return { total_count: total, jobs: [...companions, { ...macos, ...job }] };
	};
	const check = (during = () => {}) =>
		rerunIfNoMachineCame({
			runId: "7",
			api,
			now: () => state.now,
			log: (line) => state.log.push(line),
			sleep: async (ms) => {
				state.now += ms;
				during();
			},
		});
	const finishAttempt = () => {
		state.now = Math.max(state.now, state.startedAt + 25 * MINUTE);
	};
	return { state, check, finishAttempt, start };
}

test("GitHub starts the workflow after every attempt: three reruns at most, fewer when a machine comes", async () => {
	const never = github();
	for (let i = 0; i < 10; i++) {
		never.finishAttempt();
		await never.check();
	}
	// The first attempt ends 10 minutes after GitHub gave up on macOS: its pause of 5 minutes is over by then.
	assert.deepEqual(never.state.reruns, [25, 100, 235]);
	assert.equal(never.state.attempt, 4);
	assert.match(never.state.log.at(-1), /no machine came in 4 attempts/);

	const later = github({ machineAt: START + 90 * MINUTE });
	for (let i = 0; i < 10; i++) {
		later.finishAttempt();
		await later.check();
	}
	assert.deepEqual(later.state.reruns, [25, 100]);
	assert.match(later.state.log.at(-1), /ended as success/);
});

test("one start of the workflow makes one rerun, also when it is started twice for the same attempt", async () => {
	const { state, check, finishAttempt } = github();
	finishAttempt();
	assert.equal(await check(), true);
	assert.equal(await check(), false);
	assert.deepEqual(state.reruns, [25]);
	assert.match(state.log.at(-1), /it has not ended/);
});

test("an old run is repeated at once: the pause counts from when GitHub gave up", async () => {
	const { state, check } = github();
	state.now = START + 600 * MINUTE;
	await check();
	assert.deepEqual(state.reruns, [600]);
});

test("a missing job completion time uses the run update or the first observation for that attempt", async () => {
	const missing = { ...noMachine(), completed_at: null };
	const run = ciRun({ updated_at: iso(START + 25 * MINUTE) });
	assert.equal(
		decideRerun(run, [missing, noMachine(), ...ubuntu]).notBefore,
		START + 30 * MINUTE,
	);
	assert.equal(
		decideRerun(run, [missing, ...ubuntu]).notBefore,
		START + 30 * MINUTE,
	);
	const { state, check, finishAttempt } = github({ job: missing });
	finishAttempt();
	assert.equal(await check(), true);
	assert.deepEqual(state.reruns, [30]);
});

test("a rerun waits for the last job even when a later read moves the deadline", async () => {
	for (const [attempt, due] of [
		[1, 30],
		[2, 85],
		[3, 145],
	]) {
		for (const updated of [15, 25]) {
			const job = { completed_at: null };
			const { state, check, finishAttempt } = github({
				attempt,
				job,
				companions: [ubuntu[0], noMachine()],
				run: { updated_at: iso(START + updated * MINUTE) },
			});
			finishAttempt();
			assert.equal(
				await check(() => {
					job.completed_at = iso(START + 25 * MINUTE);
				}),
				true,
			);
			assert.deepEqual(state.reruns, [due]);
		}
	}
});

test("a later deadline means another check of the attempt, jobs and pull request", async () => {
	for (const change of ["attempt", "failure", "newer"]) {
		const job = {};
		const newerRuns = [];
		const run = { event: "pull_request" };
		const { state, check, finishAttempt, start } = github({
			run,
			job,
			newerRuns,
			attempt: 2,
		});
		finishAttempt();
		let waits = 0;
		const result = await check(() => {
			if (++waits === 1) job.completed_at = iso(START + 25 * MINUTE);
			else if (change === "attempt") start();
			else if (change === "failure") Object.assign(job, ranAndFailed);
			else newerRuns.push(ciRun({ ...run, run_number: 174 }));
		});
		assert.equal(result, false, change);
		assert.equal(waits, 2);
		assert.deepEqual(state.reruns, []);
	}
});

test("a rerun that somebody starts during the pause is not doubled", async () => {
	const { state, check, finishAttempt, start } = github({ attempt: 2 });
	finishAttempt();
	assert.equal(await check(start), false);
	assert.deepEqual(state.reruns, []);
	// Also when that attempt has ended without a machine: the check of the new attempt repeats it, not this one.
	const ended = github({ attempt: 2 });
	ended.finishAttempt();
	await ended.check(() => {
		ended.start();
		ended.finishAttempt();
	});
	assert.deepEqual(ended.state.reruns, []);
	assert.match(ended.state.log.at(-1), /somebody else/);
});

test("the run is judged again after the pause", async () => {
	const { state, check, finishAttempt } = github({ attempt: 2 });
	finishAttempt();
	const cancel = () => {
		state.record = { conclusion: "cancelled" };
	};
	assert.equal(await check(cancel), false);
	assert.deepEqual(state.reruns, []);
	assert.match(state.log.at(-1), /it ended as cancelled/);
});

test("a question that GitHub fails to answer is asked three times, a rerun is requested once", async () => {
	// The pause of attempt 2 ends 75 minutes after its start; then two questions in a row fail.
	const short = github({ attempt: 2 });
	short.finishAttempt();
	let failures = 2;
	short.state.fails = () =>
		short.state.now >= START + 75 * MINUTE && failures-- > 0;
	assert.equal(await short.check(), true);
	assert.ok(failures < 0);

	const long = github();
	long.finishAttempt();
	long.state.fails = () => true;
	await assert.rejects(long.check(), /GET: HTTP 502/);
	assert.deepEqual(long.state.requests, ["GET", "GET", "GET"]);

	// A rerun request may have worked although its answer was lost.
	const lost = github();
	lost.finishAttempt();
	lost.state.fails = (method) => method === "POST";
	await assert.rejects(lost.check(), /POST: HTTP 502/);
	assert.equal(
		lost.state.requests.filter((method) => method === "POST").length,
		1,
	);
});

test("an incomplete job list starts nothing: the job that is missing may have failed", async () => {
	const { state, check, finishAttempt } = github({ total: 4 });
	finishAttempt();
	await assert.rejects(check(), /listed 3 of 4 jobs/);
	assert.deepEqual(state.reruns, []);
});

test("the script asks for the run of RUN_ID and takes nothing but a number", () => {
	const script = fileURLToPath(
		new URL("../../tools/release/ci-rerun.mjs", import.meta.url),
	);
	// Instead of the network: say what was asked for and end.
	const fetchStub =
		"globalThis.fetch = (url, { method }) => { console.log(method, url); process.exit(0); };";
	const start = (RUN_ID) =>
		spawnSync(
			process.execPath,
			[
				"--import",
				`data:text/javascript,${encodeURIComponent(fetchStub)}`,
				script,
			],
			{
				encoding: "utf8",
				env: { GH_TOKEN: "none", GITHUB_REPOSITORY: "o/r", RUN_ID },
			},
		);
	assert.equal(
		start("7").stdout,
		"GET https://api.github.com/repos/o/r/actions/runs/7\n",
	);
	for (const id of ["", "7; echo x", "7/../8", "-7", "7\n8"]) {
		const { status, stdout, stderr } = start(id);
		assert.deepEqual([status, stdout], [1, ""], JSON.stringify(id));
		assert.match(stderr, /RUN_ID must be the number of a CI run/);
	}
});

test("an old run of a pull request does not cancel the run of its newer commit", async () => {
	const pull = { event: "pull_request", head_branch: "fix/a&b" };
	const other = (fields) => ciRun({ ...pull, run_number: 174, ...fields });
	const superseded = github({ run: pull, newerRuns: [other()] });
	superseded.finishAttempt();
	assert.equal(await superseded.check(), false);
	assert.deepEqual(superseded.state.reruns, []);
	assert.match(superseded.state.query, /branch=fix%2Fa%26b&/);
	// The same branch name in another fork, and an older run of this one, are not newer runs of it.
	const newest = github({
		run: pull,
		newerRuns: [
			other({ head_repository: { id: 2 } }),
			other({ run_number: 172 }),
		],
	});
	newest.finishAttempt();
	assert.equal(await newest.check(), true);
});

test("a superseded pull request skips the pause; a push during it still prevents a rerun", async () => {
	const run = ciRun({ event: "pull_request" });
	const newer = { ...run, run_number: 174 };
	const old = github({ run, attempt: 3, newerRuns: [newer] });
	old.finishAttempt();
	const before = old.state.now;
	assert.equal(await old.check(), false);
	assert.equal(old.state.now, before);
	const newerRuns = [];
	const current = github({ run, attempt: 3, newerRuns });
	current.finishAttempt();
	assert.equal(await current.check(() => newerRuns.push(newer)), false);
	assert.deepEqual(current.state.reruns, []);
});

test("a pull request with no source branch or repository is left alone, even if deleted during the pause", async () => {
	const run = { event: "pull_request" };
	for (const missing of [{ head_branch: null }, { head_repository: null }]) {
		const gone = github({ run: { ...run, ...missing }, attempt: 2 });
		gone.finishAttempt();
		const before = gone.state.now;
		assert.equal(await gone.check(), false);
		assert.equal(gone.state.now, before);
		assert.equal(gone.state.query, undefined);
		const { state, check, finishAttempt } = github({ run, attempt: 2 });
		finishAttempt();
		assert.equal(
			await check(() => {
				state.record = missing;
			}),
			false,
		);
		assert.deepEqual(state.reruns, []);
	}
});

test("the workflow: rights, starts, no pull-request code, no event text in a shell line", () => {
	const workflow = parse(read(".github/workflows/ci-rerun.yml"));
	const ci = parse(read(".github/workflows/ci.yml"));
	assert.deepEqual(workflow.permissions, { actions: "write" });
	assert.deepEqual(workflow.on.workflow_run, {
		workflows: [ci.name],
		types: ["completed"],
	});
	assert.deepEqual(Object.keys(workflow.on), [
		"workflow_run",
		"workflow_dispatch",
	]);
	assert.equal(workflow.concurrency["cancel-in-progress"], false);
	const runId = "${{ inputs.run_id || github.event.workflow_run.id }}";
	assert.equal(workflow.concurrency.group, `ci-rerun-${runId}`);
	assert.deepEqual(Object.keys(workflow.jobs), ["rerun"]);
	const { permissions, steps, ...job } = workflow.jobs.rerun;
	assert.equal(permissions, undefined);
	assert.ok(job["timeout-minutes"] > Math.max(...PAUSES_MINUTES) + 5);
	assert.equal(
		job.if,
		"github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'failure'",
	);
	// The checkout names no ref: started by a CI run it takes the default branch, never the pull request.
	assert.deepEqual(steps, [
		{
			uses: ci.jobs.checks.steps[0].uses,
			with: { "persist-credentials": false },
		},
		{
			run: "node tools/release/ci-rerun.mjs",
			env: { GH_TOKEN: "${{ github.token }}", RUN_ID: runId },
		},
	]);
});
