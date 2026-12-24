// Source lookups and value guards shared by the deep-research helpers (moved here unchanged from
// their copies, refactor 2026-11-04).

export function findSource(sources, stageId) {
	const matches = Object.entries(sources ?? {}).filter(
		([specId]) => specId === stageId || specId.startsWith(`${stageId}.`),
	);
	if (matches.length > 1) {
		throw new Error(
			`deep-research: ambiguous ${stageId} source (${matches.map(([specId]) => specId).join(", ")})`,
		);
	}
	return matches[0]?.[1] ?? null;
}

export function asArray(value) {
	return Array.isArray(value) ? value : [];
}

export function asObject(value) {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: {};
}

export function stringOf(value) {
	return typeof value === "string" ? value : undefined;
}

// 2026-12-24: after a failed plan the code stages completed on nothing, so normalize-claims and final-audit each ran a
// model on an empty packet ($2.10, 608 s). A code stage built from the plan now fails with this reason instead; the
// model stage behind it is then skipped, because none of its inputs completed.
const PLAN_FAILURE = "Nothing was researched: the plan stage did not complete";

function sourceStatusOf(context, stageId) {
	return asObject(
		asArray(context?.sourceStatuses).find((row) => row?.stageId === stageId),
	);
}

/** Why there is no plan, or undefined when it completed (or the caller got no source statuses). */
export function planFailure(context) {
	const { status, lastMessage } = sourceStatusOf(context, "plan");
	if (!status || status === "completed") return undefined;
	// An invalid output's message is the repair prompt written for the model.
	const why = lastMessage?.startsWith("Validation error:")
		? "its output did not pass validation"
		: lastMessage;
	return `${PLAN_FAILURE}${why ? ` (${why})` : ""}`;
}

/** The plan failure a source stage of the caller stopped with, or undefined. */
export function relayedPlanFailure(context, stageId) {
	const { status, lastMessage } = sourceStatusOf(context, stageId);
	return status === "failed" && lastMessage?.startsWith(PLAN_FAILURE)
		? lastMessage
		: undefined;
}
