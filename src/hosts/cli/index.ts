import { projectId, stateBase } from "../../core/state-location.js";
// Thin host-neutral CLI: parse flags, call one host API handler, and print text or JSON.
// Exit codes: 0 success/completed, 1 failed/blocked/interrupted/refused/timeout, 2 usage error.
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as dashboardSleep } from "node:timers/promises";
import {
	dashboardDiscoveryPath,
	acquireDashboardStartLock,
	DASHBOARD_PROTOCOL,
	readDashboardDiscovery,
	registerDashboardProject,
	shutdownDashboard,
	resetDashboardSession,
	detectAgentEnvironment,
	ensureDashboard,
	mintLaunchUrl,
	openInBrowser,
} from "../dashboard/discovery.js";
import { resolve } from "node:path";
import { agentWorkflowHome } from "../../core/home-dir.js";
import { startDashboardServer } from "../dashboard/server.js";
import { addWorkflowInputAssignment } from "../args.js";
import { isPublicCommand } from "../help.js";
import { cliLaunchCommand } from "../launch-capture.js";
import { createInterface } from "node:readline";

import {
	autoAction,
	formatHostError,
	HOST_WAIT_MAX_TIMEOUT_MS,
	type HostApiContext,
	type HostResult,
	HostUsageError,
	helpAction,
	type LaunchRequestBase,
	listWorkflowsAction,
	parseCapabilityList,
	parseDuration,
	parsePermissionMode,
	parseEffortLevel,
	registerTestExecutorFromEnv,
	resumeAction,
	runDynamicAction,
	runWorkflowAction,
	statusAction,
	stopAction,
	TestExecutorHookError,
	type WaitData,
	waitAction,
} from "../api.js";
import { observeRun } from "../runs.js";
import { findProjectRoot, runProject } from "../project-root.js";
import {
	CLI_SYNTAX,
	intValue,
	listRequest,
	type OptionSpec,
	onlyPositionals,
	type ParsedArgs,
	parseCommandArgs,
	statusRequest,
	stopRequest,
} from "../command-args.js";

// The Pi host and tests import these from the CLI module.
export {
	logsRequest,
	parseCommandArgs,
	parseRoleFlags,
	workflowPreferenceRequest,
} from "../command-args.js";

export const MODULE = "src/hosts/cli";

export interface CliIo {
	cwd: string;
	env: NodeJS.ProcessEnv;
	stdout: (text: string) => void;
	stderr: (text: string) => void;
	/** stdin and stdout are terminals: `run` may ask y/N. */
	isTTY: boolean;
	/** Ask one question; resolves with the typed line (WP29: `signal` closes an open question). */
	prompt?: (
		question: string,
		options?: { signal?: AbortSignal },
	) => Promise<string>;
	signal?: AbortSignal;
	/** Browser opener; explicit --open may run even without a TTY. */
	open?: (url: string) => boolean | Promise<boolean>;
	/** Bound of each underlying wait call (default and cap 45 s; tests use less). */
	waitSliceMs?: number;
	/** WP36: terminal height for `watch` (bounds the task rows). */
	rows?: number;
	/** 2026-11-05: `notify-check --follow` stops when this turns false (tests pass a fake). */
	parentAlive?: () => boolean;
	/** WP36: `watch` sleeps between frames (tests pass a fake). */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** WP36: clock of `watch`, `statusline` and `notify-check` (tests pass a fake). */
	now?: () => number;
}

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/**
 * One terminal question on `input`/`output` (the CLI passes stdin/stderr). Resolves with the typed
 * line, or "" at end of input or when `signal` aborts. Live bundle 5 (WP39): the answer is settled
 * before `rl.close()`, whose synchronous `close` event used to resolve "" first, so every y/N
 * typed on a real terminal
 * was read as no answer.
 */
