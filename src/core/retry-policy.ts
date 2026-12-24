// Never read host auth secrets. Unknown auth kinds use conservative OAuth backoff;
// auth-kind probes report only non-secret metadata. Rate-limit failures back off without text evidence.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sleep } from "./launch-operations.js";
import { shrinkAdaptiveLiveModelWorkersForBackoff } from "./launch-slots.js";
import {
	ARTIFACT_MCP_SERVER_NAME,
	WORKFLOW_ARTIFACT_TOOL_NAME,
} from "./artifact-access.js";
import { mcpPrefixedToolName } from "./artifact-tool-names.js";
import { agentWorkflowHome } from "./home-dir.js";
import { providerRetryAfterMs } from "./provider-retry.js";
import { nowIso } from "./store.js";
import { type CompiledTask, type WorkflowTaskRunRecord } from "./types.js";

export const DEFAULT_TRANSIENT_MODEL_FAILURE_RETRIES = 5;
const DEFAULT_ARTIFACT_OUTPUT_RETRIES = 2;
export const TRANSIENT_MODEL_FAILURE_RETRIES_ENV =
	"AGENT_WORKFLOW_TRANSIENT_MODEL_FAILURE_RETRIES";
export const ARTIFACT_OUTPUT_RETRIES_ENV =
	"AGENT_WORKFLOW_ARTIFACT_OUTPUT_RETRIES";
const RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_BASE_MS = 60_000;
const RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_MAX_MS = 5 * 60_000;
const OAUTH_RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_BASE_MS = 15 * 60_000;
const OAUTH_RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_MAX_MS = 60 * 60_000;
// Upper bound for a provider hint on a non-rate-limit transient failure: the existing
// longest default transient/rate-limit wait for API-key access, so a transient hint never
// waits longer than the engine's own non-hinted rate-limit backoff.
const TRANSIENT_HINT_BACKOFF_MAX_MS = RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_MAX_MS;
interface SharedModelRateLimitBackoffState {
	nextEligibleAtMs: number;
	retryAfterMs: number;
	updatedAt: string;
}

export const sharedModelRateLimitBackoffs = new Map<
	string,
	SharedModelRateLimitBackoffState
>();

// Cross-process persistence for shared rate-limit backoffs. Provider rate
// limits are account-level, so concurrent engine processes (e.g. parallel eval
// batches) should honor each other's cooldowns. The file is an advisory hint;
// writes serialize through a dedicated lock and merge maxima under that lock.
const SHARED_RATE_LIMIT_BACKOFF_MAX_PERSISTED_KEYS = 32;
const SHARED_RATE_LIMIT_BACKOFF_LOCK_WAIT_MS = 5_000;
const SHARED_RATE_LIMIT_BACKOFF_LOCK_RETRY_MS = 25;
const SHARED_RATE_LIMIT_BACKOFF_LOCK_STALE_MS = 30_000;

interface SharedRateLimitPersistenceTelemetry {
	failures: number;
	lastFailureAt?: string;
	lastError?: string;
	lastFile?: string;
	lastKey?: string;
}

let sharedRateLimitPersistenceTelemetry: SharedRateLimitPersistenceTelemetry = {
	failures: 0,
};

export function sharedRateLimitPersistenceTelemetryForTests(): SharedRateLimitPersistenceTelemetry {
	return { ...sharedRateLimitPersistenceTelemetry };
}

function sharedModelRateLimitBackoffFile(): string {
	return join(agentWorkflowHome(), "model-rate-limit-backoff.json");
}

function validPersistedSharedBackoff(
	value: unknown,
	nowMs: number,
): SharedModelRateLimitBackoffState | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const record = value as Record<string, unknown>;
	const nextEligibleAtMs = record.nextEligibleAtMs;
	if (
		typeof nextEligibleAtMs !== "number" ||
		!Number.isFinite(nextEligibleAtMs)
	)
		return undefined;
	if (nextEligibleAtMs <= nowMs) return undefined;
	// Explicit provider reset times can exceed the default exponential-backoff ceiling.
	if (!Number.isFinite(new Date(nextEligibleAtMs).getTime())) return undefined;
	return {
		nextEligibleAtMs,
		retryAfterMs: Math.max(0, nextEligibleAtMs - nowMs),
		updatedAt:
			typeof record.updatedAt === "string" ? record.updatedAt : nowIso(),
	};
}

