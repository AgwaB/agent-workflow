// Private process entry for plugin hooks and detached supervisors, not a public CLI.
import { resolve } from "node:path";
import { readRunRecord } from "../../core/store.js";
import {
	formatHostError,
	type HostApiContext,
	HostUsageError,
	parseSuperviseArgs,
	registerTestExecutorFromEnv,
	superviseAction,
	TestExecutorHookError,
} from "../api.js";
import { parseCommandArgs } from "../command-args.js";
import { runHostCommandHook } from "../host-command.js";
import {
	assertNotifyStampName,
	isHostSessionId,
	notifyCheck,
	runSettledStateSeen,
} from "../notify-check.js";
import {
	findProjectRoot,
	runProject,
	SUPERVISOR_PROJECT_FROM_CWD_ENV,
} from "../project-root.js";
import {
	type CliIo,
	EXIT_FAILED,
	EXIT_OK,
	EXIT_USAGE,
	exitCodeFor,
	processCliIo,
} from "./index.js";

export async function runServiceProcess(
	args: readonly string[],
	io: CliIo = processCliIo(),
): Promise<number> {
	const [command, ...argv] = args;
	if (command === "host-command") {
		const host = argv[1];
		if (
			argv.length !== 2 ||
			argv[0] !== "--host" ||
			(host !== "claude-code" && host !== "codex")
		)
			return EXIT_OK;
		return runHostCommandHook(host, io);
	}
	if (command !== "supervise" && command !== "notify-check") return EXIT_USAGE;
	try {
		const cwd =
			command === "supervise" && io.env[SUPERVISOR_PROJECT_FROM_CWD_ENV] === "1"
				? resolve(io.cwd)
				: runProject(findProjectRoot(io.cwd, io.env), io.env);
		io = { ...io, cwd };
		const ctx: HostApiContext = { cwd, env: io.env, host: "cli" };
		await registerTestExecutorFromEnv(io.env);
		return await dispatchService(command, argv, ctx, io);
	} catch (error) {
		io.stderr(`${formatHostError(error)}\n`);
		return error instanceof HostUsageError ||
			error instanceof TestExecutorHookError
			? EXIT_USAGE
			: EXIT_FAILED;
	}
}

async function dispatchService(
	command: "supervise" | "notify-check",
	argv: readonly string[],
	ctx: HostApiContext,
	io: CliIo,
): Promise<number> {
	switch (command) {
		case "notify-check": {
			const parsed = parseCommandArgs(argv, {
				flags: ["--json", "--follow", "--hook"],
				values: ["--host", "--interval", "--stamp", "--run", "--session"],
			});
			if (parsed.positionals.length)
				throw new HostUsageError("Unexpected notification arguments");
			// 2026-11-12: --hook prints the prompt hook's JSON when there is an unfinished-run reminder.
			const hook = parsed.flags.has("--hook");
			if (hook && (parsed.flags.has("--json") || parsed.flags.has("--follow")))
				throw new HostUsageError(
					"--hook cannot be combined with --json or --follow",
				);
			// 2026-11-05: one run only; with --follow, exit once it has settled (a Claude Code Monitor
			// started for one launch: its line wakes the session, then the monitor ends).
			const runFilter = parsed.values.get("--run");
			// 2026-11-05: the Claude Code plugin's completion monitor (its session's runs only).
			const session = parsed.values.get("--session");
			if (session !== undefined && !isHostSessionId(session))
				throw new HostUsageError(
					`invalid --session ${JSON.stringify(session)}`,
				);
			// WP42: the prompt hook's idle stamp, written by the check itself (contained writer).
			const stamp = parsed.values.get("--stamp");
			if (stamp !== undefined) {
				try {
					assertNotifyStampName(stamp);
				} catch (error) {
					throw new HostUsageError(
						error instanceof Error ? error.message : String(error),
					);
				}
			}
			const host = parsed.values.get("--host") ?? "cli";
			if (!["cli", "claude-code", "codex", "generic", "pi"].includes(host))
				throw new HostUsageError(
					`Unknown --host "${host}" (cli, claude-code, codex, generic, pi)`,
				);
			const follow = parsed.flags.has("--follow");
			if (follow && parsed.flags.has("--json"))
				throw new HostUsageError("--follow cannot be combined with --json");
			const interval = parsed.values.get("--interval");
			if (interval !== undefined && !follow)
				throw new HostUsageError("--interval needs --follow");
			if (stamp !== undefined && follow)
				throw new HostUsageError("--stamp cannot be combined with --follow");
			const seconds = interval === undefined ? 5 : Number(interval);
			if (!/^\d+$/.test(interval ?? "5") || seconds < 1 || seconds > 60)
				throw new HostUsageError(
					"--interval takes whole seconds between 1 and 60",
				);
			const check = () =>
				notifyCheck(io.cwd, {
					host: host as NonNullable<HostApiContext["host"]>,
					env: io.env,
					...(io.now ? { now: io.now() } : {}),
					...(stamp !== undefined ? { stamp } : {}),
					...(runFilter !== undefined ? { runId: runFilter } : {}),
					...(session !== undefined ? { session } : {}),
					...(hook ? { hook } : {}),
				});
			if (follow && runFilter !== undefined) {
				const run = await readRunRecord(io.cwd, runFilter).catch(
					() => undefined,
				);
				if (!run) throw new HostUsageError(`no run ${runFilter} in ${io.cwd}`);
			}
			if (follow) {
				// WP36: a long-lived feed (for example a Claude Code plugin monitor, whose output lines
				// reach the session as notifications): one line per newly settled run.
				const sleep =
					io.sleep ??
					((ms: number, signal?: AbortSignal) =>
						new Promise<void>((done) => {
							const timer = setTimeout(done, ms);
							signal?.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									done();
								},
								{ once: true },
							);
						}));
				// 2026-11-05 (live: a Claude Code session killed with SIGKILL left its completion monitor
				// running under launchd, polling forever): stop when the process that started the
				// follower is gone (the kernel reparents an orphan, so process.ppid changes).
				const parent = process.ppid;
				const parentAlive =
					io.parentAlive ?? (() => parent <= 1 || process.ppid === parent);
				while (!io.signal?.aborted && parentAlive()) {
					const checked = await check().catch(() => undefined);
					if (checked?.text) io.stdout(`${checked.text}\n`);
					if (
						runFilter !== undefined &&
						(checked?.data.notifications.length ||
							(await runSettledStateSeen(io.cwd, runFilter)))
					)
						return EXIT_OK;
					await sleep(seconds * 1000, io.signal);
				}
				return EXIT_OK;
			}
			const checked = await check();
			if (parsed.flags.has("--json"))
				io.stdout(
					`${JSON.stringify({ action: "notify-check", ok: true, outcome: "success", data: checked.data }, null, 2)}\n`,
				);
			// Nothing to report prints nothing (a hook adds stdout to the model's context).
			else if (checked.text) io.stdout(`${checked.text}\n`);
			return EXIT_OK;
		}
		case "supervise": {
			const options = parseSuperviseArgs(argv);
			const supervised = await superviseAction(ctx, {
				...(options.runRef ? { runId: options.runRef } : { all: true }),
				pollMs: options.pollMs,
				...(options.maxRuntimeExplicit
					? { maxRuntimeMs: options.maxRuntimeMs }
					: {}),
				onLog: (line) =>
					io.stdout(`[supervise ${new Date().toISOString()}] ${line}\n`),
				...(io.signal ? { signal: io.signal } : {}),
			});
			return exitCodeFor(supervised);
		}
	}
}
