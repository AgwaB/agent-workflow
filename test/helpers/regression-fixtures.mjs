// Engine-replay regression fixtures (2026-11-10, owner: "리그레션 테스트를 대거 추가"; context-quality X5 step 3).
// A recorded run is frozen into one gzip JSON: every model task's raw outputs in attempt order (failed attempts
// first), the artifact reads it made, the project files of the run's cwd, the runtime task and profile, and the web
// pages its quote check read. test/regression/engine-replay.test.mjs replays it through the real engine with the
// fixture executor's `replay` option and compares the outcome with a golden file.
//
//   node test/helpers/regression-fixtures.mjs --capture <run dir> <name> [--user-tools <tools.json>]
//                                                                          freeze a recorded run
// 2026-12-08: with --user-tools, the registry the run used and every user-tool call its workers made (the
// receipts its web quote check reads) are frozen too; the replay registers the tools and re-emits the calls.
// The run's workflow inputs (`--input`) are kept as overrides of the bundled spec's input.
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REGRESSION_FIXTURES = join(REPO, "test", "fixtures", "regression");
export const REGRESSION_GOLDEN = join(REGRESSION_FIXTURES, "golden");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const SKIP = new Set([".agent-workflow", ".git", "node_modules"]);
const MAX_PROJECT_FILE_BYTES = 256 * 1024;
/** Stands for the run's working directory in recorded outputs; the replay executor puts the replay's cwd back. */
export const CWD_PLACEHOLDER = "{{AW_REPLAY_CWD}}";

/** Recorded text with the run's cwd (as written, its realpath, macOS /private form) replaced by the placeholder. */
function relocate(text, cwd) {
	const forms = new Set([cwd]);
	try {
		forms.add(realpathSync(cwd));
	} catch {}
	for (const form of [...forms]) {
		if (form.startsWith("/private/")) forms.add(form.slice("/private".length));
		else forms.add(`/private${form}`);
	}
	let out = text;
	for (const form of [...forms].sort((a, b) => b.length - a.length))
		out = out.split(form).join(CWD_PLACEHOLDER);
	return out;
}

function projectFiles(root, dir = root, out = {}) {
	for (const name of readdirSync(dir)) {
		if (SKIP.has(name)) continue;
		const path = join(dir, name);
		const info = statSync(path);
		if (info.isDirectory()) projectFiles(root, path, out);
		else if (info.isFile() && info.size <= MAX_PROJECT_FILE_BYTES)
			out[relative(root, path)] = readFileSync(path, "utf8");
	}
	return out;
}

/** Raw outputs of a task directory in attempt order: raw.invalid-attempt-1.md, …, then raw.md. */
function attemptsOf(taskDir) {
	const invalid = readdirSync(taskDir)
		.map((name) => /^raw\.invalid-attempt-(\d+)\.md$/.exec(name))
		.filter(Boolean)
		.sort((a, b) => Number(a[1]) - Number(b[1]))
		.map((match) => readFileSync(join(taskDir, match[0]), "utf8"));
	const final = existsSync(join(taskDir, "raw.md"))
		? [readFileSync(join(taskDir, "raw.md"), "utf8")]
		: [];
	return [...invalid, ...final];
}

function readsOf(taskDir) {
	const path = join(taskDir, "read-ledger.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.map(({ source, artifact, path, maxChars, maxItems }) => ({
			source,
			artifact,
			...(path === undefined ? {} : { path }),
			...(maxChars === undefined ? {} : { maxChars }),
			...(maxItems === undefined ? {} : { maxItems }),
		}));
}

