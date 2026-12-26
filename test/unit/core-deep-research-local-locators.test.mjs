// One local file is one identity however a model spells it (prefix, line
// suffix, free text, absolute path), a dotted label is not a file, and a path
// of the diff a URL shows is not a local file. Quotes are still matched against
// the file bytes. Synthetic data only.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import claimGate from "../../workflows/deep-research/helpers/claim-evidence-gate.mjs";
import { nonLocalFieldsOfUrlRow } from "../../workflows/deep-research/helpers/local-quote-gate.mjs";

const QUOTE = "line two states the fact";
const NOTES = `line one\n${QUOTE}\nline three\nline four\n`;
const PULL_FILES = "https://github.com/example-owner/example-repo/pull/7/files";

async function tempCwd(t, files = {}) {
	const cwd = await realpath(
		await mkdtemp(join(tmpdir(), "claim-gate-local-locators-")),
	);
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const all = {
		"docs/My Notes/notes.md": NOTES,
		"docs/notes.md": NOTES,
		"docs/other.md": "unrelated text\n",
		"README.md": NOTES,
		...files,
	};
	for (const [path, text] of Object.entries(all)) {
		await mkdir(dirname(join(cwd, path)), { recursive: true });
		await writeFile(join(cwd, path), text);
	}
	return cwd;
}

async function audit(cwd, evidence, candidate = {}, status = "verified") {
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
							...candidate,
						},
					],
				},
			},
			"verify-claims": { id: "claim-1", status, evidence: [evidence].flat() },
		},
		options: {
			requireFetchedEvidenceForVerified: true,
			downgradeExactQuantitativeWithoutSource: true,
			allowAdditionalCorroboratingSourcesForVerified: true,
		},
		context: { cwd },
	});
	const claim = result.auditedClaims[0];
	return {
		claim,
		status: claim.status ?? claim.verdict,
		reason: claim.evidenceGate?.reasonCode ?? null,
	};
}

const typedRow = (file, extra = {}) => ({
	file,
	lineStart: 2,
	lineEnd: 2,
	quote: QUOTE,
	...extra,
});

test("candidate and evidence naming one local file in different spellings match", async (t) => {
	const cwd = await tempCwd(t);
	const spellings = [
		["docs/notes.md:2", "docs/notes.md"],
		["docs/notes.md:1-3", "docs/notes.md"],
		["docs/notes.md:L1-L3", "docs/notes.md"],
		["docs/notes.md:L2:heading()", "docs/notes.md"],
		["docs/notes.md#L1-L3", "docs/notes.md"],
		["docs/notes.md#heading", "docs/notes.md"],
		["local_repo:docs/notes.md:2", "docs/notes.md"],
		["local:docs/notes.md", "./docs/notes.md"],
		["docs/notes.md", "local_repo:docs/notes.md"],
		["docs/My Notes/notes.md:2", "docs/My Notes/notes.md"],
		["local_repo docs/notes.md symbol x: “a/b”; “c”", "docs/notes.md"],
		[`${cwd}/docs/notes.md:2`, "docs/notes.md"],
		["docs/notes.md", `${cwd}/docs/notes.md`],
	];
	for (const [ref, file] of spellings) {
		const label = `${ref} | ${file}`;
		for (const candidate of [
			{ sourceRefs: [ref] },
			{ sourceRefs: ["docs/other.md"], sourceEvidenceHints: [{ url: ref }] },
		]) {
			const same = await audit(cwd, typedRow(file), candidate);
			assert.equal(same.reason, null, label);
			assert.equal(same.status, "verified", label);
			assert.equal(same.claim.localQuoteGate[0].status, "verified", label);
		}
		// The match only opens the byte check; it does not replace it.
		const wrongQuote = await audit(
			cwd,
			typedRow(file, { quote: "not in the file" }),
			{ sourceRefs: [ref] },
		);
		assert.equal(wrongQuote.reason, "local_quote_mismatch", label);
		const otherFile = await audit(cwd, typedRow("README.md"), {
			sourceRefs: [ref],
		});
		assert.equal(otherFile.reason, "evidence_source_mismatch", label);
	}
	// A bare name with a line matches its file, but is no source by itself.
	for (const ref of ["README.md:2", "local_repo README.md lines 1–3: “x”"]) {
		const known = await audit(cwd, typedRow("README.md"), {
			sourceRefs: ["docs/other.md", ref],
		});
		assert.equal(known.status, "verified", ref);
		const alone = await audit(cwd, typedRow("docs/notes.md"), {
			sourceRefs: [ref],
		});
		assert.equal(alone.status, "verified", ref);
	}
});