async function loadPersistedSharedModelRateLimitBackoffs(): Promise<void> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(
			await readFile(sharedModelRateLimitBackoffFile(), "utf8"),
		);
	} catch {
		return;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const nowMs = Date.now();
	for (const [key, value] of Object.entries(
		parsed as Record<string, unknown>,
	)) {
		const state = validPersistedSharedBackoff(value, nowMs);
		if (!state) continue;
		const existing = sharedModelRateLimitBackoffs.get(key);
		if (existing && existing.nextEligibleAtMs >= state.nextEligibleAtMs)
			continue;
		sharedModelRateLimitBackoffs.set(key, state);
	}
}

export async function withSharedRateLimitBackoffLock<T>(
	file: string,
	action: () => Promise<T>,
): Promise<T> {
	const lockDir = `${file}.lock`;
	await mkdir(dirname(file), { recursive: true });
	const deadline = Date.now() + SHARED_RATE_LIMIT_BACKOFF_LOCK_WAIT_MS;
	while (true) {
		try {
			await mkdir(lockDir);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const lockStat = await stat(lockDir).catch(() => undefined);
			if (
				lockStat &&
				Date.now() - lockStat.mtimeMs > SHARED_RATE_LIMIT_BACKOFF_LOCK_STALE_MS
			) {
				await rm(lockDir, { recursive: true, force: true });
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`timed out acquiring shared rate-limit lock: ${lockDir}`,
				);
			}
			await sleep(SHARED_RATE_LIMIT_BACKOFF_LOCK_RETRY_MS);
		}
	}
	try {
		return await action();
	} finally {
		await rm(lockDir, { recursive: true, force: true });
	}
}

async function persistSharedModelRateLimitBackoffs(
	changedKey: string,
): Promise<void> {
	const file = sharedModelRateLimitBackoffFile();
	try {
		await withSharedRateLimitBackoffLock(file, async () => {
			const nowMs = Date.now();
			const merged = new Map<string, SharedModelRateLimitBackoffState>();
			let onDisk: unknown;
			try {
				onDisk = JSON.parse(await readFile(file, "utf8"));
			} catch {
				onDisk = undefined;
			}
			if (onDisk && typeof onDisk === "object" && !Array.isArray(onDisk)) {
				for (const [key, value] of Object.entries(
					onDisk as Record<string, unknown>,
				)) {
					const state = validPersistedSharedBackoff(value, nowMs);
					if (state) merged.set(key, state);
				}
			}
			for (const [key, state] of sharedModelRateLimitBackoffs) {
				if (state.nextEligibleAtMs <= nowMs) continue;
				const existing = merged.get(key);
				if (!existing || state.nextEligibleAtMs > existing.nextEligibleAtMs)
					merged.set(key, state);
			}
			const entries = [...merged.entries()]
				.sort((a, b) => b[1].nextEligibleAtMs - a[1].nextEligibleAtMs)
				.slice(0, SHARED_RATE_LIMIT_BACKOFF_MAX_PERSISTED_KEYS);
			const tmpFile = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
			try {
				await writeFile(
					tmpFile,
					`${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`,
					"utf8",
				);
				await rename(tmpFile, file);
			} finally {
				await rm(tmpFile, { force: true });
			}
		});
	} catch (error) {
		sharedRateLimitPersistenceTelemetry = {
			failures: sharedRateLimitPersistenceTelemetry.failures + 1,
			lastFailureAt: nowIso(),
			lastError: error instanceof Error ? error.message : String(error),
			lastFile: file,
			lastKey: changedKey,
		};
		// Advisory cross-process hint only: retain the local cooldown and let the
		// caller continue, while exposing structured failure telemetry.
	}
}

export function removePersistedSharedModelRateLimitBackoffsForTests(): void {
	try {
		const file = sharedModelRateLimitBackoffFile();
		rmSync(file, { force: true });
		rmSync(`${file}.lock`, { recursive: true, force: true });
		sharedRateLimitPersistenceTelemetry = { failures: 0 };
	} catch {
		// best-effort test hygiene
	}
}

