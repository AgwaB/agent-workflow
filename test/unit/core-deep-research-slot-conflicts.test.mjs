// agent-workflow 2026-11-08 (context-quality backlog K1): deterministic conflict detection on
// structured fact-slot data. The input packet flags a slot whose research observations disagree on a
// date or number for the same entity; the final packet keeps that slot `conflicting` unless a verified
// claim states one of the values; the report shows the contest and its resolution.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { validateJsonSchema } from "../../dist/core/json-schema.js";
import claimGate from "../../workflows/deep-research/helpers/claim-evidence-gate.mjs";
import finalPacket from "../../workflows/deep-research/helpers/final-audit-packet.mjs";
import normalizeInputPacket from "../../workflows/deep-research/helpers/normalize-input-packet.mjs";
import render from "../../workflows/deep-research/helpers/render-executive.mjs";
import {
	collapseCompatibleValues,
	detectSlotConflicts,
	parseStructuredDate,
	textNamesEntity,
	valuesStatedBy,
} from "../../workflows/deep-research/helpers/slot-conflicts.mjs";

const packetSchema = JSON.parse(
	await readFile(
		new URL(
			"../../workflows/deep-research/schemas/deep-research-final-audit-packet-control.schema.json",
			import.meta.url,
		),
		"utf8",
	),
);

const RFC = "https://www.rfc-editor.org/rfc/rfc9000.html";
const fact = (id, overrides) => ({
	id,
	sourceId: id.split(".")[0],
	slotId: "slot-001",
	entity: "RFC 9000",
	factType: "date",
	...overrides,
});

test("parseStructuredDate accepts whole-string dates in the formats research workers emit and nothing else", () => {
	assert.deepEqual(parseStructuredDate("2021"), { year: 2021 });
	assert.deepEqual(parseStructuredDate("2021-05"), { year: 2021, month: 5 });
	assert.deepEqual(parseStructuredDate("2021-05-27"), { year: 2021, month: 5 });
	assert.deepEqual(parseStructuredDate("May 2021"), { year: 2021, month: 5 });
	assert.deepEqual(parseStructuredDate("Sept 2023"), { year: 2023, month: 9 });
	assert.deepEqual(parseStructuredDate("2021년 5월 27일"), {
		year: 2021,
		month: 5,
	});
	for (const text of [
		"2024 snapshot",
		"living standard",
		"2021-05; 2022-06",
		"v20.3.0",
		"",
		"2021-13",
	])
		assert.equal(parseStructuredDate(text), null, text);
});

test("detectSlotConflicts flags a date or number disagreement for the same slot and entity only", () => {
	const result = detectSlotConflicts({
		planSlots: [
			{ id: "slot-001", label: "RFC 9000 publication" },
			{ id: "slot-002" },
			{ id: "slot-007" },
		],
		extractedFacts: [
			// Same entity (case/punctuation-insensitive), May 2021 (web) vs May 2022 (local note).
			fact("q1.fact-001", {
				value: "May 2021",
				dateOrYear: "2021-05",
				sourceType: "web",
				sourceUrls: [RFC],
			}),
			fact("q2.fact-001", {
				entity: "rfc 9000",
				value: "2022년 5월",
				dateOrYear: "2022-05",
				sourceType: "local_repo",
				file: "notes.md",
				sourceRefs: ["notes"],
			}),
			// Year-only agrees with 2021-05: compatible, not a conflict on its own.
			fact("q3.fact-001", {
				factType: "version",
				value: "RFC 9000",
				dateOrYear: "2021",
			}),
			// Different entities in one slot are not compared (summary slot).
			fact("q1.fact-003", {
				slotId: "slot-007",
				entity: "RFC 9114",
				dateOrYear: "2022",
			}),
			fact("q2.fact-004", {
				slotId: "slot-007",
				entity: "RFC 9369",
				dateOrYear: "2023",
			}),
			// Numeric scalars: 9001 vs 9002 disjoint ⇒ conflict; a long prose value is not compared.
			fact("q1.fact-002", {
				slotId: "slot-002",
				entity: "RFC 9001",
				factType: "numeric",
				value: "RFC 9001",
				dateOrYear: undefined,
			}),
			fact("q2.fact-002", {
				slotId: "slot-002",
				entity: "RFC 9001",
				factType: "numeric",
				value: "RFC 9002",
				dateOrYear: undefined,
			}),
			fact("q2.fact-005", {
				slotId: "slot-002",
				entity: "RFC 9001",
				factType: "numeric",
				value:
					"RFC 9001 is one of the three core QUIC v1 documents published together",
				dateOrYear: undefined,
			}),
			// Unslotted and unparseable observations are ignored.
			fact("q4.fact-001", { slotId: "unslotted", dateOrYear: "2030-01" }),
			fact("q4.fact-002", { dateOrYear: "2024 snapshot" }),
		],
	});
	assert.deepEqual(result.summary, {
		comparedGroups: 2,
		localDocumentFacts: 0,
		mappedLocalDocumentFacts: 0,
		conflictCount: 2,
		contestedSlotIds: ["slot-001", "slot-002"],
	});
	const [dateConflict, numberConflict] = result.conflicts;
	assert.equal(dateConflict.id, "conflict-001");
	assert.equal(dateConflict.label, "RFC 9000 publication");
	assert.equal(dateConflict.aspect, "date");
	assert.equal(dateConflict.action, "route_to_verifier");
	assert.deepEqual(
		dateConflict.values.map((entry) => [
			entry.normalized,
			entry.sourceTypes,
			entry.sourceUrls,
			entry.files,
		]),
		[
			["2021-05", ["web"], [RFC], []],
			["2022-05", ["local_repo"], [], ["notes.md"]],
			["2021", [], [], []],
		],
	);
	assert.equal(numberConflict.aspect, "number");
	assert.deepEqual(
		numberConflict.values.map((entry) => entry.normalized),
		["9001", "9002"],
	);

	// Resolution: a claim must state a value at the contested precision.
	assert.deepEqual(
		valuesStatedBy(dateConflict, "RFC 9000 was published in May 2021."),
		["2021-05", "2021"],
	);
	assert.deepEqual(valuesStatedBy(dateConflict, "RFC 9000, 2021년 5월 발행"), [
		"2021-05",
		"2021",
	]);
	assert.deepEqual(
		valuesStatedBy(dateConflict, "RFC 9000 defines QUIC version 1."),
		[],
	);
	assert.deepEqual(
		valuesStatedBy(numberConflict, "RFC 9002 covers loss detection."),
		["9002"],
	);

	// Agreement in different notations is not a conflict.
	const agree = detectSlotConflicts({
		planSlots: [{ id: "slot-001" }],
		extractedFacts: [
			fact("q1.fact-001", { dateOrYear: "2021-05" }),
			fact("q2.fact-001", { dateOrYear: "May 2021" }),
			fact("q3.fact-001", { dateOrYear: "2021" }),
		],
	});
	assert.deepEqual(agree.summary, {
		comparedGroups: 1,
		localDocumentFacts: 0,
		mappedLocalDocumentFacts: 0,
		conflictCount: 0,
		contestedSlotIds: [],
	});
});

