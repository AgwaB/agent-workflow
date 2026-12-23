// agent-workflow 2026-11-01: what a worker's own web tools actually returned, as evidence receipts.
// Read from the attempts' normalized `exec-events.jsonl` (executor-neutral `tool_call` events; the
// `running` event carries the input, the terminal one the output). The tool's output form decides
// what a match in it proves:
// - page-text: the page content itself (Pi `fetch_content` of one URL, not in answer mode;
//   `get_search_content`, whose page is resolved from the same worker's `fetch_content` call by
//   responseId and urlIndex, see `readOnTargets`) — a quote found
//   here for the same URL is verified from the worker's own capture, no re-fetch needed;
// - summary: a model-written summary of the page (Claude `WebFetch`) — a quote found only here is
//   recorded as "in summary" and still needs the page;
// - search-results: titles/snippets (Pi `web_search`, Claude `WebSearch`) — recorded like summary.
// Codex web search events carry metadata only (no text) and yield no receipt. Normalized outputs
// are clipped (Pi 64 KiB), so a quote past the clip falls back to the engine re-fetch.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { workflowsRoot } from "./store.js";

export type WebReceiptForm = "page-text" | "summary" | "search-results";

export interface WebReceipt {
	readonly tool: string;
	readonly form: WebReceiptForm;
	/** Normalized keys of the URLs this output is about (see `receiptUrlKey`). */
	readonly targets: readonly string[];
	readonly text: string;
}

const TOOL_FORMS: Readonly<Record<string, WebReceiptForm>> = {
	fetch_content: "page-text",
	get_search_content: "page-text",
	// Antigravity: the page as Markdown (from its step file); a grounded search summary with links.
	read_url_content: "page-text",
	search_web: "search-results",
	WebFetch: "summary",
	web_search: "search-results",
	WebSearch: "search-results",
};

/**
 * host (no `www.`, lower case) + non-default port + path (no trailing slash) + query; no scheme or
 * fragment. A port names a different server, so it stays (astra review 2026-12-08, finding 8).
 */
export function receiptUrlKey(url: string): string {
	try {
		const parsed = new URL(url.trim());
		const path = parsed.pathname.replace(/\/+$/, "");
		const port = parsed.port === "" ? "" : `:${parsed.port}`;
		return `${parsed.hostname.toLowerCase().replace(/^www\./, "")}${port}${path}${parsed.search}`;
	} catch {
		return url.trim().toLowerCase();
	}
}

function urlsOf(input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const record = input as Record<string, unknown>;
	const out: string[] = [];
	if (typeof record.url === "string") out.push(record.url);
	if (typeof record.Url === "string") out.push(record.Url);
	if (Array.isArray(record.urls))
		for (const url of record.urls) if (typeof url === "string") out.push(url);
	return out;
}

