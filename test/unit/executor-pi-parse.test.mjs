// WP6: Pi JSON stream parsing, event normalization per event type and the error table, driven by
// the recorded (scrubbed) Pi 1.1.0 transcripts in test/fixtures/executors/pi/transcripts/.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	classifyPiFailure,
	withPiFailureHint,
	PI_ERROR_RULES,
	PiEventNormalizer,
	PiJsonlSplitter,
	usageFromPi,
} from "../../dist/executors/pi/index.js";
import {
	validateEventSequence,
	validateExecEvent,
} from "../../dist/sdk/index.js";
import { isAutoRetryable } from "../../dist/sdk/errors.js";
import { loadTranscript } from "../fixtures/executors/pi/harness.mjs";

/** Normalize a whole transcript the way the adapter does for a live process. */
async function normalize(name, { cancelled = false, ownedSession } = {}) {
	const transcript = await loadTranscript(name);
	const normalizer = new PiEventNormalizer({
		sessionId: null,
		...(ownedSession ? { ownedSession } : {}),
	});
	const events = [normalizer.started()];
	for (const line of transcript.stdout) events.push(...normalizer.line(line));
	events.push(
		normalizer.finish({
			exitCode: transcript.exitCode,
			signal: transcript.signal,
			cancelled,
			stderr: transcript.stderr,
		}),
	);
	for (const event of events) assert.deepEqual(validateExecEvent(event), []);
	assert.deepEqual(validateEventSequence(events), []);
	return { events, normalizer, terminal: events.at(-1) };
}

test("splitter: LF framing, CRLF, Unicode separators stay inside records, UTF-8 across chunks", () => {
	const splitter = new PiJsonlSplitter();
	const record = JSON.stringify({ text: "a\u2028b\u2029c" });
	const bytes = Buffer.from(`${record}\r\n{"x":"é"}\n{"tail":1}`, "utf8");
	const cut = bytes.indexOf(Buffer.from("é")) + 1; // split inside the 2-byte é
	const lines = [
		...splitter.push(bytes.subarray(0, cut)),
		...splitter.push(bytes.subarray(cut)),
		...splitter.finish(),
	];
	assert.deepEqual(lines, [record, '{"x":"é"}', '{"tail":1}']);
	assert.equal(JSON.parse(lines[0]).text, "a\u2028b\u2029c");
});

test("complete-read (live): started → usage → read tool_call → deltas → usage → completed", async () => {
	const { events, terminal, normalizer } = await normalize("complete-read");
	assert.deepEqual(
		events.map((event) => event.type),
		[
			"started",
			"usage",
			"tool_call",
			"tool_call",
			"message_delta",
			"message_delta",
			"usage",
			"completed",
		],
	);
	const [running, done] = events.filter((event) => event.type === "tool_call");
	assert.deepEqual(
		[running.name, running.kind, running.status, running.input],
		["read", "read", "running", { path: "notes.txt" }],
	);
	assert.equal(done.status, "completed");
	assert.equal(done.callId, running.callId);
	assert.equal(done.output, "alpha bravo charlie\n");
	assert.match(terminal.finalText, /bravo/u);
	assert.equal(
		events
			.filter((event) => event.type === "message_delta")
			.map((event) => event.text)
			.join(""),
		terminal.finalText,
	);
	// Pi computes cost from its catalog: estimated, never "reported".
	for (const usage of events.filter((event) => event.type === "usage")) {
		assert.equal(usage.source, "estimated");
		assert.ok(usage.cost > 0);
	}
	assert.equal(normalizer.provider, "google");
	assert.equal(normalizer.model, "gemini-2.5-flash-lite");
});

const NO_PROVIDER = "No API provider registered for api: example-messages";
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { total: 0 },
};

const SESSION = { type: "session", id: "s1" };
const SETTLED = { type: "agent_settled" };
const assistant = (errorMessage, usage = ZERO_USAGE) => ({
	type: "message_end",
	message: {
		role: "assistant",
		stopReason: errorMessage ? "error" : "stop",
		...(errorMessage ? { errorMessage } : {}),
		usage,
	},
});
/** One whole agent turn whose only assistant message ends like this. */
const turn = (...message) => [
	{ type: "turn_start" },
	assistant(...message),
	{ type: "turn_end" },
];

/** The zero usage an attempt with this stream and exit ends with, if any. */
function unsentUsage(records, exit = {}) {
	const normalizer = new PiEventNormalizer({ sessionId: null });
	for (const record of records)
		normalizer.line(
			typeof record === "string" ? record : JSON.stringify(record),
		);
	return normalizer.unsentUsage({
		exitCode: 0,
		signal: null,
		cancelled: false,
		stderr: "",
		...exit,
	});
}