test("a sourceRef that names the row's own file is not a second file", async (t) => {
	const cwd = await tempCwd(t);
	const own = (file, sourceRef, extra) =>
		audit(cwd, typedRow(file, { sourceRef, ...extra }), {
			sourceRefs: ["docs/notes.md"],
		});
	for (const sourceRef of [
		"docs/notes.md:2",
		"docs/notes.md:1-3",
		"local_repo:docs/notes.md:2",
		"local_repo:docs/notes.md#L2",
		"local_repo docs/notes.md symbol x",
		`local_repo:${cwd}/docs/notes.md:2`,
		"notes.md:2",
	]) {
		const { claim, status, reason } = await own("docs/notes.md", sourceRef);
		assert.equal(reason, null, sourceRef);
		assert.equal(status, "verified", sourceRef);
		assert.ok(
			claim.localQuoteGate.every((row) => row.status === "verified"),
			sourceRef,
		);
	}
	// `:2` is where a longer declared range starts.
	const start = await own("docs/notes.md", "docs/notes.md:2", { lineEnd: 4 });
	assert.equal(start.status, "verified");
	for (const [sourceRef, reason] of [
		// Lines elsewhere in the file contradict the declared range.
		["docs/notes.md:4", "local_quote_unreadable"],
		// A `#L` fragment keeps its exact rule.
		["docs/notes.md#L1-L3", "local_quote_unreadable"],
		// Another file is still read, and must carry the quote.
		["docs/other.md:1", "local_quote_unreadable"],
		["docs/other.md", "local_quote_mismatch"],
		["docs/missing.md:2", "local_quote_unreadable"],
	])
		assert.equal(
			(await own("docs/notes.md", sourceRef)).reason,
			reason,
			sourceRef,
		);
});

test("a line suffix is a range of the byte check", async (t) => {
	const cwd = await tempCwd(t);
	const candidate = { sourceRefs: ["docs/notes.md"] };
	for (const row of [
		{ sourceRef: "docs/notes.md:2" },
		{ file: "docs/notes.md:2" },
		{ file: "README.md:2" },
		{ file: "docs/notes.md", sourceRef: "docs/notes.md:2" },
	]) {
		const label = JSON.stringify(row);
		const refs = { sourceRefs: ["docs/notes.md", "README.md"] };
		const inRange = await audit(cwd, { ...row, quote: QUOTE }, refs);
		assert.equal(inRange.status, "verified", label);
		assert.equal(inRange.claim.localQuoteGate.at(-1).lineStart, 2, label);
		const outOfRange = await audit(cwd, { ...row, quote: "line four" }, refs);
		assert.equal(outOfRange.reason, "local_quote_mismatch", label);
	}
	const beyond = await audit(
		cwd,
		{ sourceRef: "docs/notes.md:99", quote: QUOTE },
		candidate,
	);
	assert.equal(beyond.reason, "local_quote_unreadable");
});

test("unsupported line forms cannot select a shorter file or override a range", async (t) => {
	const cwd = await tempCwd(t, { "docs/notes.md lines 3.md": "other\n" });
	for (const file of [
		"local_repo: docs/notes.md lines 3.md lines 1-2",
		"local_repo: docs/notes.md:3:14 lines 4-5",
	]) {
		const result = await audit(cwd, { file, quote: "line three" });
		assert.equal(result.status, "partially_supported", file);
		assert.equal(result.claim.localQuoteGate, undefined, file);
	}
	const fragment = await audit(
		cwd,
		{ file: "local_repo: docs/notes.md lines 2-4#L5", quote: "line three" },
		{ sourceRefs: ["docs/notes.md"] },
	);
	assert.equal(fragment.reason, "evidence_source_mismatch");
	for (const file of [
		"docs/notes.md:3:14",
		"local_repo: docs/notes.md lines 2-4",
	]) {
		const result = await audit(
			cwd,
			{ file, lineStart: 1, lineEnd: 4, quote: "line one" },
			{ sourceRefs: ["docs/notes.md"] },
		);
		assert.equal(result.reason, "evidence_source_mismatch", file);
	}
});