// 2026-12-25: dateOrYear is mostly the date of a fact's source. Two statements from sources of different years were
// reported as "sources disagree"; none of the 44 recorded conflicts was a real one.
test("the date of a fact's source does not contest a slot; dates that facts report do", () => {
	const detect = (...facts) =>
		detectSlotConflicts({
			extractedFacts: facts.map((overrides, index) =>
				fact(`q${index + 1}.fact-001`, overrides),
			),
		}).conflicts;
	for (const factType of [
		"numeric",
		"policy",
		"version",
		"qualitative",
		"update",
		undefined,
	])
		assert.deepEqual(
			detect(
				{ factType, value: "The first study.", dateOrYear: "2019" },
				{ factType, value: "Another study.", dateOrYear: "2006-04" },
			),
			[],
			factType,
		);
	// One reported date is not contested by the dates of the other facts' sources, even when those differ.
	assert.deepEqual(
		detect(
			{ value: "Released in 2021", dateOrYear: "2021" },
			{ factType: "scope", value: "Transport", dateOrYear: "2021-03" },
			{ factType: "scope", value: "Loss recovery", dateOrYear: "2021-08" },
			{ factType: "policy", value: "MIT", dateOrYear: "2024-06" },
		),
		[],
	);
	// Two reported dates are; a source's date is listed only where it adds nothing to a reported one.
	const [conflict, ...others] = detect(
		{ value: "May 2021", dateOrYear: "2021-05" },
		{ factType: "publication_date", value: "May 2022", dateOrYear: "2022-05" },
		{ factType: "scope", value: "Transport", dateOrYear: "2021" },
		{ factType: "scope", value: "Transport", dateOrYear: "2021-09" },
		{ factType: "policy", value: "Standards Track", dateOrYear: "2024-06" },
	);
	assert.deepEqual(others, []);
	assert.deepEqual(
		conflict.values.map((entry) => [entry.normalized, entry.factIds]),
		[
			["2021-05", ["q1.fact-001"]],
			["2022-05", ["q2.fact-001"]],
			["2021", ["q3.fact-001"]],
		],
	);
});

