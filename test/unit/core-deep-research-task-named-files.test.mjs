// The claim gate opens a file outside the run folder only when the user's task
// names that file. Synthetic data only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import test, { after } from "node:test";

import claimGate from "../../workflows/deep-research/helpers/claim-evidence-gate.mjs";
import finalPacket from "../../workflows/deep-research/helpers/final-audit-packet.mjs";
import render from "../../workflows/deep-research/helpers/render-executive.mjs";

const QUOTE = "line two states the fact";
const UNQUOTED = "never shown outside the file";
const NOTES = `line one\n${QUOTE}\n${UNQUOTED}\n`;
const OUTSIDE = "path escapes workflow cwd";
const RUN_ID = "workflow_example_000001";

const root = realpathSync(mkdtempSync(join(tmpdir(), "task-named-files-")));
const put = (path, text = NOTES) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
	return join(root, path);
};
const cwd = join(root, "project");
const out = join(root, "out");
const notes = put("out/notes.md");
put("project/inside.md");
// `~/` is this home, never the developer's; a host runs in its project folder.
const before = { home: process.env.HOME, cwd: process.cwd() };
process.env.HOME = join(root, "home");
process.chdir(cwd);
after(() => {
	process.chdir(before.cwd);
	process.env.HOME = before.home;
	rmSync(root, { recursive: true, force: true });
});

// `record` is the run record on disk; null writes none. `candidate` is the
// candidate's source ref, by default the one of the evidence.
async function audit(task, evidence, overrides = {}) {
	const { quote = QUOTE, context = {}, sources = {}, status } = overrides;
	const row =
		typeof evidence === "string"
			? { file: evidence, lineStart: 2, lineEnd: 2, quote }
			: evidence;
	const stateCwd = mkdtempSync(join(root, "state-"));
	const record =
		overrides.record === undefined ? { runId: RUN_ID } : overrides.record;
	if (record) {
		const dir = join(stateCwd, ".agent-workflow/workflows", RUN_ID);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "run.json"), JSON.stringify(record));
	}
	const result = await claimGate({
		sources: {
			plan: { factSlots: [{ id: "slot-1" }] },
			"sanitize-claims": {
				claimInventory: {
					verificationCandidates: [
						{
							id: "claim-1",
							claim: "the notes state the fact",
							factSlotIds: ["slot-1"],
							sourceRefs: [overrides.candidate ?? row.file],
						},
					],
				},
			},
			"verify-claims": {
				id: "claim-1",
				status: status ?? "verified",
				evidence: [row],
			},
			...sources,
		},
		options: { requireFetchedEvidenceForVerified: true },
		context: { cwd, stateCwd, runId: RUN_ID, runtimeTask: task, ...context },
	});
	const claim = result.auditedClaims[0];
	assert.ok(!JSON.stringify(result).includes(UNQUOTED), "no file text leaks");
	return {
		status: claim.status ?? claim.verdict,
		code: claim.evidenceGate?.reasonCode ?? null,
		local: claim.localQuoteGate?.[0],
	};
}

async function assertRead(task, cited, label = task, overrides = {}) {
	const { status, local } = await audit(task, cited, overrides);
	assert.equal(local?.reason, undefined, label);
	assert.equal(status, "verified", label);
	assert.deepEqual(
		Object.keys(local).sort(),
		["file", "index", "lineEnd", "lineStart", "matchScope", "status"],
		"only the match and its lines are returned",
	);
}

async function assertRefused(
	task,
	cited,
	{ why = OUTSIDE, label = task, ...overrides } = {},
) {
	const { status, code, local } = await audit(task, cited, overrides);
	assert.equal(status, "partially_supported", label);
	assert.equal(code, "local_quote_unreadable", label);
	if (why !== null) assert.equal(local.reason, why, label);
}

