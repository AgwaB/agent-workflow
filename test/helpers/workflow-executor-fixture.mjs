// New in agent-workflow (WP4c-1): an executor module the engine's task runner selects through the
// executor registry and that a durable worker reloads from its descriptor in a fresh process. It
// wraps the SDK fake executor (no model or CLI calls) and appends every submit, authority decision,
// effect, artifact read, reconcile and owned-session deletion to a JSONL effect log, so a test
// observes what happened in the worker process.
//
// Config (descriptor.config, JSON):
//   effectLog     absolute JSONL path (required)
//   id            executor id (default "wf-fake")
//   mode          "normal" | "crash-after-consume" (reconcile then says unknown → needs_decision)
//   reads         [{source, artifact}] read through the workflow_artifact config when the request
//                 carries the workflow_artifact MCP server (stands in for the WP5 MCP server)
//   ownSessions   true: like the real adapters, the terminal event reports ownedSession
//                 {kind: "wf-fake-session", locator} only when the request asks to keep a session
//                 (sessionId / resumeSessionId); "always": for every attempt (an adapter that keeps
//                 sessions regardless, to test the engine's release)
//   logPrompt     true: the submit log entry carries the task prompt sent to the executor
//   toolMapping   the executor's declared tool mapping (pre-launch unmapped-tool refusals)
//   logLaunch     true: the submit log entry carries the system prompt and the injected MCP servers'
//                 name, command and args
//   deleteResult  deleteOwnedSession result (default "deleted"); "missing": no deleteOwnedSession
//   beforeOutputSteps normalized events / fake approval steps after started (blocked-action tests)
//   stepDelayMs   delay between script steps
//   cancelPromptly true: cancel() ends the observed stream at once with the cancelled failure, instead of
//                 after the current stepDelayMs wait (the SDK fake only checks cancellation between steps). A real
//                 executor stops on cancel; a worker that takes longer than the 3 s SIGTERM→SIGKILL grace to wind
//                 down turns a stop into the slow kill/reconcile path (stop-ack-flake-20261120).
//   capabilities  partial capability table over the SDK fake's (WP4d negotiation tests)
//   probe         probe() result (default: installed, auth ok)
//   inheritHostTools / fast / fastApi  Pi-only per-task descriptor config (WP35), logged per submit
//   autoRecommend WP32: answer the auto-router comparison call (its system prompt) with a valid
//                 recommendation of the candidate card with this label (true: the first startable
//                 card); the submit log entry then has `autoClassifier: true`
//   autoStatus    WP38b: "no-fit" answers the comparison with no recommendation (every card a
//                 partial fit)
//   controlSequence  { "<task id>": [control, …] }: the Nth submit for that task (counted in the
//                 effect log, so across worker processes) answers with the Nth control (the last
//                 one repeats) instead of the default `{schema, digest}` control; a string entry is the whole
//                 answer text, verbatim
//   failures      { "<task id>" | "*": [{class, message}, …] }: the Nth submit of that task (per task, counted in the
//                 effect log) ends with a failed event of that class and message (provider overload / socket
//                 failures for the provider-pause tests); once the list is used up the task answers normally
//   replay        { file }: answer from a recorded run (test/helpers/regression-fixtures.mjs). The Nth submit of a
//                 task answers with the Nth recorded output of its spec id (failed attempts first, the last one
//                 repeats) after re-doing the recorded artifact reads; a spec id without a recording answers
//                 "no recording" (the output is invalid, so the task fails the same way every time)
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { createFakeExecutor } from "@agwab/agent-workflow/sdk/testing";
import { workflowRunDir } from "../../dist/core/store.js";
import { handleWorkflowArtifactToolCall } from "../../dist/core/workflow-artifact-tool.js";

export const WORKFLOW_EXECUTOR_FIXTURE_MODULE = fileURLToPath(import.meta.url);

export function workflowFixtureDescriptor(config) {
	return {
		id: config.id ?? "wf-fake",
		version: "0.1.0",
		contractVersion: "0.1.0",
		module: WORKFLOW_EXECUTOR_FIXTURE_MODULE,
		config,
	};
}

export function readFixtureLog(path) {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch (error) {
		if (error?.code === "ENOENT") return [];
		throw error;
	}
}

function log(path, entry) {
	appendFileSync(
		path,
		`${JSON.stringify({ ...entry, pid: process.pid, at: Date.now() })}\n`,
	);
}

/** Final answer in the workflow output protocol (control / analysis / refs). */
/** Submits logged so far for a task id (the current one included: it is logged first). */
function submitsFor(effectLog, label) {
	return readFixtureLog(effectLog).filter(
		(entry) =>
			entry.type === "submit" && entry.attemptKey?.split(":")[2] === label,
	).length;
}