// Review 2026-12-25: the fact type is free text, so a date can come under any type ("release", "날짜").
test("a fact whose whole value is its date reports a date, whatever its fact type", () => {
	const detect = (...facts) =>
		detectSlotConflicts({
			extractedFacts: facts.map(([factType, value, dateOrYear], index) =>
				fact(`q${index + 1}.fact-001`, { factType, value, dateOrYear }),
			),
		}).conflicts.map((conflict) => [
			conflict.aspect,
			...conflict.values.map((entry) => entry.normalized),
		]);
	for (const [left, right] of [
		["release", "release"],
		["date", "text"],
		["dates", "dates"],
		["releaseDate", "releaseDate"],
		["날짜", "발행일"],
		[undefined, undefined],
	])
		assert.deepEqual(
			detect([left, "May 2021", "2021-05"], [right, "June 2021", "2021-06"]),
			[["date", "2021-05", "2021-06"]],
			`${left} / ${right}`,
		);
	assert.deepEqual(detect(["year", "2021", "2021"], ["year", "2022", "2022"]), [
		["date", "2021", "2022"],
	]);
	// A year under a number type is a number: one conflict, not two.
	assert.deepEqual(
		detect(["numeric", "2019", "2019"], ["numeric", "2021", "2021"]),
		[["number", "2019", "2021"]],
	);
	// dateOrYear is another date than the value, so it is the source's.
	assert.deepEqual(
		detect(["release", "May 2021", "2023"], ["release", "May 2021", "2024"]),
		[],
	);
	// A text that is more than the date still does not report one.
	assert.deepEqual(
		detect(
			["release", "May 2021", "2021-05"],
			["policy", "Adopted by the group", "2024-06"],
			["version", "v5 came out in June 2021", "2021-06"],
		),
		[],
	);
});

// 2026-12-26 (outside review): "releaseDate", "dates" and "발행일" name a date as "release_date" does.
test("a fact type names a date in camelCase, in the plural and in Korean, but not by containing the letters", () => {
	const conflictsOf = (factType, ...values) =>
		detectSlotConflicts({
			extractedFacts: values.map(([value, dateOrYear], index) =>
				fact(`q${index + 1}.fact-001`, { factType, value, dateOrYear }),
			),
		}).conflicts.map((conflict) =>
			conflict.values.map((entry) => entry.normalized),
		);
	const prose = [
		["Released on March 3, 2021", "2021-03"],
		["Released on April 3, 2021", "2021-04"],
	];
	// The date is stated; dateOrYear is the year of the source.
	const stated = [
		["March 2021", "2024"],
		["April 2021", "2024"],
	];
	const contested = [["2021-03", "2021-04"]];
	for (const factType of [
		"date",
		"release_date",
		"Release Date",
		"PUBLICATION_DATE",
		"releaseDate",
		"ReleaseDate",
		"dateReleased",
		"EOLDate",
		"dates",
		"release_dates",
		"releaseDates",
		"발행일",
		"출시일",
		"최종 수정일",
		"출시 예정일",
		"발행_일",
		"발행 일",
		"발행일 수정",
		"발행일자",
		"공개일시",
		"발행일(초판)",
		"날짜",
		"출시 날짜",
		"생년월일",
	]) {
		assert.deepEqual(conflictsOf(factType, ...prose), contested, factType);
		assert.deepEqual(conflictsOf(factType, ...stated), contested, factType);
	}
	for (const factType of [
		"update",
		"UPDATE",
		"updates",
		"lastUpdate",
		"candidate",
		"candidates",
		"CandidateName",
		"validated",
		"mandate",
		"mandatesList",
		"dated",
		"database",
		"dataTest",
		"파일",
		"프로파일",
		"이메일",
		"모바일",
		"스타일",
		"단일",
		"통일",
		"영업일",
		"일자리",
		"발행일정",
		"날짜별 사용량",
	]) {
		assert.deepEqual(conflictsOf(factType, ...prose), [], factType);
		assert.deepEqual(conflictsOf(factType, ...stated), [], factType);
	}
});

// Review 2026-12-26: 일 after an event is also "per day" and "days". Only the years of the sources differ here.
test("a Korean type about an amount per day or a number of days names no date", () => {
	for (const factType of [
		"신규 등록 일 평균",
		"배포 일 평균",
		"등록_일_평균",
		"배포일 평균",
		"공개 일 수",
		"완료 일 수",
		"배포일 수",
		"제출 일 최대",
		"제출_일_최대",
	])
		assert.deepEqual(
			detectSlotConflicts({
				extractedFacts: [
					["12", "2023"],
					["14", "2025"],
				].map(([value, dateOrYear], index) =>
					fact(`q${index + 1}.fact-001`, { factType, value, dateOrYear }),
				),
			}).conflicts,
			[],
			factType,
		);
});

test("a value that is a date as a whole reports none by itself: two API versions do not contest a slot", () => {
	for (const factType of [
		"version",
		"supported_version",
		"apiVersion",
		"api_version",
		"apiversion",
		"버전",
		"releaseLabel",
		"release_label",
		"tag",
		"API",
	])
		for (const [right, dateOrYear] of [
			["2025-01", undefined],
			["2025-01", "2026"],
			["2025-01", "2024"],
			["2024-10", "2024"],
		])
			assert.deepEqual(
				detectSlotConflicts({
					extractedFacts: ["2024-07", right].map((value, index) =>
						fact(`q${index + 1}.fact-001`, { factType, value, dateOrYear }),
					),
				}).conflicts,
				[],
				`${factType} ${right} ${dateOrYear}`,
			);
});

