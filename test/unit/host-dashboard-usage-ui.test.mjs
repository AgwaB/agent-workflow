// test-tier: integration
// A partial cost is marked wherever the dashboard shows it, and tokens without a price say so.
import assert from "node:assert/strict";
import test from "node:test";
import { createBrowser, findChrome } from "../helpers/dashboard-browser.mjs";
import { createFixtureServer } from "../helpers/dashboard-ui-fixture-server.mjs";

const chrome = await findChrome();
const options = {
	skip: chrome ? false : "Chrome is not installed",
	timeout: 120_000,
};
const complete = "workflow_mvt23704_e8e6d7";

async function open(t, change, path) {
	const fixture = await createFixtureServer();
	t.after(() => fixture.close());
	change(fixture.runs.get(complete));
	const browser = await createBrowser(chrome);
	t.after(() => browser.close());
	await browser.open(`${fixture.origin}/${path}`, 1440, 900);
	return browser;
}
/** The definition rows of the first list whose rows include a cost. */
const usageRows = (browser) =>
	browser.evaluate(() => {
		const rows = [...document.querySelectorAll("#inspector dt")].map((dt) => [
			dt.textContent,
			dt.nextElementSibling.textContent,
		]);
		return Object.fromEntries(rows);
	});
const waitForCost = (browser) =>
	browser.waitFor(() =>
		[...document.querySelectorAll("#inspector dt")].some(
			(dt) => dt.textContent === "Cost",
		),
	);

test(
	"dashboard usage: a sum that leaves out an attempt has a + and says why",
	options,
	async (t) => {
		const browser = await open(
			t,
			(run) => {
				const triage = run.tasks.find((task) => task.specId === "triage.main");
				triage.usage = {
					input: 900,
					output: 100,
					total: 1000,
					costUsd: 4.5,
					costIncomplete: true,
					tokensIncomplete: true,
				};
				run.cost = {
					costUsd: 4.5,
					agentsReporting: 8,
					agentTotal: 8,
					incomplete: true,
				};
			},
			`?run=${complete}&layout=timeline&task=triage.main`,
		);
		await waitForCost(browser);
		const rows = await usageRows(browser);
		assert.equal(rows.Cost, "$4.50+");
		assert.equal(rows["Total tokens"], "1,000+");
		assert.equal(rows.Note, "Usage missing for some attempts");
		assert.deepEqual(
			await browser.evaluate(() => {
				const cell = document.querySelector(
					'.tl-row[data-row="stage:triage"] .tl-cost',
				);
				return [cell.textContent, cell.title];
			}),
			["$4.50+", "Cost missing for some attempts"],
		);
		await browser.open(
			(await browser.evaluate(() => location.origin)) + "/",
			1440,
			900,
		);
		await browser.waitFor(() =>
			document.querySelector("#home-recent .home-cost"),
		);
		assert.deepEqual(
			await browser.evaluate(() => {
				const cell = document.querySelector("#home-recent .home-cost");
				return [cell.textContent, cell.title];
			}),
			["$4.50+", "8 of 8 agents reported cost. Cost missing for some attempts"],
		);
	},
);

test(
	"dashboard usage: when only a price is missing, the note is about the cost",
	options,
	async (t) => {
		const browser = await open(
			t,
			(run) => {
				Object.assign(run.usage, { costUsd: 4.5, costIncomplete: true });
			},
			`?run=${complete}&view=details`,
		);
		await waitForCost(browser);
		const rows = await usageRows(browser);
		assert.equal(rows.Cost, "$4.50+");
		assert.equal(rows["Total tokens"], "387,457");
		assert.equal(rows.Note, "Cost missing for some attempts");
	},
);

test(
	"dashboard usage: tokens without a price say so, never $0 or nothing",
	options,
	async (t) => {
		const browser = await open(
			t,
			(run) => {
				for (const task of run.tasks)
					if (task.usage)
						task.usage = {
							input: 900,
							output: 100,
							total: 1000,
							costUsd: null,
						};
				run.cost = {
					costUsd: null,
					agentsReporting: 0,
					agentTotal: 8,
					unpriced: true,
				};
			},
			`?run=${complete}&layout=timeline&task=triage.main`,
		);
		await waitForCost(browser);
		const rows = await usageRows(browser);
		assert.equal(rows.Cost, "No price");
		assert.equal(rows["Total tokens"], "1,000");
		assert.equal("Note" in rows, false);
		// The timeline says the same as the details; a stage without any usage stays "n/a".
		assert.deepEqual(
			await browser.evaluate(() =>
				["triage", "reviewers", "dedup-findings"].map(
					(id) =>
						document.querySelector(`.tl-row[data-row="stage:${id}"] .tl-cost`)
							.textContent,
				),
			),
			["No price", "No price", "n/a"],
		);
		const origin = await browser.evaluate(() => location.origin);
		await browser.open(`${origin}/?run=${complete}&view=report`, 1440, 900);
		await browser.waitFor(() => document.querySelector(".report-cost"));
		assert.equal(
			await browser.evaluate(
				() => document.querySelector(".report-cost").textContent,
			),
			"No price",
		);
		await browser.open(
			(await browser.evaluate(() => location.origin)) + "/",
			1440,
			900,
		);
		await browser.waitFor(() =>
			document.querySelector("#home-recent .home-cost"),
		);
		assert.deepEqual(
			await browser.evaluate(() => {
				const cell = document.querySelector("#home-recent .home-cost");
				return [
					cell.textContent,
					cell.title,
					cell.classList.contains("muted"),
					document.querySelector('[data-workflow="deep-review"] .c-cost')
						.textContent,
				];
			}),
			[
				"No price",
				"No cost reported (0 of 8 agents reported)",
				true,
				"No price",
			],
		);
	},
);