export async function recordSharedModelRateLimitBackoffForTests(
	model: string | undefined,
	backoffMs: number | undefined,
): Promise<void> {
	await recordSharedModelRateLimitBackoff(
		{ runtime: { model } } as WorkflowTaskRunRecord,
		backoffMs,
	);
}

export function classifyDeterministicBootFailure(options: {
	statusInfo: {
		status: WorkflowTaskRunRecord["status"];
		failureKind?: string;
		errorMessage?: string;
	};
	stderrText: string;
	outputBytes: number;
	contextLengthExceeded: boolean;
}): string | undefined {
	if (
		options.statusInfo.status !== "failed" ||
		options.statusInfo.failureKind !== "model" ||
		options.outputBytes !== 0 ||
		options.contextLengthExceeded
	) {
		return undefined;
	}
	const text = options.stderrText;
	const deterministicPattern =
		/(Failed to load extension|Cannot find module|(?:failed to load|invalid|missing) (?:workflow )?config(?:uration)?|config(?:uration)? (?:error|failed|invalid))/i;
	if (!deterministicPattern.test(text)) return undefined;
	const excerpt =
		text
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => deterministicPattern.test(line)) ?? text.trim();
	return `deterministic-boot failure: ${excerpt.slice(0, 500)}`;
}

function metadataTextValues(metadata: unknown): string[] {
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		return [];
	}
	const record = metadata as Record<string, unknown>;
	const values: string[] = [];
	for (const key of ["error", "errorMessage", "message", "stopReason"]) {
		const value = record[key];
		if (typeof value === "string") values.push(value);
	}
	const streamErrors = record.streamErrors;
	if (Array.isArray(streamErrors)) {
		for (const value of streamErrors) {
			if (typeof value === "string") values.push(value);
		}
	}
	return values;
}

function providerInputValidationFailure(text: string): boolean {
	const lower = text.toLowerCase();
	if (
		/(?:\b429\b|rate_limit|rate limit|temporar(?:y|ily)|overloaded|timeout|timed out|\b5xx\b|\bhttp(?:\/\d(?:\.\d)?)?[ /]?5\d\d\b|\bstatus(?: code)?[:= ]+5\d\d\b|\b5\d\d\s+(?:internal|bad gateway|service unavailable|gateway timeout|server error)\b)/.test(
			lower,
		)
	) {
		return false;
	}
	return (
		/string_above_max_length|string_below_min_length|string_too_long|string_too_short/.test(
			lower,
		) ||
		/\b(?:invalid|expected)\b.{0,120}(?:prompt_cache_key|max(?:imum)?[ _-]?length)/.test(
			lower,
		) ||
		/(?:invalid_request_error|bad_request|http 400|\b400 bad request\b)/.test(
			lower,
		)
	);
}

export function classifyPermanentModelFailure(options: {
	statusInfo: {
		status: WorkflowTaskRunRecord["status"];
		failureKind?: string;
		errorMessage?: string;
	};
	errorMessage?: string;
	stderrText: string;
	outputBytes: number;
	contextLengthExceeded: boolean;
	workerResult?: Record<string, unknown>;
	snapshotMetadata?: Record<string, unknown> | null;
}): string | undefined {
	if (
		options.statusInfo.status !== "failed" ||
		options.statusInfo.failureKind !== "model" ||
		options.outputBytes !== 0 ||
		options.contextLengthExceeded
	) {
		return undefined;
	}
	const candidates = [
		options.statusInfo.errorMessage,
		options.errorMessage,
		options.stderrText,
		...metadataTextValues(options.workerResult?.metadata),
		...metadataTextValues(options.snapshotMetadata),
	].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	const matched = candidates.find(providerInputValidationFailure);
	if (!matched) return undefined;
	return `permanent-model failure: ${matched.trim().slice(0, 500)}`;
}

function modelRateLimitBackoffKeyForModel(model: string | undefined): string {
	const trimmed = model?.trim();
	if (!trimmed) return "default";
	const provider = trimmed.includes("/") ? trimmed.split("/", 1)[0] : trimmed;
	return (provider ?? trimmed).toLowerCase();
}

export function modelRateLimitBackoffKey(
	task: WorkflowTaskRunRecord,
	compiledTask?: CompiledTask,
): string {
	return modelRateLimitBackoffKeyForModel(
		compiledTask?.runtime.model ?? task.runtime.model,
	);
}

