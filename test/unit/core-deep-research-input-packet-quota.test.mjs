// agent-workflow 2026-12-24 (run audit): at depth=max the input packet kept the first 240 facts in
// question order, so most of the 24 questions had none left. Over a limit every question now keeps a
// fair share, the first fact of each of its slots before others, and the packet says per question what
// was left out and where it still is.
import assert from "node:assert/strict";
import test from "node:test";

import { readSimpleJsonPath } from "../../dist/core/workflow-runtime.js";
import normalizeInputPacket from "../../workflows/deep-research/helpers/normalize-input-packet.mjs";

const rows = (count, row) => Array.from({ length: count }, (_, i) => row(i));

function question(id, { facts = 0, claims = 0, sources = 0, leads = 0 }) {
	return {
		questionId: id,
		question: `Question ${id}?`,
		extractedFacts: rows(facts, (i) => ({
			slotId: `slot-${id}`,
			entity: `entity ${id}`,
			value: `${id} fact ${i}`,
		})),
		claims: rows(claims, (i) => ({ claim: `${id} claim ${i}` })),
		sources: rows(sources, (i) => ({ url: `https://${id}.test/${i}` })),
		additionalUnverifiedLeads: rows(leads, (i) => ({
			lead: `${id} lead ${i}`,
		})),
		budgetLedger: { searchBudget: 3, searchCallsUsed: 1 },
	};
}

function researchSources(sizes) {
	const ids = sizes.map((_, i) => `rq-${String(i + 1).padStart(3, "0")}`);
	return {
		"plan.main": {
			factSlots: ids.map((id) => ({
				id: `slot-${id}`,
				label: id,
				required: true,
			})),
			researchQuestions: ids.map((id) => ({ id })),
		},
		...Object.fromEntries(
			ids.map((id, i) => [`research-questions.${id}`, question(id, sizes[i])]),
		),
	};
}

const keptBySource = (list, sources) =>
	Object.keys(sources)
		.filter((name) => name.startsWith("research-questions."))
		.map((name) => list.filter((row) => row.sourceId === name).length);

test("a packet at its limits keeps every row in question order and reports no overflow", async () => {
	const sources = researchSources([
		{ facts: 200, claims: 239, sources: 1, leads: 100 },
		{ facts: 0, claims: 1, sources: 159, leads: 20 },
		{ facts: 40, claims: 0, sources: 0, leads: 0 },
	]);
	const { packet } = await normalizeInputPacket({ sources });
	const {
		extractedFacts,
		claims,
		sources: cards,
		evidenceGaps,
	} = packet.research;

	assert.deepEqual(
		extractedFacts.map((row) => row.value),
		[
			...rows(200, (i) => `rq-001 fact ${i}`),
			...rows(40, (i) => `rq-003 fact ${i}`),
		],
	);
	assert.equal(extractedFacts[200].id, "research-questions.rq-003.fact-001");
	assert.deepEqual(keptBySource(claims, sources), [239, 1, 0]);
	assert.deepEqual(keptBySource(cards, sources), [1, 159, 0]);
	assert.deepEqual(keptBySource(evidenceGaps, sources), [100, 20, 0]);
	assert.deepEqual(packet.ledgers.overflow, {});
	assert.equal("omittedRows" in packet.instructions, false);
	assert.deepEqual(Object.keys(packet.ledgers), [
		"overflow",
		"overflowBySlot",
		"slotFactCounts",
		"claimSlotCounts",
		"sourceRefCoverage",
	]);
});

test("over the limits every question keeps a fair share of each list", async () => {
	const sources = researchSources(
		rows(24, (i) => ({
			facts: i < 4 ? 3 : 32,
			claims: 24,
			sources: 24,
			leads: 24,
		})),
	);
	const { packet } = await normalizeInputPacket({ sources });
	const {
		extractedFacts,
		claims,
		sources: cards,
		evidenceGaps,
	} = packet.research;

	// Four short questions keep their 3 facts; the other 20 share the remaining 228 rows.
	assert.deepEqual(keptBySource(extractedFacts, sources), [
		...rows(4, () => 3),
		...rows(8, () => 12),
		...rows(12, () => 11),
	]);
	assert.deepEqual(
		keptBySource(claims, sources),
		rows(24, () => 10),
	);
	assert.deepEqual(keptBySource(cards, sources), [
		...rows(16, () => 7),
		...rows(8, () => 6),
	]);
	assert.deepEqual(
		keptBySource(evidenceGaps, sources),
		rows(24, () => 5),
	);

	// Question order, and within a question the first rows of its own list.
	assert.deepEqual(
		extractedFacts.map((row) => row.value),
		Object.entries(sources)
			.filter(([name]) => name.startsWith("research-questions."))
			.flatMap(([, control], i) =>
				control.extractedFacts
					.slice(0, i < 4 ? 3 : i < 12 ? 12 : 11)
					.map((row) => row.value),
			),
	);
	assert.deepEqual(packet.slotPreservation.missingRequiredOrCriticalSlots, []);

	const again = await normalizeInputPacket({
		sources: structuredClone(sources),
	});
	assert.equal(JSON.stringify(again.packet), JSON.stringify(packet));
});