test("a file the task names by its absolute path is read, in every way to write it", async () => {
	const spaced = put("out/My Notes/a b.md");
	const korean = put("out/메모.md");
	for (const [task, cited] of [
		[`Read ${notes} and check it.`, notes],
		[`${notes}`, notes],
		[`Read ${notes}.`, notes],
		[`Compare:\n- ${notes}\n- something else`, notes],
		[`the notes (${notes}), then the web`, notes],
		[`the [notes](${notes}) file`, notes],
		[`Read \`${notes}\`.`, notes],
		[`Read "${notes}", please`, notes],
		[`"Read ${notes}"`, notes],
		[`Read “${notes}”`, notes],
		[`${notes}를 읽고 정리해 주세요.`, notes],
		[`\`${notes}\`에서 확인`, notes],
		[`(${notes})의 내용`, notes],
		[`${korean}은 메모입니다`, korean],
		[`Read "${spaced}"`, spaced],
		[`Read \`${spaced}\` first`, spaced],
		[`Read ${out}/sub/../notes.md`, notes],
		[`Read ${out}/./notes.md`, notes],
	])
		await assertRead(task, cited);
	for (const cited of [
		`${notes}:2`,
		`local_repo:${notes}:2`,
		`${notes}#L2`,
		`${out}/sub/../notes.md`,
	])
		await assertRead(`Read ${notes}`, cited, cited);
});

test("a named file must exist and contain the quote where the row says", async () => {
	const task = `Read ${notes} and ${out}/missing.md`;
	const wrong = await audit(task, notes, { quote: "not in the file" });
	assert.equal(wrong.code, "local_quote_mismatch");
	const line = await audit(task, {
		file: notes,
		lineStart: 1,
		lineEnd: 1,
		quote: QUOTE,
	});
	assert.equal(line.code, "local_quote_mismatch");
	await assertRefused(task, `${out}/missing.md`, { why: "ENOENT" });
	// Naming a file verifies nothing the verifier did not verify.
	const partial = await audit(task, notes, { status: "partially_supported" });
	assert.equal(partial.status, "partially_supported");
	assert.equal(partial.local, undefined);
});

test("`~/` names a file of the home folder, on either side", async () => {
	const home = put("home/docs/notes.md");
	await assertRead("Read ~/docs/notes.md and check it.", home);
	await assertRead("Read `~/docs/notes.md`", "~/docs/notes.md");
	await assertRead("~/docs/notes.md를 읽어 주세요", "~/docs/notes.md:2");
	await assertRead(`Read ${home}`, "~/docs/notes.md");
	await assertRefused("Read ~/docs/other.md", home);
	await assertRefused("Read ~/docs/other.md", "~/docs/notes.md", {
		why: "ENOENT",
	});
	await assertRefused(`Read ~/${notes}`, notes);
	await assertRefused("Read ~someone/docs/notes.md", home);
});

test("a brace list names each of its files and no other", async () => {
	const [a, b, c] = ["a", "b", "c"].map((name) => put(`out/set/${name}.md`));
	for (const task of [
		`Read ${out}/set/{a,b}.md .`,
		`Read ${out}/set/{a,b}.md.`,
		`Read \`${out}/set/{a,b}.md\``,
		`Read ${out}/set/{a.md,b.md}, then stop`,
		`${out}/set/{a,b}.md를 읽어 주세요`,
	]) {
		await assertRead(task, a);
		await assertRead(task, b);
		await assertRefused(task, c);
	}
	for (const task of [
		`Read ${root}/{out,other}/set/a.md`,
		`Read ${out}/set/{a}.md`,
		`Read ${out}/set/{a,{b,c}}.md`,
		`Read ${out}/{set/a,set/b}.md`,
	])
		await assertRefused(task, a);
});

