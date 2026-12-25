import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { normalizedUsageValues } from "./task-observability.js";
import {
	acquireRunFileLease,
	acquireWorkflowTopologyLease,
	nowIso,
	readIndex,
	readJson,
	readRunRecord,
	workflowRunDir,
	writeJsonAtomicDurable,
} from "./store.js";
import type { WorkflowTaskUsageValues } from "./types.js";

/** Parent assistant usage is a sidecar: the scheduler owns run.json. */
export const PARENT_USAGE_FILE = "parent-usage.json";
const PARENT_USAGE_SCHEMA = "workflow-parent-usage-v1";

export interface WorkflowParentUsageRecord extends WorkflowTaskUsageValues {
	schema: typeof PARENT_USAGE_SCHEMA;
	source: "parent-session";
	runId: string;
	/** Absent on historical v1 sidecars; unknown ownership is never inferred. */
	sessionId?: string;
	/** Durable replay receipts, updated in the same transaction as the totals. */
	messageIds?: string[];
	startedAt: string;
	updatedAt: string;
	completedAt?: string;
	assistantMessages: number;
	/**
	 * How many of them were divided among several active runs of the session: this record holds this
	 * run's part of their usage. Absent when there were none, and on records written before 2026-12-25,
	 * where each overlapping run holds the whole message.
	 */
	sharedMessages?: number;
	/** Sanitized retry diagnostic, persisted with the next successful mutation. */
	lastWriteFailure?: { code: "parent_usage_write_failed"; at: string };
}

const ACCUMULATED_USAGE_KEYS = [
	"inputTokens",
	"outputTokens",
	"totalTokens",
	"cachedInputTokens",
	"cacheCreationInputTokens",
	"cacheReadInputTokens",
	"reasoningTokens",
	"costUsd",
] as const satisfies readonly (keyof WorkflowTaskUsageValues)[];
/** What a total is the sum of; a source that counts cached tokens as input leaves out the last two. */
const TOTAL_TOKEN_KEYS = [
	"inputTokens",
	"outputTokens",
	"cacheReadInputTokens",
	"cacheCreationInputTokens",
] as const satisfies readonly (keyof WorkflowTaskUsageValues)[];
const TERMINAL_INDEX_STATUSES = new Set([
	"completed",
	"failed",
	"blocked",
	"interrupted",
]);
const PARENT_USAGE_TOPOLOGY_ATTEMPTS = 3;
const PARENT_USAGE_TOPOLOGY_RETRY_CAP_MS = [25, 100] as const;

class ParentUsageTopologyBusyError extends Error {
	constructor(runId: string) {
		super(`Parent usage topology busy: ${runId}`);
		this.name = "ParentUsageTopologyBusyError";
	}
}

function waitBeforeTopologyRetry(attempt: number): Promise<void> {
	const capMs =
		PARENT_USAGE_TOPOLOGY_RETRY_CAP_MS[
			Math.min(attempt, PARENT_USAGE_TOPOLOGY_RETRY_CAP_MS.length - 1)
		]!;
	const delayMs = 1 + Math.floor(Math.random() * capMs);
	return new Promise((resolve) => setTimeout(resolve, delayMs));
}

// Backward-compatible owner-omitting API calls are process-local, not a claim
// on a persisted Pi session. A different process cannot resume this identity.
const localOwner = `process:${randomUUID()}`;
interface TrackedRun {
	cwd: string;
	runId: string;
	sessionId: string;
	pendingWrite: Promise<void>;
	/** Keep operations until acknowledged; never retain raw assistant messages. */
	operations: Array<() => Promise<void>>;
	/** The last operation that opens the record again: tracking began. */
	reopen?: () => Promise<void>;
	/** Receipts of the messages it was given usage of, written or not. */
	receipts?: Set<string>;
	directoryIdentity?: { dev: number; ino: number };
	removed?: boolean;
	/** Its wrap-up message is assigned: it takes no later message, unless tracking begins again. */
	wrappedUp?: boolean;
	lastWriteFailure?: WorkflowParentUsageRecord["lastWriteFailure"];
}
const trackedRuns = new Map<string, TrackedRun>();
/** Messages are divided among runs one at a time, in the order they ended. */
let assigning: Promise<unknown> = Promise.resolve();
const trackedRunKey = (cwd: string, runId: string, sessionId: string): string =>
	`${cwd}\0${runId}\0${sessionId}`;
const parentUsageFile = (cwd: string, runId: string): string =>
	join(workflowRunDir(cwd, runId), PARENT_USAGE_FILE);