export function workflowControlText(control) {
	return [
		"<control>",
		JSON.stringify(control),
		"</control>",
		"<analysis>",
		"fixture analysis",
		"</analysis>",
		"<refs>",
		"[]",
		"</refs>",
	].join("\n");
}

export function workflowFinalText(label) {
	return [
		"<control>",
		JSON.stringify({ schema: "stage-control-v1", digest: `${label} done` }),
		"</control>",
		"<analysis>",
		`${label} analysis`,
		"</analysis>",
		"<refs>",
		"[]",
		"</refs>",
	].join("\n");
}

const AUTO_ROUTER_PROMPT_MARKER =
	"You compare existing workflow execution candidates";

function isAutoClassifierRequest(req) {
	return (
		typeof req.systemPrompt === "string" &&
		req.systemPrompt.includes(AUTO_ROUTER_PROMPT_MARKER)
	);
}

/** WP32: a valid auto-router comparison answer for the packet in the prompt. */
export function autoComparisonText(prompt, recommend, status) {
	const start = prompt.indexOf("{");
	const end = prompt.lastIndexOf("}");
	const packet = JSON.parse(prompt.slice(start, end + 1));
	const cards = packet.candidateCards;
	if (status === "no-fit")
		return JSON.stringify({
			status: "no-fit",
			assessments: cards.map((card) => ({
				candidateId: card.candidateId,
				fit: "partial",
				reason: "No ranked recommendation.",
				evidence: ["task"],
			})),
			questions: [],
			unknowns: [],
		});
	const selected =
		(typeof recommend === "string"
			? cards.find((card) => card.label === recommend)
			: undefined) ??
		cards.find((card) => card.readiness?.startAllowed) ??
		cards[0];
	return JSON.stringify({
		status: "recommendation",
		recommendation: {
			candidateId: selected.candidateId,
			confidence: "high",
			reason: `${selected.label} fits the supplied task.`,
			alternatives: cards
				.filter((card) => card.candidateId !== selected.candidateId)
				.slice(0, 1)
				.map((card) => card.candidateId),
		},
		assessments: cards.map((card) => ({
			candidateId: card.candidateId,
			fit: card === selected ? "complete" : "partial",
			reason: "Compared only supplied fields.",
			evidence: ["task", "routing.useWhen"],
		})),
		questions: [],
		unknowns: [],
	});
}

const replays = new Map();