export function readlinePrompt(
	input: NodeJS.ReadableStream,
	output: NodeJS.WritableStream,
): (question: string, options?: { signal?: AbortSignal }) => Promise<string> {
	return (question, options = {}) =>
		new Promise((resolveAnswer) => {
			const rl = createInterface({ input, output });
			let settled = false;
			const onAbort = () => rl.close();
			const settle = (answer: string) => {
				if (settled) return;
				settled = true;
				options.signal?.removeEventListener("abort", onAbort);
				resolveAnswer(answer);
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			rl.once("close", () => settle(""));
			rl.question(question, (answer) => {
				settle(answer);
				rl.close();
			});
		});
}

/**
 * WP39b (live bundle 5, O14): terminal questions open on this io. While one is open, foreground
 * progress output pauses (it was printed on the question's line); the newest progress line is
 * printed once the question is answered.
 */
/** Progress output to stderr. */
function progressOutput(io: CliIo, text: string): void {
	io.stderr(text);
}

function defaultPrompt(
	question: string,
	options: { signal?: AbortSignal } = {},
): Promise<string> {
	return readlinePrompt(process.stdin, process.stderr)(question, options);
}

export function processCliIo(): CliIo {
	return {
		cwd: process.cwd(),
		env: process.env,
		stdout: (text) => process.stdout.write(text),
		stderr: (text) => process.stderr.write(text),
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		prompt: defaultPrompt,
		...(process.stdout.rows ? { rows: process.stdout.rows } : {}),
	};
}

function packageVersion(): string {
	try {
		const raw = readFileSync(
			new URL("../../../package.json", import.meta.url),
			"utf8",
		);
		const version = (JSON.parse(raw) as { version?: unknown }).version;
		return typeof version === "string" ? version : "unknown";
	} catch {
		return "unknown";
	}
}

function only(parsed: ParsedArgs, count: number, usage: string): string[] {
	return onlyPositionals(parsed, count, usage, CLI_SYNTAX);
}

const LAUNCH_SPEC: OptionSpec = {
	flags: ["--detach", "--force-new", "--json", "--open"],
	values: [
		"--executor",
		"--profile",
		"--permission-mode",
		"--allow-unverified",
		"--model",
		"--effort",
		"--timeout",
	],
	repeatable: ["--input"],
};

type Emit = (result: HostResult<unknown>, exitCode?: number) => number;

/** Exit code of a handler result: still-running waits, unconfirmed stops and failed/refused outcomes are 1. */
export function exitCodeFor(result: HostResult<unknown>): number {
	const data = result.data as
		| { stillRunning?: unknown; pending?: unknown }
		| undefined;
	if (data?.stillRunning === true || data?.pending === true) return EXIT_FAILED;
	return result.ok ? EXIT_OK : EXIT_FAILED;
}

// The bin exits as soon as this command returns. An embedded caller supplying IO
// keeps its own process (including any in-memory executors) and scheduler.
type CliContext = HostApiContext & { standalone: boolean };

async function waitUntilSettled(
	ctx: CliContext,
	io: CliIo,
	runId: string,
	totalTimeoutMs: number | undefined,
	quiet: boolean,
): Promise<HostResult<WaitData>> {
	const deadline =
		totalTimeoutMs === undefined ? undefined : Date.now() + totalTimeoutMs;
	const wait =
		ctx.standalone && deadline !== undefined ? observeRun : waitAction;
	let lastProgress = "";
	const slice = Math.min(
		HOST_WAIT_MAX_TIMEOUT_MS,
		io.waitSliceMs ?? HOST_WAIT_MAX_TIMEOUT_MS,
	);
	while (true) {
		const remaining = deadline === undefined ? slice : deadline - Date.now();
		const waited = await wait(ctx, {
			runId,
			timeoutMs: Math.max(1_000, Math.min(slice, remaining)),
			...(io.signal ? { signal: io.signal } : {}),
			onProgress: (run) => {
				if (quiet) return;
				const line = `${run.runId}: ${run.taskSummary.completed}/${run.taskSummary.total} completed, ${run.taskSummary.running} running (${run.status})`;
				if (line === lastProgress) return;
				lastProgress = line;
				progressOutput(io, `${line}\n`);
			},
		});
		if (!waited.data.stillRunning) return waited;
		if (deadline !== undefined && Date.now() >= deadline) return waited;
		if (!quiet)
			progressOutput(
				io,
				`${runId}: still running after a ${waited.data.timeoutMs}ms wait; waiting again\n`,
			);
	}
}

async function launchCommand(
	command: "run" | "dynamic",
	argv: readonly string[],
	ctx: CliContext,
	io: CliIo,
	emit: Emit,
): Promise<number> {
	const parsed = parseCommandArgs(argv, LAUNCH_SPEC);
	const [workflow, ...taskWords] =
		command === "run" ? parsed.positionals : [undefined, ...parsed.positionals];
	if (command === "run" && !workflow)
		throw new HostUsageError(
			"Usage: agent-workflow run <workflow> <task...> [options]",
		);
	const task = taskWords.join(" ").trim();
	if (!task)
		throw new HostUsageError(
			command === "run"
				? 'Missing task. Usage: agent-workflow run <workflow> "<task>"'
				: 'Missing task. Usage: agent-workflow dynamic "<task>"',
		);
	const options = launchOptionsFromArgs(parsed, ctx);
	const request = {
		task,
		...options.request,
		// WP33: launch capture (redacted by the host API): the command line as typed.
		launchOrigin: {
			kind: "command" as const,
			text: cliLaunchCommand([command, ...argv]),
		},
	};
	const launched =
		command === "run"
			? await runWorkflowAction(ctx, { workflow: workflow!, ...request })
			: await runDynamicAction(ctx, request);
	return followLaunch(command, launched, launched.data, options, ctx, io, emit);
}

interface CliLaunchOptions {
	open: boolean;
	request: Omit<LaunchRequestBase, "task" | "launchOrigin">;
	json: boolean;
	detach: boolean;
	totalTimeoutMs: number | undefined;
}

function waitOptions(parsed: ParsedArgs, ctx: CliContext) {
	const detach = parsed.flags.has("--detach");
	const timeout = parsed.values.get("--timeout");
	const totalTimeoutMs =
		timeout === undefined ? undefined : parseDuration(timeout);
	if (detach && totalTimeoutMs !== undefined)
		throw new HostUsageError("--timeout cannot be combined with --detach");
	// With a deadline the supervisor must own the run from the first stage;
	// an in-process helper cannot be handed off midway through its side effects.
	return {
		detach,
		totalTimeoutMs,
		background: detach || (ctx.standalone && totalTimeoutMs !== undefined),
	};
}

/** The launch options shared by `run`, `dynamic` and `auto`. */
function launchOptionsFromArgs(
	parsed: ParsedArgs,
	ctx: CliContext,
): CliLaunchOptions {
	const json = parsed.flags.has("--json");
	const { detach, totalTimeoutMs, background } = waitOptions(parsed, ctx);
	const permission = parsed.values.get("--permission-mode");
	const allow = parsed.values.get("--allow-unverified");
	const effort = parsed.values.get("--effort");
	// WP12a: --input key=value (repeatable); typed against the spec's declared inputs at launch.
	const assignments = parsed.lists.get("--input") ?? [];
	const inputs: Record<string, string> = {};
	for (const assignment of assignments)
		addWorkflowInputAssignment(inputs, assignment);
	const request = {
		...(assignments.length > 0 ? { inputOverrides: inputs } : {}),
		...(parsed.values.has("--executor")
			? { executor: parsed.values.get("--executor")! }
			: {}),
		...(parsed.values.has("--profile")
			? { profile: parsed.values.get("--profile")! }
			: {}),
		...(permission ? { permissionMode: parsePermissionMode(permission) } : {}),
		...(allow
			? {
					allowUnverifiedCapabilities: parseCapabilityList(
						allow,
						"--allow-unverified",
					),
				}
			: {}),
		...(parsed.values.has("--model")
			? { model: parsed.values.get("--model")! }
			: {}),
		...(effort ? { effort: parseEffortLevel(effort) } : {}),
		...(background ? { detach: true } : {}),
		...(parsed.flags.has("--force-new") ? { forceNew: true } : {}),
	};
	return {
		request,
		json,
		detach,
		totalTimeoutMs,
		open: parsed.flags.has("--open"),
	};
}

/** Human output only: keep line feeds and tabs, not terminal control codes. */
function terminalText(text: string): string {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** After a launch: print it and, unless detached, wait in the foreground until it settles. */
async function followLaunch(
	command: "run" | "dynamic" | "auto",
	launched: HostResult<unknown>,
	data:
		| {
				runId?: string;
				status?: string;
				dashboard?: { url: string; port: number };
		  }
		| undefined,
	options: CliLaunchOptions,
	ctx: CliContext,
	io: CliIo,
	emit: Emit,
): Promise<number> {
	const { json, detach, totalTimeoutMs } = options;
	if (!json) io.stdout(`${terminalText(launched.text)}\n`);
	if (launched.ok && data?.runId) {
		const fromEnv = io.env.AGENT_WORKFLOW_DASHBOARD_OPEN === "1";
		if (
			!options.open &&
			fromEnv &&
			detectAgentEnvironment(io.env, ctx.host).detected
		) {
			// The launch text (stdout) already carries the token-free link when a dashboard runs;
			// the notice only explains why nothing opened.
			io.stderr(
				"Dashboard not opened (AI agent environment; pass --open to force).\n",
			);
		} else if (options.open || (fromEnv && io.isTTY)) {
			try {
				const dashboard = await ensureDashboard(ctx.cwd, io.env, {
					start: true,
				});
				if (!dashboard) throw new Error("dashboard unavailable");
				const url = await mintLaunchUrl(dashboard, {
					project: projectId(ctx.cwd),
					run: data.runId,
				});
				if (!(await (io.open ? io.open(url) : openInBrowser(url, io.env))))
					throw new Error("opener unavailable");
				// The launch text had no link when the dashboard was started just now; print the
				// token-free one so the terminal has it too.
				if (!data.dashboard && !json)
					io.stdout(
						`Dashboard: http://127.0.0.1:${dashboard.port}/?project=${projectId(ctx.cwd)}&run=${data.runId}\n`,
					);
			} catch {
				io.stderr(
					"Could not open the browser; use `agent-workflow dashboard --open` from a terminal.\n",
				);
			}
		}
	}
	if (!launched.ok || detach || data?.status !== "running" || !data.runId)
		return json ? emit(launched) : exitCodeFor(launched);
	if (!json)
		io.stderr(
			ctx.standalone && totalTimeoutMs !== undefined
				? `Waiting for ${data.runId} (Ctrl-C stops waiting; check with \`agent-workflow status ${data.runId}\`)\n`
				: `Waiting for ${data.runId} (Ctrl-C exits the foreground driver and kills any helper it is running; inspect with \`agent-workflow status ${data.runId}\`)\n`,
		);
	const waited = await waitUntilSettled(
		ctx,
		io,
		data.runId,
		totalTimeoutMs,
		json,
	);
	const final: HostResult<unknown> = {
		...waited,
		action: command,
		data: { ...(launched.data as object), wait: waited.data },
	};
	if (json) return emit(final, exitCodeFor(waited));
	io.stdout(`${terminalText(waited.text)}\n`);
	return exitCodeFor(waited);
}

/** Classify once and launch the top recommendation without prompting. */
async function autoCommand(
	argv: readonly string[],
	ctx: CliContext,
	io: CliIo,
	emit: Emit,
): Promise<number> {
	const parsed = parseCommandArgs(argv, LAUNCH_SPEC);
	const task = parsed.positionals.join(" ").trim();
	if (!task)
		throw new HostUsageError(
			'Missing task. Usage: agent-workflow auto "<task>"',
		);
	const options = launchOptionsFromArgs(parsed, ctx);
	const out = await autoAction(ctx, {
		task,
		...options.request,
		...(io.signal ? { signal: io.signal } : {}),
		launchOrigin: {
			kind: "command",
			text: cliLaunchCommand(["auto", ...argv]),
		},
	});
	return followLaunch("auto", out, out.data.launch, options, ctx, io, emit);
}

async function dispatch(
	command: string,
	argv: readonly string[],
	ctx: CliContext,
	io: CliIo,
	emit: Emit,
): Promise<number> {
	switch (command) {
		case "list":
			return emit(
				await listWorkflowsAction(ctx, listRequest(argv, CLI_SYNTAX)),
			);
		case "run":
		case "dynamic":
			return launchCommand(command, argv, ctx, io, emit);
		case "auto":
			return autoCommand(argv, ctx, io, emit);
		case "status":
			return emit(await statusAction(ctx, statusRequest(argv, CLI_SYNTAX)));
		case "resume": {
			const parsed = parseCommandArgs(argv, {
				flags: ["--json", "--detach"],
				values: ["--timeout"],
			});
			const [runId] = only(parsed, 1, "resume <run-id-or-prefix> [--detach]");
			const { detach, totalTimeoutMs, background } = waitOptions(parsed, ctx);
			const resumed = await resumeAction(ctx, {
				runId: runId!,
				recoverRunning: true,
				...(background ? { detach: true } : {}),
			});
			if (!resumed.ok || detach || resumed.data.status !== "running")
				return emit(resumed);
			if (!parsed.flags.has("--json"))
				io.stdout(`${terminalText(resumed.text)}\n`);
			const waited = await waitUntilSettled(
				ctx,
				io,
				resumed.data.runId,
				totalTimeoutMs,
				parsed.flags.has("--json"),
			);
			return emit(
				{
					...waited,
					action: "resume",
					data: { ...resumed.data, wait: waited.data },
				},
				exitCodeFor(waited),
			);
		}
		case "stop":
			return emit(await stopAction(ctx, stopRequest(argv, CLI_SYNTAX)));
		case "dashboard": {
			const parsed = parseCommandArgs(argv, {
				flags: [
					"--readonly",
					"--open",
					"--auth",
					"--detached",
					"--status",
					"--stop",
					"--reset-session",
				],
				values: ["--port", "--project"],
			});
			only(
				parsed,
				0,
				"dashboard [--port <n>] [--readonly] [--auth] [--open] [--detached | --status | --stop | --reset-session] [--project <dir>]",
			);
			const cwd = resolve(io.cwd, parsed.values.get("--project") ?? ".");
			const status = parsed.flags.has("--status");
			const stopping = parsed.flags.has("--stop");
			const resetting = parsed.flags.has("--reset-session");
			if (
				(status || stopping || resetting) &&
				(parsed.flags.size !== 1 || parsed.values.has("--port"))
			)
				throw new HostUsageError(
					"--status/--stop/--reset-session only accept --project",
				);
			const startLock = await acquireDashboardStartLock(
				io.env.AGENT_WORKFLOW_DASHBOARD_START_LOCK,
			);
			try {
				let existing = await readDashboardDiscovery(cwd);
				let takeoverPort: number | undefined;
				if (
					!status &&
					!stopping &&
					!resetting &&
					existing &&
					existing.protocol < DASHBOARD_PROTOCOL
				) {
					takeoverPort = existing.port;
					await shutdownDashboard(existing);
					const deadline = Date.now() + 5000;
					while (Date.now() < deadline && (await readDashboardDiscovery(cwd)))
						await dashboardSleep(50);
					existing = await readDashboardDiscovery(cwd);
				}
				if (status || stopping || resetting) {
					if (!existing && resetting) {
						await resetDashboardSession(cwd);
						io.stdout(
							"Dashboard session reset; --auth dashboards sign in again with agent-workflow dashboard --open.\n",
						);
						return EXIT_OK;
					}
					if (!existing) {
						io.stderr("No dashboard running.\n");
						return EXIT_FAILED;
					}
					if (status) {
						io.stdout(
							`Dashboard listening on 127.0.0.1:${existing.port} (pid ${existing.pid}, since ${existing.startedAt}, auth ${existing.auth ? "on" : "off"}${existing.detached && existing.idleExitAt ? `, idle exit in ${Math.max(0, Math.ceil((Date.parse(existing.idleExitAt) - (io.now?.() ?? Date.now())) / 60_000))}m` : ""})\n`,
						);
						return EXIT_OK;
					}
					try {
						await shutdownDashboard(existing);
					} catch {
						io.stderr("Could not stop the dashboard.\n");
						return EXIT_FAILED;
					}
					const deadline = Date.now() + 5000;
					while (
						existsSync(dashboardDiscoveryPath(cwd)) &&
						Date.now() < deadline
					)
						await dashboardSleep(50);
					if (existsSync(dashboardDiscoveryPath(cwd))) {
						io.stderr("Dashboard did not stop within 5 seconds.\n");
						return EXIT_FAILED;
					}
					if (resetting) {
						await resetDashboardSession(cwd);
						io.stdout(
							"Dashboard session reset; --auth dashboards sign in again with agent-workflow dashboard --open.\n",
						);
					} else io.stdout("Dashboard stopped.\n");
					return EXIT_OK;
				}
				if (
					existing &&
					!parsed.flags.has("--open") &&
					!parsed.flags.has("--readonly") &&
					!parsed.flags.has("--auth") &&
					!parsed.values.has("--port")
				) {
					await registerDashboardProject(cwd);
					if (existing.portReason) io.stderr(`${existing.portReason}\n`);
					io.stdout(
						`Dashboard: http://127.0.0.1:${existing.port}/?project=${projectId(cwd)}\n`,
					);
					return EXIT_OK;
				}
				if (
					existing &&
					parsed.flags.has("--open") &&
					!parsed.flags.has("--readonly") &&
					!parsed.flags.has("--auth") &&
					!parsed.flags.has("--detached") &&
					!parsed.values.has("--port")
				) {
					await registerDashboardProject(cwd);
					try {
						const url = await mintLaunchUrl(existing, {
							project: projectId(cwd),
						});
						if (!(await (io.open ? io.open(url) : openInBrowser(url, io.env))))
							throw new Error("opener unavailable");
					} catch {
						io.stderr(
							"Could not open the browser; use the printed dashboard URL.\n",
						);
						return EXIT_FAILED;
					}
					if (existing.portReason) io.stderr(`${existing.portReason}\n`);
					io.stdout(
						`Dashboard: http://127.0.0.1:${existing.port}/?project=${projectId(cwd)}\n`,
					);
					return EXIT_OK;
				}
				if (existing)
					throw new HostUsageError(
						"A dashboard is already running; use --open, --status or --stop",
					);
				const port =
					intValue(parsed.values.get("--port"), "--port") ?? takeoverPort;
				const idleExitMs = parsed.flags.has("--detached")
					? Number(io.env.AGENT_WORKFLOW_DASHBOARD_IDLE_MS ?? 7_200_000)
					: undefined;
				if (
					idleExitMs !== undefined &&
					(!Number.isSafeInteger(idleExitMs) || idleExitMs < 60_000)
				)
					throw new HostUsageError(
						"AGENT_WORKFLOW_DASHBOARD_IDLE_MS must be an integer of at least 60000",
					);
				let stop!: () => void;
				const stopped = new Promise<void>((done) => {
					stop = done;
				});
				// WP43d: sign-in is opt-in (`--auth`, or AGENT_WORKFLOW_DASHBOARD_AUTH=1 so that auto-started
				// dashboards inherit it).
				await registerDashboardProject(cwd);
				const dashboard = await startDashboardServer({
					cwd,
					idleExitMs,
					onIdleExit: stop,
					discovery: true,
					// Unit runs disable it so fake/shimmed CLIs are not probed behind a test's back.
					warmExecutorProbes:
						io.env.AGENT_WORKFLOW_DASHBOARD_WARM_PROBES !== "0",
					env: io.env,
					...(port === undefined ? {} : { port }),
					readonly: parsed.flags.has("--readonly"),
					auth:
						parsed.flags.has("--auth") ||
						io.env.AGENT_WORKFLOW_DASHBOARD_AUTH === "1",
					...(io.now ? { now: io.now } : {}),
				});
				await startLock.release();
				if (dashboard.portReason) io.stderr(`${dashboard.portReason}\n`);
				if (io.signal) {
					io.signal.addEventListener("abort", stop, { once: true });
					if (io.signal.aborted) stop();
				} else {
					process.once("SIGINT", stop);
					process.once("SIGTERM", stop);
				}
				try {
					io.stdout(
						parsed.flags.has("--detached")
							? `Dashboard listening on 127.0.0.1:${dashboard.port}\n`
							: `Dashboard: ${dashboard.url}${parsed.flags.has("--readonly") ? " (read-only)" : ""}\n`,
					);
					if (parsed.flags.has("--open")) {
						try {
							const url = await mintLaunchUrl(dashboard, {
								project: projectId(cwd),
							});
							if (
								!(await (io.open ? io.open(url) : openInBrowser(url, io.env)))
							)
								throw new Error("opener unavailable");
						} catch {
							io.stderr(
								"Could not open the browser; use the printed dashboard URL.\n",
							);
						}
					}
					await stopped;
					return EXIT_OK;
				} finally {
					io.signal?.removeEventListener("abort", stop);
					process.removeListener("SIGINT", stop);
					process.removeListener("SIGTERM", stop);
					await dashboard.close();
				}
			} finally {
				await startLock.release();
			}
		}
		default:
			throw new HostUsageError(
				`Unknown command "${command}". Run agent-workflow --help.`,
			);
	}
}

/** Run one CLI invocation; resolves with the process exit code. */
/**
 * 2026-11-06: run state and the dashboard live in the user directory, which a sandboxed shell (a
 * Codex model shell: workspace-write, no network) can neither write nor reach on 127.0.0.1. The raw
 * error (`EPERM: operation not permitted, fchmod`) names no path, so say where and what to do.
 */
function permissionHint(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code !== "EPERM" && code !== "EACCES" && code !== "EROFS") return "";
	return `\nagent-workflow keeps runs and the dashboard in ${agentWorkflowHome()}. If this runs in a sandboxed shell (for example a Codex model shell), run agent-workflow from a terminal, a hook or its MCP server instead, or allow writes to that directory.`;
}

export async function runAgentWorkflowCli(
	argv: readonly string[],
	suppliedIo?: CliIo,
): Promise<number> {
	let io = suppliedIo ?? processCliIo();
	const [command, ...rest] = argv;
	const separator = rest.indexOf("--");
	const options = separator < 0 ? rest : rest.slice(0, separator);
	const json = options.includes("--json");
	try {
		if (command === undefined || command === "--help" || command === "-h") {
			io.stdout(`${helpAction().text}\n`);
			return EXIT_OK;
		}
		if (command === "--version" || command === "-v") {
			io.stdout(`${packageVersion()}\n`);
			return EXIT_OK;
		}
		if (!isPublicCommand(command))
			throw new HostUsageError(
				`Unknown command "${command}". Run agent-workflow --help.`,
			);
		const projectRoot = findProjectRoot(io.cwd, io.env);
		const project = runProject(projectRoot, io.env);
		if (project !== resolve(io.cwd)) {
			io.stderr(
				project === projectRoot
					? `agent-workflow: project ${projectRoot} (the current directory is inside it; paths in a task are read from there)\n`
					: `agent-workflow: ${projectRoot} holds the user-level agent-workflow home, so it is not a project; workers run in ${project}; run state is stored under ${stateBase(project)}\n`,
			);
			io = { ...io, cwd: project };
		}
		if (options.includes("--help") || options.includes("-h")) {
			io.stdout(`${helpAction(command).text}\n`);
			return EXIT_OK;
		}
		const testExecutor = await registerTestExecutorFromEnv(io.env);
		if (testExecutor)
			io.stderr(
				`agent-workflow: test executor "${testExecutor}" registered from AGENT_WORKFLOW_TEST_EXECUTOR_MODULE (tests only)\n`,
			);
		// WP17: the terminal CLI's default executor is the first installed and logged-in of
		// pi → claude → codex (host "cli").
		const ctx: CliContext = {
			standalone: suppliedIo === undefined,
			cwd: io.cwd,
			env: io.env,
			host: "cli",
			// WP29: only a terminal can answer; detached launches/resumes never ask (host API).
		};
		const emit: Emit = (result, exitCode) => {
			if (json)
				io.stdout(
					`${JSON.stringify(
						{
							action: result.action,
							ok: result.ok,
							outcome: result.outcome,
							data: result.data,
						},
						null,
						2,
					)}\n`,
				);
			else io.stdout(`${json ? result.text : terminalText(result.text)}\n`);
			return exitCode ?? exitCodeFor(result);
		};
		return await dispatch(command, rest, ctx, io, emit);
	} catch (error) {
		const usage =
			error instanceof HostUsageError || error instanceof TestExecutorHookError;
		const message = `${formatHostError(error)}${permissionHint(error)}`;
		if (json)
			io.stdout(
				`${JSON.stringify(
					{
						action: command,
						ok: false,
						outcome: usage ? "usage" : "error",
						error: message,
					},
					null,
					2,
				)}\n`,
			);
		io.stderr(`${message}\n`);
		return usage ? EXIT_USAGE : EXIT_FAILED;
	}
}