test("unsent usage: zero only when Pi provably made no model request", async () => {
	const zero = {
		type: "usage",
		input: 0,
		output: 0,
		cached: 0,
		cacheWrite: 0,
		cost: 0,
		source: "estimated",
	};
	assert.deepEqual(validateExecEvent(zero), []);
	// Start-up errors before the agent turn (recorded transcripts); a rejected key or a quota error was a request.
	for (const [name, expected] of [
		["fail-auth-no-api-key", zero],
		["fail-config-model-not-found", zero],
		["fail-auth-openai-401", undefined],
		["fail-rate-limit-google-429", undefined],
		["fail-transient-google-500", undefined],
		["interrupted-live-sigterm", undefined],
		["complete-read", undefined],
	]) {
		const { normalizer } = await normalize(name);
		const { exitCode, signal, stderr } = await loadTranscript(name);
		const exit = { exitCode, signal, stderr, cancelled: false };
		assert.deepEqual(normalizer.unsentUsage(exit), expected, name);
	}
	const extension = {
		exitCode: 1,
		stderr: 'Error: Failed to load extension "/x/index.js": broken\n',
	};
	assert.deepEqual(unsentUsage([SESSION], extension), zero);
	assert.deepEqual(unsentUsage([], extension), zero);
	// Every turn failed before its request and the stream ended settled.
	const failed = [SESSION, ...turn(NO_PROVIDER), SETTLED];
	assert.deepEqual(unsentUsage(failed), zero);
	assert.deepEqual(
		unsentUsage([
			SESSION,
			...turn(
				"Sticky-balanced routing is waiting for current OAuth quota snapshots",
			),
			...turn(NO_PROVIDER),
			SETTLED,
		]),
		zero,
	);
	// Anything that may have been a request stays unknown.
	const spent = { ...ZERO_USAGE, input: 5, totalTokens: 5 };
	for (const turns of [
		[...turn(NO_PROVIDER), ...turn("fetch failed")],
		[...turn(undefined, spent), ...turn(NO_PROVIDER)],
		turn(NO_PROVIDER, spent),
		turn(`Upstream said: ${NO_PROVIDER}`),
		[{ type: "compaction_start" }, ...turn(NO_PROVIDER)],
	])
		assert.equal(unsentUsage([SESSION, ...turns, SETTLED]), undefined);
	for (const exit of [
		{ cancelled: true },
		{ signal: "SIGKILL", exitCode: null },
		{ oversizedLines: 1 },
	]) {
		assert.equal(unsentUsage(failed, exit), undefined);
		assert.equal(unsentUsage([], { ...extension, ...exit }), undefined);
	}
});

test("unsent usage: a missing, cut or unfinished stream is no proof of zero", () => {
	// No records: only a start-up error Pi printed proves that no turn ran.
	for (const exit of [
		{},
		{ exitCode: 1 },
		{ exitCode: 1, stderr: "Error: something else\n" },
		{ exitCode: 137, stderr: "No API key found for example\n" },
		{ exitCode: 143 },
	])
		for (const records of [[], [SESSION]])
			assert.equal(unsentUsage(records, exit), undefined);
	// A new turn after a pre-request error, then Pi exits in the middle of its answer.
	const next = [
		SESSION,
		...turn(NO_PROVIDER),
		{ type: "agent_start" },
		{ type: "turn_start" },
		{
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "half an answer" },
		},
	];
	for (const exitCode of [0, 1, 143])
		assert.equal(unsentUsage(next, { exitCode }), undefined);
	assert.equal(unsentUsage([...next, SETTLED]), undefined);
	// The stream stops before Pi settled, or has an unreadable line.
	assert.equal(unsentUsage([SESSION, ...turn(NO_PROVIDER)]), undefined);
	assert.equal(
		unsentUsage([SESSION, ...turn(NO_PROVIDER), "not json", SETTLED]),
		undefined,
	);
});

test("usage: zero cost is unknown (null, never 0); zero-token requests emit no usage", async () => {
	const { events } = await normalize("usage-unknown-faux");
	const usage = events.filter((event) => event.type === "usage");
	assert.equal(usage.length, 1);
	assert.equal(usage[0].cost, null);
	assert.equal(usage[0].source, "unknown");
	assert.ok(usage[0].input > 0);
	assert.equal(
		usageFromPi({
			input: 0,
			output: 0,
			cacheRead: 0,
			totalTokens: 0,
			cost: { total: 0 },
		}),
		undefined,
	);
	assert.deepEqual(
		usageFromPi({
			input: 5,
			output: 2,
			cacheRead: 3,
			cacheWrite: 1,
			totalTokens: 11,
			cost: { total: 0.25 },
		}),
		{
			type: "usage",
			input: 5,
			output: 2,
			cached: 3,
			cacheWrite: 1,
			cost: 0.25,
			source: "estimated",
		},
	);
});