/** The recorded run of `config.replay.file` (gzip JSON), loaded once per process. */
function replayFixture(config) {
	const file = config.replay.file;
	if (!replays.has(file)) {
		const bytes = readFileSync(file);
		replays.set(
			file,
			JSON.parse(
				(file.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8"),
			),
		);
	}
	return replays.get(file);
}

/** The run-record task an attempt key names (awf1:<run>:<task>:<digest>). */
function replayTask(req) {
	const [, runId, taskId] = req.attemptKey.split(":");
	const run = JSON.parse(
		readFileSync(join(workflowRunDir(req.cwd, runId), "run.json"), "utf8"),
	);
	return run.tasks.find((task) => task.taskId === taskId);
}

function replaySpecId(req) {
	return replayTask(req)?.specId;
}

/**
 * Reads a replayed attempt makes: each read the current engine requires of the task, `count` times (a required read
 * with a count must be made exactly that often), as a compliant model would; then the recorded worker's other reads.
 */
function replayReads(req, config) {
	const task = replayTask(req);
	const keyOf = (read) =>
		JSON.stringify([
			read.source,
			read.artifact,
			read.path ?? null,
			read.maxChars ?? null,
			read.maxItems ?? null,
		]);
	const required = (task?.artifactGraph?.requiredReads ?? []).flatMap(
		(read) => {
			if (typeof read !== "string") {
				const { count = 1, ...spec } = read;
				return Array.from({ length: count }, () => spec);
			}
			const match = /^([A-Za-z0-9_.-]+)\.(control|analysis|refs|raw)$/.exec(
				read,
			);
			return match ? [{ source: match[1], artifact: match[2] }] : [];
		},
	);
	const requiredKeys = new Set(required.map(keyOf));
	const recorded = (
		replayFixture(config).tasks[task?.specId]?.reads ?? []
	).filter((read) => !requiredKeys.has(keyOf(read)));
	return [...required, ...recorded];
}

function replayText(req, config) {
	const label = req.attemptKey.split(":")[2] ?? "task";
	const recorded = replayFixture(config).tasks[replaySpecId(req)];
	if (!recorded?.attempts?.length)
		return `no recording for ${replaySpecId(req) ?? label}`;
	const attempt = submitsFor(config.effectLog, label) - 1;
	// Recorded outputs name the recorded run's cwd through a placeholder (regression-fixtures.mjs).
	return recorded.attempts[Math.min(attempt, recorded.attempts.length - 1)]
		.split("{{AW_REPLAY_CWD}}")
		.join(req.cwd);
}

/** The recorded user-tool calls of a replayed task, as normalized tool_call events (each attempt re-emits them). */
function replayUserToolEvents(req, config) {
	const calls =
		replayFixture(config).tasks[replaySpecId(req)]?.userToolCalls ?? [];
	return calls.flatMap((call, index) => [
		{
			type: "tool_call",
			name: call.name,
			kind: "other",
			status: "running",
			callId: `replay-${index}`,
			input: call.input,
		},
		{
			type: "tool_call",
			name: call.name,
			kind: "other",
			status: "completed",
			callId: `replay-${index}`,
			output: call.output,
		},
	]);
}

function sequenceAnswerText(entry) {
	return typeof entry === "string" ? entry : workflowControlText(entry);
}

function scriptFor(req, config) {
	const label = req.attemptKey.split(":")[2] ?? "task";
	const sequence = config.controlSequence?.[label];
	const finalText = config.replay
		? replayText(req, config)
		: config.autoRecommend !== undefined && isAutoClassifierRequest(req)
			? autoComparisonText(req.prompt, config.autoRecommend, config.autoStatus)
			: sequence
				? sequenceAnswerText(
						sequence[
							Math.min(
								submitsFor(config.effectLog, label) - 1,
								sequence.length - 1,
							)
						],
					)
				: workflowFinalText(label);
	const failure = (config.failures?.[label] ?? config.failures?.["*"])?.[
		submitsFor(config.effectLog, label) - 1
	];
	if (failure)
		return [
			{ type: "started", sessionId: null },
			{
				type: "failed",
				class: failure.class,
				message: failure.message,
				raw: null,
			},
		];
	return [
		{ type: "started", sessionId: null },
		...(config.beforeOutputSteps ?? []),
		...(config.replay ? replayUserToolEvents(req, config) : []),
		{ type: "message_delta", text: finalText },
		{
			type: "usage",
			input: 10,
			output: 5,
			cached: null,
			cost: null,
			source: "unknown",
		},
		{
			type: "completed",
			finalText,
			...(config.ownSessions === "always" ||
			(config.ownSessions === true &&
				(req.sessionId !== undefined || req.resumeSessionId !== undefined))
				? {
						ownedSession: {
							kind: "wf-fake-session",
							locator: `session-${req.attemptKey.replaceAll(":", "_")}`,
						},
					}
				: {}),
		},
	];
}

async function readArtifacts(req, config, effectLog) {
	const server = (req.mcpServers ?? []).find(
		(entry) => entry.name === "workflow_artifact",
	);
	if (server === undefined) return;
	const configPath = server.args[server.args.indexOf("--config") + 1];
	const { version: _version, ...access } = JSON.parse(
		readFileSync(configPath, "utf8"),
	);
	const reads = config.replay ? replayReads(req, config) : (config.reads ?? []);
	for (const read of reads) {
		try {
			await handleWorkflowArtifactToolCall(
				{
					action: "read",
					source: read.source,
					artifact: read.artifact,
					...(read.path === undefined ? {} : { path: read.path }),
					...(read.maxChars === undefined ? {} : { maxChars: read.maxChars }),
					...(read.maxItems === undefined ? {} : { maxItems: read.maxItems }),
				},
				access,
			);
			log(effectLog, {
				type: "artifact-read",
				attemptKey: req.attemptKey,
				...read,
			});
		} catch (error) {
			log(effectLog, {
				type: "artifact-read-failed",
				attemptKey: req.attemptKey,
				...read,
				message: String(error?.message ?? error),
			});
		}
	}
}

export function createExecutor(config) {
	const effectLog = config?.effectLog;
	if (typeof effectLog !== "string") throw new Error("fixture needs effectLog");
	const id = config.id ?? "wf-fake";
	const inners = new Map();
	const cancelSignals = new Map();
	const cancelSignalFor = (key) => {
		let signal = cancelSignals.get(key);
		if (signal === undefined) {
			signal = {};
			signal.promise = new Promise((resolve) => {
				signal.fire = resolve;
			});
			cancelSignals.set(key, signal);
		}
		return signal;
	};
	const innerFor = (req) => {
		let inner = inners.get(req.attemptKey);
		if (inner === undefined) {
			inner = createFakeExecutor({
				id,
				version: "0.1.0",
				script: scriptFor(req, config),
				...(config.stepDelayMs === undefined
					? {}
					: { stepDelayMs: config.stepDelayMs }),
				faults: { crashAfterConsume: config.mode === "crash-after-consume" },
			});
			inners.set(req.attemptKey, inner);
		}
		return inner;
	};
	const probeInner = createFakeExecutor({
		id,
		version: "0.1.0",
		...(config.capabilities === undefined
			? {}
			: { capabilities: config.capabilities }),
		...(config.probe === undefined ? {} : { probe: config.probe }),
	});
	return {
		id,
		version: "0.1.0",
		contractVersion: "0.1.0",
		probe: () => probeInner.probe(),
		capabilities: () => probeInner.capabilities(),
		...(config.toolMapping === undefined
			? {}
			: { toolMapping: config.toolMapping }),
		async submit(req) {
			log(effectLog, {
				type: "submit",
				attemptKey: req.attemptKey,
				cwd: req.cwd,
				model: req.model ?? null,
				effort: req.effort ?? null,
				tools: req.tools,
				readOnly: req.readOnly,
				isolation: req.isolation,
				approvalAllowKinds: req.approvalPolicy?.allowKinds ?? null,
				permissionMode: req.permissionMode ?? null,
				mcpServers: (req.mcpServers ?? []).map((server) => server.name),
				envKeys: Object.keys(req.env ?? {}).sort(),
				hasSystemPrompt: typeof req.systemPrompt === "string",
				artifactsDir: req.artifactsDir ?? null,
				sessionId: req.sessionId ?? null,
				resumeSessionId: req.resumeSessionId ?? null,
				...(config.logPrompt === true ? { prompt: req.prompt } : {}),
				...(config.logLaunch === true
					? {
							systemPrompt: req.systemPrompt ?? null,
							mcpServerSpecs: (req.mcpServers ?? []).map((server) => ({
								name: server.name,
								command: server.command,
								args: server.args,
							})),
						}
					: {}),
				...(isAutoClassifierRequest(req) ? { autoClassifier: true } : {}),
				// WP35: Pi-only per-task descriptor config the engine added for this attempt.
				...Object.fromEntries(
					["inheritHostTools", "fast", "fastApi"]
						.filter((key) => config[key] !== undefined)
						.map((key) => [key, config[key]]),
				),
			});
			const inner = innerFor(req);
			const authority = {
				attemptKey: req.authority.attemptKey,
				async consume() {
					const decision = await req.authority.consume();
					log(effectLog, {
						type: "consume",
						attemptKey: req.attemptKey,
						outcome: decision.kind,
					});
					if (decision.kind === "released")
						await readArtifacts(req, config, effectLog);
					return decision;
				},
			};
			const before = inner.effectCount(req.attemptKey);
			try {
				return await inner.submit({ ...req, authority });
			} finally {
				if (inner.effectCount(req.attemptKey) > before)
					log(effectLog, { type: "effect", attemptKey: req.attemptKey });
			}
		},
		observe:
			config.cancelPromptly === true
				? async function* (ref) {
						const iterator = inners
							.get(ref.attemptKey)
							.observe(ref)
							[Symbol.asyncIterator]();
						const cancelled = cancelSignalFor(ref.attemptKey).promise;
						for (;;) {
							const next = await Promise.race([iterator.next(), cancelled]);
							if (next === "cancelled") {
								yield {
									type: "failed",
									class: "cancelled",
									message: "cancelled by request",
									raw: null,
								};
								return;
							}
							if (next.done) return;
							yield next.value;
						}
					}
				: (ref) => inners.get(ref.attemptKey).observe(ref),
		async cancel(ref, scope) {
			const inner = inners.get(ref.attemptKey);
			const result =
				inner === undefined ? "no_active" : await inner.cancel(ref, scope);
			if (config.cancelPromptly === true && result === "cancelled")
				cancelSignalFor(ref.attemptKey).fire("cancelled");
			log(effectLog, { type: "cancel", attemptKey: ref.attemptKey, result });
			return result;
		},
		async reconcile(attemptKey) {
			const inner = inners.get(attemptKey);
			const result =
				inner === undefined
					? { unknown: true, reason: "attempt unknown to this process" }
					: await inner.reconcile(attemptKey);
			log(effectLog, { type: "reconcile", attemptKey, result });
			return result;
		},
		respond: (ref, requestId, decision) =>
			inners.get(ref.attemptKey).respond(ref, requestId, decision),
		...(config.deleteResult === "missing"
			? {}
			: {
					async deleteOwnedSession(session) {
						log(effectLog, { type: "delete-owned-session", ...session });
						return config.deleteResult ?? "deleted";
					},
				}),
	};
}