function urlsInText(text: string): string[] {
	return [...text.matchAll(/https?:\/\/[^\s)"'<>\]]+/g)].map((match) =>
		match[0].replace(/[.,;]+$/, ""),
	);
}

/**
 * What one call's output is (pi-web-access `web-tool-core.ts`): `fetch_content` of one URL returns
 * that page's text, but for several URLs it lists titles and sizes only, and with `mode: "answer"`
 * it returns a model-written answer. Neither is page text for any one URL; taking them as such let
 * a quote from one page verify another (quality A/B 2026-11-02 review finding).
 */
function callForm(
	name: string,
	form: WebReceiptForm,
	input: unknown,
	urls: readonly string[],
): WebReceiptForm {
	if (name !== "fetch_content" || form !== "page-text") return form;
	const mode =
		input && typeof input === "object"
			? (input as Record<string, unknown>).mode
			: undefined;
	if (mode === "answer") return "summary";
	if (urls.length > 1) return "search-results";
	return form;
}

/**
 * The URLs of a Pi `fetch_content` call in pi-web-access's stored order (its fetch-params.ts:
 * trimmed, non-empty `urls` without duplicates, else the one `url`); `urlIndex` counts in this
 * order.
 */
function fetchUrlList(input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const record = input as Record<string, unknown>;
	const trimmed = (value: unknown): string[] =>
		typeof value === "string" && value.trim() !== "" ? [value.trim()] : [];
	const urls = Array.isArray(record.urls)
		? [...new Set(record.urls.flatMap(trimmed))]
		: [];
	return urls.length > 0 ? urls : trimmed(record.url);
}

/**
 * The responseId a `fetch_content` output names in pi-web-access's own trailer
 * (`get_search_content({ responseId: "…", … })` or `stored as responseId "…"`); undefined when it
 * names none or more than one.
 */
function fetchResponseId(text: string): string | undefined {
	const ids = new Set(
		[
			...text.matchAll(
				/(?:\(\{ responseId: |stored as responseId )"([A-Za-z0-9_-]+)"/g,
			),
		].map((match) => match[1] as string),
	);
	return ids.size === 1 ? [...ids][0] : undefined;
}

/**
 * 2026-12-24: the page a `get_search_content` call read. Its input names the stored fetch
 * (`responseId`) and usually only `urlIndex`, not the URL. The URL is taken from the same task's
 * `fetch_content` call that stored that responseId: `urls[urlIndex]`, or the one URL when the
 * call omits urlIndex. An explicit `url` is pi-web-access's own lookup key and is used as given.
 * Anything else (a search responseId, an unknown id, an index out of range) has no target, so a
 * quote found there verifies no page.
 */
function readOnTargets(
	input: unknown,
	fetched: ReadonlyMap<string, readonly string[]>,
): string[] {
	if (!input || typeof input !== "object") return [];
	const record = input as Record<string, unknown>;
	if (typeof record.url === "string") return [record.url];
	if (typeof record.responseId !== "string") return [];
	const urls = fetched.get(record.responseId);
	if (urls === undefined) return [];
	if (record.urlIndex === undefined)
		return urls.length === 1 ? [urls[0] as string] : [];
	const index = record.urlIndex;
	return typeof index === "number" &&
		Number.isInteger(index) &&
		index >= 0 &&
		index < urls.length
		? [urls[index] as string]
		: [];
}

function outputText(output: unknown): string {
	if (typeof output === "string") return output;
	return "";
}

const MAX_TASK_TEXT = 32 * 1024 * 1024;

/** Receipts from every attempt of one workflow task (empty when nothing was recorded). */
export async function readTaskWebReceipts(
	cwd: string,
	runId: string,
	taskId: string,
	/** 2026-12-07: forms of the run's user tools by MCP name (`run.userToolEvidence`). */
	userToolForms: Readonly<Record<string, WebReceiptForm>> = {},
): Promise<WebReceipt[]> {
	const taskRoot = join(
		dirname(workflowsRoot(cwd)),
		"worker-runs",
		runId,
		taskId,
	);
	const receipts: WebReceipt[] = [];
	let total = 0;
	const attempts: string[] = [];
	for (const workerRun of await readdir(taskRoot).catch(() => [])) {
		const attemptsRoot = join(taskRoot, workerRun, "attempts");
		for (const attempt of await readdir(attemptsRoot).catch(() => []))
			attempts.push(
				await readFile(
					join(attemptsRoot, attempt, "exec-events.jsonl"),
					"utf8",
				).catch(() => ""),
			);
	}
	// responseId → URLs of the task's own `fetch_content` calls (a resumed attempt reads the
	// session's stored pages, so the map spans the task's attempts). An id seen for two different
	// URL lists is dropped: its page cannot be identified.
	const fetched = new Map<string, readonly string[]>();
	const conflicting = new Set<string>();
	for (const raw of attempts) {
		const inputs = new Map<string, unknown>();
		for (const line of raw.split("\n")) {
			if (!line.includes('"fetch_content"')) continue;
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (event.type !== "tool_call" || event.name !== "fetch_content")
				continue;
			const callId = typeof event.callId === "string" ? event.callId : "";
			if (event.input !== undefined && callId) inputs.set(callId, event.input);
			if (event.status !== "completed") continue;
			const id = fetchResponseId(outputText(event.output));
			const urls = fetchUrlList(event.input ?? inputs.get(callId));
			if (id === undefined || urls.length === 0) continue;
			const known = fetched.get(id);
			if (known !== undefined && known.join("\n") !== urls.join("\n"))
				conflicting.add(id);
			fetched.set(id, urls);
		}
	}
	for (const id of conflicting) fetched.delete(id);
	for (const raw of attempts) {
		const inputs = new Map<string, unknown>();
		for (const line of raw.split("\n")) {
			if (!line.includes('"tool_call"')) continue;
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const name = typeof event.name === "string" ? event.name : "";
			const form =
				TOOL_FORMS[name] ??
				(Object.hasOwn(userToolForms, name) ? userToolForms[name] : undefined);
			if (event.type !== "tool_call" || form === undefined) continue;
			const callId = typeof event.callId === "string" ? event.callId : "";
			if (event.input !== undefined && callId) inputs.set(callId, event.input);
			if (event.status !== "completed") continue;
			const text = outputText(event.output);
			if (text === "" || total + text.length > MAX_TASK_TEXT) continue;
			total += text.length;
			const input = event.input ?? inputs.get(callId);
			const targets =
				form === "search-results"
					? urlsInText(text)
					: name === "get_search_content"
						? readOnTargets(input, fetched)
						: urlsOf(input);
			receipts.push({
				tool: name,
				// A user tool's page text is one page's text only when the call names one URL.
				form:
					TOOL_FORMS[name] === undefined
						? form === "page-text" && targets.length > 1
							? "search-results"
							: form
						: callForm(name, form, input, targets),
				targets: [...new Set(targets.map(receiptUrlKey))],
				text,
			});
		}
	}
	return receipts;
}
