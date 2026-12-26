// Evidence rows that carry an http(s) URL: display labels, workflow source ids
// and a typed path naming the URL's own file are not local files, so they do
// not create a local/remote conflict. Real local paths still do, and rows
// without a URL keep their local byte checks. Synthetic data only.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import claimGate from "../../workflows/deep-research/helpers/claim-evidence-gate.mjs";
import * as localQuoteGateModule from "../../workflows/deep-research/helpers/local-quote-gate.mjs";
import normalizeInputPacket from "../../workflows/deep-research/helpers/normalize-input-packet.mjs";

// Namespace lookup so each test reports on its own against an older helper.
const pathNamesUrl = (...args) => localQuoteGateModule.pathNamesUrl?.(...args);

const URL_A = "https://example.org/docs/page";
const OTHER_URL = "https://unrelated.example.net/elsewhere";

// The packet names research sources the way normalize-input-packet does.
const PACKET = {
	packet: {
		research: {
			extractedFacts: [
				{
					id: "research-questions.rq-003.fact-001",
					sourceId: "research-questions.rq-003",
				},
				{
					id: "research-questions.rq-019.fact-002",
					sourceId: "research-questions.rq-019",
				},
				{ id: "research-questions.fact-001", sourceId: "research-questions" },
			],
			claims: [
				{
					originLocator: "research-questions.rq-010.claim-001",
					sourceId: "research-questions.rq-010",
				},
			],
			sources: [],
		},
		researchQuestionCoverage: {
			rows: [{ sourceIds: ["research-questions.rq-010"] }],
		},
	},
};