test("overflow counts what was left out, per question and by the path that still holds it", async () => {
	const sources = researchSources([
		{ facts: 230, claims: 2, sources: 100 },
		{ facts: 5, claims: 2, sources: 100 },
		{ facts: 130, claims: 2, sources: 1 },
	]);
	const { packet } = await normalizeInputPacket({ sources });
	const { overflow, overflowByQuestion } = packet.ledgers;

	assert.deepEqual(overflow, {
		omittedExtractedFacts: 125,
		omittedSources: 41,
	});
	assert.deepEqual(overflowByQuestion, {
		"research-questions.rq-001": {
			"$.extractedFacts[118:]": 112,
			"$.sources[80:]": 20,
		},
		"research-questions.rq-002": { "$.sources[79:]": 21 },
		"research-questions.rq-003": { "$.extractedFacts[117:]": 13 },
	});
	for (const [sourceId, omitted] of Object.entries(overflowByQuestion))
		for (const [path, count] of Object.entries(omitted))
			assert.equal(readSimpleJsonPath(sources[sourceId], path).length, count);
	assert.equal(
		readSimpleJsonPath(
			sources["research-questions.rq-003"],
			"$.extractedFacts[117:]",
		)[0].value,
		"rq-003 fact 117",
	);
});

test("a question that did not complete keeps its status row when the leads exceed the limit", async () => {
	const sources = researchSources([{ leads: 100 }, { leads: 100 }]);
	const { packet } = await normalizeInputPacket({
		sources,
		context: {
			sourceStatuses: [
				{
					source: "research-questions.rq-003",
					specId: "research-questions.rq-003",
					status: "failed",
				},
			],
		},
	});
	const bounded = packet.research.evidenceGaps.filter((row) => row.sourceId);
	assert.equal(bounded.length, 120);
	assert.deepEqual(keptBySource(bounded, sources), [60, 59]);
	assert.equal(bounded.at(-1).reason, "research_question_non_completed");
	assert.deepEqual(packet.ledgers.overflow, { omittedEvidenceGaps: 81 });
});

test("a question's share holds the first fact of each of its slots", async () => {
	const sources = researchSources(rows(24, () => ({ facts: 20 })));
	const first = sources["research-questions.rq-001"];
	// 10 of 20 facts fit: an unslotted fact first, one slot repeated, two late slots.
	first.extractedFacts[0].slotId = "unslotted";
	first.extractedFacts[14].slotId = "slot-late-a";
	first.extractedFacts[15].slotId = "slot-late-a";
	first.extractedFacts[19].slotId = "slot-late-b";
	sources["plan.main"].factSlots.push(
		{ id: "slot-late-a", label: "late a", required: true },
		{ id: "slot-late-b", label: "late b", required: true },
	);
	const { packet } = await normalizeInputPacket({ sources });
	const kept = packet.research.extractedFacts;

	assert.deepEqual(
		keptBySource(kept, sources),
		rows(24, () => 10),
	);
	assert.deepEqual(
		kept.slice(0, 10).map((row) => row.value),
		[0, 1, 2, 3, 4, 5, 6, 7, 14, 19].map((i) => `rq-001 fact ${i}`),
	);
	assert.deepEqual(packet.slotPreservation.missingRequiredOrCriticalSlots, []);

	assert.deepEqual(packet.ledgers.overflow, { omittedExtractedFacts: 240 });
	const omitted =
		packet.ledgers.overflowByQuestion["research-questions.rq-001"];
	assert.deepEqual(omitted, {
		"$.extractedFacts[8:14]": 6,
		"$.extractedFacts[15:19]": 4,
	});
	assert.deepEqual(
		Object.keys(omitted).flatMap((path) =>
			readSimpleJsonPath(first, path).map((row) => row.value),
		),
		[8, 9, 10, 11, 12, 13, 15, 16, 17, 18].map((i) => `rq-001 fact ${i}`),
	);
	assert.match(packet.instructions.omittedRows, /ledgers\.overflowByQuestion/);

	const again = await normalizeInputPacket({
		sources: structuredClone(sources),
	});
	assert.equal(JSON.stringify(again.packet), JSON.stringify(packet));
});

test("a contested value marks only the fact ids omitted from the packet", async () => {
	const sources = researchSources([{ facts: 240 }, { facts: 1 }]);
	const source = "research-questions.rq-001";
	const facts = sources[source].extractedFacts;
	for (const index of [0, 1, 239])
		Object.assign(facts[index], {
			factType: "date",
			value: index === 1 ? "2021-05" : "2022-05",
		});
	const { packet } = await normalizeInputPacket({ sources });
	const omitted = `${source}.fact-240`;
	assert.equal(
		packet.research.extractedFacts.some((f) => f.id === omitted),
		false,
	);
	const [first, second] = packet.slotConflicts.conflicts[0].values;
	assert.deepEqual(first.factIds, [`${source}.fact-001`, omitted]);
	assert.deepEqual(first.omittedFactIds, [omitted]);
	assert.deepEqual(second.factIds, [`${source}.fact-002`]);
	assert.equal(Object.hasOwn(second, "omittedFactIds"), false);
});

test("contested values are compared over the first 240 facts, whichever the packet keeps", async () => {
	const sources = researchSources([{ facts: 200 }, { facts: 200 }]);
	const date = (entity, value) => ({
		slotId: "slot-rq-001",
		entity,
		factType: "date",
		value,
	});
	const [first, second] = [
		"research-questions.rq-001",
		"research-questions.rq-002",
	].map((name) => sources[name].extractedFacts);
	first[0] = date("release A", "2021-05");
	first[1] = date("release B", "2021-05");
	second[39] = date("release A", "2022-05"); // fact 240 in question order
	second[40] = date("release B", "2022-05"); // fact 241
	const { packet } = await normalizeInputPacket({ sources });

	const keptIds = packet.research.extractedFacts.map((row) => row.id);
	assert.equal(keptIds.includes("research-questions.rq-002.fact-041"), true);
	assert.deepEqual(
		packet.slotConflicts.conflicts.map((conflict) => [
			conflict.entity,
			conflict.values.map((entry) => entry.factIds),
		]),
		[
			[
				"release A",
				[
					["research-questions.rq-001.fact-001"],
					["research-questions.rq-002.fact-040"],
				],
			],
		],
	);
});