test("MCP artifact tool (live): visible name, kind read, 20480-char delivery untouched by Pi", async () => {
	const { events, terminal } = await normalize("mcp-artifact-read");
	const done = events.find(
		(event) => event.type === "tool_call" && event.status === "completed",
	);
	assert.equal(done.name, "mcp__workflow_artifact__workflow_artifact");
	assert.equal(done.kind, "read");
	assert.equal(done.output.length, 20480);
	assert.doesNotMatch(done.output, /Warning: truncated output/u);
	assert.match(done.output, /deliveryUnverified|truncated/u);
	assert.equal(terminal.type, "completed");
});

test("web_search (live, pi-web-access): kind fetch, completed", async () => {
	const { events, terminal } = await normalize("web-search-live");
	const done = events.find(
		(event) => event.type === "tool_call" && event.status === "completed",
	);
	assert.equal(done.name, "web_search");
	assert.equal(done.kind, "fetch");
	assert.equal(terminal.type, "completed");
});

test("error table from real transcripts → failed.class", async () => {
	const cases = [
		["fail-auth-openai-401", "auth"],
		["fail-auth-no-api-key", "auth"],
		["fail-transient-google-500", "transient"],
		["fail-rate-limit-google-429", "rate_limit"],
		["fail-config-model-not-found", "config"],
		["fail-unknown-flag-conflict", "unknown"],
	];
	for (const [name, expected] of cases) {
		const { terminal } = await normalize(name);
		assert.equal(terminal.type, "failed", name);
		assert.equal(terminal.class, expected, `${name}: ${terminal.message}`);
		assert.equal(
			typeof terminal.raw.exitCode === "number" ||
				terminal.raw.exitCode === null,
			true,
		);
	}
	// Exit 0 with stopReason "error" is a failure (Pi exits 0 after a provider error).
	const auth = await loadTranscript("fail-auth-openai-401");
	assert.equal(auth.exitCode, 0);
});

test("interrupted runs: cancelled by request → class cancelled; unrequested SIGTERM exit → unknown", async () => {
	for (const name of ["interrupted-live-sigterm", "interrupted-faux-sigterm"]) {
		const requested = await normalize(name, { cancelled: true });
		assert.equal(requested.terminal.type, "failed");
		assert.equal(requested.terminal.class, "cancelled");
		const foreign = await normalize(name);
		assert.equal(foreign.terminal.class, "unknown");
	}
	const live = await normalize("interrupted-live-sigterm", { cancelled: true });
	assert.ok(live.events.some((event) => event.type === "message_delta"));
});

test("ownedSession rides on the terminal event; non-JSON lines are counted, never fatal", () => {
	const owned = { kind: "pi-session-dir", locator: "/tmp/x/sessions/s1" };
	const normalizer = new PiEventNormalizer({
		sessionId: "s1",
		ownedSession: owned,
	});
	assert.deepEqual(normalizer.started(), { type: "started", sessionId: "s1" });
	assert.deepEqual(normalizer.line("not json"), []);
	normalizer.line(
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stopReason: "stop",
			},
		}),
	);
	assert.deepEqual(
		normalizer.finish({
			exitCode: 0,
			signal: null,
			cancelled: false,
			stderr: "",
		}),
		{ type: "completed", finalText: "ok", ownedSession: owned },
	);
	assert.equal(normalizer.parseErrors, 1);
	const failing = new PiEventNormalizer({
		sessionId: null,
		ownedSession: owned,
	});
	const terminal = failing.finish({
		exitCode: 1,
		signal: null,
		cancelled: false,
		stderr: "boom",
	});
	assert.equal(terminal.type, "failed");
	assert.deepEqual(terminal.ownedSession, owned);
});

test("tool errors map to status failed; tool kinds follow the Pi mapping", () => {
	const normalizer = new PiEventNormalizer({ sessionId: null });
	const [event] = normalizer.line(
		JSON.stringify({
			type: "tool_execution_end",
			toolCallId: "c1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "exit 1" }] },
			isError: true,
		}),
	);
	assert.deepEqual(event, {
		type: "tool_call",
		name: "bash",
		kind: "execute",
		status: "failed",
		callId: "c1",
		output: "exit 1",
	});
	const kinds = Object.fromEntries(
		[
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"codemode",
			"tool_search",
			"mcp__x__y",
		].map((name) => [
			name,
			normalizer.line(
				JSON.stringify({
					type: "tool_execution_start",
					toolName: name,
					toolCallId: name,
				}),
			)[0].kind,
		]),
	);
	assert.deepEqual(kinds, {
		edit: "edit",
		write: "edit",
		grep: "search",
		find: "search",
		ls: "read",
		codemode: "execute",
		tool_search: "search",
		mcp__x__y: "other",
	});
});

