# `agent-workflow` CLI

The CLI needs no Pi packages. It shares [host API handlers](extending.md#host-api) with the MCP server
and Pi host.

```sh
npm install @agwab/agent-workflow      # provides the agent-workflow bin
npx agent-workflow --help
```

**Project directory.** The CLI works on the nearest enclosing project: walking up from the current
directory, the first directory with a `.agent-workflow/` or a `.git` (never the one that holds the
user-level `~/.agent-workflow`), else the current directory. Its `workflows/` and `.agent-workflow/workflows/` are searched; runs are recorded
in its [state directory](usage.md#where-run-state-lives). Workers run in the project, so paths in a task are read from the project root.
When that is not the current directory the CLI says so on stderr ("agent-workflow: project <dir> (the
current directory is inside it …)"). To make a subdirectory its own project, create
`.agent-workflow/` in it. The directory that holds the user-level `~/.agent-workflow` (usually ~) is
never a project, in the CLI, the MCP server and the Pi host alike: runs started there are recorded in
`~/.agent-workflow/home-runs` and their workers run in it (the CLI says so on stderr). The MCP server and the Pi host otherwise use the directory their host gives them; a
workflow name that only an enclosing project has then fails with "not found in <dir>; the project
<ancestor> has it — … run from <ancestor> (or pass the spec path)".

**Contents:** [Commands](#commands) · [Launch options](#launch-options-run-dynamic) · [Dashboard](#dashboard) · [Exit codes](#exit-codes) · [Environment](#environment) · [Examples](#examples)

## Commands

There are exactly eight named actions. Shell `--help`, `-h` and `--version` remain available;
there is no `help` subcommand. Use `<action> --help` for action-specific help.

| Command | What it does |
|---|---|
| `list [--query T] [--offset N] [--limit N]` | Discover workflows from project-shared, project-private, user and bundled roots. Pi's directories are not read. `--limit` (1–20) pages bounded output. |
| `status [run]` | Top-level runs, newest first, or one run with its tasks. |
| `dashboard [--port N] [--readonly] [--auth] [--open] [--project DIR]` | The user-level localhost dashboard: progress, results, logs, settings, cleanup and run controls. |
| `run <workflow> <task…>` | Start exactly the named workflow and wait in the foreground until it settles. |
| `dynamic <task…>` | Start a spec-less direct dynamic run; same launch options as `run`. |
| `auto <task…>` | Classify once and start the top recommendation without asking; same launch options as `run`. |
| `stop <run>` | Durable stop intent; cancel workers and wait up to 15 s for confirmation. |
| `resume <run> [--detach] [--timeout D]` | Reset failed, interrupted and resumable blocked tasks, then continue foreground or detached. |

A run argument accepts an id or an unambiguous prefix. Pi exposes these eight named actions
through `/aw`; bare `/aw` and `/aw <run-id-or-prefix>` open its TUI run board.

The [dashboard](hosts.md#dashboard), [MCP tools](hosts.md#tools) and
[host API](extending.md#host-api) retain richer inspection, authoring, settings and maintenance
capabilities. See [SDK authoring](extending.md#workflow-authoring-through-the-sdk) for generation and rehearsal; these are not
additional public CLI commands. Plugin hooks and detached execution use private helpers, not
user-invoked CLI actions.

## Launch options (`run`, `dynamic`)

These options also apply to `auto`.

| Option | Meaning |
|---|---|
| `--executor <id>` | Executor for this run: `pi`, `codex`, `claude` (or a registered id). Highest precedence. |
| `--profile <name>` | A profile the workflow declares (`executionProfiles`), else a saved user profile with that name, else a built-in preset (`codex`, `codex-high`, `claude`, `mixed`). Without it: the workflow's saved preference profile, if any. |
| `--permission-mode free\|safe` | Approvals and sandbox (`docs/usage.md#permission-modes`). Default `free`. |
| `--allow-unverified <a,b>` | Accept these `unverified` executor capabilities, e.g. `contextIsolation`. |
| `--model <id>` | Model override for every stage. |
| `--effort <level>` | Effort override: `off minimal low medium high xhigh max ultra`. Each executor and model gets the nearest level it supports, the lower one on a tie (Codex `ultra` on Luna → `max`; Claude/Pi `ultra` → `max`; Codex `off`/`minimal` → `low`), and preflight text says so. It does not reach a stage with [`pinEffort`](usage.md#stage-model) (deep-research's `retranslate`). |
| `--input <key=value>` | Set a workflow input the spec declares (repeatable; `--input=key=value` also works). Typed like the declared default: string as is, number, `true`/`false`, JSON for arrays, objects and `null`. An undeclared key, a wrong type, a repeated key or a missing `=` is a usage error (exit 2, nothing starts). Declared inputs reach prompts only as a `# Workflow Input` block, never as `${input.x}` ([details](usage.md#workflow-inputs---input-keyvalue)). Example: `--input depth=quick`. |
| `--open` | Open the run's dashboard in the browser, even in an agent environment. |
| `--detach` | After preflight, hand off all stages to a background supervisor (log in `<run dir>/supervise.log`) and return the run id without waiting for any stage. |
| `--force-new` | Start a new run although an identical launch (same workflow, task, inputs and options) is still active; without it, the guard prints that run (`outcome: "existing"`, exit 0) and, in the foreground, waits for it. Applies to `--detach` too. |
| `--timeout <d>` | Stop waiting after `d` (`30000`, `30s`, `5m`, `1h`). The run continues. Not with `--detach`. |
| `--json` | Print one JSON object `{action, ok, outcome, data}` (for `run`/`resume` without `--detach`, `data.wait` holds the final wait result; `ok` and `outcome` describe that wait, while the rest of `data`, including `status` and `taskSummary`, is the launch snapshot, so read the final state from `data.wait`). |

The task is every remaining positional word. Put `--` before task text that starts with `--`:
`agent-workflow run deep-review -- --literal text`.

### Precedence

Project-local executor/model/effort intent adds the layers described in [Project-local workflow settings](usage.md#project-local-workflow-settings); the following describes the shared baseline without that intent.

Executor and permission mode: **run flag > workflow-declared profile > saved user profile >
default** (mode `free`; executor: below). Without `--profile` a launch uses the workflow's saved
preference profile, else its `defaultExecutionProfile` if it declares one, else the default
saved user profile. The precedence holds field by field: a workflow-declared profile
that does not set the executor, the permission mode or `strictCapabilities` takes them from the
default saved user profile. For roles: per stage, each of executor, model and effort
comes from the highest layer that has a value for that stage — run flag > per-workflow preference
roles > workflow-declared profile > saved user profile > default ([usage.md](usage.md#roles-presets-and-mixed-runs)).

**Default executor.** When nothing above selects one, the CLI uses the **first installed and
logged-in** of `pi` → `claude` → `codex`. Each candidate is checked with its adapter's probe (version
and login status commands, no model call): it must be installed and its login not `missing` or
`expired`. A candidate with a *verified* login (auth `ok`) wins over an earlier
one whose login is `unknown`, so the order is walked until the first verified one (Pi with unknown
auth + Claude logged in → Claude). Only when none is verified does the first usable `unknown`
candidate win; the launch text then says its login could not be verified and how to log
in or pick `--executor`. Pi's readiness signal needs no model call and no credential read by the
engine: `pi --list-models` lists only models whose provider has configured auth in Pi (non-empty →
`ok`, empty → `missing`). The run records `executor.source: "installed-default"`, `executor.host: "cli"` and the
probed candidates. Hosts with their own CLI default to it instead (`host-default`): the Pi host →
`pi`, Claude Code → `claude`, Codex → `codex`. An explicit choice is never second-guessed. When
nothing is usable the launch is refused before any run record:

```text
Not started: no executor is usable: agent-workflow needs one of pi, claude, codex installed and logged in (checked in this order). The run was not started.
  - pi: not installed; install: see docs/usage.md#executors, check with `pi --version`
  - claude: installed (2.1.310), not logged in (auth missing); log in: run `claude auth login`
  - codex: installed (0.159.2), not logged in (auth missing); log in: run `codex login`
Then start the run again, or choose one explicitly with --executor <id>. MCP `workflow_doctor` shows the details.
```

A chosen executor that is not installed or not logged in is refused the same way
(`EXECUTOR_NOT_INSTALLED` names the install command, `EXECUTOR_AUTH_NOT_READY` the login command).
A run that mixes executors (roles) probes all of them first and names every one it cannot use,
with the stages that use it, in one refusal; nothing starts.
Probe results that are usable are reused within one process for 60 s.

### Capability preview

Every launch prints the short preflight (`Capability check (<executor>@<version>, <n> stages,
permission mode: …): …`, then each warning once with the stages it affects; the full per-stage
preview is in the run record and `--json`). Tools, models and effort the executor cannot provide
are refused before anything starts; model and effort names are rewritten to the executor's form
(see [preflight](usage.md#preflight-capability-tools-models-and-effort)). A refusal starts nothing: the command prints `Not started: …` and exits 1.

Degradations are always recorded and shown, never confirmed. Refusals still start nothing.

### Foreground and background runs

With `--timeout`, the CLI hands execution to a background supervisor and waits for the result.
The deadline or Ctrl-C ends only the wait. Check progress with `status <id>`; use `stop <id>` to stop the run.

Without `--detach` or `--timeout`, the CLI drives the run in bounded 45 s waits and prints
progress to stderr. Ctrl-C exits the foreground driver. Durable workers can continue, but an
in-process helper running in the CLI dies with it. The next scheduler fails that helper closed
without replaying its side effects. Use `status <id>` to inspect the run, MCP `workflow_supervise {runId}` to
drive unfinished work without a live supervisor, or `resume <id>` to explicitly retry a failed stage.
Use `--detach` to keep the driver and in-process helpers alive after the CLI exits. Check with
`status <id>` or observe live in the dashboard. Publishing the run and spawning its supervisor
are separate steps. If publication succeeds but the supervisor fails to start, use
MCP `workflow_supervise {runId}` to continue the published run.

### `auto`

`agent-workflow auto "<task>"` builds a local shortlist (at most 24), sends one tool-less
classifier request with your task and bounded candidate descriptions, and starts the top
recommendation without consent or choice prompts. There is no `--yes` launch option.
Classifier failure or no usable recommendation starts nothing; there is no local fallback.

The classifier uses `--executor`, else the saved user profile, else the first installed and
logged-in executor of Pi, Claude, Codex. Model/effort follow explicit options, the profile,
then executor defaults. Launches use normal profiles, duplicate guards, capability refusals
and foreground/detach behavior. Changed named specs return `stale`.

Launch metadata records candidates, recommendation, selection, classifier executor/model,
consent source `command`, and only the task's SHA-256. JSON phases: `classifier-unavailable` (no classifier executor resolved; nothing sent), `not-launched`
(the comparison ran or was cancelled and no workflow started; see `status`/`reason`, e.g. `no-fit`),
`stale` and `launched` (with `data.launch`).

### Stop confirmation

`stop` records a durable stop intent and waits up to 15 s for it to be applied. When this process can
take the run lease it applies the stop itself. When another supervisor (a detached one, or a Pi
session) owns the run, `stop` only confirms: a run that is already terminal with no stop intent left
has been stopped by that supervisor and counts as confirmed (exit 0, `data.pending: false`); a
repeated attempt never requests the stop again. Without a confirmation within 15 s `stop` prints
`Stop requested for <run>; the active supervisor has not confirmed it yet` and exits 1 with
`data.pending: true`; the intent stays durable.

## `dashboard`

```sh
agent-workflow dashboard [--port <n>] [--readonly] [--auth] [--open] [--detached | --status | --stop | --reset-session] [--project <dir>]
```

Serves all registered projects on **127.0.0.1 only**. Default port **7417**, then 7418–7426, then
an ephemeral port when occupied; output always gives the real URL and explains default-port fallback.
Explicit `--port` / `AGENT_WORKFLOW_DASHBOARD_PORT` (1–65535) is strict. With `AGENT_WORKFLOW_HOME` set,
reuse `<home>/dashboard-port` if free, else use an ephemeral port (never the default range automatically).
Prints `Dashboard: http://127.0.0.1:<port>/?project=<id>` once. **No
sign-in by default:** any browser on this computer opens it directly (loopback bind, `Host`
allowlist, same-origin/CSRF checks on every action; another local user or process could see runs
and press the controls — see [docs/hosts.md#dashboard](hosts.md#dashboard)). `--auth` (or
`AGENT_WORKFLOW_DASHBOARD_AUTH=1`, which auto-started dashboards inherit) turns sign-in on for
shared machines: the printed URL then carries a session token (`/?token=…`) that establishes the
browser session; the session persists across restarts in `<home>/dashboard-session` (`<home>` = `AGENT_WORKFLOW_HOME` or `~/.agent-workflow`)
(mode 0600), and browsers without it see a sign-in page with a one-click button. `--reset-session`
stops a running dashboard first, rotates that token and exits; every browser must sign in again. It
also works when no dashboard is running. `--readonly` adds a read-only badge and rejects all mutations on the server.
`--open` opens the dashboard in the browser (under `--auth` via a one-time sign-in URL: 60-second expiry, single use), including on pipes when explicitly requested; it reuses an existing dashboard. `--project` selects the opened view (an existing directory, default cwd), not the server scope.
The sidebar offers a project switcher and All projects overview; the last view is remembered. A project opens on its Overview; the Workflows, Run history and Executors views are deep-linkable with `?project=<id>&view=workflows|history|executors`. Executor health is user-level; workflow settings, run history and notices use the selected project. Shared profiles/preferences remain SDK/MCP-managed. Check starts no run and makes no model call. The Overview's clean-up Delete requires the digest of a fresh server preview; a changed preview returns 409 without deletion. See [Dashboard management](hosts.md#what-it-shows). Ctrl-C/SIGTERM stops the dashboard, never the runs; exit 0.
Invalid ports, occupied ports and non-directories exit 2. No `--json` mode.

`--detached` is the background-process mode: it prints only `Dashboard listening on 127.0.0.1:<port>`,
never a session token, and exits after 2 hours without SSE clients when no running/blocked run remains in any project. `AGENT_WORKFLOW_DASHBOARD_IDLE_MS` sets the interval in
milliseconds (minimum 60000; invalid values exit 2). Foreground servers never idle out. Discovery is written privately (0600) to
`<home>/dashboard.json` and removed on close, SIGINT or SIGTERM.
`--status` prints pid, port, start time and `auth on|off`, plus `idle exit in <m>m` for detached servers; `--stop` sends authenticated shutdown and waits up to 5 seconds for
cleanup. Both accept `--project` but manage the same user-level server, and exit 1 if none is running.
Discovery uses nonce HMAC identity before any credentials are sent, a private start lock and protocol-version takeover.
Per-project dashboard files are ignored. EPERM/EACCES bind errors do not retry; start from a terminal, hook or MCP server.
Bookmarks to 7417 may break if another program takes the port after idle exit.

`run`, `dynamic` and `auto` print a token-free `Dashboard: http://127.0.0.1:<port>/?project=<project-id>&run=<id>`
on every successful launch, starting a detached loopback server if needed (at most 3 seconds); the
link opens directly. A newly started server sets launch data `dashboard.started: true`; under
`AGENT_WORKFLOW_DASHBOARD_AUTH=1` the data also carries `dashboard.auth: true` and a newly started
server's line adds `· first time in this browser? agent-workflow dashboard --open`. Set `AGENT_WORKFLOW_DASHBOARD_AUTOSTART=0` to opt out;
worker roles, read-only contexts and failed launches never auto-start. When disabled or startup
fails, the line is `Dashboard: not running · agent-workflow dashboard --open`; dashboard failure
never fails the run. Auto-start does not open a browser. Opt in to opening after a successful launch:

```sh
agent-workflow run deep-review "Review this change" --open
```

`--open` ensures a dashboard runs (starts it detached when absent, waiting at most 3 seconds),
mints a one-time URL for the run and opens it. `AGENT_WORKFLOW_DASHBOARD_OPEN=1` does the same on
terminals only, but is suppressed when `CLAUDECODE`, `CODEX_SANDBOX`, `CODEX_THREAD_ID`,
`CURSOR_AGENT` or `AI_AGENT` is set, or the host is Pi/Codex/Claude Code. Suppression reports
"not opened: AI agent environment; pass --open to force". Explicit `--open` always overrides
agent and non-TTY suppression. Browser failures never fail the workflow.

Run/task state, bounded redacted logs, text reports and Stop / Resume / Approve / Reject use the
same host API as the Pi board. Live updates use SSE (default 1 s polls; environment
`AGENT_WORKFLOW_DASHBOARD_POLL_MS` accepts 500–10000, with a 1 s minimum effective interval).
Security and HTTP contract: [dashboard.md](hosts.md#dashboard).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success; a completed run (`run`, `resume`); a launched detached run |
| 1 | A failed, interrupted or blocked run; a refused launch; a run still running at `--timeout`; a stop not confirmed in 15 s; any other error |
| 2 | Usage error: unknown command or option, missing or invalid argument, misconfigured test-executor hook |

**Non-passing domain verdicts exit 1 (CI semantics).** A workflow whose final step reports a
non-passing verdict as `failed` (for example deep-review's `PARTIAL_REVIEW`, statusDetail
`support_declared_failed`) leaves the run `failed`, so foreground `run` exits 1 and a CI job fails. The
text still presents it as a finished run, not as a crash: `Workflow finished — verdict: PARTIAL_REVIEW
(report ready)`, the run status on its own line, the result preview and the report path; `--json`
has `data.verdict` and `data.verdictGate: true`. This applies only when the output task declared a
domain verdict *and* wrote its report inside the run directory; any other support failure is shown
as a failure. Passing verdicts (for example `NEEDS_WORK` and
`REVIEW_COMPLETE` in deep-review) complete the run and exit 0.

## Environment

See [environment variables](usage.md#environment-variables) for configuration and defaults.

### Test-executor hook (tests only)

End-to-end tests (for example the packed-install test) run workflows without a real agent CLI by
registering a test executor:

```sh
AGENT_WORKFLOW_TEST_EXECUTOR_MODULE=/abs/path/test-executor.mjs \
AGENT_WORKFLOW_TEST_EXECUTOR_ACK=test-only \
agent-workflow run wf.json "task" --executor test-fake
```

The module exports `testExecutorDescriptor` (an `ExecutorDescriptor`) and, as its descriptor module,
`createExecutor(config)`. Guards: the ack variable must be exactly `test-only` (otherwise the CLI
refuses every command with exit 2), the path must be absolute, and the id must start with `test-`, so
it can never replace `pi`, `codex` or `claude`. It is only registered, never the default: a run must
name it with `--executor`. Each command that registers it prints a warning to stderr.

## Examples

```sh
agent-workflow list
agent-workflow run deep-review "review src/hosts for error handling" --executor claude
agent-workflow run spec-review "check docs/spec.md" --executor codex --permission-mode safe
agent-workflow run deep-research "state of X" --input depth=quick
id=$(agent-workflow run deep-research "state of X" --detach --json | jq -r .data.runId)
agent-workflow status "$id"
agent-workflow dashboard --open
agent-workflow stop "$id" && agent-workflow resume "$id" --detach
```
