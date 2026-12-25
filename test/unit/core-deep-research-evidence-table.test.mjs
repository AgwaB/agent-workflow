import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import finalPacket from "../../workflows/deep-research/helpers/final-audit-packet.mjs";
import render from "../../workflows/deep-research/helpers/render-executive.mjs";

// 2026-12-25 (run audit, owner): 568 of 745 evidence-strength rows in the recorded reports said "partly covered" and none
// said why. Statuses stay as they are; each row that is not fully covered now gives its reason. All text here is invented.
const fixture = JSON.parse(
	await readFile(
		new URL(
			"../fixtures/deep-research/max-synthesis-handoff-replay.json",
			import.meta.url,
		),
		"utf8",
	),
);
const LANGUAGES = {
	en: "The documented feature is confirmed, but demand is not.",
	ko: "문서상 기능은 확인했지만 실제 수요는 확인하지 못했습니다.",
};
const HEADER = {
	en: "| Area | Status | Why not fully covered | Evidence | Why it matters |",
	ko: "| 항목 | 상태 | 충분하지 않은 이유 | 근거 | 중요한 이유 |",
};
const LABELS = {
	en: {
		filled: "Covered",
		partial: "Partly covered",
		conflicting: "Sources disagree",
		missing: "Missing",
		not_applicable: "Not applicable",
	},
	ko: {
		filled: "충분",
		partial: "일부",
		conflicting: "출처 상충",
		missing: "없음",
		not_applicable: "해당 없음",
	},
};
const UNRECORDED = {
	en: "No reason was recorded.",
	ko: "기록된 이유가 없습니다.",
};
const WRITTEN_BEFORE = {
	en: "Under “Why not fully covered”, the parts that say what was still unknown were written before the claims were checked. Even if the check then confirms a claim, those parts and the status “Partly covered” stay as they were.",
	ko: "‘충분하지 않은 이유’에서 무엇을 아직 모르는지 적은 부분은 주장을 검증하기 전에 쓴 것입니다. 그 뒤 검증에서 주장이 확인되어도 그 부분과 ‘일부’ 상태는 그대로 둡니다.",
};
const STATUS_OF = {
	verified: "verified",
	partiallySupported: "partially_supported",
	unsupported: "unsupported",
	conflicting: "conflicting",
	verificationBlocked: "verification_blocked",
};
const area = (n) => `Regional policy dimension ${String(n).padStart(2, "0")}`;

/** Renders the synthetic packet; `edit` gets its inputs with a slot and a claim lookup. `cwd`: the folder the scan reads. */
async function report(language, edit = () => {}, synthesis = {}, cwd = "") {
	const sources = structuredClone(fixture.sources);
	sources["audit-claims"].remainingGaps = [];
	sources["normalize-claims"].coverageGaps = [];
	const id = (kind, n) => `${kind}-${String(n).padStart(3, "0")}`;
	edit({
		sources,
		slot: (n) =>
			sources["normalize-claims"].factSlotCoverage.find(
				(row) => row.slotId === id("slot", n),
			),
		claim: (n) =>
			sources["audit-claims"].claimDigests.find(
				(row) => row.id === id("claim", n),
			),
	});
	const audit = sources["audit-claims"];
	for (const status of Object.keys(audit.statusPartitions)) {
		audit.statusPartitions[status] = audit.claimDigests
			.filter((row) => row.status === STATUS_OF[status])
			.map((row) => row.id);
		audit.verdictCounts[status] = audit.statusPartitions[status].length;
	}
	const packet = await finalPacket({ sources });
	const result = await render({
		context: cwd ? { cwd } : {},
		sources: {
			"final-audit-packet": packet,
			"final-audit": {
				schema: "deep-research-final-synthesis-v2",
				inputIntegrity: { status: "complete" },
				digest: "Reader-facing result",
				synthesis: {
					bottomLine: LANGUAGES[language],
					comparisonRows: ["A", "B", "C"].map((name) => ({
						area: name,
						subjectStatus: "Current",
						referencePattern: "Reference",
						assessment: "Unknown is not absent",
						supportingClaimIds: ["claim-001"],
					})),
					keyFindingIds: ["claim-001"],
					recommendations: [],
					actionPlan: [],
					caveatNotes: [],
					parentDecisionNotes: [],
					...synthesis,
				},
			},
		},
	});
	return { ...result, packet: packet.packet };
}