test("error rules: every row classifies its own sample; unmatched text is unknown", () => {
	const samples = {
		context_length_exceeded: "permanent",
		'Model "x" not found. Use --list-models': "config",
		"Unknown option --foo": "config",
		"No API key found for mistral.": "auth",
		"No API provider registered for api: cortexkit-anthropic-messages":
			"config",
		"OpenAI API error (401): bad key": "auth",
		'{"code":429,"status":"RESOURCE_EXHAUSTED"}': "rate_limit",
		'{"code":500,"status":"Internal Server Error"}': "transient",
		"fetch failed": "transient",
		'503: {"message":"The model is busy. Retry shortly.","type":"server_error","code":"upstream_busy","retry_after_s":20}':
			"transient",
		'{"code":"overloaded"}': "transient",
		"The model failed mid-stream.": "transient",
		'400: {"message":"bad request","code":"invalid_request"}': "unknown",
		'401: {"message":"nope"}': "unknown",
		"segmentation fault in flux module": "unknown",
	};
	for (const [message, expected] of Object.entries(samples))
		assert.equal(classifyPiFailure(message, 1), expected, message);
	assert.ok(
		PI_ERROR_RULES.every((rule) =>
			["live", "offline", "source"].includes(rule.evidence),
		),
	);
	assert.ok(
		PI_ERROR_RULES.filter((rule) => rule.evidence === "live").length >= 4,
	);
});

test("unregistered extension provider api: config class (not retryable) with an actionable hint", () => {
	const message =
		"Error: No API provider registered for api: cortexkit-anthropic-messages";
	assert.equal(classifyPiFailure(message, 1), "config");
	assert.equal(isAutoRetryable("config"), false);
	const hinted = withPiFailureHint(message);
	assert.ok(hinted.startsWith(message));
	assert.match(hinted, /"cortexkit-anthropic-messages"/);
	assert.match(hinted, /docs\/executors\.md/);
	assert.equal(withPiFailureHint("fetch failed"), "fetch failed");
});

test("an extension follow-up turn after the answer does not replace it (pi-web-access content-ready)", () => {
	// Sequence of research-aw-1 task-13 (quality A/B 2026-11-02): notices while working, the answer,
	// then a `web-search-content-ready` notice with triggerTurn and a short reply to it.
	const assistant = (text, stopReason, extra = {}) =>
		JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: text ? [{ type: "text", text }] : [],
				stopReason,
				provider: "openai-codex",
				model: "gpt-6.1-sol",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { total: 0.001 },
				},
				...extra,
			},
		});
	const notice = JSON.stringify({
		type: "message_end",
		message: {
			role: "custom",
			customType: "web-search-content-ready",
			content:
				"Content fetched for 15/15 URLs [x]. Full page content now available.",
			display: true,
		},
	});
	const run = (lines) => {
		const normalizer = new PiEventNormalizer({ sessionId: null });
		const events = [normalizer.started()];
		for (const line of lines) events.push(...normalizer.line(line));
		events.push(
			normalizer.finish({
				exitCode: 0,
				signal: null,
				cancelled: false,
				stderr: "",
			}),
		);
		assert.deepEqual(validateEventSequence(events), []);
		return { normalizer, events, terminal: events.at(-1) };
	};
	const user = JSON.stringify({
		type: "message_end",
		message: { role: "user", content: "task" },
	});

	const late = run([
		user,
		notice,
		assistant("", "toolUse"),
		notice,
		assistant('<control>{"claims":[1,2,3]}</control>', "stop"),
		notice,
		assistant('<control>{"claims":[]}</control>', "stop"),
		JSON.stringify({ type: "agent_end", messages: [] }),
	]);
	assert.equal(late.terminal.type, "completed");
	assert.equal(
		late.terminal.finalText,
		'<control>{"claims":[1,2,3]}</control>',
	);
	assert.equal(late.normalizer.followUpTurns, 1);
	// The follow-up's tokens were spent and still count.
	assert.equal(late.events.filter((event) => event.type === "usage").length, 3);

	// A follow-up turn that fails does not fail the answered run.
	const failedLate = run([
		user,
		assistant("answer", "stop"),
		notice,
		assistant("", "error", { errorMessage: "rate limited" }),
	]);
	assert.equal(failedLate.terminal.type, "completed");
	assert.equal(failedLate.terminal.finalText, "answer");

	// Notices before the answer (while the worker is still working) change nothing.
	const early = run([
		user,
		notice,
		assistant("", "toolUse"),
		notice,
		assistant("final", "stop"),
	]);
	assert.equal(early.terminal.finalText, "final");
	assert.equal(early.normalizer.followUpTurns, 0);
});