test("only a type naming a date takes the month from a whole date when dateOrYear gives its year", () => {
	const detect = (left, right, factType = "date") =>
		detectSlotConflicts({
			extractedFacts: [left, right].map((value, i) =>
				fact(`q${i + 1}.fact-001`, { factType, value, dateOrYear: "2021" }),
			),
		}).conflicts.map((row) => row.values.map(({ normalized }) => normalized));
	for (const type of [
		"date",
		"dates",
		"publication_date",
		"release_date",
		"releaseDate",
		"apiVersionDate",
		"버전 발행일",
	])
		assert.deepEqual(
			detect("March 2021", "April 2021", type),
			[["2021-03", "2021-04"]],
			type,
		);
	for (const type of ["release", "api_release_month", "버전 출시월"])
		assert.deepEqual(detect("March 2021", "April 2021", type), [], type);
	assert.deepEqual(detect("2021-03", "2021"), []);
	assert.deepEqual(detect("Closed in March 2021", "Closed in April 2021"), []);
});

test("a new month contest includes only date types; existing conflicts keep their precision", () => {
	const july = fact("a", {
		factType: "releaseDate",
		value: "July 2024",
		dateOrYear: "2024",
	});
	const version = fact("b", {
		factType: "apiVersion",
		value: "2024-10",
		dateOrYear: "2024-10",
	});
	const values = (...extractedFacts) =>
		detectSlotConflicts({ extractedFacts }).conflicts[0].values.map(
			({ normalized, factIds }) => [normalized, factIds],
		);
	assert.deepEqual(
		values(
			version,
			july,
			fact("c", { value: "August 2024", dateOrYear: "2024" }),
		),
		[
			["2024-07", ["a"]],
			["2024-08", ["c"]],
		],
	);
	assert.deepEqual(
		values({ ...july, value: "July 2023", dateOrYear: "2023" }, version),
		[
			["2023", ["a"]],
			["2024-10", ["b"]],
		],
	);
});

test("mapping a local statement does not turn its type into a date for month comparisons", () => {
	const detect = (factType) =>
		detectSlotConflicts({
			extractedFacts: [
				fact("a", { value: "July 2024", dateOrYear: "2024" }),
				fact("b", {
					entity: "notes.md",
					factType,
					value: "RFC 9000: October 2024",
				}),
			],
		}).conflicts;
	assert.deepEqual(detect("claim"), []);
	assert.equal(detect("publication_date").length, 1);
});

test("a date fact is compared by the date it states, not by its source's date", () => {
	const detect = (...facts) =>
		detectSlotConflicts({
			extractedFacts: facts.map((overrides, index) =>
				fact(`q${index + 1}.fact-001`, overrides),
			),
		}).conflicts.map((conflict) =>
			conflict.values.map((entry) => [entry.normalized, entry.raw]),
		);
	const announced = "The gauge was closed on March 3, 2021.";
	assert.deepEqual(
		detect(
			{ value: "March 2021", dateOrYear: "2021-03" },
			{ value: "March 2021", dateOrYear: "2024" },
			{ value: announced, dateOrYear: "2021-01-20" },
			// States two dates, neither of them dateOrYear: nothing to compare.
			{ value: "Closed 2021-03, sold 2021-09", dateOrYear: "2025-01" },
		),
		[],
	);
	assert.deepEqual(
		detect(
			{ value: "April 2021", dateOrYear: "2024" },
			{ value: announced, dateOrYear: "2024" },
		),
		[
			[
				["2021-04", ["April 2021"]],
				["2021-03", ["2021-03"]],
			],
		],
	);
	// A number conflict shows the numbers as written, not the dates of their sources.
	assert.deepEqual(
		detect(
			{ factType: "limit", value: "120 ms", dateOrYear: "2024" },
			{ factType: "limit", value: "250 ms", dateOrYear: "2024" },
		),
		[
			[
				["120", ["120 ms"]],
				["250", ["250 ms"]],
			],
		],
	);
});

const plan = {
	factSlots: [
		{
			id: "slot-001",
			label: "RFC 9000 publication month",
			required: true,
			verificationPriority: "core",
		},
		{ id: "slot-002", label: "RFC 9001 scope" },
	],
	researchQuestions: [{ id: "rq-001" }],
};
const researchQuestion = (questionId, extractedFacts) => ({
	schema: "deep-research-research-question-v1",
	digest: questionId,
	questionId,
	question: "When was RFC 9000 published?",
	extractedFacts,
	claims: [],
	sources: [],
});
const researchSources = {
	"plan.main": plan,
	"research-questions.rq-001": researchQuestion("rq-001", [
		{
			slotId: "slot-001",
			entity: "RFC 9000",
			factType: "date",
			value: "May 2021",
			dateOrYear: "2021-05",
			sourceType: "web",
			sourceUrls: [RFC],
			quote: "May 2021",
		},
		{
			slotId: "slot-001",
			entity: "RFC 9000",
			factType: "date",
			value: "May 2022",
			dateOrYear: "2022-05",
			sourceType: "local_repo",
			file: "notes.md",
			lineStart: 3,
			lineEnd: 3,
			sourceRefs: ["notes-md"],
			quote: "RFC 9000 (May 2022)",
		},
		{
			slotId: "slot-002",
			entity: "RFC 9001",
			factType: "scope",
			value: "Uses TLS 1.3 to secure QUIC",
			dateOrYear: "2021-05",
			sourceUrls: ["https://www.rfc-editor.org/rfc/rfc9001.html"],
		},
	]),
};