/** Pages a support control names by body hash ({url, bodySha256, …}) whose body the run kept. */
function pagesOf(runDir, controls) {
	const pages = new Map();
	const walk = (value) => {
		if (Array.isArray(value)) value.forEach(walk);
		else if (value && typeof value === "object") {
			// A web quote result: {url, page: {finalUrl, status, contentType, bodySha256}}.
			const page = value.page;
			if (
				typeof value.url === "string" &&
				typeof page?.bodySha256 === "string" &&
				/^[0-9a-f]{64}$/.test(page.bodySha256)
			) {
				const body = join(runDir, "evidence", "pages", page.bodySha256);
				if (existsSync(body) && !pages.has(value.url))
					pages.set(value.url, {
						url: value.url,
						finalUrl: page.finalUrl ?? value.url,
						status: page.status ?? 200,
						contentType: page.contentType ?? "text/html",
						body: readFileSync(body).toString("base64"),
					});
			}
			Object.values(value).forEach(walk);
		}
	};
	controls.forEach(walk);
	return [...pages.values()];
}

/** The bundled spec a recorded run used, by its workflow name. */
function bundledSpecOf(name) {
	const bundle = name.startsWith("deep-research") ? "deep-research" : name;
	const dir = join(REPO, "workflows", bundle);
	const file = readdirSync(dir)
		.filter((entry) => entry === "spec.json" || entry.endsWith(".spec.json"))
		.find((entry) => readJson(join(dir, entry)).name === name);
	if (!file) throw new Error(`no bundled spec named ${name}`);
	return relative(REPO, join(dir, file));
}

/**
 * The spec a replay runs: the bundled spec of the run's workflow when there is one, else the run's own spec
 * frozen next to the fixtures (a scenario run of a spec that is not bundled).
 */
function replaySpecOf(runDir, run, name) {
	if (
		existsSync(
			join(
				REPO,
				"workflows",
				run.name.startsWith("deep-research") ? "deep-research" : run.name,
			),
		)
	)
		return bundledSpecOf(run.name);
	const frozen = join(REGRESSION_FIXTURES, "specs", `${name}.spec.json`);
	mkdirSync(dirname(frozen), { recursive: true });
	writeFileSync(frozen, readFileSync(join(runDir, "spec.json")));
	return relative(REPO, frozen);
}

const squash = (text) => text.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * A user tool may read pages with the user's logged-in browser, so its raw output never goes into a fixture: only
 * the first line (the source URL) and the lines a checked quote covers (the same words are already in the
 * recorded model outputs) are kept, which is what the web quote check needs from it.
 */
function minimizedUserToolOutput(output, quotes) {
	const lines = output.split("\n");
	// No page title (it can carry the account's notification count), no short line (counters, labels).
	const kept = lines.slice(1).filter((line) => {
		const text = squash(line);
		return (
			text.length >= 20 &&
			!/^title:/.test(text) &&
			quotes.some((quote) => quote.includes(text) || text.includes(quote))
		);
	});
	return [lines[0] ?? "", "", ...kept].join("\n");
}

/**
 * The user-tool calls each task's workers made, in order (completed calls only; input from the running event
 * when the completed one has none), from the run's worker attempts; outputs minimized (above).
 */
function userToolCallsOf(runDir, run, controls) {
	const quotes = controls
		.filter((control) => control?.schema === "deep-research-web-quote-check-v1")
		.flatMap((control) => control.results ?? [])
		.map((row) => (typeof row.quote === "string" ? squash(row.quote) : ""))
		.filter((quote) => quote.length >= 8);
	const names = new Set(Object.keys(run.userToolEvidence ?? {}));
	const calls = {};
	if (names.size === 0) return calls;
	const workerRuns = join(dirname(dirname(runDir)), "worker-runs", run.runId);
	for (const task of run.tasks) {
		const taskRoot = join(workerRuns, task.taskId);
		if (!existsSync(taskRoot)) continue;
		const list = [];
		for (const workerRun of readdirSync(taskRoot).sort()) {
			const attempts = join(taskRoot, workerRun, "attempts");
			if (!existsSync(attempts)) continue;
			for (const attempt of readdirSync(attempts).sort()) {
				const path = join(attempts, attempt, "exec-events.jsonl");
				if (!existsSync(path)) continue;
				const inputs = new Map();
				for (const line of readFileSync(path, "utf8").split("\n")) {
					if (!line.includes('"tool_call"')) continue;
					const event = JSON.parse(line);
					if (event.type !== "tool_call" || !names.has(event.name)) continue;
					if (event.input !== undefined) inputs.set(event.callId, event.input);
					if (event.status !== "completed" || typeof event.output !== "string")
						continue;
					list.push({
						name: event.name,
						input: event.input ?? inputs.get(event.callId) ?? null,
						output: minimizedUserToolOutput(event.output, quotes),
					});
				}
			}
		}
		if (list.length > 0) calls[task.specId] = list;
	}
	return calls;
}