test("a file the task does not name itself is refused, whatever it looks like", async () => {
	for (const name of ["other.md", "notes.md.bak", "notes.mdx", "notes"])
		put(`out/${name}`);
	put("out/deeper/notes.md");
	const upper = join(out, "NOTES.md");
	for (const [task, cited] of [
		// Only its folder, alone or with the name apart from it.
		[`Read ${out}`, notes],
		[`Read ${out}/`, notes],
		[`Read ${out} (the main notes.md, other.md)`, notes],
		[`Read ${out}/ and notes.md`, notes],
		[`Read ${out}/*.md`, notes],
		["Read notes.md", notes],
		["", notes],
		[undefined, notes],
		// A longer, shorter or differently cased name is another file.
		[`Read ${notes}`, `${out}/other.md`],
		[`Read ${notes}`, `${notes}.bak`],
		[`Read ${notes}`, `${out}/notes.mdx`],
		[`Read ${notes}`, `${out}/notes`],
		[`Read ${notes}`, `${out}/deeper/notes.md`],
		[`Read ${notes}`, `${notes}/notes.md`],
		[`Read ${notes}`, `${notes}/../other.md`],
		[`Read ${notes}`, upper],
		[`Read ${upper}`, notes],
		[`Read ${notes}.bak`, notes],
		[`Read ${notes}-old`, notes],
		[`Read ${notes}/more`, notes],
		[`Read ${notes}:2`, notes],
		[`Read "${notes} or another"`, notes],
		// The text of the path must start there.
		[`Read https://files.example.org${notes}`, notes],
		[`Read file://${notes}`, notes],
		[`Read backup${notes}`, notes],
		[`Read ..${notes}`, notes],
		// Two names never join into a third.
		[`Read ${out}/sub/x.md or ../../notes.md`, notes],
		// A relative path stays inside the run folder.
		[`Read ${notes}`, relative(cwd, notes)],
		[`Read ${relative(cwd, notes)}`, relative(cwd, notes)],
	])
		await assertRefused(task, cited, { label: `${task} | ${cited}` });
});

test("a hidden path is never a name, whatever the task says", async () => {
	const config = put("home/.tool/config.toml");
	const env = put("out/.env");
	const nested = put("out/.cache/deep/notes.md");
	const dots = put("out/..notes.md");
	for (const [task, cited] of [
		["Never print ~/.tool/config.toml.", config],
		["Never print `~/.tool/config.toml`", config],
		[`Read ${config} for me`, config],
		[`Read ${env}`, env],
		[`Read "${env}"`, env],
		[`Read ${out}/{.env,notes}.md or ${out}/{.env,notes.md}`, env],
		[`Read ${nested}`, nested],
		[`Read ${out}/.cache/deep/{notes,other}.md`, nested],
		[`Read ${dots}`, dots],
		// Nor through a hidden folder and out again, on either side.
		[`Read ${out}/.cache/../notes.md`, notes],
		["Read ~/.tool/../../out/notes.md", notes],
		[`Read ${notes}`, `${out}/.cache/../notes.md`],
	])
		await assertRefused(task, cited, { label: `${task} | ${cited}` });
	// `~/` that names nothing is a folder of the run folder, as for any row.
	await assertRefused("Read ~/.tool/config.toml", "~/.tool/config.toml", {
		why: "ENOENT",
	});
	// A dot elsewhere in a name hides nothing.
	const dotted = put("out/v1.2/a..b.md");
	await assertRead(`Read ${dotted}`, dotted);
	// The run folder keeps its own rule.
	await assertRead("Check it.", relative(cwd, put("project/.notes/a.md")));
});