async function stillTrackedGeneration(entry: TrackedRun): Promise<boolean> {
	if (entry.removed) return false;
	const index = await readIndex(entry.cwd);
	const info = await lstat(workflowRunDir(entry.cwd, entry.runId)).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		},
	);
	if (
		!index?.runs.some((run) => run.runId === entry.runId) ||
		(entry.directoryIdentity &&
			(!info ||
				info.dev !== entry.directoryIdentity.dev ||
				info.ino !== entry.directoryIdentity.ino))
	) {
		entry.removed = true;
		trackedRuns.delete(trackedRunKey(entry.cwd, entry.runId, entry.sessionId));
		return false;
	}
	if (info && (!info.isDirectory() || info.isSymbolicLink()))
		throw new Error("Parent usage run storage is not a real directory");
	return true;
}

/** The run's sidecar (undefined: none yet), or `foreign` when another session owns the run. */
async function readOwnRecord(
	entry: TrackedRun,
): Promise<WorkflowParentUsageRecord | undefined | "foreign"> {
	const existing = await readJson<WorkflowParentUsageRecord>(
		parentUsageFile(entry.cwd, entry.runId),
	);
	if (
		existing &&
		(existing.schema !== PARENT_USAGE_SCHEMA ||
			existing.runId !== entry.runId ||
			existing.sessionId !== entry.sessionId)
	)
		return "foreign";
	// WP33: the agent-workflow Pi host's audience (`pi-feedback-audience.json`, feedback.ts).
	const piAudience = await readJson<{
		schema?: string;
		runId?: string;
		sessionId?: string;
	}>(join(workflowRunDir(entry.cwd, entry.runId), "pi-feedback-audience.json"));
	if (
		piAudience &&
		(piAudience.schema !== "agent-workflow-pi-feedback-audience-v1" ||
			piAudience.runId !== entry.runId ||
			piAudience.sessionId !== entry.sessionId)
	)
		return "foreign";
	return existing;
}

async function mutate(
	entry: TrackedRun,
	update: (record: WorkflowParentUsageRecord) => void,
): Promise<void> {
	// The read-only check also avoids recreating an entirely removed workflows root.
	if (!(await stillTrackedGeneration(entry))) return;
	const topology = await acquireWorkflowTopologyLease(entry.cwd, 5_000);
	if (!topology) throw new ParentUsageTopologyBusyError(entry.runId);
	let lease: Awaited<ReturnType<typeof acquireRunFileLease>>;
	try {
		// Prune may have detached this generation while the topology lease waited.
		if (!(await stillTrackedGeneration(entry))) return;
		lease = await acquireRunFileLease(
			entry.cwd,
			entry.runId,
			"parent-usage",
			5_000,
			topology.signal,
		);
		if (!lease) throw new Error(`Parent usage sidecar busy: ${entry.runId}`);
		const info = await lstat(workflowRunDir(entry.cwd, entry.runId));
		if (!info.isDirectory() || info.isSymbolicLink())
			throw new Error("Unsafe parent usage run directory");
		entry.directoryIdentity ??= { dev: info.dev, ino: info.ino };
		const assertOwner = async (): Promise<void> => {
			await topology.assertOwner();
			await lease!.assertOwner();
			const current = await lstat(workflowRunDir(entry.cwd, entry.runId));
			if (
				!current.isDirectory() ||
				current.dev !== entry.directoryIdentity!.dev ||
				current.ino !== entry.directoryIdentity!.ino
			)
				throw new Error("Parent usage run generation changed");
		};
		const existing = await readOwnRecord(entry);
		if (existing === "foreign") return;
		const record: WorkflowParentUsageRecord = existing ?? {
			schema: PARENT_USAGE_SCHEMA,
			source: "parent-session",
			runId: entry.runId,
			sessionId: entry.sessionId,
			startedAt: nowIso(),
			updatedAt: nowIso(),
			assistantMessages: 0,
		};
		update(record);
		if (entry.lastWriteFailure)
			record.lastWriteFailure = entry.lastWriteFailure;
		await writeJsonAtomicDurable(
			parentUsageFile(entry.cwd, entry.runId),
			record,
			lease.signal,
			assertOwner,
		);
	} finally {
		try {
			await lease?.release();
		} finally {
			await topology.release();
		}
	}
}

/** Retry a failed head before later operations. A rejected caller does not poison the queue. */
function drain(entry: TrackedRun): Promise<void> {
	entry.pendingWrite = entry.pendingWrite
		.catch(() => undefined)
		.then(async () => {
			while (entry.operations.length > 0) {
				if (entry.removed) {
					entry.operations.length = 0;
					return;
				}
				const operation = entry.operations[0]!;
				for (let attempt = 0; ; attempt += 1) {
					try {
						await operation();
						break;
					} catch (error) {
						if (
							error instanceof ParentUsageTopologyBusyError &&
							attempt + 1 < PARENT_USAGE_TOPOLOGY_ATTEMPTS
						) {
							await waitBeforeTopologyRetry(attempt);
							continue;
						}
						entry.lastWriteFailure = {
							code: "parent_usage_write_failed",
							at: nowIso(),
						};
						throw error;
					}
				}
				entry.operations.shift();
			}
		});
	// Begin is synchronous and some legacy callers don't await flush.
	void entry.pendingWrite.catch(() => undefined);
	return entry.pendingWrite;
}