function sharedModelRateLimitBackoffScope(key: string): string {
	return key === "default" ? "model provider" : `${key} provider`;
}

export function sharedModelRateLimitBackoffWaitingMessage(
	key: string,
	nextEligibleAt: string,
): string {
	return `waiting until ${nextEligibleAt} before launching the executor after shared ${sharedModelRateLimitBackoffScope(key)} rate-limit backoff`;
}

export async function recordSharedModelRateLimitBackoff(
	task: WorkflowTaskRunRecord,
	backoffMs: number | undefined,
): Promise<void> {
	if (backoffMs === undefined || backoffMs <= 0) return;
	const key = modelRateLimitBackoffKey(task);
	shrinkAdaptiveLiveModelWorkersForBackoff(key);
	const nowMs = Date.now();
	const nextEligibleAtMs = nowMs + Math.max(0, Math.floor(backoffMs));
	const existing = sharedModelRateLimitBackoffs.get(key);
	const boundedNextEligibleAtMs = Math.max(
		existing?.nextEligibleAtMs ?? 0,
		nextEligibleAtMs,
	);
	sharedModelRateLimitBackoffs.set(key, {
		nextEligibleAtMs: boundedNextEligibleAtMs,
		retryAfterMs: Math.max(0, boundedNextEligibleAtMs - nowMs),
		updatedAt: nowIso(),
	});
	await persistSharedModelRateLimitBackoffs(key);
}

export async function sharedModelRateLimitBackoffRemaining(
	key: string,
): Promise<
	| {
			key: string;
			nextEligibleAt: string;
			remainingMs: number;
			retryAfterMs: number;
	  }
	| undefined
> {
	await loadPersistedSharedModelRateLimitBackoffs();
	const backoff = sharedModelRateLimitBackoffs.get(key);
	if (!backoff) return undefined;
	const remainingMs = Math.max(0, backoff.nextEligibleAtMs - Date.now());
	if (remainingMs <= 0) {
		sharedModelRateLimitBackoffs.delete(key);
		return undefined;
	}
	return {
		key,
		nextEligibleAt: new Date(backoff.nextEligibleAtMs).toISOString(),
		remainingMs,
		retryAfterMs: backoff.retryAfterMs,
	};
}

function isRateLimitModelFailureText(text: string): boolean {
	return /(?:\bhttp(?:\/\d(?:\.\d)?)?[ /]?429\b|\bstatus(?: code)?[:= ]+429\b|\b429\s+(?:too many requests|rate[_ -]?limit)|rate[_ -]?limit|too many requests|quota exceeded)/i.test(
		text,
	);
}

/**
 * Non-secret auth kind reported by an executor probe for provider backoff.
 * Subscription limits are account-level; API-key limits are per key.
 * The engine never reads credential stores.
 */
export type ExecutorAuthKind = "subscription" | "api-key" | "unknown";

export type ExecutorAuthKindProbe = (
	modelBackoffKey: string,
) => ExecutorAuthKind | undefined;

let executorAuthKindProbe: ExecutorAuthKindProbe | undefined;

/** Hook for executor adapters (WP6+): report the auth kind their `probe()` established. */
export function setExecutorAuthKindProbe(
	probe: ExecutorAuthKindProbe | undefined,
): void {
	executorAuthKindProbe = probe;
}

function executorAuthKind(
	modelBackoffKey: string | undefined,
): ExecutorAuthKind {
	const key = modelBackoffKey?.trim().toLowerCase();
	if (!key || key === "default") return "unknown";
	try {
		return executorAuthKindProbe?.(key) ?? "unknown";
	} catch {
		return "unknown";
	}
}

function rateLimitBackoffProfile(modelBackoffKey: string | undefined): {
	baseMs: number;
	maxMs: number;
} {
	// R#12: an unknown auth kind takes the conservative (subscription/OAuth)
	// branch; only a probe-reported API key uses the shorter backoff.
	return executorAuthKind(modelBackoffKey) !== "api-key"
		? {
				baseMs: OAUTH_RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_BASE_MS,
				maxMs: OAUTH_RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_MAX_MS,
			}
		: {
				baseMs: RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_BASE_MS,
				maxMs: RATE_LIMIT_TRANSIENT_RETRY_BACKOFF_MAX_MS,
			};
}

