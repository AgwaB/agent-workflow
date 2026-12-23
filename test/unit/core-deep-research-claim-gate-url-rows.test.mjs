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