test("a short basename with an unsupported range is not a second file", async (t) => {
	const cwd = await tempCwd(t, { "notes.md": "different\ncontent\n" });
	for (const sourceRef of ["notes.md:2:14", "local_repo: notes.md lines 2-2"]) {
		const result = await audit(cwd, typedRow("docs/notes.md", { sourceRef }), {
			sourceRefs: ["docs/notes.md"],
		});
		assert.equal(result.status, "verified", sourceRef);
		assert.deepEqual(
			result.claim.localQuoteGate.map((row) => row.file),
			["docs/notes.md"],
		);
	}
});

test("a single URL segment does not name its repository", () => {
	for (const repo of ["main", "blob", "src", "example-repo"]) {
		const fields = nonLocalFieldsOfUrlRow({ url: OWN_BLOB, repo });
		assert.equal(fields.describesUrl("repo", repo), false, repo);
	}
	for (const repo of [
		"example-owner/example-repo",
		"Example-Owner/example-repo@main",
	]) {
		const fields = nonLocalFieldsOfUrlRow({ url: OWN_BLOB, repo });
		assert.equal(fields.describesUrl("repo", repo), true, repo);
	}
});

test("a line suffix can exceed the filename length limit", async (t) => {
	const file = `docs/${"x".repeat(251)}.md`;
	const cwd = await tempCwd(t, { [file]: NOTES });
	const candidate = { sourceRefs: [file] };
	const row = { file: `${file}:3`, quote: "line three" };
	for (const evidence of [row, { ...row, line: 3 }]) {
		const result = await audit(cwd, evidence, candidate);
		assert.equal(result.status, "verified");
		assert.equal(result.claim.localQuoteGate[0].file, file);
	}
	const outside = await audit(cwd, { ...row, quote: QUOTE }, candidate);
	assert.equal(outside.reason, "local_quote_mismatch");
});

test("a dotted label beside a URL is not a file", async (t) => {
	const cwd = await tempCwd(t);
	const url = "https://docs.example.org/guide";
	for (const label of [
		"sdk-docs-1.5.2",
		"src-2612.01234",
		"tool-v0.1.2-assets",
	]) {
		const web = await audit(
			cwd,
			{ url, sourceRef: label, quote: QUOTE },
			{ sourceRefs: [label], sourceUrls: [url] },
		);
		assert.equal(web.reason, null, label);
		assert.equal(web.status, "verified", label);
		assert.equal(web.claim.localQuoteGate, undefined, label);
		assert.ok(!web.claim.sourceUrls.includes(label), label);
		// A shared label does not make two sites one source.
		const elsewhere = await audit(
			cwd,
			{
				url: "https://unrelated.example.net/x",
				sourceRef: label,
				quote: QUOTE,
			},
			{ sourceRefs: [label], sourceUrls: [url] },
		);
		assert.equal(elsewhere.reason, "evidence_source_mismatch", label);
		// With nothing else to read, it stays a failing file probe.
		const alone = await audit(
			cwd,
			{ sourceRef: label, lineStart: 2, quote: QUOTE },
			{ sourceRefs: [label] },
		);
		assert.equal(alone.reason, "local_quote_unreadable", label);
	}
	const fileName = await audit(
		cwd,
		{ url, sourceRef: "README.md", quote: QUOTE },
		{ sourceUrls: [url] },
	);
	assert.equal(fileName.reason, "local_file_and_remote_url_conflict");
});

test("a path inside the URL's remote repository is not a local file", async (t) => {
	const cwd = await tempCwd(t, { "src/present.ts": "other content\n" });
	const blob =
		"https://github.com/example-owner/example-repo/blob/main/src/remote.ts";
	const raw =
		"https://raw.githubusercontent.com/Example-Owner/example-repo/main/src/remote.ts";
	const run = (row) =>
		audit(cwd, { quote: QUOTE, ...row }, { sourceUrls: [row.url] });
	for (const row of [
		{ url: PULL_FILES, file: "src/remote.ts", lineStart: 9, lineEnd: 9 },
		{ url: `${PULL_FILES}#diff-1`, file: "src/remote.ts" },
		{
			url: "https://github.com/example-owner/example-repo/commit/0a1b2c3",
			file: "src/remote.ts",
		},
		{ url: blob, file: "src/remote.ts", repo: "example-owner/example-repo" },
		{
			url: raw,
			file: "src/remote.ts",
			repo: "example-owner/example-repo@main",
		},
	]) {
		const { claim, status, reason } = await run(row);
		assert.equal(reason, null, row.url);
		assert.equal(status, "verified", row.url);
		assert.equal(claim.localQuoteGate, undefined, row.url);
	}
	// A file that does exist in the run folder is still byte-checked.
	const present = await run({ url: PULL_FILES, file: "src/present.ts" });
	assert.equal(present.reason, "local_quote_mismatch");
	for (const row of [
		{ url: PULL_FILES, file: join(cwd, "docs/notes.md") },
		{ url: PULL_FILES, file: "../src/remote.ts" },
		{ url: PULL_FILES, sourceRef: "src/remote.ts" },
		{ url: PULL_FILES.replace("/files", ""), file: "docs/notes.md" },
		{
			url: PULL_FILES.replace("github.com", "h.example"),
			file: "docs/notes.md",
		},
		{ url: blob, file: "docs/notes.md" },
		{ url: blob, file: "src/remote.ts", repo: "example-owner/other-repo" },
		{ url: blob, file: "src/remote.ts", repo: "owner/example-repo" },
	])
		assert.equal(
			(await run(row)).reason,
			"local_file_and_remote_url_conflict",
			JSON.stringify(row),
		);
});