const plain = (text) =>
	text.replace(/\\(?=[\\`*_[\]{}#+!~|=-])/g, "").replaceAll("&#124;", "|");
const cellsOf = (line) =>
	line
		.slice(1, -1)
		.split(/(?<!\\)\|/)
		.map((cell) => cell.trim());

/** The table: the text above it, its header line, its rows as Markdown cells, and the numbered notes under it. */
function table(result) {
	const lines = result.reportMarkdown.split("\n");
	const start = lines.findIndex((line) =>
		/^<summary>(?:Evidence strength|근거 강도)</.test(line),
	);
	const body = lines.slice(start, lines.indexOf("</details>", start));
	const [header, , ...rows] = body.filter((line) => line.startsWith("|"));
	return {
		above: body.slice(
			1,
			body.findIndex((line) => line.startsWith("|")),
		),
		header,
		rows: rows.map(cellsOf),
		notes: body.filter((line) => line.startsWith("- ")).map(plain),
	};
}
const rowOf = (result, n) =>
	table(result).rows.find(([name]) => name === area(n));
const reasonOf = (result, n) => plain(rowOf(result, n)[2]);

/** One slot per way an item can end up, through the real packet helper. */
function everyState({ sources, slot, claim }) {
	const gap = (claimId, evidenceState, reason) => ({
		claimId,
		evidenceState,
		reason,
	});
	const set = (n, status, gapReason) =>
		Object.assign(slot(n), { status, gapReason });
	set(1, "filled", "The second printing was read as well.");
	set(2, "partial", "The rollout date of the tide gauge was not found.");
	set(3, "filled", "");
	claim(3).status = "partially_supported";
	set(4, "filled", "");
	claim(4).factSlotIds = [];
	set(5, "partial", "");
	set(6, "conflicting", "Two almanacs differ.");
	set(7, "partial", "Only the almanac foreword was read.");
	claim(7).status = "partially_supported";
	set(8, "filled", "");
	Object.assign(claim(8), {
		status: "partially_supported",
		correctionOrCounterclaim: "The window is 28 seconds; not 82.",
	});
	set(9, "filled", "");
	claim(9).status = "conflicting";
	set(10, "partial", "sanitized verifier candidates: claim-910, claim-911");
	claim(10).factSlotIds = [];
	set(11, "missing", "No harbour publishes this figure.");
	claim(11).factSlotIds = [];
	set(12, "missing", "");
	claim(12).factSlotIds = [];
	set(13, "not_applicable", "");
	claim(13).status = "partially_supported";
	set(14, "partial", "The harbour office did not answer.");
	claim(14).factSlotIds = [];
	set(15, "partial", "");
	claim(15).factSlotIds = [];
	sources["audit-claims"].remainingGaps = [
		gap("claim-003", "web_quote_not_on_page", "an engine sentence"),
		gap("claim-008", "local_quote_mismatch", "an engine sentence"),
	];
	sources["normalize-claims"].coverageGaps = [
		"source_hint_claim_mismatch",
		"evidence_gap_claim",
	].map((code, i) => ({
		...gap(
			`claim-91${i}`,
			"not_sent_to_verifier",
			`sanitized from verifier candidates: ${code}`,
		),
		relatedFactSlotIds: ["slot-010"],
	}));
	sources["normalize-input-packet"].packet.slotConflicts = {
		conflicts: [
			{
				id: "conflict-001",
				slotId: "slot-006",
				entity: "Harbour gauge",
				aspect: "date",
				values: ["2020-01", "2021-05"].map((normalized) => ({ normalized })),
			},
		],
	};
}
const STATES = {
	1: ["filled", { en: "", ko: "" }],
	2: [
		"partial",
		{
			en: "The rollout date of the tide gauge was not found.",
			ko: "The rollout date of the tide gauge was not found.",
		},
	],
	3: [
		"partial",
		{
			en: "No claim on this was confirmed — Not counted as verified: the cited page was read, but the quoted text was not found on it.",
			ko: "이 항목에 ‘확인됨’ 판정을 받은 주장이 없음 — 확인됨으로 판정하지 않음: 인용한 페이지를 읽었지만 그 안에서 인용문을 찾지 못했습니다.",
		},
	],
	4: [
		"partial",
		{
			en: "No claim on this was checked",
			ko: "이 항목에서 검증을 거친 주장이 없음",
		},
	],
	5: ["partial", UNRECORDED],
	6: [
		"conflicting",
		{
			en: "Two almanacs differ; sources give different values and no confirmed claim settles which is right (Harbour gauge: 2020-01 / 2021-05)",
			ko: "Two almanacs differ; 출처마다 값이 다르고, 확인된 주장으로 어느 값이 맞는지 가리지 못함 (Harbour gauge: 2020-01 / 2021-05)",
		},
	],
	7: [
		"partial",
		{
			en: "Only the almanac foreword was read; no claim on this was confirmed",
			ko: "Only the almanac foreword was read; 이 항목에 ‘확인됨’ 판정을 받은 주장이 없음",
		},
	],
	8: [
		"partial",
		{
			en: "The check's note on a claim it did not confirm (The window is 28 seconds; not 82.); no claim on this was confirmed — Not counted as verified: a quote does not match the cited local file or lines.",
			ko: "확인되지 않은 주장에 대해 검증자가 남긴 설명 (The window is 28 seconds; not 82.); 이 항목에 ‘확인됨’ 판정을 받은 주장이 없음 — 확인됨으로 판정하지 않음: 인용문이 인용한 로컬 파일이나 줄의 내용과 맞지 않습니다.",
		},
	],
	9: [
		"conflicting",
		{
			en: "The check found that sources disagree",
			ko: "검증에서 출처가 서로 어긋남",
		},
	],
	10: [
		"partial",
		{
			en: "Claims on this were held back before verification: the claim's wording did not match the quoted source passage; an automatic wording check took it for a statement that evidence is missing",
			ko: "이 항목의 주장이 검증 전에 보류됨: 주장 문장이 인용된 출처 구절과 맞지 않음; 자동 문구 검사에서 근거가 없다는 말로 분류됨",
		},
	],
	11: [
		"missing",
		{
			en: "No harbour publishes this figure.",
			ko: "No harbour publishes this figure.",
		},
	],
	12: ["missing", UNRECORDED],
	13: ["not_applicable", { en: "", ko: "" }],
	14: [
		"partial",
		{
			en: "The harbour office did not answer; no claim on this was checked",
			ko: "The harbour office did not answer; 이 항목에서 검증을 거친 주장이 없음",
		},
	],
	15: [
		"partial",
		{
			en: "No claim on this was checked",
			ko: "이 항목에서 검증을 거친 주장이 없음",
		},
	],
};

for (const language of ["en", "ko"]) {
	test(`${language}: each item that is not fully covered says why, the others have an empty cell`, async () => {
		const result = await report(language, everyState);
		assert.equal(result.status, "passed", JSON.stringify(result.gates));
		assert.equal(table(result).header, HEADER[language]);
		for (const [n, [status, reason]] of Object.entries(STATES)) {
			assert.equal(rowOf(result, n)[1], LABELS[language][status], area(n));
			assert.equal(reasonOf(result, n), reason[language], area(n));
		}
		for (const row of table(result).rows) {
			assert.equal(row.length, 5, row[0]);
			assert.equal(
				row[2] === "",
				[LABELS[language].filled, LABELS[language].not_applicable].includes(
					row[1],
				),
				row[0],
			);
		}
	});

	test(`${language}: statuses, their counts and order, the control and the audit are as the packet has them`, async () => {
		const result = await report(language, everyState);
		const slots = result.packet.factSlotCoverage;
		const rank = {
			missing: 0,
			conflicting: 0,
			partial: 2,
			filled: 4,
			not_applicable: 5,
		};
		assert.deepEqual(
			table(result).rows.map((row) => row.slice(0, 2)),
			slots
				.toSorted(
					(a, b) =>
						rank[a.status] - rank[b.status] || a.slotId.localeCompare(b.slotId),
				)
				.map((slot) => [slot.label, LABELS[language][slot.status]]),
		);
		assert.deepEqual(result.packet.factSlotStatusCounts, {
			filled: 1,
			partial: 42,
			conflicting: 2,
			missing: 10,
			not_applicable: 1,
		});
		assert.ok(
			result.reportMarkdown.includes(
				language === "ko"
					? "- 검증 항목: 전체 56, 충분 1, 일부 42, 누락·상충 12."
					: "- Fact slots: 1 filled, 42 partial, 12 missing/conflicting, 56 total.",
			),
		);
		assert.equal(result.sectionCounts.renderedFactSlots, 56);
		assert.doesNotMatch(
			result.completionSummaryMarkdown,
			/Why not fully covered|충분하지 않은 이유/,
		);
		// audit.md keeps the ids, the machine status and the packet's own sentences.
		const audit = plain(result.auditMarkdown);
		for (const slot of slots)
			assert.ok(
				audit.includes(`| ${slot.slotId} | ${slot.status} | `) &&
					audit.includes(
						` | ${(slot.gapReason || slot.parentImpact).trim()} |`,
					),
				slot.slotId,
			);
		assert.match(audit, /no audited verified claim \(claim-003\)/);
		assert.match(audit, /\(claim-008: The window is 28 seconds; not 82\.\)/);
		assert.match(
			audit,
			/contested date for Harbour gauge: 2020-01 vs 2021-05 \(conflict-001\)/,
		);
		assert.match(audit, /sanitized verifier candidates: claim-910, claim-911/);
	});

	test(`${language}: a long reason is shown whole in one row`, async () => {
		const reason = `Tide notes a | b,\nthen "c" <d> & *e* ${"and one more harbour ".repeat(60)}end`;
		const result = await report(language, ({ slot }) => {
			slot(2).gapReason = reason;
		});
		const row = rowOf(result, 2);
		assert.equal(row.length, 5);
		assert.equal(
			plain(row[2])
				.replaceAll("&lt;", "<")
				.replaceAll("&gt;", ">")
				.replaceAll("&amp;", "&"),
			reason.replace("\n", " "),
		);
	});

	test(`${language}: ids in the cells are numbers with notes under the table`, async () => {
		const result = await report(language, ({ slot, claim }) => {
			slot(2).gapReason =
				"Kept as claim-005, see slot-003; the lot tag claim-777 is a name.";
			slot(3).gapReason = "Same source as claim-005.";
			slot(4).parentImpact = "Decides claim-006.";
			slot(5).label = undefined;
			claim(5).claim = "The fifth gauge reads 25 seconds.";
			claim(6).claim = "The sixth gauge reads 26 seconds.";
		});
		assert.equal(
			reasonOf(result, 2),
			"Kept as [1], see [2]; the lot tag claim-777 is a name.",
		);
		assert.equal(reasonOf(result, 3), "Same source as [1].");
		assert.equal(plain(rowOf(result, 4)[4]), "Decides [3].");
		assert.deepEqual(table(result).notes, [
			"- [1] The fifth gauge reads 25 seconds.",
			`- [2] ${area(3)}`,
			"- [3] The sixth gauge reads 26 seconds.",
		]);
		const unnamed =
			language === "ko"
				? "이름이 기록되지 않은 항목"
				: "An item whose name was not recorded";
		assert.equal(
			table(result).rows.filter(([name]) => name === unnamed).length,
			1,
		);
		const audit = plain(result.auditMarkdown);
		assert.match(audit, /Kept as claim-005, see slot-003/);
		assert.match(audit, /\| slot-005 \| partial \|/);
	});

	test(`${language}: the source cell has links with different labels, titles and paths, and no workflow ids`, async () => {
		const sourceUrls = [
			"https://github.com/acme/one/blob/main/README.md",
			"https://github.com/acme/two/blob/main/README.md",
			"https://github.com/acme/two/issues/7",
			"https://pipes.example.test/a%7Cb",
			"https://pipes.example.test/c|d",
			"https://single.example.test/deep/path",
		];
		const sourceRefs = [
			"research-questions.rq-901.fact-902",
			"source-906",
			"tidal-notes",
			"wsrc_synthetic_001",
			"source-907 Tide tables | second printing",
			"file:docs/a|b.md:7-40",
		];
		const result = await report(language, ({ slot }) => {
			Object.assign(slot(2), { sourceUrls, sourceRefs });
			Object.assign(slot(3), {
				sourceUrls: [],
				sourceRefs: ["source-906", "tidal-notes"],
			});
		});
		const row = rowOf(result, 2);
		assert.equal(row.length, 5);
		assert.deepEqual(
			[...row[3].matchAll(/\[((?:\\.|[^\]\\])+)\]\(<([^>]+)>\)/g)].map(
				([, label, url]) => [plain(label), plain(url)],
			),
			[
				["github.com/acme/one/blob/main/README.md", sourceUrls[0]],
				["github.com/acme/two/blob/main/README.md", sourceUrls[1]],
				["github.com/…/7", sourceUrls[2]],
				["pipes.example.test/a|b", sourceUrls[3]],
				["pipes.example.test/c|d", sourceUrls[4]],
				["single.example.test", sourceUrls[5]],
			],
		);
		assert.equal(
			plain(row[3].slice(row[3].lastIndexOf(">)") + 2)),
			"; Tide tables | second printing, `docs/a|b.md:7-40`",
		);
		assert.equal(rowOf(result, 3)[3], "—");
		const refs = plain(result.auditMarkdown)
			.split("\n")
			.find((line) => line.startsWith("| slot-002 | research-questions"));
		for (const id of sourceRefs.slice(0, 5)) assert.ok(refs.includes(id), id);
	});
}

// 2026-12-26 (outside review): these names were left out as if a worker had made them up as labels.
for (const language of ["en", "ko"])
	test(`${language}: the source cell keeps local files without a short extension, and still no ids or labels`, async () => {
		const files = {
			"file:Makefile": "`Makefile`",
			"file:readme": "`readme`",
			"file:makefile:12-14": "`makefile:12-14`",
			"repo:license": "`license`",
			"build.gradle": "build.gradle",
			"application.properties:4": "application.properties:4",
			"notes.markdown#L3": "notes.markdown#L3",
			"local:web.config": "web.config",
			"source-907 Notes on app.config": "Notes on app.config",
		};
		const internal = [
			"source-906",
			"tidal-notes",
			"tide-map:legend",
			"tide.legend",
			"file:source-906",
			"file:source-906:12",
			"file:rq-901",
			"rq-901.properties",
			"rq-901.config:3",
		];
		const result = await report(language, ({ slot }) => {
			Object.assign(slot(2), {
				sourceUrls: [],
				sourceRefs: [...internal, ...Object.keys(files)],
			});
			Object.assign(slot(3), { sourceUrls: [], sourceRefs: internal });
		});
		assert.equal(plain(rowOf(result, 2)[3]), Object.values(files).join(", "));
		assert.equal(rowOf(result, 3)[3], "—");
		// What the report leaves out is in the audit.
		assert.ok(
			plain(result.auditMarkdown).includes(
				`\n| slot-003 | ${internal.join(", ")} |\n`,
			),
		);
	});

// Review 2026-12-26: the report shows such a name only with its claim, so the audit lists it in any case.
for (const language of ["en", "ko"])
	test(`${language}: a file name of a claim that the report does not show is in the audit`, async () => {
		const sourceRefs = [
			"build.gradle",
			"file:Makefile",
			"application.properties:4",
			"tidal-notes",
		];
		const result = await report(language, ({ claim }) => {
			Object.assign(claim(19), {
				status: "partially_supported",
				sourceRefs,
			});
		});
		const shown = plain(result.reportMarkdown);
		for (const name of ["build.gradle", "application.properties"])
			assert.ok(!shown.includes(name), name);
		assert.ok(
			plain(result.auditMarkdown).includes(
				`\n| claim-019 | ${sourceRefs.join(", ")}, `,
			),
		);
	});

for (const language of ["en", "ko"]) {
	test(`${language}: one line says that the model's notes are from before the check, only when a partly covered item has one`, async () => {
		const clear =
			(statuses) =>
			({ sources }) => {
				for (const slot of sources["normalize-claims"].factSlotCoverage)
					if (statuses.includes(slot.status)) slot.gapReason = "";
			};
		const noted = await report(language, (inputs) => {
			clear(["partial"])(inputs);
			inputs.slot(2).gapReason = "The harbour office did not answer.";
		});
		assert.deepEqual(table(noted).above, ["", WRITTEN_BEFORE[language], ""]);
		// The engine's own reasons are from after the check, and the line is about partly covered items.
		const engineOnly = await report(language, (inputs) => {
			clear(["partial"])(inputs);
			Object.assign(inputs.slot(2), { status: "filled" });
			inputs.claim(2).factSlotIds = [];
		});
		assert.match(reasonOf(engineOnly, 2), /./);
		assert.match(reasonOf(engineOnly, 49), /./);
		assert.deepEqual(table(engineOnly).above, [""]);
	});

	test(`${language}: a legacy report without a packet does not claim when a note was written or that nothing was checked`, async () => {
		const result = await render({
			sources: {
				"final-audit": {
					schema: "deep-research-final-control-v1",
					digest: "Reader-facing result",
					finalReport: {
						researchMetadata: {},
						coverageSummary: {},
						summary: LANGUAGES[language],
						factSlotCoverage: [
							{
								slotId: "slot-001",
								label: "North pier gauge",
								status: "partial",
								gapReason: "The second printing was not read.",
							},
							{
								slotId: "slot-002",
								label: "South pier gauge",
								status: "partial",
							},
						],
						mainFindings: [],
						recommendations: [],
						actionPlan: [],
						parentDecisionNotes: [],
						unverifiedButRelevant: [],
						remainingGaps: [],
					},
					claimVerdictIndex: {
						claims: [{ id: "claim-001", status: "verified" }],
					},
				},
			},
		});
		assert.equal(result.status, "passed", JSON.stringify(result.gates));
		assert.deepEqual(table(result).above, [""]);
		assert.deepEqual(
			table(result).rows.map(([name, , reason]) => [name, reason]),
			[
				["North pier gauge", "The second printing was not read."],
				["South pier gauge", UNRECORDED[language]],
			],
		);
	});

	test(`${language}: the reasons are not read as advice to correct a local file; the other cells still are`, async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "aw-evidence-table-"));
		t.after(() => rm(cwd, { recursive: true, force: true }));
		await writeFile(join(cwd, "notes.md"), "The gauge is on the north pier.\n");
		const checked = async (edit) => {
			const result = await report(language, edit, {}, cwd);
			assert.equal(result.status, "passed", JSON.stringify(result.gates));
			const shown = [
				result.reportMarkdown,
				result.completionSummaryMarkdown,
			].map((text) => /엔진 확인|Engine check/.test(text));
			return [
				result.sourceAttributionWarnings.map(({ file, values }) => [
					file,
					...values,
				]),
				...shown,
			];
		};
		const quiet = [[], false, false];
		const wrong =
			language === "ko"
				? "notes.md 에는 2021 개정판의 오류 목록이 없다"
				: "notes.md does not list what was wrong in the 2021 edition";
		assert.deepEqual(
			await checked(({ slot, claim }) => {
				Object.assign(slot(2), {
					status: "filled",
					gapReason: "",
					sourceRefs: ["file:notes.md:1-2"],
				});
				Object.assign(claim(2), {
					status: "partially_supported",
					correctionOrCounterclaim: `The pier opened in 2021, ${language === "ko" ? "정정" : "a wrong year"}`,
				});
			}),
			quiet,
			"a verifier's note",
		);
		assert.deepEqual(
			await checked(({ slot }) => {
				slot(2).gapReason = wrong;
			}),
			quiet,
			"a model's reason",
		);
		assert.deepEqual(
			await checked(({ slot, claim }) => {
				slot(2).gapReason = "Kept as claim-020.";
				claim(20).claim = wrong;
			}),
			quiet,
			"a note under the table",
		);
		assert.deepEqual(
			await checked(({ slot }) => {
				slot(2).parentImpact = wrong;
			}),
			[[["notes.md", "2021"]], true, true],
			"another cell",
		);
		assert.deepEqual(await readdir(cwd), ["notes.md"]);
	});
}

