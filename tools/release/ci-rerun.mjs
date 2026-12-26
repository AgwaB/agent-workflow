#!/usr/bin/env node
// Starts the failed jobs of a CI run again when GitHub never gave them a machine (.github/workflows/ci-rerun.yml).
// GitHub cancels a job that waited 15 minutes for a hosted machine, and the run ends as `failure` although nothing
// ran and failed. A run with any job that did run and did not pass is left alone: a real failure stays red.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const CI_WORKFLOW = ".github/workflows/ci.yml";

/**
 * Minutes between GitHub giving up and the next attempt; one entry per rerun, so the list is also the bound.
 * The first is short because waiting longer did not help (macOS jobs, November and December 2026): in 12 other public
 * repositories about half of the first reruns got a machine, those within 2 minutes as often as those after 20 or more;
 * here 5 of 7 did, 1 to 16 minutes after GitHub gave up. The next two are long because a shortage can last: on
 * 2026-12-23 four attempts within 100 minutes got none.
 */
export const PAUSES_MINUTES = [5, 60, 120];

/** How often one question to GitHub is asked, and the seconds in between. */
const TRIES = 3;
const RETRY_SECONDS = 30;

/** GitHub cancelled the job in the queue: no machine, no step. Anything unclear counts as a job that ran. */
export function neverGotMachine(job) {
	return (
		job.conclusion === "cancelled" &&
		Array.isArray(job.steps) &&
		job.steps.length === 0 &&
		(job.runner_id === 0 || job.runner_id === null) &&
		!job.runner_name
	);
}

/** Whether the latest attempt of a run is tried again, from GitHub's own run and job records. */
export function decideRerun(run, jobs, now = Date.now) {
	const leave = (reason) => ({ rerun: false, reason });
	if (run.path !== CI_WORKFLOW) return leave("it is not a CI run");
	if (run.status !== "completed") return leave("it has not ended");
	// A person or a newer push that cancels a run leaves queued jobs that look the same, but the run is `cancelled`.
	if (run.conclusion !== "failure")
		return leave(`it ended as ${run.conclusion}`);
	const notPassed = jobs.filter((job) => job.conclusion !== "success");
	if (notPassed.length === 0) return leave("no job is left to repeat");
	const ran = notPassed.filter((job) => !neverGotMachine(job)).length;
	if (ran > 0) return leave(`${ran} job(s) ran and did not pass`);
	const pause = PAUSES_MINUTES[run.run_attempt - 1];
	if (pause === undefined)
		return leave(`no machine came in ${run.run_attempt} attempts`);
	const updated = Date.parse(run.updated_at);
	const gaveUpAt = Math.max(
		...notPassed.map((job) => {
			const end = Date.parse(job.completed_at);
			if (Number.isFinite(end)) return end;
			return Number.isFinite(updated) ? updated : now();
		}),
	);
	return { rerun: true, notBefore: gaveUpAt + pause * 60_000 };
}

/**
 * One rerun at most; the next attempt's end starts the workflow again. GitHub documents that events caused by a
 * workflow's own token start nothing, but in practice the end of such a rerun does. The bound holds either way: it is
 * GitHub's attempt number, and an attempt that somebody else started during the pause is left alone.
 */
export async function rerunIfNoMachineCame({ runId, api, sleep, now, log }) {
	// One failed answer must not end the chain. Only reading is tried again: a rerun request that seems to have failed
	// may have worked.
	const get = async (path) => {
		for (let tries = 1; ; tries++) {
			try {
				return await api("GET", path);
			} catch (error) {
				if (tries === TRIES) throw error;
				log(`GitHub did not answer, asking again in ${RETRY_SECONDS} s`);
				await sleep(RETRY_SECONDS * 1000);
			}
		}
	};
	let firstSeen;
	const look = async () => {
		const run = await get(`actions/runs/${runId}`);
		const { jobs, total_count: total } = await get(
			`actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`,
		);
		if (jobs.length !== total)
			throw new Error(`GitHub listed ${jobs.length} of ${total} jobs`);
		// A missing timestamp must not start a fresh pause on every read.
		firstSeen ??= now();
		return { run, decision: decideRerun(run, jobs, () => firstSeen) };
	};
	const leave = (attempt, reason) => {
		log(`CI run ${runId}, attempt ${attempt}: not started again, ${reason}`);
		return false;
	};

	let current = await look();
	const attempt = current.run.run_attempt;
	for (let waits = 0; ; waits++) {
		const { run, decision } = current;
		if (run.run_attempt !== attempt)
			return leave(attempt, "somebody else did that during the pause");
		if (!decision.rerun) return leave(attempt, decision.reason);
		const blocker = await pullRequestBlocker(run, get);
		if (blocker) return leave(attempt, blocker);
		const remaining = decision.notBefore - now();
		if (waits > 0 && remaining <= 0) break;
		// Allow one correction, but never chase a moving deadline indefinitely.
		if (waits === 2) return leave(attempt, "the deadline moved again");
		log(
			`CI run ${runId}, attempt ${attempt}: only jobs without a machine; next attempt not before ${new Date(decision.notBefore).toISOString()}`,
		);
		await sleep(Math.max(0, remaining));
		current = await look();
	}
	await api("POST", `actions/runs/${runId}/rerun-failed-jobs`);
	log(`CI run ${runId}: started attempt ${attempt + 1}`);
	return true;
}

/** ci.yml keeps one run per pull request: repeating an old one would cancel the run of the newer commit. */
async function pullRequestBlocker(run, get) {
	if (run.event !== "pull_request") return;
	if (!run.head_branch || !run.head_repository?.id)
		return "the pull request source is unknown";
	const branch = encodeURIComponent(run.head_branch);
	const { workflow_runs: runs } = await get(
		`actions/workflows/ci.yml/runs?event=pull_request&branch=${branch}&per_page=100`,
	);
	if (
		runs.some(
			(other) =>
				other.run_number > run.run_number &&
				other.head_repository?.id === run.head_repository.id,
		)
	)
		return "the pull request has a newer run";
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const { GH_TOKEN, GITHUB_REPOSITORY, RUN_ID } = process.env;
	if (!/^\d+$/.test(RUN_ID ?? ""))
		throw new Error("RUN_ID must be the number of a CI run");
	await rerunIfNoMachineCame({
		runId: RUN_ID,
		api: async (method, path) => {
			const response = await fetch(
				`https://api.github.com/repos/${GITHUB_REPOSITORY}/${path}`,
				{
					method,
					headers: {
						accept: "application/vnd.github+json",
						authorization: `Bearer ${GH_TOKEN}`,
						"x-github-api-version": "2022-11-28",
					},
				},
			);
			if (!response.ok)
				throw new Error(
					`${method} ${path}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`,
				);
			return method === "GET" ? response.json() : undefined;
		},
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
		now: Date.now,
		log: console.log,
	});
}