test("outside, missing and unverified evidence keeps its verdict in every spelling", async (t) => {
	const outside = join(await tempCwd(t), "docs/notes.md");
	const cwd = await tempCwd(t);
	for (const [file, why] of [
		[outside, "path escapes workflow cwd"],
		["../notes.md", "path escapes workflow cwd"],
		["harness/notes.md", "ENOENT"],
	]) {
		for (const ref of [file, `${file}:2`, `local_repo:${file}:2`]) {
			const { claim, reason } = await audit(
				cwd,
				typedRow(file, { sourceRef: ref }),
				{ sourceRefs: [ref] },
			);
			assert.equal(reason, "local_quote_unreadable", ref);
			assert.ok(
				claim.localQuoteGate.every((row) => row.reason === why),
				ref,
			);
		}
	}
	const partial = await audit(
		cwd,
		typedRow("docs/notes.md", { sourceRef: "docs/notes.md:2" }),
		{ sourceRefs: ["docs/notes.md:1-3"] },
		"partially_supported",
	);
	assert.equal(partial.status, "partially_supported");
});

// No claim is accepted through a path, repo name or label that nothing read, and
// a file is read as the row names it. `reason` null = verified.
const UNRELATED = "https://unrelated.example.net/x";
const OTHER_REPO = "https://github.com/unrelated/thing";
const OWN_BLOB =
	"https://github.com/example-owner/example-repo/blob/main/src/remote.ts";