function defaultRateLimitBackoffMs(
	attempt: number,
	modelBackoffKey?: string,
): number {
	const exponent = Math.max(0, Math.min(4, Math.floor(attempt) - 1));
	const profile = rateLimitBackoffProfile(modelBackoffKey);
	return Math.min(profile.maxMs, profile.baseMs * 2 ** exponent);
}

// A bare 429/502/503/524/529 is not evidence (`src/x.ts:503`, "prompt is 429 tokens"): a number
// counts at the start of the text ("503: {...}", "502 Bad Gateway"), after a status word
// (HTTP/status/code/error), or before a status phrase ("524 A timeout occurred").
const OVERLOAD_STATUS = "(?:429|502|503|524|529)";
const OVERLOAD_STATUS_NOT_A_QUANTITY =
	"(?!\\s*(?:tokens?|chars?|characters?|bytes?|lines?|files?|items?|words?|ms|seconds?|minutes?)\\b)";
const PROVIDER_OVERLOAD_TEXT = new RegExp(
	[
		`^\\W*(?:[a-z_ ]{1,24}:\\s*)?${OVERLOAD_STATUS}\\b${OVERLOAD_STATUS_NOT_A_QUANTITY}(?![./:-]?\\w)`,
		`\\b(?:http(?:/\\d(?:\\.\\d)?)?[ /]?|status(?: code)?["']?\\s*[:=]?\\s*|code["']?\\s*[:=]?\\s*|error\\s*:?\\s*|response\\s*:?\\s*)["']?${OVERLOAD_STATUS}\\b${OVERLOAD_STATUS_NOT_A_QUANTITY}`,
		`\\b${OVERLOAD_STATUS}\\s+(?:too many requests|service unavailable|bad gateway|gateway time-?out|a timeout occurred|overloaded|rate[_ -]?limit|upstream|session_limit)`,
		"overloaded|saturated|\\bbusy\\b|too many requests",
	].join("|"),
	"i",
);
// Overload (provider pause): the executor said rate_limit, or a transient failure whose text
// names an overload. A permanent `model` failure never counts; mid-stream and socket failures
// carry none of these words.
const PROVIDER_OVERLOAD_FAILURE_KINDS: ReadonlySet<string> = new Set([
	"transient",
	"rate_limit",
]);

export function providerOverloadSignal(options: {
	failureKind?: string;
	errorMessage?: string;
	stderrText: string;
	workerResult?: Record<string, unknown>;
	snapshotMetadata?: Record<string, unknown> | null;
}): { overload: boolean; hintMs?: number } {
	if (!PROVIDER_OVERLOAD_FAILURE_KINDS.has(options.failureKind ?? ""))
		return { overload: false };
	const candidates = failureTextCandidates(options);
	const rateLimited =
		options.failureKind === "rate_limit" ||
		candidates.some(isRateLimitModelFailureText);
	if (
		!rateLimited &&
		!candidates.some((text) => PROVIDER_OVERLOAD_TEXT.test(text))
	)
		return { overload: false };
	const nowMs = Date.now();
	const hints = candidates
		.map((text) => providerRetryAfterMs(text, nowMs))
		.filter((delay): delay is number => delay !== undefined);
	if (!hints.length) return { overload: true };
	const hint = Math.max(...hints);
	return {
		overload: true,
		hintMs: rateLimited ? hint : Math.min(hint, TRANSIENT_HINT_BACKOFF_MAX_MS),
	};
}

function failureTextCandidates(options: {
	errorMessage?: string;
	stderrText: string;
	workerResult?: Record<string, unknown>;
	snapshotMetadata?: Record<string, unknown> | null;
}): string[] {
	return [
		options.errorMessage,
		options.stderrText,
		...metadataTextValues(options.workerResult?.metadata),
		...metadataTextValues(options.snapshotMetadata),
	].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
}