test("compatible date precisions collapse; short entity names match only when bound", () => {
	assert.deepEqual(collapseCompatibleValues("date", ["2021", "2021-05"]), [
		"2021-05",
	]);
	assert.deepEqual(collapseCompatibleValues("date", ["2021-05", "2022-05"]), [
		"2021-05",
		"2022-05",
	]);
	assert.deepEqual(
		collapseCompatibleValues("date", ["2021", "2021-05", "2021-06"]),
		["2021-05", "2021-06"],
	);
	assert.deepEqual(collapseCompatibleValues("number", ["9000", "9000"]), [
		"9000",
	]);
	assert.equal(textNamesEntity("Go was released in May 2021.", "Go", 1), true);
	assert.equal(
		textNamesEntity("Google was released in May 2021.", "Go", 1),
		false,
	);
	assert.equal(textNamesEntity("Go was released in May 2021.", "Go"), false);
});

test("numbers are compared only within the same unit words", () => {
	const facts = (a, b) => [
		{ id: "f1", slotId: "s", entity: "cache", factType: "size", value: a },
		{ id: "f2", slotId: "s", entity: "cache", factType: "size", value: b },
	];
	for (const [a, b] of [
		["1 MB", "1024 KB"],
		["2 weeks", "14 days"],
		["50%", "0.5"],
		["$0.50 / 1K tokens", "50 cents per 1000 tokens"],
	])
		assert.equal(
			detectSlotConflicts({ extractedFacts: facts(a, b) }).conflicts.length,
			0,
			`${a} vs ${b}`,
		);
	assert.equal(
		detectSlotConflicts({ extractedFacts: facts("RFC 9369", "RFC 9368") })
			.conflicts.length,
		1,
	);
	assert.equal(
		detectSlotConflicts({ extractedFacts: facts("120 ms", "250 ms") }).conflicts
			.length,
		1,
	);
	// approximation words are not a unit; bound words keep values apart (re-review 2026-11-09)
	assert.equal(
		detectSlotConflicts({ extractedFacts: facts("about 500 ms", "700 ms") })
			.conflicts.length,
		1,
	);
	assert.equal(
		detectSlotConflicts({ extractedFacts: facts("약 500 ms", "700 ms") })
			.conflicts.length,
		1,
	);
	assert.equal(
		detectSlotConflicts({ extractedFacts: facts("at least 500 ms", "700 ms") })
			.conflicts.length,
		0,
	);
});

test("normalize-input-packet emits slotConflicts with an instruction to route the slot to verification", async () => {
	const packet = await normalizeInputPacket({
		sources: researchSources,
		context: {
			sourceStatuses: [
				{
					source: "research-questions.rq-001",
					specId: "research-questions.rq-001",
					stageId: "research-questions",
					status: "completed",
					itemIdentity: "rq-001",
				},
			],
		},
	});
	const conflicts = packet.packet.slotConflicts;
	assert.equal(conflicts.schema, "deep-research-slot-conflicts-v1");
	assert.deepEqual(conflicts.summary.contestedSlotIds, ["slot-001"]);
	assert.deepEqual(
		conflicts.conflicts[0].values.map((entry) => [
			entry.normalized,
			entry.factIds,
			entry.sourceUrls,
			entry.files,
		]),
		[
			["2021-05", ["research-questions.rq-001.fact-001"], [RFC], []],
			["2022-05", ["research-questions.rq-001.fact-002"], [], ["notes.md"]],
		],
	);
	assert.match(
		packet.packet.instructions.slotConflicts,
		/status to conflicting/,
	);
	assert.match(
		packet.packet.instructions.slotConflicts,
		/verificationNeed core/,
	);
});