/** Begin is still synchronous; queued initialization persists even before a turn. */
export function beginParentUsageTracking(
	cwd: string,
	runId: string,
	sessionId = localOwner,
): void {
	if (!sessionId.trim()) return;
	const key = trackedRunKey(cwd, runId, sessionId);
	const tracked = trackedRuns.get(key);
	if (tracked && !tracked.wrappedUp) return;
	const entry: TrackedRun = tracked ?? {
		cwd,
		runId,
		sessionId,
		pendingWrite: Promise.resolve(),
		operations: [],
	};
	entry.wrappedUp = false;
	trackedRuns.set(key, entry);
	entry.reopen = () =>
		mutate(entry, (record) => {
			delete record.completedAt;
		});
	entry.operations.push(entry.reopen);
	void drain(entry);
}

/** Resume only this known owner; preserve historical totals on a resumed run. */
export async function resumeParentUsageTracking(
	cwd: string,
	sessionId = localOwner,
): Promise<void> {
	const index = await readIndex(cwd);
	for (const run of index?.runs ?? []) {
		if (run.status !== "running") continue;
		const existing = await readParentUsage(cwd, run.runId).catch(
			() => undefined,
		);
		if (existing?.sessionId !== sessionId) continue;
		beginParentUsageTracking(cwd, run.runId, sessionId);
	}
	await flushParentUsageTracking(cwd, sessionId);
}

export async function readParentUsage(
	cwd: string,
	runId: string,
): Promise<WorkflowParentUsageRecord | undefined> {
	const record = await readJson<WorkflowParentUsageRecord>(
		parentUsageFile(cwd, runId),
	);
	return record?.schema === PARENT_USAGE_SCHEMA ? record : undefined;
}

/**
 * Whether the run takes a message that ended now. `counted`: its record already has the message (a
 * replay). A record that cannot be read now takes it: the write is retried until it can.
 */
async function takesMessage(
	entry: TrackedRun,
	settled: boolean | undefined,
	receipt: string,
): Promise<boolean | "counted"> {
	// A write that waits for its retry leaves the record closed; a queued begin does not.
	const reopens =
		entry.reopen !== undefined && entry.operations.includes(entry.reopen);
	try {
		if (!(await stillTrackedGeneration(entry))) return false;
		const record = await readOwnRecord(entry);
		if (record === "foreign") return false;
		if (record?.messageIds?.includes(receipt)) return "counted";
		// Another process of this session counted the wrap-up.
		return !(record?.completedAt && settled && !reopens);
	} catch {
		return true;
	}
}

/** Part `index` of `count` equal parts of a message's usage. The parts add up to it, tokens exactly. */
function usagePart(
	values: WorkflowTaskUsageValues,
	index: number,
	count: number,
): WorkflowTaskUsageValues {
	const part: WorkflowTaskUsageValues = {};
	// The first run also takes the tokens that do not divide.
	const share = (value: number): number => {
		const equal = Math.floor(value / count);
		return index > 0 ? equal : value - equal * (count - 1);
	};
	for (const key of ACCUMULATED_USAGE_KEYS) {
		const value = values[key];
		if (typeof value === "number")
			part[key] = key === "costUsd" ? value / count : share(value);
	}
	// The part's total is the sum of its counts. What a total holds beyond them (all of it when the
	// source reports only a total) is divided like a count.
	const total = values.totalTokens;
	if (typeof total !== "number") return part;
	for (const used of [4, 2]) {
		const keys = TOTAL_TOKEN_KEYS.slice(0, used);
		const sum = (of: WorkflowTaskUsageValues): number =>
			keys.reduce((tokens, key) => tokens + (of[key] ?? 0), 0);
		const rest = total - sum(values);
		if (rest < 0) continue;
		part.totalTokens = sum(part) + share(rest);
		break;
	}
	return part;
}

/**
 * Feed message_end into owned active runs; terminal wrap-up is counted once. A message is counted
 * once in total: the runs that take it share its usage equally.
 */
export async function recordParentSessionUsage(
	cwd: string,
	message: unknown,
	sessionId = localOwner,
	messageId?: string,
): Promise<void> {
	if (typeof message !== "object" || message === null) return;
	const msg = message as Record<string, unknown>;
	if (msg.role !== "assistant" || msg.usage == null) return;
	const values = normalizedUsageValues(msg.usage);
	// Pi messages carry timestamps. Explicit session-entry IDs are preferred;
	// timestamp + content hashing also deduplicates same-session process replay.
	const receipt =
		messageId ??
		(typeof msg.timestamp === "number"
			? createHash("sha256").update(JSON.stringify(message)).digest("hex")
			: randomUUID());
	const tracked = [...trackedRuns.values()].filter(
		(e) => e.cwd === cwd && e.sessionId === sessionId,
	);
	if (tracked.length === 0) return;
	const assigned = assigning.then(() =>
		assignMessage(tracked, values, receipt),
	);
	assigning = assigned.catch(() => undefined);
	await assigned;
	// Also retries what an earlier message could not write.
	await Promise.all(tracked.map(drain));
}