export function transientModelRateLimitBackoffMs(options: {
	attempt: number;
	/** Runtime failure kind; `rate_limit` (executor-classified) backs off without text evidence. */
	failureKind?: string;
	modelBackoffKey?: string;
	errorMessage?: string;
	stderrText: string;
	workerResult?: Record<string, unknown>;
	snapshotMetadata?: Record<string, unknown> | null;
}): number | undefined {
	const candidates = [
		options.errorMessage,
		options.stderrText,
		...metadataTextValues(options.workerResult?.metadata),
		...metadataTextValues(options.snapshotMetadata),
	].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	const rateLimited =
		options.failureKind === "rate_limit" ||
		candidates.some(isRateLimitModelFailureText);
	// A transient failure (503 "model is busy") backs off only when the provider gave a hint.
	if (!rateLimited && options.failureKind !== "transient") return undefined;
	const nowMs = Date.now();
	const hints = candidates
		.map((text) => providerRetryAfterMs(text, nowMs))
		.filter((delay): delay is number => delay !== undefined);
	if (!rateLimited && !hints.length) return undefined;
	if (!hints.length) {
		return defaultRateLimitBackoffMs(options.attempt, options.modelBackoffKey);
	}
	const hint = Math.max(...hints);
	// The hinted backoff is recorded model-wide, so an absurd hint on a transient
	// ("busy") failure must not park every task of that model. A quota reset
	// (rate_limit) may legitimately be hours away and stays uncapped.
	return rateLimited ? hint : Math.min(hint, TRANSIENT_HINT_BACKOFF_MAX_MS);
}

// The Pi auth extension anthropic-auth sends no usage read for 60 s (doubling; 5 min after some
// errors) once one failed: retries within seconds would all be spent before its next read. The first
// retry stays immediate, because another process may just be reading.
const USAGE_READING_WAIT_TEXT =
	/Sticky-balanced routing is waiting for current OAuth quota snapshots/;

/**
 * Wait of the failing task only (never recorded for its model) while anthropic-auth has no account
 * usage reading, and what is waited for. Undefined for every other failure.
 */
export function usageReadingRetryWait(options: {
	attempt: number;
	failureKind?: string;
	stderrText: string;
}): { waitingFor: string; backoffMs?: number } | undefined {
	if (
		options.failureKind !== "transient" ||
		!USAGE_READING_WAIT_TEXT.test(options.stderrText)
	)
		return undefined;
	const waitingFor =
		"the Pi auth extension has no current account usage reading yet";
	if (options.attempt < 2) return { waitingFor };
	return {
		waitingFor,
		backoffMs: Math.min(
			TRANSIENT_HINT_BACKOFF_MAX_MS,
			60_000 * 2 ** (options.attempt - 2),
		),
	};
}

export function launchRetryBackoffRemainingMs(
	task: WorkflowTaskRunRecord,
): number | undefined {
	const nextEligibleAt = task.launchRetry?.nextEligibleAt;
	if (typeof nextEligibleAt !== "string" || nextEligibleAt.length === 0) {
		return undefined;
	}
	const nextEligibleAtMs = Date.parse(nextEligibleAt);
	if (!Number.isFinite(nextEligibleAtMs)) return undefined;
	return Math.max(0, nextEligibleAtMs - Date.now());
}

/**
 * Tools whose calls leave nothing a rerun could duplicate: Pi's read-only file tools, and the
 * workflow_artifact tool, whose only actions are `list` and `read` (its sole write is an
 * append-only, attempt-filtered read-ledger row; workflow-artifact-tool.ts).
 */
export const SIDE_EFFECT_FREE_RETRY_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	mcpPrefixedToolName(ARTIFACT_MCP_SERVER_NAME, WORKFLOW_ARTIFACT_TOOL_NAME),
]);

const isCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Proof 1 (needs capture): the attempt's tool-call summary shows every call was on the allowlist.
 * Fails closed: a missing/malformed summary, dropped records, non-count values or any other tool.
 */
export function attemptUsedOnlySideEffectFreeTools(
	toolCallsSummary: unknown,
): boolean {
	if (typeof toolCallsSummary !== "object" || toolCallsSummary === null)
		return false;
	const summary = toolCallsSummary as Record<string, unknown>;
	const { callsByTool, totalCalls, droppedRecords } = summary;
	if (
		typeof callsByTool !== "object" ||
		callsByTool === null ||
		Array.isArray(callsByTool) ||
		!isCount(totalCalls) ||
		droppedRecords !== 0
	)
		return false;
	let counted = 0;
	for (const [tool, count] of Object.entries(callsByTool)) {
		if (!isCount(count) || !SIDE_EFFECT_FREE_RETRY_TOOLS.has(tool))
			return false;
		counted += count;
	}
	return counted === totalCalls;
}

