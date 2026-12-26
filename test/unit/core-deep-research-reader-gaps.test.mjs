import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import finalPacket from "../../workflows/deep-research/helpers/final-audit-packet.mjs";
import render from "../../workflows/deep-research/helpers/render-executive.mjs";

// 2026-12-24 (run audit): 164 of 489 gap lines in 31 recorded reports were one of the engine's English sentences with no
// claim attached, and 318 of 629 source lines carried workflow ids. The report uses reader words; audit.md keeps the ids.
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
const INTERNAL_ID =
	/(?<![\w./-])(?:(?:preserved-)?claim|slot|conflict|gap-(?:remaining|coverage|source-ref)|lead|rq|source|src|fact)-\d|research-questions|wsrc_|sanitizer-cap/;

/** Renders the synthetic packet; `edit` changes the packet's inputs, `synthesis` the final audit's notes. */
async function report(language, edit = () => {}, synthesis = {}) {
	const packetSources = structuredClone(fixture.sources);
	packetSources["audit-claims"].remainingGaps = [];
	packetSources["normalize-claims"].coverageGaps = [];
	edit(packetSources);
	const packet = await finalPacket({ sources: packetSources });
	const result = await render({
		sources: {
			"final-audit-packet": packet,
			"final-audit": {
				schema: "deep-research-final-synthesis-v2",
				inputIntegrity: { status: "complete" },
				digest: "Reader-facing result",
				synthesis: {
					bottomLine: LANGUAGES[language],
					comparisonRows: ["A", "B", "C"].map((area) => ({
						area,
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

/** The lines of one fold of the report, without Markdown escapes. */
function fold(markdown, ...titles) {
	const lines = markdown.split("\n");
	const start = lines.findIndex((line) =>
		titles.some((title) => line.startsWith(`<summary>${title}`)),
	);
	assert.ok(start >= 0, `no fold named ${titles.join(" / ")}`);
	return lines
		.slice(start + 1, lines.indexOf("</details>", start))
		.filter(Boolean)
		.map((line) => line.replace(/\\(?=[\\`*_[\]{}#+!~|=-])/g, ""));
}
const gapLines = (result) =>
	fold(result.reportMarkdown, "Gap (", "검증 공백 (");
const claimText = (id) =>
	fixture.sources["audit-claims"].claimDigests.find((claim) => claim.id === id)
		.claim;

// Every reason code claim-evidence-gate.mjs can put on a gap, with the engine's sentence.
const GATE_REASONS = {
	local_file_and_remote_url_conflict:
		"evidence row declared both a local file identity and a remote URL without a known coherent mapping",
	evidence_source_identity_mismatch:
		"evidence row sourceRef and source URL resolve to different known workflow sources",
	evidence_source_mismatch:
		"verified claim evidence did not overlap the candidate's source refs, URLs, hints, or local refs",
	additional_evidence_source_requires_review:
		"verified claim used additional source-backed evidence outside the candidate source set; keep it for human review instead of silently adopting verified",
	refs_none_multi_claim_batch_without_explicit_source_hints:
		"verified batch row came from a refs:none multi-claim batch without explicit source hints",
	missing_structured_evidence_rows:
		"verified claim lacked structured evidence rows with both source reference and quote",
	candidate_only_evidence_not_strong:
		"verified claim lacked structured evidence rows with both source reference and quote",
	evidence_rows_missing_source_or_quote:
		"verified claim lacked structured evidence rows with both source reference and quote",
	exact_quantitative_without_source_reference:
		"exact quantitative claim lacked structured source reference evidence",
	web_quote_not_on_page:
		"the engine fetched the cited page and did not find the verifier's quote on it",
	local_quote_unreadable:
		"local evidence quote did not match the cited file/range or could not be read",
	local_quote_mismatch:
		"local evidence quote did not match the cited file/range or could not be read",
	insufficient_for_verified: "insufficient_for_verified",
	missing_verifier_result:
		"normalized verification candidate had no verifier result",
	duplicate_verifier_rows_conflicting:
		"multiple verifier rows for the same normalized candidate disagreed; the gate selected a conservative status",
	not_an_object: "not_an_object",
	non_string_claim_id: "non_string_claim_id",
	blank_claim_id: "blank_claim_id",
	missing_claim_id: "missing_claim_id",
	unknown_claim_id: "unknown_claim_id",
	missing_materialized_verifier_owner: "missing_materialized_verifier_owner",
	verifier_source_status_identity_mismatch:
		"verifier_source_status_identity_mismatch",
	verifier_source_not_bound_to_exactly_one_materialized_owner:
		"verifier_source_not_bound_to_exactly_one_materialized_owner",
	missing_materialized_verifier_batch_owner:
		"missing_materialized_verifier_batch_owner",
	verifier_batch_source_status_identity_mismatch:
		"verifier_batch_source_status_identity_mismatch",
	verifier_batch_source_not_bound_to_exactly_one_materialized_owner:
		"verifier_batch_source_not_bound_to_exactly_one_materialized_owner",
	unknown_verification_batch_id: "unknown_verification_batch_id",
	batch_result_id_not_in_source_batch: "batch_result_id_not_in_source_batch",
	no_verification_candidates:
		"repo-local/static claim-bearing research produced zero verification candidates; the verification floor did not run",
	slot_missing_from_coverage: undefined,
};
const GENERAL = {
	en: "Not accepted by an automatic check; the evidence audit (audit.md) gives the reason.",
	ko: "자동 검사를 통과하지 못했습니다. 사유는 근거 감사(audit.md)에 있습니다.",
};
// What a reader is told for each code. The sentences are the contract: a swap or a softer wording has to fail here.
const GATE_WORDING = {
	local_file_and_remote_url_conflict: {
		en: "Not counted as verified: the evidence has a web address and a reference that reads as a local file, and it could not be confirmed that they are the same source.",
		ko: "확인됨으로 판정하지 않음: 근거에 웹 주소와 로컬 파일로 보이는 표기가 함께 있는데, 둘이 같은 출처인지 확인하지 못했습니다.",
	},
	evidence_source_identity_mismatch: {
		en: "Not counted as verified: the source reference and the web address given for the evidence could not be matched to one source.",
		ko: "확인됨으로 판정하지 않음: 근거에 적힌 출처 표시와 웹 주소가 같은 출처인지 확인하지 못했습니다.",
	},
	evidence_source_mismatch: {
		en: "Not counted as verified: the evidence used to check the claim does not match any source the claim cites.",
		ko: "확인됨으로 판정하지 않음: 검증에 쓴 근거의 출처가 주장이 인용한 출처 어느 것과도 맞지 않습니다.",
	},
	additional_evidence_source_requires_review: {
		en: "Not counted as verified: some of the evidence comes from sources the claim does not cite, so a person has to review it.",
		ko: "확인됨으로 판정하지 않음: 근거 일부가 주장이 인용하지 않은 출처에서 나와 사람이 검토해야 합니다.",
	},
	refs_none_multi_claim_batch_without_explicit_source_hints: {
		en: "Not counted as verified: several claims were checked together without naming the source of each, so the evidence cannot be tied to one claim.",
		ko: "확인됨으로 판정하지 않음: 출처를 밝히지 않은 주장 여러 개를 한꺼번에 검증해, 어느 근거가 어느 주장의 것인지 알 수 없습니다.",
	},
	missing_structured_evidence_rows: {
		en: "Not counted as verified: the check returned no evidence entry.",
		ko: "확인됨으로 판정하지 않음: 검증 결과에 근거 항목이 하나도 없습니다.",
	},
	candidate_only_evidence_not_strong: {
		en: "Not counted as verified: the evidence has only search-term matches, no confirmed quote.",
		ko: "확인됨으로 판정하지 않음: 검색어가 일치한 후보 구절만 있고, 확인된 인용문이 없습니다.",
	},
	evidence_rows_missing_source_or_quote: {
		en: "Not counted as verified: no evidence entry has a quote together with a source that can be looked up (a web address, or a local file with the place in it).",
		ko: "확인됨으로 판정하지 않음: 찾아볼 수 있는 출처(웹 주소, 또는 파일 안의 위치까지 적힌 로컬 파일)와 인용문을 함께 갖춘 근거 항목이 없습니다.",
	},
	exact_quantitative_without_source_reference: {
		en: "Not counted as verified: an exact figure is involved, but the check gave no source.",
		ko: "확인됨으로 판정하지 않음: 정확한 수치가 들어 있는데 검증 결과에 출처가 없습니다.",
	},
	web_quote_not_on_page: {
		en: "Not counted as verified: the cited page was read, but the quoted text was not found on it.",
		ko: "확인됨으로 판정하지 않음: 인용한 페이지를 읽었지만 그 안에서 인용문을 찾지 못했습니다.",
	},
	local_quote_unreadable: {
		en: "Not counted as verified: a quote could not be compared with the cited local file. The file or the cited lines could not be read, or the file is outside the run folder. Outside it, only files whose full path is in the task can be opened, and never hidden files or files in hidden folders.",
		ko: "확인됨으로 판정하지 않음: 인용문을 로컬 파일과 대조하지 못했습니다. 파일이나 인용한 줄을 읽을 수 없거나, 파일이 실행 폴더 밖에 있습니다. 실행 폴더 밖에서는 요청에 전체 경로가 적힌 파일만 열 수 있고, 숨김 파일이나 숨김 폴더 안의 파일은 열지 않습니다.",
	},
	local_quote_mismatch: {
		en: "Not counted as verified: a quote does not match the cited local file or lines.",
		ko: "확인됨으로 판정하지 않음: 인용문이 인용한 로컬 파일이나 줄의 내용과 맞지 않습니다.",
	},
	insufficient_for_verified: {
		en: "Not counted as verified: the evidence was not sufficient.",
		ko: "확인됨으로 판정하지 않음: 근거가 충분하지 않습니다.",
	},
	missing_verifier_result: {
		en: "Not checked: there is no usable check result for this claim.",
		ko: "검증하지 못함: 이 주장에 대해 쓸 수 있는 검증 결과가 없습니다.",
	},
	duplicate_verifier_rows_conflicting: {
		en: "Checked more than once with different results; the more cautious result is used.",
		ko: "여러 번 검증한 결과가 서로 달라, 그중 더 조심스러운 판정을 썼습니다.",
	},
	not_an_object: {
		en: "Not used: a check result does not say which claim it is about.",
		ko: "쓰지 않음: 어느 주장에 대한 것인지 적혀 있지 않은 검증 결과입니다.",
	},
	non_string_claim_id: {
		en: "Not used: a check result does not say which claim it is about.",
		ko: "쓰지 않음: 어느 주장에 대한 것인지 적혀 있지 않은 검증 결과입니다.",
	},
	blank_claim_id: {
		en: "Not used: a check result does not say which claim it is about.",
		ko: "쓰지 않음: 어느 주장에 대한 것인지 적혀 있지 않은 검증 결과입니다.",
	},
	missing_claim_id: {
		en: "Not used: a check result does not say which claim it is about.",
		ko: "쓰지 않음: 어느 주장에 대한 것인지 적혀 있지 않은 검증 결과입니다.",
	},
	unknown_claim_id: {
		en: "Not used: a check result is about a claim that was not on the list to check.",
		ko: "쓰지 않음: 검증 대상에 없는 주장에 대한 검증 결과입니다.",
	},
	missing_materialized_verifier_owner: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	verifier_source_status_identity_mismatch: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	verifier_source_not_bound_to_exactly_one_materialized_owner: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	missing_materialized_verifier_batch_owner: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	verifier_batch_source_status_identity_mismatch: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	verifier_batch_source_not_bound_to_exactly_one_materialized_owner: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	unknown_verification_batch_id: {
		en: "Not used: it could not be established which check this result came from.",
		ko: "쓰지 않음: 어느 검증 작업에서 나온 결과인지 확인할 수 없습니다.",
	},
	batch_result_id_not_in_source_batch: {
		en: "Not used: the result came from a check that was not given this claim.",
		ko: "쓰지 않음: 이 주장을 맡지 않은 검증 작업에서 나온 결과입니다.",
	},
	no_verification_candidates: {
		en: "Nothing was checked: no claim was left to check.",
		ko: "검증한 것이 없음: 검증 대상으로 남은 주장이 없습니다.",
	},
	slot_missing_from_coverage: {
		en: "A planned item is missing from the collected results.",
		ko: "계획한 확인 항목이 조사 결과 정리에서 빠졌습니다.",
	},
};
const HELD_BACK_WORDING = {
	source_hint_claim_mismatch: {
		en: "the claim's wording did not match the quoted source passage",
		ko: "주장 문장이 인용된 출처 구절과 맞지 않음",
	},
	placeholder_source_hint: {
		en: "an automatic check took the quoted passage for an error or redirect page",
		ko: "자동 검사에서 인용된 구절이 오류나 이동 안내 페이지로 분류됨",
	},
	overclaimed_source_inference: {
		en: "an automatic wording check took it for a statement that goes beyond what the source says",
		ko: "자동 문구 검사에서 출처가 말한 것을 넘어선 주장으로 분류됨",
	},
	unsupported_normative_prerequisite: {
		en: "an automatic wording check took it for a requirement the source does not state",
		ko: "자동 문구 검사에서 출처에 없는 조건을 덧붙인 주장으로 분류됨",
	},
	unquoted_named_mitigation: {
		en: "a named fix was not in the quoted passage",
		ko: "인용 구절에 없는 대책 이름을 씀",
	},
	synthesized_recommendation_claim: {
		en: "an automatic wording check took it for a recommendation, not a sourced fact",
		ko: "자동 문구 검사에서 출처의 사실이 아니라 권고로 분류됨",
	},
	source_broader_than_evidence_claim: {
		en: "an automatic wording check took it for a statement broader than the evidence",
		ko: "자동 문구 검사에서 근거보다 넓은 주장으로 분류됨",
	},
	workflow_context_date_claim: {
		en: "an automatic wording check took it for a note about when a source was read",
		ko: "자동 문구 검사에서 출처를 읽은 날짜에 관한 말로 분류됨",
	},
	meta_evidence_freshness_claim: {
		en: "an automatic wording check took it for a note about how the research was done",
		ko: "자동 문구 검사에서 조사 과정에 관한 말로 분류됨",
	},
	evidence_gap_claim: {
		en: "an automatic wording check took it for a statement that evidence is missing",
		ko: "자동 문구 검사에서 근거가 없다는 말로 분류됨",
	},
	missing_candidate_source: { en: "it had no source", ko: "출처가 없음" },
	missing_candidate_text: {
		en: "it had no claim text",
		ko: "주장 문장이 없음",
	},
	missing_candidate_id: { en: "it had no identifier", ko: "식별 번호가 없음" },
	duplicate_candidate_id: {
		en: "its identifier was already used by another claim",
		ko: "다른 주장과 식별 번호가 겹침",
	},
	a_code_added_later: {
		en: "an automatic check held it back",
		ko: "자동 검사에서 보류됨",
	},
};
const NEXT_STEP =
	"Fetch or inspect primary source evidence for the exact claim before using it as verified.";

for (const language of ["en", "ko"]) {
	test(`${language}: each gate reason has reader wording and names its finding; the audit keeps the code and the sentence`, async () => {
		for (const [code, reason] of Object.entries(GATE_REASONS)) {
			const result = await report(language, (sources) => {
				sources["audit-claims"].remainingGaps = [
					{
						claimId: "claim-019",
						evidenceState: code,
						reason,
						nextStep: NEXT_STEP,
						sourceUrls: ["https://service-19.example.invalid/reference"],
						sourceRefs: ["research-questions.rq-902.source-919", "source-919"],
					},
				];
			});
			assert.equal(result.status, "passed", code);
			const [why, about, ...rest] = gapLines(result);
			assert.deepEqual(rest, [], code);
			assert.equal(why, `- ${GATE_WORDING[code][language]}`, code);
			assert.equal(
				about,
				`  - ${claimText("claim-019")} ([service-19.example.invalid](<https://service-19.example.invalid/reference>))`,
				code,
			);
			for (const text of [
				result.reportMarkdown,
				result.completionSummaryMarkdown,
			]) {
				const shown = text.replaceAll("\\", "");
				if (reason) assert.ok(!shown.includes(reason), code);
				assert.ok(!shown.includes(code) && !shown.includes(NEXT_STEP), code);
			}
			assert.doesNotMatch(`${why}\n${about}`, INTERNAL_ID, code);
			const audit = result.auditMarkdown
				.split("\n")
				.find((line) => line.startsWith("- **gap-remaining-001"));
			assert.ok(
				audit.includes("claim-019") && audit.includes(`\`${code}\``),
				code,
			);
			assert.ok(audit.replaceAll("\\", "").includes(reason ?? NEXT_STEP), code);
			assert.match(
				result.auditMarkdown,
				/\| gap-remaining-001 \| research-questions\.rq-902\.source-919, source-919 \|/,
			);
		}
	});

	test(`${language}: gaps with one reason are one line with the findings under it`, async () => {
		const ids = Array.from(
			{ length: 12 },
			(_, i) => `claim-${String(i + 10).padStart(3, "0")}`,
		);
		const code = "local_file_and_remote_url_conflict";
		const result = await report(language, (sources) => {
			sources["audit-claims"].remainingGaps = [
				...ids.map((claimId) => ({
					claimId,
					evidenceState: code,
					reason: GATE_REASONS[code],
				})),
				{
					claimId: "claim-030",
					evidenceState: "web_quote_not_on_page",
					reason: GATE_REASONS.web_quote_not_on_page,
				},
			];
		});
		const lines = gapLines(result);
		assert.deepEqual(
			lines.filter((line) => line.startsWith("  - ")),
			[...ids, "claim-030"].map((id) => `  - ${claimText(id)}`),
		);
		const reasons = lines.filter((line) => line.startsWith("- "));
		assert.equal(reasons.length, 2);
		assert.match(reasons[0], / \(12\)$/);
		// The count of gaps in the fold's title and in the control does not change.
		assert.match(
			result.reportMarkdown,
			/<summary>(?:Gap|검증 공백) \(13\)<\/summary>/,
		);
		assert.equal(result.auditMarkdown.split(GATE_REASONS[code]).length - 1, 12);
		for (const id of ids)
			assert.match(
				result.auditMarkdown,
				new RegExp(`- \\*\\*gap-remaining-0\\d\\d, ${id}\\*\\* — \`${code}\``),
			);
	});

	test(`${language}: an unknown gate code, a capped list and a held-back lead show no engine text`, async () => {
		const held = Object.keys(HELD_BACK_WORDING);
		const cap = (path, max, dropped) => ({
			id: `sanitizer-cap-${path.toLowerCase().replace(".", "-")}`,
			claimId: path,
			evidenceState: "deterministically_clamped",
			reason: `${path} exceeded schema maxItems ${max}; ${dropped} row(s) omitted from helper output to keep the workflow degradable instead of failed.`,
		});
		const result = await report(language, (sources) => {
			sources["audit-claims"].remainingGaps = [
				{
					claimId: "claim-019",
					evidenceState: "a_code_added_later",
					reason: "a new engine sentence",
				},
			];
			sources["normalize-claims"].coverageGaps = [
				...held.map((code) => ({
					claimId: "lead-001",
					evidenceState: "not_sent_to_verifier",
					reason: `sanitized from verifier candidates: ${code}`,
				})),
				cap("claimInventory.preservedClaims", 24, 9),
				cap("claimInventory.verificationCandidates", 48, 1),
				cap("factSlotCoverage", 64, 2),
			];
			sources["normalize-claims"].sanitizerDiagnostics = {
				schemaCapDrops: [
					{
						path: "claimInventory.preservedClaims",
						maxItems: 24,
						droppedCount: 9,
						droppedIds: ["claim-071", "claim-072"],
					},
				],
			};
		});
		const lines = gapLines(result);
		const text = lines.join("\n");
		assert.ok(lines.includes(`- ${GENERAL[language]}`));
		for (const code of held)
			assert.ok(lines.includes(`- ${HELD_BACK_WORDING[code][language]}`), code);
		assert.ok(lines.includes(`  - ${claimText("claim-019")}`));
		assert.doesNotMatch(
			text,
			/[a-z]+_[a-z]+|sanitized|maxItems|schema|degradable|new engine sentence|claimInventory|factSlot/,
		);
		assert.doesNotMatch(text, INTERNAL_ID);
		assert.equal(
			lines.filter((line) => line.includes("Region-01 may expose an opt-in"))
				.length,
			held.length,
		);
		if (language === "ko") {
			assert.ok(
				lines.includes(
					"- 미확인 단서 9개는 한도(24개)를 넘어 싣지 않았습니다.",
				),
			);
			assert.ok(
				lines.includes("- 주장 1개는 한도(48개)를 넘어 검증하지 않았습니다."),
			);
			for (const line of lines.filter((line) => /^- /.test(line)))
				assert.match(line, /[가-힣]/);
		} else {
			assert.ok(
				lines.includes(
					"- Not listed here: 9 more unverified leads, over the limit of 24.",
				),
			);
			assert.ok(
				lines.includes("- Not checked: 1 more claim, over the limit of 48."),
			);
			assert.doesNotMatch(text, /[가-힣]/);
		}
		const audit = result.auditMarkdown.replaceAll("\\", "");
		for (const code of held)
			assert.ok(
				audit.includes(`sanitized from verifier candidates: ${code}`),
				code,
			);
		assert.match(
			audit,
			/claimInventory\.preservedClaims exceeded schema maxItems 24; 9 row\(s\) omitted/,
		);
		assert.match(audit, /claim-071, claim-072/);
		assert.match(audit, /`a_code_added_later` — a new engine sentence/);
	});

	test(`${language}: what the audit adds to a planned item is in reader words`, async () => {
		const sentences =
			/no audited|audited claim status|verifier correction|contested date|settled to|bestValue|not resolved by/;
		const conflict = (id, slotId, entity, values) => ({
			id,
			slotId,
			entity,
			aspect: "date",
			values: values.map((normalized) => ({
				normalized,
				raw: [normalized],
				documents: [],
				sourceTypes: [],
				sourceUrls: [],
				sourceRefs: [],
				files: [],
			})),
		});
		const slots = ["slot-001", "slot-002", "slot-003", "slot-004", "slot-005"];
		const result = await report(language, (sources) => {
			const digests = sources["audit-claims"].claimDigests;
			const claim = (id) => digests.find((row) => row.id === id);
			const coverage = sources["normalize-claims"].factSlotCoverage;
			for (const slot of coverage.filter((row) => slots.includes(row.slotId)))
				Object.assign(slot, { status: "filled", gapReason: "" });
			claim("claim-001").status = "partially_supported";
			Object.assign(claim("claim-002"), {
				status: "partially_supported",
				correctionOrCounterclaim: "It is 23 seconds.",
			});
			claim("claim-003").status = "conflicting";
			claim("claim-005").claim = "The Region-05 policy took effect in 2021-05.";
			coverage.find((row) => row.slotId === "slot-005").status = "conflicting";
			sources["normalize-input-packet"].packet.slotConflicts = {
				conflicts: [
					conflict("conflict-001", "slot-004", "Region-04 policy", [
						"2020-01",
						"2021-05",
					]),
					conflict("conflict-002", "slot-005", "Region-05 policy", [
						"2020-01",
						"2021-05",
					]),
				],
			};
			sources["normalize-claims"].coverageGaps = [
				{ relatedFactSlotIds: slots },
			];
		});
		const recorded = result.packet.factSlotCoverage
			.filter((slot) => slots.includes(slot.slotId))
			.map((slot) => slot.gapReason);
		assert.deepEqual(
			recorded.map((reason) => sentences.test(reason)),
			[true, true, true, true, true],
		);
		const text = gapLines(result).join("\n");
		assert.doesNotMatch(text, sentences);
		assert.doesNotMatch(text, INTERNAL_ID);
		assert.match(text, /Regional policy dimension 01: .+\(\[1\]\)/);
		assert.ok(text.includes(`  - [1] ${claimText("claim-001")}`));
		assert.match(text, /\[\d\]: It is 23 seconds\./);
		assert.match(text, /  - \[\d\] Region-04 policy: 2020-01 \/ 2021-05/);
		if (language === "ko")
			for (const part of text.split("\n")[0].split("; Regional"))
				assert.match(part, /[가-힣]/);
		for (const reason of recorded)
			assert.ok(
				result.auditMarkdown.replaceAll("\\", "").includes(reason),
				reason,
			);
	});
}

test("notes name claims and slots by number in the report and by id in the audit; other text is left alone", async () => {
	const note =
		"claim-001~003 and claim-004, 005 cover one region each; claim-007 is partially_supported (gap-coverage-001). See slot-009, lead-001, claim-071 and rq-002. Kept: rq-902, claim-999, docs/slot-001.md, pcie-slot-2, `claim-001 --all`, `plan.main`, https://example.test/?q=claim-001 and claim-001, 640 rows. workflow_ab12cd34_0f1e2d: plan.main (task-9) stopped.";
	const edit = (sources) => {
		sources["normalize-claims"].coverageGaps = [
			{
				relatedFactSlotIds: ["slot-009"],
				reason: "No test covers claim-001 yet.",
			},
		];
		sources["normalize-claims"].sanitizerDiagnostics = {
			schemaCapDrops: [
				{
					path: "claimInventory.preservedClaims",
					maxItems: 24,
					droppedCount: 1,
					droppedIds: ["claim-071"],
				},
			],
		};
	};
	const decision = "Decide whether claim-002 is enough.";
	const synthesis = {
		caveatNotes: [{ note, relatedClaimIds: ["claim-001"] }],
		parentDecisionNotes: [
			{
				note: decision,
				whyItMatters: "It sets the scope.",
				evidenceStatus: "verified",
				suggestedParentDecision: "",
			},
		],
	};
	const result = await report("en", edit, synthesis);
	const [text, ...names] = fold(result.reportMarkdown, "Caveat (");
	assert.ok(
		text
			.replaceAll("&#58;", ":")
			.startsWith(
				"- [1]~[3] and [4], [5] cover one region each; [6] is partially_supported ([7]). See [7], [8], a claim not in this report and research question 2. Kept: rq-902, claim-999, docs/slot-001.md, pcie-slot-2, `claim-001 --all`, `plan.main`, https://example.test/?q=claim-001 and [1], 640 rows. a workflow run: the planning step stopped.",
			),
		text,
	);
	const slot = result.packet.factSlotCoverage.find(
		(row) => row.slotId === "slot-009",
	);
	assert.deepEqual(names, [
		...[
			"claim-001",
			"claim-002",
			"claim-003",
			"claim-004",
			"claim-005",
			"claim-007",
		].map((id, i) => `  - [${i + 1}] ${claimText(id)}`),
		`  - [7] ${slot.label}`,
		`  - [8] ${result.packet.preservedClaims[0].claim}`,
	]);
	assert.deepEqual(gapLines(result), [
		"- No test covers [1] yet.",
		`  - [1] ${claimText("claim-001")}`,
	]);
	assert.deepEqual(fold(result.reportMarkdown, "Decision note ("), [
		"- Decide whether [1] is enough. — It sets the scope.",
		`  - [1] ${claimText("claim-002")}`,
	]);
	const audit = result.auditMarkdown
		.replaceAll("\\", "")
		.replaceAll("&#58;", ":");
	assert.ok(audit.includes(`- ${note}`));
	assert.ok(audit.includes(`- ${decision} — It sets the scope.`));
	assert.match(
		result.auditMarkdown,
		/- \*\*gap-coverage-001, slot-009\*\* — No test covers claim-001 yet\./,
	);
	const korean = await report("ko", edit, {
		caveatNotes: [
			{
				note: "claim-001~002는 한 지역만, claim-071과 rq-002는 두 지역을 다룬다.",
			},
		],
	});
	assert.equal(
		fold(korean.reportMarkdown, "주의 (")[0],
		"- [1]~[2]는 한 지역만, 이 보고서에 없는 주장과 조사 질문 2는 두 지역을 다룬다.",
	);
});

test("a range lists each note when earlier mentions put the numbers out of order", async () => {
	const note = "claim-003 came first, then claim-001~003 and claim-002–004.";
	const result = await report("en", undefined, { caveatNotes: [{ note }] });
	assert.deepEqual(fold(result.reportMarkdown, "Caveat ("), [
		"- [1] came first, then [2], [3], [1] and [3], [1], [4].",
		...["claim-003", "claim-001", "claim-002", "claim-004"].map(
			(id, i) => `  - [${i + 1}] ${claimText(id)}`,
		),
	]);
	assert.ok(result.auditMarkdown.replaceAll("\\", "").includes(note));
});

test("the text of leads, unsupported and contested claims is not rewritten", async () => {
	// Review of 2026-12-24: the id clean-up matched patterns, so a patent's "claim-101" became "a claim not in this report".
	const texts = [
		"The gate returns partially_supported when the quote is missing.",
		"The API field missing_claim_id is documented as an error code.",
		"`covered_with_conflicts` is one of the enum values in src/ontology.ts.",
		"The status verification_blocked is written to the ledger; out_of_scope is not.",
		"In the board export, task-12 finished before task-13 (task-14).",
		"The patent's claim-101 was rejected under section 101.",
		"The mailer header candidate-2024 marks the build.",
		"PCIe slot-100 is the name in the board file.",
		"See https://example.com/doc?id=claim-101 for the text.",
		"See https://example.com/patent#claim-001 for the text.",
		"The file `claim-101.json` and claims/claim-101 stay.",
		'The CSS class "slot-100" is applied to the wrapper.',
		"conflict-404 is an npm package.",
		"Version gap-2.1 of the library and lead-1 paint.",
		"Its config has rq-3 = true in Redis Queue (rq-1.16 is the current release).",
		"The Docker image is rq-2.",
		"workflow_run_abc123 is the job name; workflow_ab12cd34_0f1e2d is an example id.",
		"`research-questions.md` lists them; research-questions.json and plan.main too.",
		"`claim-001` in a code span is a literal.",
		"not_applicable is a valid Terraform value.",
	];
	const shown = (lines) =>
		lines
			.filter((line) => line.startsWith("- "))
			.map((line) =>
				line
					.slice(2)
					.replaceAll("&#58;", ":")
					.replace(/ \(\[service-.*$/, ""),
			);
	for (const language of ["en", "ko"]) {
		const leads = await report(language, (sources) => {
			sources["normalize-claims"].claimInventory.preservedClaims = texts.map(
				(claim, i) => ({
					id: `lead-${String(i + 101)}`,
					claim,
					sourceRefs: [],
					sourceUrls: [],
				}),
			);
		});
		assert.deepEqual(
			shown(fold(leads.reportMarkdown, "Unverified lead (", "미확인 단서 (")),
			texts,
		);
		for (const [status, ...titles] of [
			["unsupported", "Unsupported (", "근거 부족 ("],
			["conflicting", "Contested (", "출처 상충 ("],
		]) {
			const claims = await report(language, (sources) => {
				texts.forEach((claim, i) => {
					Object.assign(sources["audit-claims"].claimDigests[i + 10], {
						claim,
						status,
						correctionOrCounterclaim: "",
					});
				});
			});
			assert.deepEqual(
				shown(fold(claims.reportMarkdown, ...titles)),
				texts,
				status,
			);
		}
	}
	// An id this packet gave out is named, in a lead too.
	const known = await report("en", (sources) => {
		sources["normalize-claims"].claimInventory.preservedClaims = [
			{
				id: "lead-101",
				claim: "Extends claim-001, 200 rows (rq-002).",
				sourceRefs: [],
				sourceUrls: [],
			},
		];
	});
	assert.deepEqual(fold(known.reportMarkdown, "Unverified lead ("), [
		"- Extends [1], 200 rows (research question 2).",
		`  - [1] ${claimText("claim-001")}`,
	]);
});

test("a held-back claim whose text is missing is shown as a claim about its planned item", async () => {
	const gap = {
		claimId: "claim-999",
		evidenceState: "not_sent_to_verifier",
		reason: "sanitized from verifier candidates: evidence_gap_claim",
	};
	for (const [language, about, unknown] of [
		["en", "A claim about", "A claim whose text was not recorded"],
		["ko", "다음 항목에 관한 주장", "내용이 기록되지 않은 주장"],
	]) {
		const result = await report(language, (sources) => {
			sources["normalize-claims"].coverageGaps = [
				{ ...gap, relatedFactSlotIds: ["slot-004"] },
				gap,
			];
		});
		assert.deepEqual(
			gapLines(result).filter((line) => line.startsWith("  - ")),
			[`  - ${about}: Regional policy dimension 04`, `  - ${unknown}`],
		);
	}
});

for (const language of ["en", "ko"])
	test(`${language}: source lines have links with different labels, titles and paths, and no workflow ids`, async () => {
		const sourceRefs = [
			"research-questions.rq-901.fact-902",
			"research-questions.rq-901/source-903",
			"rq-901:s904",
			"source-rq-901-05",
			"source-906",
			"tidal-notes",
			"tide-map:legend",
			"wsrc_synthetic_001",
			"research-questions.rq-901.fact-907: Tide tables, second printing",
			"Example Harbour Almanac #12",
			"local_repo:docs/spec.md:7-40",
		];
		const sourceUrls = [
			"https://github.com/acme/one/blob/main/README.md",
			"https://github.com/acme/two/blob/main/README.md",
			"https://github.com/acme/two/issues/7",
			"https://www.github.com/acme/two/issues/7?tab=1",
			"https://ko.example.test/%ED%95%9C%EA%B8%80",
			"https://ko.example.test/",
			"https://single.example.test/deep/path",
		];
		const result = await report(language, (sources) => {
			const claim = sources["audit-claims"].claimDigests[0];
			Object.assign(claim, { sourceRefs, sourceUrls });
			claim.evidence = [
				{
					sourceRef: "source-908",
					source: "Region-01 primary reference",
					url: sourceUrls[0],
					quote: "first",
				},
				{
					sourceRef: "source-908 Plate 4",
					url: sourceUrls[0],
					quote: "second",
				},
				{
					sourceRef: "source-908",
					url: "https://single.example.test/deep/path",
					quote: "third",
				},
				{
					file: "docs/spec.md",
					sourceRef: "source-908",
					lineStart: 7,
					lineEnd: 9,
					quote: "fourth",
				},
			];
		});
		const evidence = fold(result.reportMarkdown, "Evidence", "근거 보기");
		const sources = evidence.find((line) => /^(?:Sources|출처): /.test(line));
		const labels = [...sources.matchAll(/\[([^\]]+)\]\(<([^>]+)>\)/g)].map(
			(match) => match.slice(1),
		);
		assert.deepEqual(labels, [
			["github.com/acme/one/blob/main/README.md", sourceUrls[0]],
			["github.com/acme/two/blob/main/README.md", sourceUrls[1]],
			["github.com/acme/two/issues/7", sourceUrls[2]],
			["www&#46;github.com/acme/two/issues/7?tab=1", sourceUrls[3]],
			["ko.example.test/한글", sourceUrls[4]],
			["ko.example.test/", sourceUrls[5]],
			["single.example.test", sourceUrls[6]],
		]);
		assert.equal(
			sources.slice(sources.lastIndexOf(">)") + 2),
			"; Tide tables, second printing, Example Harbour Almanac #12, docs/spec.md:7-40, Region-01 primary reference, Plate 4, `docs/spec.md`",
		);
		const lines = language === "ko" ? "7-9행" : "lines 7-9";
		assert.deepEqual(
			evidence.filter((line) => line.startsWith('- "')),
			[
				'- "first" — Region-01 primary reference',
				'- "second" — Plate 4',
				'- "third" — https&#58;//single.example.test/deep/path',
				`- "fourth" — docs/spec.md ${lines}`,
			],
		);
		// The links in the source index differ too, and nothing left the control or the audit.
		for (const line of result.reportMarkdown
			.split("\n")
			.filter((line) => !line.startsWith("|"))) {
			const shown = [
				...line.matchAll(/(?<!\\)\[((?:\\.|[^[\]\\])+)\]\(</g),
			].map((match) => match[1]);
			assert.equal(new Set(shown).size, shown.length, line);
		}
		for (const url of sourceUrls) assert.ok(result.sourceUrls.includes(url));
		const row = result.auditMarkdown
			.replaceAll("\\", "")
			.split("\n")
			.find((line) => line.startsWith("| claim-001 | research-questions"));
		for (const id of [...sourceRefs.slice(0, 8), "source-908"])
			assert.ok(row.includes(id), id);
	});

test("source names that only look like ids stay, and a quote always names a source", async () => {
	const names = [
		"RQ-4 Example fact sheet",
		"rq2 worker docs",
		"rfc9110",
		"iso-27001",
		"arxiv:2401.00001",
		"harbour §2.3",
		"source-1 of the River",
		"Fact-1 and other notes",
		"slot-1 riser manual",
		"research-questions.md",
		"research-questions/list.md",
		"source-12.md",
		"src-1/main.c",
		"rq-1.16/docs.md",
	];
	for (const [language, source, lines] of [
		["en", "source", (n) => ` lines ${n}-${n}`],
		["ko", "출처", (n) => ` ${n}-${n}행`],
	]) {
		const result = await report(language, (sources) => {
			const digests = sources["audit-claims"].claimDigests;
			Object.assign(digests[0], {
				sourceRefs: [
					...names.map((name) => name.replace("harbour", "rq901-harbour")),
					"tidal-notes",
					"80n-tide-notes",
				],
				sourceUrls: ["https://example.test/x"],
				evidence: [
					{ sourceRef: "source-908", line: 1, quote: "a" },
					{ sourceRef: "tidal-notes", line: 2, quote: "b" },
					{ file: "rq-4/readme.md", line: 3, quote: "c" },
					{ file: "source-1", line: 4, quote: "d" },
					{
						source: "Tide tables, Plate 4",
						excerptLocation: "Plate 4",
						quote: "e",
					},
				],
			});
		});
		const evidence = fold(result.reportMarkdown, "Evidence", "근거 보기");
		assert.deepEqual(
			evidence.filter((line) => line.startsWith('- "')),
			[
				`- "a" — ${source}${lines(1)}`,
				`- "b" — ${source}${lines(2)}`,
				`- "c" — rq-4/readme.md${lines(3)}`,
				`- "d" — source-1${lines(4)}`,
				'- "e" — Tide tables, Plate 4',
			],
		);
		const shown = evidence.find((line) => /^(?:Sources|출처): /.test(line));
		assert.equal(
			shown.slice(shown.indexOf("; ")),
			`; ${names.join(", ")}, \`rq-4/readme.md\`, \`source-1\`, Tide tables, Plate 4`,
		);
	}
});

test("a contested value without an entity is named by its planned item, never by a slot id", async () => {
	for (const language of ["en", "ko"]) {
		const result = await report(language, (sources) => {
			sources["normalize-input-packet"].packet.slotConflicts = {
				conflicts: [
					{
						id: "conflict-001",
						slotId: "slot-004",
						entity: "",
						aspect: "date",
						values: ["2020-01", "2021-05"].map((normalized) => ({
							normalized,
						})),
					},
				],
			};
		});
		for (const text of [
			result.reportMarkdown,
			result.completionSummaryMarkdown,
		]) {
			assert.match(text, /Regional policy dimension 04.*2020-01 \/ 2021-05/);
			assert.doesNotMatch(text, /slot-004|conflict-001/);
		}
		assert.match(result.auditMarkdown, /\| slot-004 \| — \| date \|/);
	}
});