async function tempCwd(t) {
	const cwd = await mkdtemp(join(tmpdir(), "claim-gate-url-rows-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}

async function audit(
	t,
	row,
	{ candidate = {}, packet = PACKET, extra = {}, files = {}, links = {} } = {},
) {
	const cwd = await tempCwd(t);
	await mkdir(join(cwd, "src"), { recursive: true });
	await writeFile(join(cwd, "src", "a.ts"), "export const local = 1;\n");
	for (const [path, text] of Object.entries(files)) {
		await mkdir(dirname(join(cwd, path)), { recursive: true });
		await writeFile(join(cwd, path), text);
	}
	for (const [path, target] of Object.entries(links)) {
		await mkdir(dirname(join(cwd, path)), { recursive: true });
		await symlink(target, join(cwd, path));
	}
	const record = {
		id: "claim-1",
		claim: "the page states the fact",
		factSlotIds: ["slot-1"],
		...candidate,
	};
	const result = await claimGate({
		sources: {
			plan: { factSlots: [{ id: "slot-1" }] },
			"normalize-input-packet": packet,
			"sanitize-claims": {
				claimInventory: { verificationCandidates: [record] },
			},
			"verify-claims": { id: "claim-1", status: "verified", evidence: [row] },
			...extra,
		},
		options: {
			requireFetchedEvidenceForVerified: true,
			downgradeExactQuantitativeWithoutSource: true,
			allowAdditionalCorroboratingSourcesForVerified: true,
		},
		context: { cwd },
	});
	return result.auditedClaims[0];
}

const verdict = (claim) => claim.status ?? claim.verdict;
const reason = (claim) => claim.evidenceGate?.reasonCode ?? null;

test("display labels on a URL row are not local identities", async (t) => {
	for (const source of [
		"GitHub repository page, example-owner/example-repo",
		"npm registry, @scope/pkg 1.2.3",
		"example-owner/example-repo src/x.ts",
	]) {
		const claim = await audit(
			t,
			{ url: URL_A, source, quote: "the fact" },
			{
				candidate: { sourceUrls: [URL_A] },
			},
		);
		assert.equal(verdict(claim), "verified", source);
		assert.equal(reason(claim), null, source);
		assert.equal(claim.localQuoteGate, undefined, source);
		assert.ok(
			!claim.sourceUrls.includes(source),
			`label leaked into sourceUrls: ${source}`,
		);
	}
});

test("workflow source ids on a URL row are not local files", async (t) => {
	for (const sourceRef of [
		"research-questions.rq-003/source-014",
		"research-questions.rq-010/s22",
		"research-questions.rq-019.fact-002",
	]) {
		const claim = await audit(
			t,
			{ url: URL_A, sourceRef, quote: "the fact" },
			{
				candidate: { sourceUrls: [URL_A] },
			},
		);
		assert.equal(verdict(claim), "verified", sourceRef);
		assert.equal(reason(claim), null, sourceRef);
		assert.equal(claim.localQuoteGate, undefined, sourceRef);
	}
});

test("a workflow id shared by row and candidate still matches them", async (t) => {
	const sourceRef = "research-questions.rq-003/source-014";
	const claim = await audit(
		t,
		{ url: OTHER_URL, sourceRef, quote: "the fact" },
		{
			candidate: { sourceRefs: [sourceRef], sourceUrls: [URL_A] },
		},
	);
	assert.equal(verdict(claim), "verified");
});

test("a typed path that names the URL's own file is coherent", async (t) => {
	for (const url of [
		"https://raw.githubusercontent.com/example-owner/example-repo/main/src/data/settings.ts",
		"https://github.com/example-owner/example-repo/blob/main/src/data/settings.ts",
	]) {
		const claim = await audit(
			t,
			{ url, file: "src/data/settings.ts", quote: "the fact" },
			{
				candidate: { sourceUrls: [url] },
			},
		);
		assert.equal(verdict(claim), "verified", url);
		assert.equal(reason(claim), null, url);
	}
	assert.equal(
		pathNamesUrl("settings.ts", "https://h.example/x/settings.ts"),
		true,
	);
	assert.equal(pathNamesUrl("a.ts", "https://h.example/x/data.ts"), false);
	assert.equal(
		pathNamesUrl("settings.ts", "https://h.example/x/xsettings.ts"),
		false,
	);
	assert.equal(
		pathNamesUrl("data/settings.ts", "https://h.example/mydata/settings.ts"),
		false,
	);
	assert.equal(
		pathNamesUrl("/abs/settings.ts", "https://h.example/abs/settings.ts"),
		false,
	);
	assert.equal(
		pathNamesUrl("../x/settings.ts", "https://h.example/x/settings.ts"),
		false,
	);
});

test("a typed path naming the URL file is still byte-checked when it exists locally", async (t) => {
	const url =
		"https://raw.githubusercontent.com/example-owner/example-repo/main/src/data/settings.ts";
	const row = { url, file: "src/data/settings.ts", quote: "the fact" };
	const candidate = { sourceUrls: [url] };
	const different = await audit(t, row, {
		candidate,
		files: { "src/data/settings.ts": "other content\n" },
	});
	assert.equal(verdict(different), "partially_supported");
	assert.equal(reason(different), "local_quote_mismatch");
	const same = await audit(t, row, {
		candidate,
		files: { "src/data/settings.ts": "here is the fact\n" },
	});
	assert.equal(verdict(same), "verified");
	assert.equal(same.localQuoteGate?.[0]?.status, "verified");
	const absent = await audit(t, row, { candidate });
	assert.equal(verdict(absent), "verified");
	assert.equal(absent.localQuoteGate, undefined);
	const badRange = await audit(
		t,
		{ ...row, lineStart: 5, lineEnd: 9 },
		{ candidate, files: { "src/data/settings.ts": "the fact\n" } },
	);
	assert.equal(reason(badRange), "local_quote_unreadable");
	// Path safety still fails closed: a symlink is a failure, not "absent".
	const linked = await audit(t, row, {
		candidate,
		links: { "src/data/settings.ts": "/etc/hosts" },
	});
	assert.equal(reason(linked), "local_quote_unreadable");
	// A single-segment name (README.md, package.json) present with other content.
	for (const name of ["README.md", "package.json"]) {
		const readmeUrl = `https://raw.githubusercontent.com/o/r/main/${name}`;
		const claim = await audit(
			t,
			{ url: readmeUrl, file: name, quote: "the fact" },
			{ candidate: { sourceUrls: [readmeUrl] }, files: { [name]: "{}\n" } },
		);
		assert.equal(verdict(claim), "partially_supported", name);
		assert.equal(reason(claim), "local_quote_mismatch", name);
	}
});

test("a typed local file with an unrelated URL is still a conflict", async (t) => {
	for (const file of ["src/a.ts", "a.ts", "settings.ts"]) {
		const claim = await audit(
			t,
			{
				url: "https://raw.githubusercontent.com/o/r/main/src/xsettings.ts",
				file,
				lineStart: 1,
				quote: "export const local = 1;",
			},
			{ candidate: { sourceRefs: [file] } },
		);
		assert.equal(verdict(claim), "partially_supported", file);
		assert.equal(reason(claim), "local_file_and_remote_url_conflict", file);
	}
});

test("a sourceRef that is a real local path with an unrelated URL is still a conflict", async (t) => {
	for (const sourceRef of [
		"file:src/a.ts",
		"repo:src/a.ts",
		"./src/a.ts",
		"../src/a.ts",
		"/abs/src/a.ts",
		"src/a.ts",
		// Spelled like a workflow id but naming a file, or no packet to know ids.
		"research-questions.rq-003/notes.md",
	]) {
		const claim = await audit(
			t,
			{ url: OTHER_URL, sourceRef, quote: "the fact" },
			{
				candidate: { sourceUrls: [OTHER_URL] },
			},
		);
		assert.equal(
			reason(claim),
			"local_file_and_remote_url_conflict",
			sourceRef,
		);
	}
	const unknown = await audit(
		t,
		{
			url: OTHER_URL,
			sourceRef: "research-questions.rq-003/source-014",
			quote: "the fact",
		},
		{
			candidate: { sourceUrls: [OTHER_URL] },
			packet: { packet: { research: {} } },
		},
	);
	assert.equal(reason(unknown), "local_file_and_remote_url_conflict");
});

test("rows without a URL keep their local byte checks", async (t) => {
	const mismatch = await audit(
		t,
		{ file: "src/a.ts", lineStart: 1, quote: "not in the file" },
		{
			candidate: { sourceRefs: ["src/a.ts"] },
		},
	);
	assert.equal(reason(mismatch), "local_quote_mismatch");
	const unreadable = await audit(
		t,
		{
			sourceRef: "research-questions.rq-003/source-014",
			lineStart: 1,
			quote: "the fact",
		},
		{ candidate: { sourceRefs: ["research-questions.rq-003/source-014"] } },
	);
	assert.equal(reason(unreadable), "local_quote_unreadable");
});

test("a label is not evidence identity, and other downgrade reasons keep their meaning", async (t) => {
	const label = "Docs page, example-owner/example-repo";
	const mismatch = await audit(
		t,
		{ url: OTHER_URL, source: label, quote: "the fact" },
		{
			candidate: {
				sourceUrls: [URL_A],
				sourceEvidenceHints: [{ url: URL_A, source: label }],
			},
		},
	);
	assert.equal(reason(mismatch), "evidence_source_mismatch");
	const notOnPage = await audit(
		t,
		{ url: URL_A, source: label, quote: "the fact" },
		{
			candidate: { sourceUrls: [URL_A] },
			extra: {
				"check-web-quotes": {
					enabled: true,
					results: [
						{
							claimId: "claim-1",
							grade: "unverified",
							reason: "quote-not-on-page",
						},
					],
				},
			},
		},
	);
	assert.equal(reason(notOnPage), "web_quote_not_on_page");
});

// rq-001 is the stage's first question: its source has the stage's own name.
// rq-004 has two outputs and rq-005 has none. In rq-003 the first source calls
// itself source-014, so its place and its own id differ.
const QUESTIONS_PACKET = {
	packet: {
		research: {
			sources: [
				{
					originLocator: "research-questions.source-001",
					sourceId: "research-questions",
					sourceRef: "source-001",
				},
				{
					originLocator: "research-questions.rq-003.source-001",
					sourceId: "research-questions.rq-003",
					sourceRef: "source-014",
				},
			],
		},
		researchQuestionCoverage: {
			rows: [
				{ questionId: "rq-001", sourceIds: ["research-questions"] },
				{ questionId: "rq-003", sourceIds: ["research-questions.rq-003"] },
				{
					questionId: "rq-004",
					sourceIds: ["research-questions.rq-004", "research-questions.rq-006"],
				},
				{ questionId: "rq-005", sourceIds: [] },
			],
		},
	},
};

const SEPARATORS = ["/", ".", ":", "#"];

test("a source id with only the question id is not a local file", async (t) => {
	const refs = [
		...SEPARATORS.flatMap((separator) => [
			`rq-003${separator}source-014`,
			`research-questions.rq-003${separator}source-014`,
			`rq-001${separator}source-001`,
			`research-questions.rq-001${separator}source-001`,
		]),
		"rq-004/source-001",
		// The packet leaves sources out, so an unknown tail is no path either.
		"rq-003/source-999",
		"rq-003/Vendor docs",
	];
	for (const sourceRef of refs) {
		const claim = await audit(
			t,
			{ url: URL_A, sourceRef, lineStart: 1, quote: "the fact" },
			{ candidate: { sourceUrls: [URL_A] }, packet: QUESTIONS_PACKET },
		);
		assert.equal(verdict(claim), "verified", sourceRef);
		assert.equal(claim.localQuoteGate, undefined, sourceRef);
		assert.deepEqual(claim.sourceUrls, [URL_A], sourceRef);
	}
});

test("a broken link named like a research id is still a local path", async (t) => {
	for (const sourceRef of [
		"rq-003/source-014",
		"research-questions.rq-003.source-001",
	]) {
		const claim = await audit(
			t,
			{ url: URL_A, sourceRef, quote: "the fact" },
			{
				candidate: { sourceUrls: [URL_A] },
				packet: QUESTIONS_PACKET,
				links: { [sourceRef]: "missing" },
			},
		);
		assert.equal(
			reason(claim),
			"local_file_and_remote_url_conflict",
			sourceRef,
		);
	}
});

test("what only looks like a source id is still a local file", async (t) => {
	const conflict = async (sourceRef, files) =>
		assert.equal(
			reason(
				await audit(
					t,
					{ url: URL_A, sourceRef, lineStart: 1, quote: "the fact" },
					{
						candidate: { sourceUrls: [URL_A] },
						packet: QUESTIONS_PACKET,
						files,
					},
				),
			),
			"local_file_and_remote_url_conflict",
			sourceRef,
		);
	for (const sourceRef of [
		"rq-099/source-014",
		"rq-005/source-014",
		"rq-0031/source-014",
		"docs/rq-003/source-014",
		"rq-003/notes.md",
		"rq-003/docs/source-014",
		"src/a.ts",
	])
		await conflict(sourceRef);
	for (const sourceRef of [
		"rq-003/source-014",
		"rq-003.source-014",
		"research-questions.rq-003/source-014",
	])
		await conflict(sourceRef, { [sourceRef]: "the fact\n" });
});

// The URLs differ, so only the ids can match.
const auditPair = (t, rowRef, candidateRef, packet) =>
	audit(
		t,
		{ url: OTHER_URL, sourceRef: rowRef, quote: "the fact" },
		{ candidate: { sourceRefs: [candidateRef], sourceUrls: [URL_A] }, packet },
	);

test("a row and its candidate meet in every spelling of one source id", async (t) => {
	const pair = (rowRef, candidateRef) =>
		auditPair(t, rowRef, candidateRef, QUESTIONS_PACKET);
	const path = "rq-003/source-014";
	for (const other of [
		...SEPARATORS.flatMap((separator) => [
			`rq-003${separator}source-014`,
			`research-questions.rq-003${separator}source-014`,
		]),
		"research-questions.rq-003.source-001",
	]) {
		assert.equal(verdict(await pair(path, other)), "verified", other);
		assert.equal(verdict(await pair(other, path)), "verified", other);
	}
	for (const [rowRef, candidateRef] of [
		["rq-001/source-001", "research-questions/source-001"],
		["rq-003/Vendor docs", "research-questions.rq-003/Vendor docs"],
	])
		assert.equal(verdict(await pair(rowRef, candidateRef)), "verified", rowRef);
	for (const other of [
		"rq-001/source-014",
		"rq-003/source-001",
		"source-014",
		"rq-004/source-014",
	]) {
		assert.equal(reason(await pair(path, other)), "evidence_source_mismatch");
		assert.equal(reason(await pair(other, path)), "evidence_source_mismatch");
	}
	assert.equal(
		reason(await pair("rq-004/source-1", "research-questions.rq-004/source-1")),
		"evidence_source_mismatch",
	);
	// An id that is not spelled like a path is no identity: it can only meet one
	// that is, so the same id on both sides does not make up for another page.
	for (const separator of [":", "#"]) {
		const ref = `rq-003${separator}source-014`;
		assert.equal(reason(await pair(ref, ref)), "evidence_source_mismatch", ref);
	}
});

test("a bare colon or hash label alone is not a source match", async (t) => {
	for (const separator of [":", "#"]) {
		const sourceRef = `rq-003${separator}unlisted`;
		const claim = await audit(
			t,
			{ url: URL_A, sourceRef, quote: "the fact" },
			{
				packet: QUESTIONS_PACKET,
				candidate: { sourceRefs: ["rq-003/other", sourceRef] },
			},
		);
		assert.equal(reason(claim), "evidence_source_mismatch", sourceRef);
	}
});

test("two sources of one question do not meet through a source's own id", async (t) => {
	const packet = await normalizeInputPacket({
		sources: {
			plan: { researchQuestions: [{ id: "rq-003" }] },
			"research-questions.rq-003": {
				questionId: "rq-003",
				extractedFacts: [{ value: "a fact" }],
				sources: [
					{ sourceRef: "vendor docs", sourceUrl: URL_A },
					{ sourceRef: "vendor docs", sourceUrl: OTHER_URL },
					{ sourceUrl: URL_A },
					{ sourceRef: "source-003", sourceUrl: OTHER_URL },
					{ sourceRef: "fact-001", sourceUrl: OTHER_URL },
				],
			},
		},
	});
	const name = (tail) => `research-questions.rq-003.${tail}`;
	for (const [one, other] of [
		// Two sources call themselves "vendor docs".
		[name("source-001"), name("source-002")],
		["rq-003.source-001", name("source-002")],
		["rq-003/vendor docs", name("source-001")],
		// The third source has no own id; the fourth calls itself "source-003".
		[name("source-003"), name("source-004")],
		[name("source-003"), "rq-003/source-003"],
		// The fifth calls itself like a fact.
		[name("fact-001"), name("source-005")],
		[name("fact-001"), "rq-003/fact-001"],
	])
		for (const [rowRef, candidateRef] of [
			[one, other],
			[other, one],
		])
			assert.equal(
				reason(await auditPair(t, rowRef, candidateRef, packet)),
				"evidence_source_mismatch",
				`${rowRef} ~ ${candidateRef}`,
			);
	// Each still meets itself, and an own id nothing else has still counts.
	for (const [rowRef, candidateRef] of [
		["rq-003.source-001", name("source-001")],
		["rq-003.source-003", name("source-003")],
		["rq-003/source-003", name("source-004")],
	])
		assert.equal(
			verdict(await auditPair(t, rowRef, candidateRef, packet)),
			"verified",
			`${rowRef} ~ ${candidateRef}`,
		);
});

test("a source id without a URL proves nothing in either spelling", async (t) => {
	for (const sourceRef of [
		"rq-003/source-014",
		"research-questions.rq-003/source-014",
	]) {
		const claim = await audit(
			t,
			{ sourceRef, lineStart: 1, quote: "the fact" },
			{ candidate: { sourceRefs: [sourceRef] }, packet: QUESTIONS_PACKET },
		);
		assert.equal(reason(claim), "local_quote_unreadable", sourceRef);
	}
});

test("an id that two rows of the packet have joins neither", async (t) => {
	const name = (tail) => `research-questions.rq-003.${tail}`;
	const one = { sourceRef: "s1", sourceUrl: URL_A };
	// The second row's own text, the ref that cites it, and the name of the first.
	for (const [rows, rowRef, first] of [
		[{ claims: [{}, { id: "claim-001" }] }, "rq-003/claim-001", "claim-001"],
		[
			{ claims: [{}, { id: "rq-003/claim-001" }] },
			"rq-003/claim-001",
			"claim-001",
		],
		[{ sources: [one, { id: "s1" }] }, "rq-003/s1", "source-001"],
		[{ sources: [one, { sourceRefs: ["s1"] }] }, "rq-003/s1", "source-001"],
		[{ sources: [one, { sourceRef: "rq-003/s1" }] }, "rq-003/s1", "source-001"],
		[
			{ sources: [one, { sourceRef: "rq-003.source-001" }] },
			"rq-003.source-001",
			"source-001",
		],
	]) {
		const packet = await normalizeInputPacket({
			sources: {
				plan: { researchQuestions: [{ id: "rq-003" }] },
				"research-questions.rq-003": { questionId: "rq-003", ...rows },
			},
		});
		for (const refs of [
			[rowRef, name(first)],
			[name(first), rowRef],
		])
			assert.equal(
				reason(await auditPair(t, ...refs, packet)),
				"evidence_source_mismatch",
				JSON.stringify(rows),
			);
	}
});