/**
 * Proof 2 (always available): every tool the worker COULD call is on the allowlist. The callable
 * set is the task's configured `tools` plus the sealed launch provenance of the latest attempt
 * (`launchBootstrap.records[-1].effectivePolicy`, written before every launch): its `tools` must
 * agree and it must not add inherited host tools (codemode, `mcp__*`, ...). MCP/provider tools
 * are only callable when named in `tools` (providers are filtered to the selected tools), and the
 * artifact server contributes only workflow_artifact (allowlisted). Anything missing, empty,
 * unknown or not on the allowlist fails closed.
 */
export function taskConfiguredToolsSideEffectFree(task: {
	tools?: unknown;
	launchBootstrap?: unknown;
}): boolean {
	const allAllowed = (tools: unknown): tools is string[] =>
		Array.isArray(tools) &&
		tools.length > 0 &&
		tools.every(
			(tool) =>
				typeof tool === "string" &&
				(SIDE_EFFECT_FREE_RETRY_TOOLS.has(tool) ||
					tool === WORKFLOW_ARTIFACT_TOOL_NAME),
		);
	if (!allAllowed(task.tools)) return false;
	const records = (task.launchBootstrap as { records?: unknown } | undefined)
		?.records;
	if (!Array.isArray(records) || records.length === 0) return false;
	const policy = (
		records[records.length - 1] as {
			effectivePolicy?: { tools?: unknown; inheritHostTools?: unknown };
		}
	)?.effectivePolicy;
	if (typeof policy !== "object" || policy === null) return false;
	if (policy.inheritHostTools !== undefined) return false;
	return allAllowed(policy.tools);
}

/**
 * A failed model task is retried when its failure kind is retryable and either it left no output, or
 * it left partial output but every tool it called was side-effect free (the configured callable set or `toolCallsSummary` proves it).
 */
export function shouldRetryTransientModelFailure(
	statusInfo: {
		status: WorkflowTaskRunRecord["status"];
		failureKind?: string;
		errorMessage?: string;
	},
	workflowResult: { contextLengthExceeded?: boolean; noFinalOutput?: boolean },
	outputBytes: number,
	toolCallsSummary?: unknown,
	configuredToolsSideEffectFree = false,
): boolean {
	if (
		statusInfo.status !== "failed" ||
		!RETRYABLE_EXECUTOR_FAILURE_KINDS.has(statusInfo.failureKind ?? "") ||
		workflowResult.contextLengthExceeded === true
	)
		return false;
	if (outputBytes === 0 && workflowResult.noFinalOutput === true) return true;
	return (
		outputBytes > 0 &&
		(configuredToolsSideEffectFree ||
			attemptUsedOnlySideEffectFreeTools(toolCallsSummary))
	);
}

export function transientFailureAttemptPath(
	resultFile: string,
	attempt: number,
): string {
	return join(
		dirname(resultFile),
		`result.transient-model-failure-${attempt}.json`,
	);
}