// Gate, packet and report. The renderer gets no run id, so it writes no files.
async function report(task, claims) {
	const stateCwd = mkdtempSync(join(root, "state-"));
	const dir = join(stateCwd, ".agent-workflow/workflows", RUN_ID);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "run.json"), JSON.stringify({ runId: RUN_ID }));
	const ids = Object.keys(claims);
	const sources = {
		plan: { factSlots: [{ id: "slot-1" }] },
		"normalize-claims": {
			claimInventory: {
				verificationCandidates: ids.map((id) => ({
					id,
					claim: `Finding ${id} holds.`,
					factSlotIds: ["slot-1"],
					sourceRefs: claims[id].map(([file]) => file),
				})),
			},
			factSlotCoverage: [{ slotId: "slot-1", status: "filled" }],
			coverageGaps: [],
		},
	};
	for (const id of ids)
		sources[`verify-claims.${id}`] = {
			id,
			status: "verified",
			evidence: claims[id].map(([file, quote]) => ({
				file,
				lineStart: 1,
				lineEnd: 1,
				quote,
			})),
		};
	sources["audit-claims"] = await claimGate({
		sources,
		options: { requireFetchedEvidenceForVerified: true },
		context: { cwd, stateCwd, runId: RUN_ID, runtimeTask: task },
	});
	const rendered = await render({
		sources: {
			"final-audit-packet": await finalPacket({ sources }),
			"final-audit": {
				schema: "deep-research-final-synthesis-v2",
				digest: "The documents give values.",
				inputIntegrity: { status: "complete" },
				synthesis: {
					bottomLine: "The documents give values.",
					comparisonRows: [],
					keyFindingIds: ids,
					recommendations: [],
					actionPlan: [],
					caveatNotes: [],
					parentDecisionNotes: [],
				},
			},
		},
		context: { cwd },
	});
	const section = (id) =>
		rendered.reportMarkdown
			.split(/^(?=#{2,3} )/mu)
			.find((part) => part.includes(`Finding ${id} holds.`));
	return {
		all: [
			rendered.reportMarkdown,
			rendered.auditMarkdown,
			rendered.completionSummaryMarkdown,
		].join("\n"),
		sections: Object.fromEntries(ids.map((id) => [id, section(id)])),
	};
}

test("the report shows a named file's quote like any local quote, and no quote of a hidden or unnamed file", async () => {
	const quotes = {
		inside: "states its amber value",
		named: "states its cobalt value",
		hidden: "states its crimson value",
		unnamed: "states its olive value",
	};
	const files = {
		inside: put("project/amber.md", `It ${quotes.inside}.\n`),
		named: put("out/cobalt.md", `It ${quotes.named}.\n`),
		hidden: put("home/.tool/crimson.toml", `It ${quotes.hidden}.\n`),
		unnamed: put("out/olive.md", `It ${quotes.unnamed}.\n`),
	};
	const row = (id) => [files[id], quotes[id]];
	const { all, sections } = await report(
		`Read ${files.named}. Never print ~/.tool/crimson.toml or ${files.hidden}.`,
		{
			inside: [row("inside")],
			named: [row("named")],
			hidden: [row("hidden")],
			unnamed: [row("unnamed")],
			mixed: [row("named"), row("hidden")],
		},
	);
	assert.match(sections.inside, /^### \*\*Verified\*\* /u);
	assert.ok(sections.inside.includes(quotes.inside));
	assert.equal(
		sections.named
			.replaceAll(files.named, files.inside)
			.replaceAll(quotes.named, quotes.inside)
			.replaceAll("Finding named", "Finding inside"),
		sections.inside,
	);
	for (const id of ["hidden", "unnamed", "mixed"])
		assert.match(sections[id], /^### \*\*Partly supported\*\* /u, id);
	assert.ok(sections.mixed.includes(quotes.named));
	assert.ok(!all.includes(quotes.hidden), "hidden");
	assert.ok(!all.includes(quotes.unnamed), "unnamed");
	assert.ok(
		all.includes(
			"Outside it, only files whose full path is in the task can be opened, and never hidden files or files in hidden folders.",
		),
	);
});

test("model output cannot name a file", async () => {
	const named = `Read ${notes}`;
	await assertRefused("Check the notes.", notes, {
		sources: {
			plan: { factSlots: [{ id: "slot-1" }], task: named, runtimeTask: named },
			"normalize-input-packet": { packet: { plan: { task: named } } },
			"normalize-claims": { runtimeTask: named, task: named },
		},
	});
	await assertRefused("Check the notes.", {
		file: notes,
		lineStart: 2,
		quote: QUOTE,
		task: named,
		runtimeTask: named,
		relevance: named,
	});
	// A file the task names does not name others.
	const list = put("out/list.md", `${QUOTE}\n${notes}\n`);
	await assertRefused(`Read ${list}`, notes);
});

test("only the task of a run the user started counts", async () => {
	const task = `Read ${notes}`;
	for (const [label, record] of Object.entries({
		"started by another run": { runId: RUN_ID, parentRunId: "workflow_x_1" },
		"another run's record": { runId: "workflow_example_000002" },
		"no record": null,
	}))
		await assertRefused(task, notes, { label, record });
	await assertRefused(task, notes, { context: { runId: undefined } });
});

test("a named path keeps every rule for the file that is opened", async () => {
	const secret = put("private/secret.md");
	symlinkSync(secret, join(out, "link.md"));
	symlinkSync(join(root, "private"), join(out, "linked"));
	for (const path of [join(out, "link.md"), join(out, "linked/secret.md")]) {
		await assertRefused(`Read ${path}`, path, {
			why: "symlinked evidence path",
		});
		// Nor does the link name its target.
		await assertRefused(`Read ${path}`, secret);
	}
	const irregular = "not a bounded regular file inside workflow cwd";
	const fifo = join(out, "pipe.md");
	execFileSync("mkfifo", [fifo]);
	for (const path of [
		fifo,
		"/dev/null",
		out,
		put("out/large.md", `${NOTES}${"x".repeat(4 * 1024 * 1024)}`),
	])
		await assertRefused(`Read ${path}`, path, { why: irregular });
	const binary = join(out, "binary.md");
	writeFileSync(binary, Buffer.from([0x66, 0xff, 0xfe, 0x0a]));
	await assertRefused(`Read ${binary}`, binary, {
		why: "ERR_ENCODING_INVALID_ENCODED_DATA",
	});
	const growing = put("out/growing.md");
	await assertRefused(`Read ${growing}`, growing, {
		why: "evidence file changed during read",
		context: {
			signal: { throwIfAborted: () => appendFileSync(growing, "more\n") },
		},
	});
});

test("a link the system keeps in `/` is the same path on both sides", async (t) => {
	// macOS: /tmp and /var are links into /private.
	const alias = tmpdir();
	const real = realpathSync(alias);
	if (alias.split("/")[1] === real.split("/")[1])
		return t.skip("no such link on this system");
	const other = join(alias, basename(root), "out/notes.md");
	await assertRead(`Read ${other}`, notes);
	await assertRead(`Read ${notes}`, other);
	await assertRead(`Read ${other}`, other);
});

// Every pair is one file: the candidate has one spelling, the evidence the other.
async function assertOneFile(task, pairs, context = {}) {
	for (const [candidate, cited] of pairs)
		await assertRead(task, cited, `${candidate} | ${cited}`, {
			candidate,
			context,
		});
}
const bothWays = (a, b) => [
	[a, b],
	[b, a],
];

test("a claim and its evidence may spell one file in two ways", async () => {
	const home = put("home/docs/notes.md");
	await assertOneFile("Read ~/docs/notes.md and check it.", [
		...bothWays("~/docs/notes.md", home),
		...bothWays("~/docs/notes.md:2", `local_repo:${home}:2`),
		...bothWays("~/docs/sub/.././notes.md", home),
		["../home/docs/notes.md", "~/docs/notes.md"],
	]);
	await assertOneFile(`Read ${home}`, bothWays("~/docs/notes.md", home));
	// In the run folder: the evidence's own spelling must still be one the check
	// opens, so `~/` there needs the task's name as before.
	const inside = put("home/proj/in.md");
	const context = { cwd: dirname(inside) };
	await assertOneFile(
		"Read ~/proj/in.md",
		bothWays("~/proj/in.md", "in.md"),
		context,
	);
	await assertOneFile(
		"Read ~/proj/in.md",
		bothWays("~/proj/in.md", inside),
		context,
	);
	await assertOneFile("Check it.", [["~/proj/in.md", "in.md"]], context);
	await assertOneFile(
		"Check it.",
		[
			["~/proj/in.md", "in.md:2"],
			["in.md:2", inside],
		],
		context,
	);
	// The run folder itself, given through a link.
	symlinkSync(cwd, join(root, "run-link"));
	await assertOneFile(
		"Check it.",
		[
			[join(cwd, "inside.md"), "inside.md"],
			[join(root, "run-link/inside.md"), join(cwd, "inside.md")],
		],
		{ cwd: join(root, "run-link") },
	);
});

test("a link the system keeps in `/` is one spelling of the file for a claim and its evidence", async (t) => {
	const alias = join(tmpdir(), basename(root));
	if (alias.split("/")[1] === root.split("/")[1])
		return t.skip("no such link on this system");
	const other = join(alias, "out/notes.md");
	for (const task of [`Read ${notes}`, `Read ${other}`])
		await assertOneFile(task, bothWays(other, notes));
	await assertOneFile("Check it.", [
		[join(alias, "project/inside.md"), "inside.md"],
	]);
	await assertOneFile(
		"Check it.",
		[
			[join(cwd, "inside.md"), "inside.md"],
			["inside.md", join(cwd, "inside.md")],
		],
		{ cwd: join(alias, "project") },
	);
});

test("two files stay two for a claim and its evidence, however alike their paths are", async () => {
	const home = put("home/docs/notes.md");
	const twin = put("home2/docs/notes.md");
	const shorter = put("home/notes.md");
	const own = put("project/~/docs/own.md");
	const homeOwn = put("home/docs/own.md");
	symlinkSync(home, join(out, "to-home.md"));
	symlinkSync(join(root, "home/docs"), join(out, "to-docs"));
	symlinkSync(join(cwd, "inside.md"), join(cwd, "to-inside.md"));
	for (const [a, b] of [
		["~/docs/notes.md", twin],
		["~home2/docs/notes.md", twin],
		["~/docs/../notes.md", home],
		["~/docs/notes.md", shorter],
		["~/docs/notes.md", "docs/notes.md"],
		// Letter case: another file where the volume tells them apart.
		["~/docs/NOTES.md", home],
		["~/Docs/notes.md", home],
		// Only a link in `/` is followed.
		[join(out, "to-home.md"), "~/docs/notes.md"],
		[join(out, "to-docs/notes.md"), home],
		["to-inside.md", "inside.md"],
		// A folder of the run folder that is really named `~`.
		["~/docs/own.md", homeOwn],
		[own, homeOwn],
		[join(cwd, "~/docs/notes.md"), home],
	])
		for (const [candidate, cited] of bothWays(a, b)) {
			const task = `Read ~/docs/notes.md, ${home}, ${twin}, ${shorter} and ${homeOwn}`;
			const label = `${candidate} | ${cited}`;
			const { status, code, local } = await audit(task, cited, { candidate });
			assert.equal(status, "partially_supported", label);
			assert.equal(code, "evidence_source_mismatch", label);
			assert.equal(local, undefined, label);
		}
});

test("a second spelling opens no file that one spelling does not open", async () => {
	const home = put("home/docs/notes.md");
	const config = put("home/.tool/config.toml");
	symlinkSync(home, join(root, "home/docs/link.md"));
	for (const [task, full, whyFull, whyHome] of [
		["Read ~/docs/other.md", home, OUTSIDE, "ENOENT"],
		["Read ~/docs", home, OUTSIDE, "ENOENT"],
		["Read ~/docs/", home, OUTSIDE, "ENOENT"],
		["Read ~/.tool/config.toml", config, OUTSIDE, "ENOENT"],
		[
			"Read ~/docs/link.md",
			join(root, "home/docs/link.md"),
			"symlinked evidence path",
			"symlinked evidence path",
		],
	]) {
		const short = full.replace(process.env.HOME, "~");
		await assertRefused(task, full, { why: whyFull, candidate: short });
		await assertRefused(task, short, { why: whyHome, candidate: full });
	}
	// The run folder's own file, cited as `~/` without the task's name.
	const inside = put("home/proj/in.md");
	await assertRefused("Check it.", "~/proj/in.md", {
		why: "ENOENT",
		candidate: "in.md",
		context: { cwd: dirname(inside) },
	});
	for (const [candidate, cited, why] of [
		["~/docs/notes.md", home, OUTSIDE],
		[home, "~/docs/notes.md", "ENOENT"],
	])
		await assertRefused("Read ~/docs/notes.md", cited, {
			why,
			candidate,
			record: { runId: RUN_ID, parentRunId: "workflow_x_1" },
		});
});

test("files inside the run folder need no name", async () => {
	for (const cited of ["inside.md", join(cwd, "inside.md")])
		await assertRead("Check the notes.", cited, cited);
	symlinkSync(notes, join(cwd, "link.md"));
	await assertRefused(`Read ${notes}`, "link.md", {
		why: "symlinked evidence path",
	});
});
