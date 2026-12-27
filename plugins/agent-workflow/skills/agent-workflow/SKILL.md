---
name: agent-workflow
description: Run, watch, stop, resume and report agent-workflow workflows (deep-review, deep-research, spec-review, impact-review or a dynamic workflow) through the agent-workflow MCP tools. Use when the user asks to run a workflow, to review/research/check something "with a workflow" or "with agent-workflow", to let agent-workflow pick the workflow for a task, to check, wait for, inspect, resume or stop a workflow run, to choose the executor, profile or permission mode of a run, or to manage saved profiles, notices, pruning or the environment check.
---

# agent-workflow

The `agent-workflow` MCP server (`agent-workflow-mcp`) runs multi-agent workflows whose workers are
coding-agent CLIs (Claude Code, Codex, Pi). A run takes minutes, so it is launched in the background
and watched with short wait calls. This skill is the call protocol; the server's own instructions
say the same.

## Tools

| Tool | Use |
|---|---|
| `workflow_list` | Find workflow names (`query?`, `offset?`, `limit?`). Never guess a name. |
| `workflow_run` | Launch a named workflow: `{workflow, task}` plus launch options. Returns the `runId` at once. |
| `workflow_dynamic` | Launch a spec-less dynamic workflow: `{task}` plus launch options. |
| `workflow_auto` | Classify the task once and immediately start the top recommendation without asking. Failure starts nothing. Use only when the user asks you to choose a workflow. |
| `workflow_wait` | Wait for a run (`runId`). **Leave `timeoutMs` out**: one call waits as long as this host allows (up to 30 min under Claude Code and the Codex plugin, else at most 45 s per call; the tool's description names the bound and, in Codex code mode, the `yield_time_ms` to give the cell). |
| `workflow_status` | List runs, or one run with `runId`. |
| `workflow_inspect` | Details of a run: `failures: true` for failed tasks, `results: true` for task results. |
| `workflow_logs` | Bounded, redacted tail of task output, stderr and executor events (`runId`, `task?`, `lines?`, `stream?`). |
| `workflow_stop` | Stop a run (`runId`). Cancelling a wait call does not stop the run. |
| `workflow_dashboard` | When the user wants to watch: start the local dashboard (`run?`: full run id) and open it in their browser after a consent dialog (URL dialog in Claude Code, form dialog in Codex); clients without dialogs get terminal instructions. Never changes a run or returns credentials. |
| `workflow_validate` | Check a workflow spec (`workflow`: name or spec path). |
| `workflow_check` | Launch preflight without a run (`workflow`, optional `executor`, `model`, `effort`, `profile`): says whether the run can start on that executor and why not — unknown tools, a model the executor cannot run, effort levels. No run, no model call. Use it when the user asks whether a workflow can run here, or after a refusal. |
| `workflow_resume` | Continue a failed, interrupted or blocked run (`runId`, `detach?` default true). **Starts model calls (cost)**: only when the user asks. |
| `workflow_supervise` | Start a background supervisor for a running run that nothing drives (`runId`). Starts model calls: only when the user asks. |
| `workflow_show` | A workflow spec (`ref`: name or path) or a run (`ref`: run id, `raw?`). |
| `workflow_roles` | Compiled role context of a workflow (`workflow`). |
| `workflow_agents` | The agent definitions agent-workflow finds. |
| `workflow_doctor` | Environment check: installed and logged-in executors, the default executor and why. No model call. |
| `workflow_notices` | Unfinished-run notices: `list` (default); `acknowledge` (`runId`, `state`, `reason`) and `clear` (`runId`) need the user's confirmation. |
| `workflow_prune` | Remove finished runs (`keep?`, `olderThanDays?`). A dry run unless `dryRun: false`, which needs the user's confirmation. |
| `workflow_profile` | Saved user profiles: `op` `list` (default) or `show`; `set`, `delete`, `default`, `clear-default` need the user's confirmation. |
| `workflow_project_settings` | Project-local workflow settings, including orphan keys: start with `list`, `show` or `inspect-recovery`. `clear-binding`, `reset`, `purge`, `clear-project` and `recover` need returned project/CAS tokens and user confirmation. Shared preferences and existing Runs stay unchanged. |

**Confirmed changes.** `workflow_prune` with `dryRun: false`, `workflow_profile` `set`/`delete`/
`default`/`clear-default`, `workflow_notices` `acknowledge`/`clear`, and changing
`workflow_project_settings` operations show the user a confirmation dialog first (MCP elicitation). Call them only when the user asked for that change. If the user
declines, nothing changes: do not retry. If the host cannot show the dialog, the tool refuses and
explain the refusal and ask them to use a client supporting confirmation dialogs (or the
dashboard where that operation exists). Do not invoke removed CLI commands or bypass consent.

Hosts prefix the names: with the Claude Code plugin they appear as
`mcp__plugin_agent-workflow_agent-workflow__<tool>`, with `claude mcp add agent-workflow` as
`mcp__agent-workflow__<tool>`, and in Codex as `mcp__agent_workflow__<tool>` (hyphen → underscore; in
Codex code mode they are functions inside an `exec` cell: `tools.mcp__agent_workflow__<tool>(…)`).
Use whichever form your tool list shows.

## Run protocol

1. If the workflow name is not certain, call `workflow_list` (with a `query` such as `review`) and
   pick from the result. If nothing fits, say so and offer `workflow_dynamic`. If the user asks
   agent-workflow to choose the workflow, call `workflow_auto {task}`: it classifies once and starts
   the top recommendation without asking. Classifier failure starts nothing. A launched result
   continues with step 3 (its `launch.runId`).
2. Call `workflow_run {workflow, task}` (or `workflow_dynamic {task}`). Write a self-contained `task`:
   scope, paths, exclusions and the expected output, in the user's words where possible. Pass
   declared workflow `inputs` only when the user asked for them (for example `{"depth": "quick"}`).
3. **Before waiting, tell the user the `runId` and the `Dashboard:` line from the launch result**
   — the token-free link is always there (the server auto-starts unless disabled or startup fails)
   and opens directly (no sign-in by default). If the user wants it opened for them, can't open it,
   or — on a dashboard started with `--auth` — it asks them to sign in, call `workflow_dashboard`:
   the user confirms in a dialog. People want the link first.
4. **When the launch result's next step says the result comes to this session by itself** (Claude
   Code with the plugin's completion monitor; an interactive Codex session, where agent-workflow
   queues the result into the thread), end your turn and do not call `workflow_wait`; the line
   `agent-workflow: workflow … finished — …` arrives as a notification or a queued message and wakes you: then tell the user the verdict, the `runId` and the link. Otherwise (print
   mode, other hosts): call `workflow_wait {runId}`. While the result says `stillRunning: true`, call `workflow_wait`
   again with the same `runId`, unless its next step says to end your turn (the result then comes to this session by itself, as above); between calls give the user at most a one-line progress note. Do not
   poll with shell `sleep`, and do not start other edits on files the run is reading.
   Exception: if no promised message has arrived when you are next active after the supervisor's stated runtime limit (runs with an unlimited loop are exempt), call `workflow_wait {runId}` to continue the run (for MCP, reuse the same `cwd` if supplied; for hook commands, call from the run's project root).
   Without such a next step you get **no completion push**: the run reports only through `workflow_wait`/`workflow_status`.
   If it is still running when you stop waiting (for example a long rate-limit backoff: the wait
   result then has `nextRetry` with the retry time and reason), tell the user the `runId`, what the
   run is waiting for (the retry time and reason, or its running tasks), that they can ask you
   again later for the result, and that they can follow it live using the dashboard link or check
   `agent-workflow status <runId>` in a terminal. A line containing `agent-workflow: workflow … finished — …` in a
   later turn's context (Claude Code prefixes it, for example `UserPromptSubmit hook success: `)
   comes from the private completion check run by the Claude Code plugin's
   prompt hook: tell the user, with the verdict and report path it names. A block headed
   `Unfinished agent-workflow run(s) in this project:` from the same hook lists failed or
   interrupted runs the user has not dismissed: before answering their message, tell them in one
   or two lines which runs and that you can inspect, resume or dismiss them; act only when asked
   (dismissing is `workflow_notices` `acknowledge` with the `[state …]` it shows).