/** The registry a replay installs: grants, MCP names and evidence as recorded; no local path or command. */
function replayRegistry(registry) {
	return {
		...registry,
		tools: Object.fromEntries(
			Object.entries(registry.tools ?? {}).map(([name, tool]) => [
				name,
				{ ...tool, command: "node", args: [`/replay/${name}.mjs`] },
			]),
		),
	};
}

export function captureRegressionFixture(runDir, name, options = {}) {
	const run = readJson(join(runDir, "run.json"));
	const compiled = readJson(join(runDir, "compiled.json"));
	const tasks = {};
	const controls = [];
	for (const task of run.tasks) {
		const dir = join(runDir, "tasks", task.taskId);
		if (!existsSync(dir)) continue;
		if (existsSync(join(dir, "control.json")))
			controls.push(readJson(join(dir, "control.json")));
		const attempts = attemptsOf(dir).map((text) => relocate(text, run.cwd));
		if (attempts.length === 0) continue;
		tasks[task.specId] = { attempts, reads: readsOf(dir) };
	}
	const userToolCalls = options.userTools
		? userToolCallsOf(runDir, run, controls)
		: {};
	for (const [specId, calls] of Object.entries(userToolCalls))
		if (tasks[specId] !== undefined) tasks[specId].userToolCalls = calls;
	const frozenSpec = readJson(join(runDir, "spec.json"));
	const fixture = {
		schema: "agent-workflow-regression-fixture-v1",
		name,
		source: {
			runId: run.runId,
			status: run.status,
			createdAt: run.createdAt,
			engine: run.codeRevisions?.engine ?? null,
			executor: run.executor?.id ?? null,
		},
		workflow: run.name,
		spec: replaySpecOf(runDir, run, name),
		task: compiled.task,
		...(frozenSpec.input !== undefined &&
		frozenSpec.input !== null &&
		typeof frozenSpec.input === "object"
			? { inputs: frozenSpec.input }
			: {}),
		...(options.userTools
			? { userTools: replayRegistry(readJson(options.userTools)) }
			: {}),
		profile: run.executionProfile?.name ?? null,
		files: projectFiles(run.cwd),
		tasks,
		pages: pagesOf(runDir, controls),
	};
	mkdirSync(REGRESSION_FIXTURES, { recursive: true });
	const path = join(REGRESSION_FIXTURES, `${name}.json.gz`);
	writeFileSync(path, gzipSync(JSON.stringify(fixture), { level: 9 }));
	return {
		path,
		tasks: Object.keys(tasks).length,
		pages: fixture.pages.length,
	};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [flag, runDir, name, ...rest] = process.argv.slice(2);
	const userTools =
		rest[0] === "--user-tools" && rest[1] ? resolve(rest[1]) : undefined;
	if (
		flag !== "--capture" ||
		!runDir ||
		!name ||
		(rest.length > 0 && !userTools)
	) {
		console.error(
			"usage: node test/helpers/regression-fixtures.mjs --capture <run dir> <name> [--user-tools <tools.json>]",
		);
		process.exit(2);
	}
	const result = captureRegressionFixture(resolve(runDir), name, {
		...(userTools ? { userTools } : {}),
	});
	console.log(
		`${result.path}: ${result.tasks} model tasks, ${result.pages} pages, ${(statSync(result.path).size / 1024).toFixed(0)} KB`,
	);
}