test("ids inside a correction or a replaced value are numbered too; the engine's own prefixes are dropped", async () => {
	const result = await report("en", ({ sources, slot, claim }) => {
		Object.assign(slot(2), { status: "filled", gapReason: "" });
		claim(5).factSlotIds = ["slot-005", "slot-002"];
		for (const [n, correction] of [
			[2, "It is 22 seconds (claim-003: same page)."],
			[5, "Only for reads."],
		])
			Object.assign(claim(n), {
				status: "unsupported",
				correctionOrCounterclaim: correction,
			});
		claim(3).claim = "The third gauge reads 23 seconds.";
		claim(6).claim = "The Harbour gauge opened in 2021-05.";
		Object.assign(slot(6), {
			gapReason: "The opening hour is unknown.",
			bestValue: "The Harbour gauge opened in 2020-01.",
		});
		sources["normalize-input-packet"].packet.slotConflicts = {
			conflicts: [
				{
					id: "conflict-001",
					slotId: "slot-006",
					entity: "Harbour gauge",
					aspect: "date",
					values: ["2020-01", "2021-05"].map((normalized) => ({ normalized })),
				},
			],
		};
	});
	assert.equal(
		reasonOf(result, 2),
		"The check's note on a claim it did not confirm (It is 22 seconds ([1]: same page). | Only for reads.); no claim on this was confirmed",
	);
	assert.equal(
		reasonOf(result, 6),
		"The opening hour is unknown; the collected value was a rejected one, so the confirmed claim ([2]) replaces it",
	);
	assert.deepEqual(table(result).notes, [
		"- [1] The third gauge reads 23 seconds.",
		"- [2] The Harbour gauge opened in 2021-05.",
	]);
	assert.match(
		plain(result.auditMarkdown),
		/bestValue replaced by claim-006 \(it stated a rejected value\)/,
	);
});