export function resolveWorkflowRetryLimit(
	envName: string,
	fallback: number,
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[envName];
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${envName} must be a non-negative safe integer`);
	}
	return value;
}

/**
 * Retries a task really spent. A provider-pause refund moves `launchRetry.attempts` (a new attempt
 * identity) and `maxAttempts` together, so the attempts it spent are `attempts - refunds`; backoff
 * and the "(n/max)" texts use this, not the raw counter.
 */
export function spentLaunchAttempts(
	task: Pick<WorkflowTaskRunRecord, "launchRetry" | "providerPauseRefunds">,
): number {
	return Math.max(
		0,
		(task.launchRetry?.attempts ?? 0) - (task.providerPauseRefunds ?? 0),
	);
}

export function retryOrFailTransientWorkerFailure(
	task: WorkflowTaskRunRecord,
	options: { reason: string; message: string; backoffMs?: number },
): boolean {
	const attempt = (task.launchRetry?.attempts ?? 0) + 1;
	const maxAttempts =
		task.launchRetry?.maxAttempts ??
		resolveWorkflowRetryLimit(
			TRANSIENT_MODEL_FAILURE_RETRIES_ENV,
			DEFAULT_TRANSIENT_MODEL_FAILURE_RETRIES,
		);
	const exhausted = attempt > maxAttempts;
	const refunds = task.providerPauseRefunds ?? 0;
	const shownAttempt = attempt - refunds;
	const shownMax = maxAttempts - refunds;
	const backoffMs =
		options.backoffMs === undefined
			? undefined
			: Math.max(0, Math.floor(options.backoffMs));
	const nextEligibleAt =
		!exhausted && backoffMs !== undefined && backoffMs > 0
			? new Date(Date.now() + backoffMs).toISOString()
			: undefined;
	task.launchRetry = {
		attempts: attempt,
		maxAttempts,
		reason: exhausted ? `${options.reason}_exhausted` : options.reason,
		message: options.message,
		...(nextEligibleAt === undefined
			? {}
			: { nextEligibleAt, retryAfterMs: backoffMs }),
	};
	delete task.workerHandle;
	delete task.workerFiles;
	task.pid = undefined;
	task.startedAt = undefined;
	task.completedAt = undefined;
	task.exitCode = undefined;
	if (!exhausted) {
		task.status = "pending";
		task.statusDetail = "retry_model_failure";
		task.lastMessage =
			nextEligibleAt === undefined
				? `${options.message}; retrying transient-model failure (${shownAttempt}/${shownMax})`
				: `${options.message}; ${options.reason === "model_rate_limit" ? "rate-limit backoff" : "waiting"} until ${nextEligibleAt} before retrying transient-model failure (${shownAttempt}/${shownMax})`;
		return true;
	}
	task.status = "failed";
	task.statusDetail = task.launchRetry.reason ?? "model_exhausted";
	task.exitCode = 1;
	task.completedAt = nowIso();
	task.lastMessage = `${options.message}; transient-model failure retries exhausted (${shownMax})`;
	return true;
}

export function retryOrFailArtifactGraphTask(
	task: WorkflowTaskRunRecord,
	options: {
		reason: string;
		attempt: number;
		message: string;
		/** Plain-words failure text shown instead of `message` once retries are exhausted. */
		finalMessage?: string;
		artifacts?: string[];
		repairMode?: "same_session" | "new_session";
		sessionId?: string;
	},
): boolean {
	const maxAttempts =
		task.outputRetry?.maxAttempts ??
		resolveWorkflowRetryLimit(
			ARTIFACT_OUTPUT_RETRIES_ENV,
			DEFAULT_ARTIFACT_OUTPUT_RETRIES,
		);
	const exhausted = options.attempt > maxAttempts;
	const outputRetry = {
		attempts: options.attempt,
		maxAttempts,
		reason: exhausted ? `${options.reason}_exhausted` : options.reason,
		message: options.message,
		artifacts: options.artifacts,
		...(options.repairMode === undefined
			? {}
			: { repairMode: options.repairMode }),
		...(options.sessionId === undefined
			? {}
			: { sessionId: options.sessionId }),
	};
	task.outputRetry = outputRetry;
	delete task.workerHandle;
	delete task.workerFiles;
	task.pid = undefined;
	task.startedAt = undefined;
	task.completedAt = undefined;
	task.exitCode = undefined;
	if (!exhausted) {
		task.status = "pending";
		task.statusDetail = "retry_output_invalid";
		task.lastMessage = options.message;
		return true;
	}
	task.status = "failed";
	task.statusDetail = outputRetry.reason ?? "artifact_graph_output_invalid";
	task.exitCode = 1;
	task.completedAt = nowIso();
	task.lastMessage = options.finalMessage ?? options.message;
	return true;
}

/**
 * Transient retry accepts model, transient, rate_limit, and reconcile-proven not_started failures.
 * Decision, unknown, auth, config, and permanent executor failures are never retried automatically.
 */
export const RETRYABLE_EXECUTOR_FAILURE_KINDS: ReadonlySet<string> = new Set([
	"model",
	"transient",
	"rate_limit",
	"not_started",
]);