5. `terminal: true`: the run finished. Quote the result preview and give the report paths verbatim
   (the `reportArtifacts`/paths the tool prints), plus the `Dashboard:` link when the result has one:
   it opens the run's report in the local dashboard, where the user can read the report and each
   agent's result. Do not paraphrase or re-summarize the report; read the report file only if the
   user wants details.
6. `actionRequired: true`: the run is blocked. Report the reason, call
   `workflow_inspect {runId, failures: true}` and tell the user that the run can be resumed after
   they fix the cause. Call `workflow_resume {runId}` only when the user asks (it starts new model
   calls), then continue with step 4.
7. A result headed `Workflow finished — verdict: X (report ready)` (`verdictGate: true`) finished
   with a non-passing domain verdict, for example `PARTIAL_REVIEW`: report the verdict, quote the
   preview and give the report path. Its status says `failed` only because the verdict did not pass
   the final gate; do not call it a workflow failure.
8. A failed or partial run otherwise: report status and the failed tasks from `workflow_inspect`; do
   not invent results for missing parts.

Runs are detached by default (`detach: true`): they keep running between calls and after the host
session ends. `workflow_status` finds them again later. A run launched with `detach: false` stops
progressing when the server process ends; `workflow_supervise {runId}` picks it up again (only when
the user asks).

## Launch options

- **Permission mode**: `free` is the default (workers run without approval prompts; stages that the
  workflow declares read-only stay read-only). Set `permissionMode: "safe"` only when the user asks
  for approvals or sandboxing.
- **Executor**: omit `executor` so the server uses the workflow profile or this host's default
  executor. Set `executor` (`"claude"`, `"codex"`, `"pi"`) only when the user names one ("run it on
  codex").
- **Profile**: set `profile` only when the user names one (a profile the workflow declares, or a saved
  user profile).
- **Model / effort**: set `model` or `effort` only on request; they override every stage.
- **allowUnverified**: never add capability keys on your own. If a launch is refused because a
  capability is unverified, show the refusal and ask the user.
- **forceNew**: only when the user wants a second identical run on purpose.
- **cwd**: omit it (the project root). If you launched with a `cwd`, pass the same `cwd` on every later
  call for that run.

## Errors

- `isError` with `outcome: "refused"`: the launch did not start (unavailable executor, capability
  refusal, duplicate run), or a confirmed change was declined or cannot be
  confirmed here (nothing changed). Explain the reason; do not retry with different options unless
  the user agrees.
- `Usage error:` text: fix the arguments (unknown workflow, bad input, bad `cwd`) and call again.
- Capability degradations are recorded and shown without confirmation. Security checks and refusals still apply.

## Without the MCP tools

The CLI has eight named commands: `list`, `status`, `dashboard`, `run`, `dynamic`,
`auto`, `stop`, and `resume`. `--help` and `--version` are flags.

Use the dashboard for live inspection, results, logs and its settings/cleanup controls. Richer
MCP operations are not all CLI actions; do not invent CLI equivalents. The exported host API
(`@agwab/agent-workflow/hosts/api`) retains programmatic handlers where an SDK integration is
appropriate. Never bypass an MCP confirmation refusal through an SDK call.