const LABEL = "sdk-docs-1.5.2";
const CONFLICT = "local_file_and_remote_url_conflict";
const MISMATCH = "evidence_source_mismatch";
const reviewCases = {
	"b1: a diff path of another repository is not the candidate's local file": {
		row: { url: `${OTHER_REPO}/pull/9/files`, file: "src/index.ts" },
		candidate: { sourceRefs: ["src/index.ts"] },
		reason: MISMATCH,
	},
	"b2: one path in the diffs of two repositories is not one source": {
		row: { url: `${OTHER_REPO}/pull/9/files`, file: "src/index.ts" },
		candidate: {
			sourceEvidenceHints: [{ url: PULL_FILES, file: "src/index.ts" }],
		},
		reason: MISMATCH,
	},
	"b3: a shared repo name does not make two sites one source": {
		row: {
			url: "https://unrelated.example.net/example-owner/example-repo/x",
			repo: "example-owner/example-repo",
		},
		candidate: {
			sourceEvidenceHints: [
				{ url: OWN_BLOB, repo: "example-owner/example-repo" },
			],
		},
		reason: MISMATCH,
	},
	"b7: a path naming another repository's URL does not meet a respelled local file":
		{
			row: {
				url: `${OTHER_REPO}/blob/main/src/index.ts`,
				file: "src/index.ts",
			},
			candidate: { sourceRefs: ["src/index.ts:12"] },
			reason: MISMATCH,
		},
	"b8: nor does a respelled path meet the bare local file": {
		row: {
			url: `${OTHER_REPO}/blob/main/src/index.ts`,
			file: "src/index.ts:12",
		},
		candidate: { sourceRefs: ["src/index.ts"] },
		reason: MISMATCH,
	},
	"b13: an explicitly local path is not a path of the diff": {
		row: { url: PULL_FILES, file: "local_repo:src/remote.ts" },
		candidate: { sourceUrls: [PULL_FILES] },
		reason: CONFLICT,
	},
	"c1: a dotted name beside a URL is a file when the run folder has it": {
		row: { url: UNRELATED, sourceRef: "app.log.1" },
		candidate: { sourceUrls: [UNRELATED] },
		reason: CONFLICT,
	},
	"c2: a dotted file beside a typed file is still read": {
		row: typedRow("docs/notes.md", { sourceRef: "app.log.1" }),
		candidate: { sourceRefs: ["docs/notes.md"] },
		reason: "local_quote_mismatch",
	},
	"c3: a candidate that only names a dotted file does not accept another file":
		{
			row: typedRow("docs/notes.md"),
			candidate: { sourceRefs: ["app.log.1"] },
			reason: MISMATCH,
		},
	"c4: a candidate that only names a label does not accept any site": {
		row: { url: UNRELATED },
		candidate: { sourceRefs: [LABEL] },
		reason: MISMATCH,
	},
	"c5: a shared label does not make two files one source": {
		row: typedRow("docs/notes.md", { sourceRef: LABEL }),
		candidate: { sourceRefs: [LABEL, "docs/other.md"] },
		reason: "local_quote_unreadable",
	},
	"a1: line numbers in the free text are the range": {
		row: {
			file: "docs/notes.md",
			excerptLocation: "symbol x",
			sourceRef: "local_repo docs/notes.md lines 3-4",
		},
		candidate: { sourceRefs: ["docs/notes.md"] },
		reason: "local_quote_mismatch",
	},
	"a1c: also when the free text is the only locator": {
		row: {
			excerptLocation: "symbol x",
			sourceRef:
				"local_repo docs/notes.md symbol x, lines 3\u20134: \u201cy\u201d",
		},
		candidate: { sourceRefs: ["docs/notes.md"] },
		reason: "local_quote_mismatch",
	},
	"a2: free-text lines elsewhere contradict the declared range": {
		row: typedRow("docs/notes.md", {
			sourceRef: "local_repo docs/notes.md lines 900-935",
		}),
		candidate: { sourceRefs: ["docs/notes.md"] },
		reason: "local_quote_unreadable",
	},
	"r1: a diff URL does not name the file a sourceRef cites": {
		row: {
			url: PULL_FILES,
			file: "src/remote.ts",
			sourceRef: "src/remote.ts:9",
		},
		candidate: { sourceUrls: [PULL_FILES] },
		reason: CONFLICT,
	},
	"r2: a blob URL names its file in every spelling": {
		row: { url: OWN_BLOB, file: "src/remote.ts", sourceRef: "src/remote.ts:9" },
		candidate: { sourceUrls: [OWN_BLOB] },
		reason: null,
	},
	"f1: a file really named like a line suffix is not another file's line": {
		row: { file: "logs/run:1", lineStart: 1, quote: "line one" },
		candidate: { sourceRefs: ["logs/run:1"] },
		reason: "local_quote_mismatch",
	},
	"f2: a file really named like a time is read": {
		row: { file: "logs/2024-12-24T10:15", excerptLocation: "top" },
		candidate: { sourceRefs: ["logs/2024-12-24T10:15"] },
		reason: null,
	},
	"l1: a candidate's bare typed name with a line is no source by itself": {
		row: { url: UNRELATED },
		candidate: { sourceEvidenceHints: [{ file: "README.md:2" }] },
		reason: null,
	},
};
for (const [name, { row, candidate, reason }] of Object.entries(reviewCases)) {
	test(name, async (t) => {
		const cwd = await tempCwd(t, {
			"app.log.1": "rotated log, other content\n",
			"logs/run": NOTES,
			"logs/run:1": "other content\n",
			"logs/2024-12-24T10:15": NOTES,
		});
		const result = await audit(cwd, { quote: QUOTE, ...row }, candidate);
		assert.equal(result.reason, reason);
		assert.equal(
			result.status,
			reason === null ? "verified" : "partially_supported",
		);
	});
}

test("a candidate's diff path or repo still matches a local row that is read", async (t) => {
	const cwd = await tempCwd(t);
	const repo = "example-owner/example-repo";
	for (const [hint, extra] of [
		[{ url: PULL_FILES, file: "docs/notes.md" }, {}],
		[{ url: OWN_BLOB, repo }, { repo }],
	]) {
		const { claim, status } = await audit(
			cwd,
			typedRow("docs/notes.md", extra),
			{ sourceEvidenceHints: [hint] },
		);
		assert.equal(status, "verified");
		assert.equal(claim.localQuoteGate[0].status, "verified");
	}
});