async function finalPacketFor({
	normalizedStatus,
	verifierStatus,
	claimText,
	bestValue = "May 2021",
	extraVerifiedClaims = [],
	packetSources = researchSources,
}) {
	const plan = packetSources["plan.main"];
	const inputPacket = await normalizeInputPacket({
		sources: packetSources,
		context: {},
	});
	const candidates = [
		{
			id: "claim-001",
			claim: claimText,
			sourceUrls: [RFC],
			sourceRefs: ["notes-md"],
			factSlotIds: ["slot-001"],
			verificationNeed: "core",
			sourceQuality: "primary",
		},
	];
	const normalized = {
		claimInventory: {
			verificationCandidates: candidates,
			preservedClaims: [],
			duplicates: [],
		},
		factSlotCoverage: [
			{
				slotId: "slot-001",
				label: "RFC 9000 publication month",
				status: normalizedStatus,
				bestValue,
				verificationCandidateIds: ["claim-001"],
				gapReason: "",
			},
			{
				slotId: "slot-002",
				label: "RFC 9001 scope",
				status: "partial",
				bestValue: "TLS 1.3",
				verificationCandidateIds: [],
				gapReason: "not selected",
			},
		],
		coverageGaps: [],
		researchScopeCoverage: [],
	};
	const owner = {
		source: "verify-claims.claim-001",
		stageId: "verify-claims",
		specId: "verify-claims.claim-001",
		taskId: "task-9",
		itemIdentity: "claim-001",
		placeholderSpecId: "verify-claims.item",
		status: "completed",
	};
	const audit = await claimGate({
		sources: {
			"plan.main": plan,
			"normalize-input-packet.main": inputPacket,
			"normalize-claims.main": normalized,
			"sanitize-claims.main": normalized,
			"verify-claims.claim-001": {
				id: "claim-001",
				status: verifierStatus,
				confidence: "high",
				verifierOwner: owner,
				evidence: [{ url: RFC, quote: "May 2021" }],
			},
		},
	});
	for (const row of audit.claimDigests) row.verifierOwner = owner;
	// Further verified claims on the slot (re-review 2026-11-09 cases), as the audit would list them.
	extraVerifiedClaims.forEach((text, index) =>
		audit.claimDigests.push({
			...audit.claimDigests[0],
			id: `claim-10${index + 1}`,
			claim: text,
			status: "verified",
		}),
	);
	audit.verifierOwnerLedger = [owner];
	return finalPacket({
		sources: {
			"plan.main": plan,
			"normalize-input-packet.main": inputPacket,
			"normalize-claims.main": normalized,
			"sanitize-claims.main": normalized,
			"audit-claims.main": audit,
		},
	});
}

test("two API versions labeled with the same year leave a partial slot partial", async () => {
	const packetSources = structuredClone(researchSources);
	const facts = packetSources["research-questions.rq-001"].extractedFacts;
	for (const [i, value] of ["2024-07", "2024-10"].entries())
		Object.assign(facts[i], {
			factType: "apiVersion",
			value,
			dateOrYear: "2024",
		});
	const result = await finalPacketFor({
		packetSources,
		normalizedStatus: "partial",
		verifierStatus: "partially_supported",
		claimText: "The client supports multiple API versions.",
	});
	assert.equal(result.packet.factSlotCoverage[0].status, "partial");
	assert.deepEqual(result.packet.contestedSlots, []);
});

for (const [type, repeatDate] of [
	["apiVersion", false],
	["supported_version", false],
	["버전", false],
	["apiVersion", true],
]) {
	test(`a release year stays partial beside ${type} with a month (${repeatDate ? "two dates" : "one date"})`, async () => {
		const packetSources = structuredClone(researchSources);
		const facts = packetSources["research-questions.rq-001"].extractedFacts;
		Object.assign(facts[0], {
			factType: "releaseDate",
			value: "July 2024",
			dateOrYear: "2024",
		});
		Object.assign(facts[1], {
			factType: type,
			value: "2024-10",
			dateOrYear: "2024-10",
		});
		if (repeatDate)
			facts.splice(1, 0, { ...facts[0], factType: "publication_date" });
		const result = await finalPacketFor({
			packetSources,
			normalizedStatus: "partial",
			verifierStatus: "partially_supported",
			claimText: "The client supports multiple API versions.",
		});
		assert.equal(result.packet.factSlotCoverage[0].status, "partial");
		assert.deepEqual(result.packet.contestedSlots, []);
	});
}

test("a slot whose facts come from sources of different years stays filled", async () => {
	const packetSources = structuredClone(researchSources);
	const facts = packetSources["research-questions.rq-001"].extractedFacts;
	Object.assign(facts[0], { factType: "scope", value: "Core transport" });
	Object.assign(facts[1], { factType: "scope", value: "Loss recovery" });
	const result = await finalPacketFor({
		packetSources,
		normalizedStatus: "filled",
		verifierStatus: "verified",
		claimText: "RFC 9000 defines the core transport.",
	});
	assert.deepEqual(result.packet.contestedSlots, []);
	assert.equal(result.packet.factSlotCoverage[0].status, "filled");
	assert.equal(result.packet.factSlotCoverage[0].gapReason ?? "", "");
});

// agent-workflow 2026-11-10 (regression audit G8): comparison entities in a plan slot became resolver aliases — de34531
test("the final resolver does not treat plan comparison entities as aliases", async () => {
	const packetSources = structuredClone(researchSources);
	packetSources["plan.main"].factSlots[0].entities = ["RFC 9000", "RFC 9001"];
	const result = await finalPacketFor({
		packetSources,
		normalizedStatus: "filled",
		verifierStatus: "verified",
		claimText: "RFC 9001 was published in May 2021.",
	});
	assert.equal(result.packet.contestedSlots[0].entity, "RFC 9000");
	assert.deepEqual(result.packet.contestedSlots[0].resolution, {
		status: "unresolved",
		claimIds: [],
		values: [],
	});
	assert.equal(result.packet.factSlotCoverage[0].status, "conflicting");
});

