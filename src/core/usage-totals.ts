// Usage sums over attempts and tasks: a missing value never hides the known values next to it and never
// counts as 0. The sum keeps what is known and names the metrics it leaves something out of.
import type {
	WorkflowTaskRunRecord,
	WorkflowTaskUsageValues,
} from "./types.js";

export type UsageMetricKey = keyof WorkflowTaskUsageValues;
export const USAGE_METRIC_KEYS: UsageMetricKey[] = [
	"inputTokens",
	"outputTokens",
	"totalTokens",
	"cachedInputTokens",
	"cacheCreationInputTokens",
	"cacheReadInputTokens",
	"reasoningTokens",
	"costUsd",
];

export interface UsageSum {
	/** Sum of the known values per metric; null when the metric was only reported as unknown. */
	values: WorkflowTaskUsageValues;
	/** Metrics with an unknown part: the true total may be higher. */
	incomplete: UsageMetricKey[];
}

/** The usage of an attempt that provably made no model request: zero tokens at zero cost. */
export const NO_REQUEST_USAGE = {
	inputTokens: 0,
	outputTokens: 0,
	totalTokens: 0,
	cacheCreationInputTokens: 0,
	cacheReadInputTokens: 0,
	costUsd: 0,
} as const satisfies WorkflowTaskUsageValues;

function knownValue(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sumKnown(
	entries: readonly WorkflowTaskUsageValues[],
	key: UsageMetricKey,
): number | null {
	const known = entries.map((entry) => entry[key]).filter(knownValue);
	return known.length > 0
		? known.reduce((total, value) => total + value, 0)
		: null;
}

/**
 * Entries that made no request say nothing about the cost of the others: next to an unknown cost their
 * 0 would read as "$0", so they only count when there is nothing else.
 */
function withoutIdle<T>(
	entries: readonly T[],
	valuesOf: (entry: T) => WorkflowTaskUsageValues,
): readonly T[] {
	const active = entries.filter((entry) => {
		const values = valuesOf(entry);
		return !(values.totalTokens === 0 && values.costUsd === 0);
	});
	return active.length > 0 ? active : entries;
}

/** Sum the attempts of one task. An attempt without any usage makes every metric incomplete. */
export function sumUsageAttempts(
	attempts: readonly WorkflowTaskUsageValues[],
): UsageSum {
	const counted = withoutIdle(attempts, (attempt) => attempt);
	const silent = counted.some(
		(attempt) => !USAGE_METRIC_KEYS.some((key) => Object.hasOwn(attempt, key)),
	);
	const sum: UsageSum = { values: {}, incomplete: [] };
	for (const key of USAGE_METRIC_KEYS) {
		const present = counted.some((attempt) => Object.hasOwn(attempt, key));
		if (present) sum.values[key] = sumKnown(counted, key);
		if (
			(present || silent || key === "costUsd") &&
			!counted.every((attempt) => knownValue(attempt[key]))
		)
			sum.incomplete.push(key);
	}
	return sum;
}

/** Sum the sums of several tasks (`taskUsageSum`). */
export function combineUsageSums(sums: readonly UsageSum[]): UsageSum {
	const counted = withoutIdle(sums, (sum) => sum.values);
	const combined: UsageSum = { values: {}, incomplete: [] };
	for (const key of USAGE_METRIC_KEYS) {
		if (counted.some((sum) => sum.values[key] !== undefined))
			combined.values[key] = sumKnown(
				counted.map((sum) => sum.values),
				key,
			);
		if (counted.some((sum) => sum.incomplete.includes(key)))
			combined.incomplete.push(key);
	}
	return combined;
}

type UsageTask = Pick<WorkflowTaskRunRecord, "status" | "usage"> &
	Partial<Pick<WorkflowTaskRunRecord, "workerHandle" | "resumeEvents">>;

/**
 * Worker attempts whose usage was never recorded: a stop interrupts the worker without reading its
 * result. The task keeps the handle, and a later resume moves its ids to the resume event.
 */
function unrecordedAttempts(task: UsageTask): number {
	const recorded = new Set(
		task.usage?.attempts?.map((attempt) => attempt.workerAttemptId),
	);
	const active = task.status === "running" || task.status === "pending";
	return [
		...(task.resumeEvents ?? []).map((event) => event.workerAttemptId),
		active ? undefined : task.workerHandle?.attemptId,
	].filter((id) => typeof id === "string" && !recorded.has(id)).length;
}

/**
 * The usage of one task, summed again from its attempts (engines before 2026-12-24 stored null for a
 * task with one unmeasured attempt). Undefined when no worker attempt ended.
 */
export function taskUsageSum(task: UsageTask): UsageSum | undefined {
	const { usage } = task;
	const attempts: WorkflowTaskUsageValues[] = usage?.attempts?.length
		? [...usage.attempts]
		: usage
			? [usage.aggregate ?? usage]
			: [];
	for (let left = unrecordedAttempts(task); left > 0; left -= 1)
		attempts.push({});
	return attempts.length > 0 ? sumUsageAttempts(attempts) : undefined;
}