/** Queue a message's usage on the runs that take it, and the wrap-up on the settled ones. */
async function assignMessage(
	tracked: TrackedRun[],
	values: WorkflowTaskUsageValues,
	receipt: string,
): Promise<void> {
	const open = tracked.filter((entry) => !entry.wrappedUp && !entry.removed);
	const states = await Promise.all(
		open.map(async (entry) => {
			// Decided once, so a retry keeps the original intent if the run finishes while its sidecar is
			// busy; don't turn an earlier turn into the wrap-up.
			const settled = await runSettledForParentUsage(
				entry.cwd,
				entry.runId,
			).catch(() => undefined);
			const takes =
				open.length === 1 || (await takesMessage(entry, settled, receipt));
			return { entry, settled, takes };
		}),
	);
	// Reported again: the runs that got it keep it, also when their first write still waits.
	const repeated =
		tracked.some((entry) => !entry.removed && entry.receipts?.has(receipt)) ||
		states.some(({ takes }) => takes === "counted");
	const takers = repeated
		? []
		: states.filter(({ takes }) => takes).map(({ entry }) => entry);
	for (const { entry, settled } of states) {
		const index = takers.indexOf(entry);
		const part =
			index < 0 ? undefined : usagePart(values, index, takers.length);
		if (settled) entry.wrappedUp = true;
		queueMessage(entry, receipt, settled, part, takers.length > 1);
	}
}

/** Queue one message on one run: its part of the usage (if it takes any) and the wrap-up. */
function queueMessage(
	entry: TrackedRun,
	receipt: string,
	settled: boolean | undefined,
	part: WorkflowTaskUsageValues | undefined,
	shared: boolean,
): void {
	let terminal = settled;
	if (part) (entry.receipts ??= new Set()).add(receipt);
	entry.operations.push(async () => {
		if (terminal === undefined) {
			terminal = await runSettledForParentUsage(entry.cwd, entry.runId);
			if (terminal) entry.wrappedUp = true;
		}
		await mutate(entry, (record) => {
			// Another process counted the wrap-up. A part of a shared message still counts: the other runs
			// hold only theirs.
			if (record.completedAt && terminal && !(part && shared)) return;
			if (part && !record.messageIds?.includes(receipt)) {
				for (const key of ACCUMULATED_USAGE_KEYS) {
					const value = part[key];
					if (typeof value === "number")
						record[key] = (record[key] ?? 0) + value;
				}
				record.assistantMessages += 1;
				if (shared) record.sharedMessages = (record.sharedMessages ?? 0) + 1;
				record.updatedAt = nowIso();
				(record.messageIds ??= []).push(receipt);
			}
			if (terminal) record.completedAt = nowIso();
		});
		if (terminal && entry.wrappedUp)
			trackedRuns.delete(
				trackedRunKey(entry.cwd, entry.runId, entry.sessionId),
			);
	});
}

/**
 * WP39b: whether the run has settled, from its run record (written when the run settles); the run
 * index, which the engine updates debounced, only when the record cannot be read. Reading the
 * index alone made a parent message right after completion a during-run message and the next one
 * the wrap-up.
 */
async function runSettledForParentUsage(
	cwd: string,
	runId: string,
): Promise<boolean> {
	const recorded = await readRunRecord(cwd, runId)
		.then((run) => run.status)
		.catch(() => undefined);
	if (recorded !== undefined) return TERMINAL_INDEX_STATUSES.has(recorded);
	const index = await readIndex(cwd);
	return TERMINAL_INDEX_STATUSES.has(
		index?.runs.find((r) => r.runId === runId)?.status ?? "",
	);
}

export async function flushParentUsageTracking(
	cwd: string,
	sessionId = localOwner,
	detach = false,
): Promise<void> {
	await assigning;
	const entries = [...trackedRuns.entries()].filter(
		([, e]) => e.cwd === cwd && e.sessionId === sessionId,
	);
	await Promise.all(
		entries.map(async ([key, entry]) => {
			await drain(entry);
			// A failed detach must retain uncommitted deltas for the next flush/resume.
			if (detach && entry.operations.length === 0) trackedRuns.delete(key);
		}),
	);
}

export function resetParentUsageTrackingForTests(): void {
	trackedRuns.clear();
	assigning = Promise.resolve();
}