// agent-workflow 2026-11-10 (regression audit G9): the final resolver rejected short entity names such as Go — de34531
test("the final resolver accepts Go as a whole entity name but not Google", async () => {
	const packetSources = structuredClone(researchSources);
	packetSources["plan.main"].factSlots[0].label = "Go release month";
	packetSources["plan.main"].factSlots[0].entities = ["Go"];
	for (const fact of packetSources["research-questions.rq-001"]
		.extractedFacts) {
		if (fact.entity !== "RFC 9000") continue;
		fact.entity = "Go";
		fact.quote = fact.quote.replace("RFC 9000", "Go");
	}
	for (const [name, expected] of [
		["Go", "resolved_by_verified_claim"],
		["Google", "unresolved"],
	]) {
		const claimText = `${name} was released in May 2021.`;
		const result = await finalPacketFor({
			packetSources,
			normalizedStatus: "conflicting",
			verifierStatus: "verified",
			claimText,
		});
		const contest = result.packet.contestedSlots[0];
		assert.equal(contest.entity, "Go");
		assert.equal(contest.resolution.status, expected, claimText);
		assert.deepEqual(
			contest.resolution.values,
			name === "Go" ? ["2021-05"] : [],
		);
		assert.equal(
			result.packet.factSlotCoverage[0].status,
			name === "Go" ? "filled" : "conflicting",
		);
	}
});