test("a translated reason is used for the model's words, never for the engine's", async () => {
	const factSlots = [2, 3, 7, 8].map((n) => ({
		id: `slot-00${n}`,
		area: `지역 정책 ${n}`,
		gap: `번역된 이유 ${n} (claim-003).`,
	}));
	const result = await report(
		"ko",
		(inputs) => {
			everyState(inputs);
			// The model wrote one reason in the report's language; the engine added its own to both.
			Object.assign(inputs.slot(8), { gapReason: "초록만 읽었다." });
			Object.assign(inputs.slot(7), { status: "filled" });
			inputs.sources["audit-claims"].remainingGaps.push({
				claimId: "claim-007",
				evidenceState: "web_quote_not_on_page",
				reason: "an engine sentence",
			});
		},
		{ translations: { claims: [], factSlots } },
	);
	const { rows, notes } = table(result);
	const reason = (n) =>
		plain(rows.find(([name]) => name === `지역 정책 ${n}`)[2]);
	assert.equal(reason(2), "번역된 이유 2 ([1]).");
	assert.equal(reason(3), STATES[3][1].ko);
	assert.equal(
		reason(7),
		`번역된 이유 7 ([1]) — ${STATES[3][1].ko.split(" — ")[1]}`,
	);
	assert.equal(
		reason(8),
		`초록만 읽었다; ${STATES[8][1].ko}`,
		"the reason as the model wrote it",
	);
	assert.equal(notes.length, 1);
	assert.match(notes[0], /^- \[1\] Region-03 /);
});