test("the final packet keeps a contested slot conflicting until a verified claim states one of the values", async () => {
	// The normalizer ignored the contest and the verifier could not verify: conflicting, with both values.
	const unresolved = await finalPacketFor({
		normalizedStatus: "filled",
		verifierStatus: "partially_supported",
		claimText: "RFC 9000 was published in May 2021.",
	});
	assert.equal(validateJsonSchema(unresolved, packetSchema).valid, true);
	const slot = unresolved.packet.factSlotCoverage.find(
		(row) => row.slotId === "slot-001",
	);
	assert.equal(slot.status, "conflicting");
	assert.match(
		slot.gapReason,
		/contested date for RFC 9000: 2021-05 vs 2022-05 \(conflict-001\) not resolved by a verified claim/,
	);
	assert.equal(unresolved.packet.factSlotStatusCounts.conflicting, 1);
	assert.equal(unresolved.packet.researchMetadataSeed.conflictingFactSlots, 1);
	assert.deepEqual(
		unresolved.packet.contestedSlots.map((row) => [
			row.id,
			row.slotId,
			row.aspect,
			row.resolution,
		]),
		[
			[
				"conflict-001",
				"slot-001",
				"date",
				{ status: "unresolved", claimIds: [], values: [] },
			],
		],
	);
	assert.deepEqual(
		unresolved.packet.factSlotReconciliation.unresolvedContestedSlotIds,
		["slot-001"],
	);

	// L4 live (2026-11-08): the normalizer marked the slot conflicting as instructed, the verifier settled
	// it — the slot is filled with the settled value, the other value named in the note.
	const settled = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "verified",
		claimText: "RFC 9000 was published in May 2021.",
	});
	const settledSlot = settled.packet.factSlotCoverage.find(
		(row) => row.slotId === "slot-001",
	);
	assert.equal(settledSlot.status, "filled");
	assert.match(
		settledSlot.gapReason,
		/contested date for RFC 9000 settled to 2021-05 by claim-001 \(conflict-001; other value\(s\): 2022-05\)/,
	);
	assert.equal(validateJsonSchema(settled, packetSchema).valid, true);
	// …but not when the slot's own audited claim is conflicting.
	const stillConflicting = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "conflicting",
		claimText: "RFC 9000 was published in May 2021.",
	});
	assert.equal(
		stillConflicting.packet.factSlotCoverage.find(
			(row) => row.slotId === "slot-001",
		).status,
		"conflicting",
	);

	// A verified claim stating "May 2021" settles it; the normalizer's status stands.
	const resolved = await finalPacketFor({
		normalizedStatus: "filled",
		verifierStatus: "verified",
		claimText: "RFC 9000 was published in May 2021.",
	});
	assert.equal(validateJsonSchema(resolved, packetSchema).valid, true);
	assert.equal(
		resolved.packet.factSlotCoverage.find((row) => row.slotId === "slot-001")
			.status,
		"filled",
	);
	assert.deepEqual(resolved.packet.contestedSlots[0].resolution, {
		status: "resolved_by_verified_claim",
		claimIds: ["claim-001"],
		values: ["2021-05"],
		settlingClaim: "RFC 9000 was published in May 2021.",
	});
	assert.deepEqual(
		resolved.packet.factSlotReconciliation.unresolvedContestedSlotIds,
		[],
	);

	// A verified claim about another aspect of the slot does not settle the date.
	const unrelated = await finalPacketFor({
		normalizedStatus: "filled",
		verifierStatus: "verified",
		claimText: "RFC 9000 defines QUIC version 1.",
	});
	assert.equal(
		unrelated.packet.factSlotCoverage.find((row) => row.slotId === "slot-001")
			.status,
		"conflicting",
	);
	assert.equal(
		unrelated.packet.contestedSlots[0].resolution.status,
		"unresolved",
	);

	// Review 2026-11-09 (gpt-6-astra, claude-fable-5-1): a claim stating both values, or naming another
	// entity, does not settle the contest; a settled slot does not keep a bestValue stating the rejected value.
	const both = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "verified",
		claimText:
			"RFC 9000 was published in May 2021, not May 2022 as the note claims.",
	});
	assert.equal(
		both.packet.factSlotCoverage.find((row) => row.slotId === "slot-001")
			.status,
		"conflicting",
	);
	assert.equal(both.packet.contestedSlots[0].resolution.status, "unresolved");
	assert.equal(validateJsonSchema(both, packetSchema).valid, true);
	const otherEntity = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "verified",
		claimText: "RFC 9001 was published in May 2021.",
	});
	assert.equal(
		otherEntity.packet.factSlotCoverage.find((row) => row.slotId === "slot-001")
			.status,
		"conflicting",
	);
	assert.equal(
		otherEntity.packet.contestedSlots[0].resolution.status,
		"unresolved",
	);
	const stale = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "verified",
		claimText: "RFC 9000 was published in May 2021.",
		bestValue: "May 2022",
	});
	const staleSlot = stale.packet.factSlotCoverage.find(
		(row) => row.slotId === "slot-001",
	);
	assert.equal(staleSlot.status, "filled");
	assert.equal(staleSlot.bestValue, "RFC 9000 was published in May 2021.");
	assert.match(
		staleSlot.gapReason,
		/bestValue replaced by claim-001 \(it stated a rejected value\)/,
	);
	assert.equal(validateJsonSchema(stale, packetSchema).valid, true);

	// Re-review 2026-11-09 (gpt-6-astra): a claim stating both values may not be dropped while another
	// claim settles the contest; a slot the normalizer already filled also gets its stale bestValue replaced.
	const contradiction = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "verified",
		claimText:
			"RFC 9000 was published in May 2021, not May 2022 as the note claims.",
		extraVerifiedClaims: ["RFC 9000 was published in May 2022."],
	});
	assert.equal(
		contradiction.packet.contestedSlots[0].resolution.status,
		"unresolved",
	);
	assert.match(
		contradiction.packet.contestedSlots[0].resolution.reason,
		/claim-001 state several values/,
	);
	assert.equal(
		contradiction.packet.factSlotCoverage.find(
			(row) => row.slotId === "slot-001",
		).status,
		"conflicting",
	);
	const agreeing = await finalPacketFor({
		normalizedStatus: "conflicting",
		verifierStatus: "verified",
		claimText: "RFC 9000 was published in May 2021.",
		extraVerifiedClaims: ["RFC 9000 was published in 2021."],
	});
	assert.deepEqual(agreeing.packet.contestedSlots[0].resolution.values, [
		"2021-05",
	]);
	const preFilled = await finalPacketFor({
		normalizedStatus: "filled",
		verifierStatus: "verified",
		claimText: "RFC 9000 was published in May 2021.",
		bestValue: "May 2022",
	});
	const preFilledSlot = preFilled.packet.factSlotCoverage.find(
		(row) => row.slotId === "slot-001",
	);
	assert.equal(preFilledSlot.status, "filled");
	assert.equal(preFilledSlot.bestValue, "RFC 9000 was published in May 2021.");
	assert.match(preFilledSlot.gapReason, /bestValue replaced by claim-001/);
	assert.equal(validateJsonSchema(preFilled, packetSchema).valid, true);

	// Report: the contest is in the audit, and an unresolved one in the reader's limits.
	for (const [packet, expectResolved] of [
		[unresolved, false],
		[resolved, true],
	]) {
		const rendered = await render({
			sources: {
				"final-audit.main": {
					schema: "deep-research-final-synthesis-v2",
					digest: "synthesis",
					inputIntegrity: { status: "complete" },
					synthesis: {
						bottomLine: "RFC 9000 was published in May 2021.",
						comparisonRows: [],
						keyFindingIds: expectResolved ? ["claim-001"] : [],
						recommendations: [],
						actionPlan: [],
						caveatNotes: [],
						parentDecisionNotes: [],
					},
				},
				"final-audit-packet.main": packet,
			},
		});
		assert.equal(
			rendered.status,
			"passed",
			JSON.stringify(rendered.packetReconciliation),
		);
		assert.match(rendered.auditMarkdown, /## Contested values \(engine\)/);
		assert.match(
			rendered.auditMarkdown,
			/\| slot-001 \| RFC 9000 \| date \| 2021-05 \(https&#58;\/\/www&#46;rfc-editor\.org\/rfc\/rfc9000\.html\) vs 2022-05 \(notes\.md, notes-md\) \|/,
		);
		if (expectResolved) {
			assert.match(rendered.auditMarkdown, /\| 2021-05 by claim-001 \|/);
			assert.doesNotMatch(
				rendered.completionSummaryMarkdown,
				/Sources gave different values/,
			);
		} else {
			assert.match(rendered.auditMarkdown, /unresolved; slot is conflicting/);
			assert.match(
				rendered.completionSummaryMarkdown,
				/Sources gave different values for RFC 9000 \(2021-05 \/ 2022-05\); no verified evidence settled which is right\./,
			);
		}
	}
});
