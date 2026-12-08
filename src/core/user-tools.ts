// agent-workflow 2026-12-07 (owner "아 좋음"): tools the user registers on this machine as stdio MCP
// servers, so a workflow can use a local capability (for example a logged-in browser reader) that
// agent-workflow does not ship. The registry lives in `$AGENT_WORKFLOW_HOME/user-tools/v1/tools.json`:
//
//   { "schema": "agent-workflow-user-tools-v1",
//     "tools": { "browser_read": { "command": "node", "args": ["/abs/server.mjs"],
//                                  "evidence": "page-text",
//                                  "addTo": [{ "workflow": "deep-research", "alongside": "fetch_content" }] } } }
//
// A registered name may appear in a spec's `tools`; `addTo` also adds it, at compile time, to every
// model stage of the named workflow that already has `alongside`. The engine starts the tool's server
// for each task that has the tool (one injected MCP server per tool, named after it) and never sends
// the name as a native executor tool. Registered tools must only read: they are classified read-only.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { WORKFLOW_TOOL_NAMES } from "../sdk/tools.js";
import { mcpPrefixedToolName } from "./artifact-tool-names.js";
import { agentWorkflowHome, displayPathUnderHome } from "./home-dir.js";
import type { PermissionMode } from "../sdk/permission.js";
import { workflowTaskReadOnly } from "./tool-policy.js";
import type {
	CompiledLoopStageRecord,
	CompiledTask,
	CompiledToolProvider,
	CompiledWorkflow,
	WorkflowRunRecord,
} from "./types.js";

export const USER_TOOLS_SCHEMA = "agent-workflow-user-tools-v1" as const;

/** What a tool's output is to the web quote check (`evidence-receipts.ts`). */
export const USER_TOOL_EVIDENCE_FORMS = [
	"page-text",
	"summary",
	"search-results",
] as const;
export type UserToolEvidence = (typeof USER_TOOL_EVIDENCE_FORMS)[number];

export interface UserToolAddRule {
	/** Workflow spec `name` the rule applies to. */
	readonly workflow: string;
	/** The tool is added to the workflow's model stages that already have this tool. */
	readonly alongside: string;
}

export interface UserTool {
	readonly name: string;
	readonly command: string;
	readonly args: readonly string[];
	/** Tool name the MCP server serves (default: the registered name). */
	readonly mcpTool: string;
	readonly evidence?: UserToolEvidence;
	readonly addTo: readonly UserToolAddRule[];
}

export interface UserToolRegistry {
	readonly path: string;
	readonly tools: ReadonlyMap<string, UserTool>;
}

/** A registry that exists but cannot be used; launches that would use it are refused. */
export class UserToolsError extends Error {
	constructor(
		readonly path: string,
		message: string,
	) {
		super(`${path}: ${message}`);
		this.name = "UserToolsError";
	}
}

const NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/u;
const MCP_TOOL_PATTERN = /^[A-Za-z0-9_]{1,64}$/u;
const ENTRY_KEYS = new Set(["command", "args", "mcpTool", "evidence", "addTo"]);
const RULE_KEYS = new Set(["workflow", "alongside"]);

export function userToolsPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentWorkflowHome(env), "user-tools", "v1", "tools.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate registry text; throws `UserToolsError` naming the field. */
export function parseUserTools(text: string, path: string): UserToolRegistry {
	let document: unknown;
	try {
		document = JSON.parse(text);
	} catch (error) {
		throw new UserToolsError(
			path,
			`not valid JSON (${(error as Error).message})`,
		);
	}
	if (!isPlainObject(document))
		throw new UserToolsError(path, "must be a JSON object");
	for (const key of Object.keys(document))
		if (key !== "schema" && key !== "tools")
			throw new UserToolsError(path, `unknown field ${key}`);
	if (document.schema !== USER_TOOLS_SCHEMA)
		throw new UserToolsError(path, `schema must be "${USER_TOOLS_SCHEMA}"`);
	if (!isPlainObject(document.tools))
		throw new UserToolsError(
			path,
			"tools must be an object keyed by tool name",
		);
	const tools = new Map<string, UserTool>();
	for (const [name, raw] of Object.entries(document.tools)) {
		const at = `tools.${name}`;
		if (!NAME_PATTERN.test(name))
			throw new UserToolsError(
				path,
				`${at}: a tool name is 1-40 lower-case letters, digits or _ and starts with a letter`,
			);
		if ((WORKFLOW_TOOL_NAMES as readonly string[]).includes(name))
			throw new UserToolsError(
				path,
				`${at}: ${name} is a built-in workflow tool and cannot be registered`,
			);
		if (!isPlainObject(raw))
			throw new UserToolsError(path, `${at} must be an object`);
		for (const key of Object.keys(raw))
			if (!ENTRY_KEYS.has(key))
				throw new UserToolsError(path, `${at}: unknown field ${key}`);
		if (typeof raw.command !== "string" || raw.command.trim() === "")
			throw new UserToolsError(
				path,
				`${at}.command must be a non-empty string`,
			);
		// The server starts in the task's directory (a project checkout): a relative program path would
		// run whatever that checkout has there.
		if (raw.command.includes("/") && !isAbsolute(raw.command))
			throw new UserToolsError(
				path,
				`${at}.command must be a program name found on PATH or an absolute path`,
			);
		// An explicit `null` is a wrong type, not an omitted field (astra review, finding 10).
		const args = raw.args === undefined ? [] : raw.args;
		if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string"))
			throw new UserToolsError(path, `${at}.args must be an array of strings`);
		const mcpTool = raw.mcpTool === undefined ? name : raw.mcpTool;
		if (typeof mcpTool !== "string" || !MCP_TOOL_PATTERN.test(mcpTool))
			throw new UserToolsError(
				path,
				`${at}.mcpTool must be 1-64 letters, digits or _`,
			);
		const evidence = raw.evidence;
		if (
			evidence !== undefined &&
			!(USER_TOOL_EVIDENCE_FORMS as readonly unknown[]).includes(evidence)
		)
			throw new UserToolsError(
				path,
				`${at}.evidence must be one of ${USER_TOOL_EVIDENCE_FORMS.join(", ")}`,
			);
		const rules = raw.addTo === undefined ? [] : raw.addTo;
		if (!Array.isArray(rules))
			throw new UserToolsError(path, `${at}.addTo must be an array`);
		const addTo: UserToolAddRule[] = rules.map((rule, index) => {
			const ruleAt = `${at}.addTo[${index}]`;
			if (!isPlainObject(rule))
				throw new UserToolsError(path, `${ruleAt} must be an object`);
			for (const key of Object.keys(rule))
				if (!RULE_KEYS.has(key))
					throw new UserToolsError(path, `${ruleAt}: unknown field ${key}`);
			if (typeof rule.workflow !== "string" || rule.workflow.trim() === "")
				throw new UserToolsError(
					path,
					`${ruleAt}.workflow must be a workflow name`,
				);
			if (typeof rule.alongside !== "string" || rule.alongside.trim() === "")
				throw new UserToolsError(
					path,
					`${ruleAt}.alongside must be a tool name`,
				);
			return { workflow: rule.workflow, alongside: rule.alongside };
		});
		tools.set(name, {
			name,
			command: raw.command,
			args: [...(args as string[])],
			mcpTool,
			...(evidence === undefined
				? {}
				: { evidence: evidence as UserToolEvidence }),
			addTo,
		});
	}
	// Workers and evidence see `mcp__<name>__<mcpTool>`; two tools must never render the same name
	// (for example `a` + `b__c` and `a__b` + `c`), or one tool's evidence form would apply to the other.
	const rendered = new Map<string, string>();
	for (const tool of tools.values()) {
		const mcpName = mcpPrefixedToolName(tool.name, tool.mcpTool);
		const other = rendered.get(mcpName);
		if (other !== undefined)
			throw new UserToolsError(
				path,
				`tools.${tool.name}: its MCP tool name ${mcpName} is also the name of tools.${other}; rename one of them`,
			);
		rendered.set(mcpName, tool.name);
	}
	return { path, tools };
}

/** The user's registry, or undefined when the file does not exist. */
export async function loadUserTools(
	options: { readonly path?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<UserToolRegistry | undefined> {
	const path = options.path ?? userToolsPath(options.env);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new UserToolsError(
			path,
			`cannot be read (${(error as Error).message})`,
		);
	}
	return parseUserTools(text, path);
}

/** sha256 of the registry file's bytes, or undefined when there is none (the duplicate-launch identity). */
export async function userToolsDigest(
	options: { readonly path?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<string | undefined> {
	const path = options.path ?? userToolsPath(options.env);
	try {
		return createHash("sha256")
			.update(await readFile(path))
			.digest("hex");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		// Unreadable: the launch reports it when it loads the registry; never the same identity.
		return `unreadable:${(error as NodeJS.ErrnoException).code ?? "error"}`;
	}
}

/** The compiled provider of a registered tool: read-only, served by its own MCP server. */
export function userToolProvider(tool: UserTool): CompiledToolProvider {
	return {
		classification: "read-only",
		mcpServer: { name: tool.name, command: tool.command, args: [...tool.args] },
		userTool: {
			mcpTool: tool.mcpTool,
			...(tool.evidence === undefined ? {} : { evidence: tool.evidence }),
		},
	};
}

/**
 * Tools a stage of `workflowName` gets from the registry: the registered names it already selected,
 * plus the `addTo` tools whose `alongside` it has. Returns the added names separately.
 */
export function userToolsForStage(
	registry: UserToolRegistry | undefined,
	workflowName: string,
	tools: readonly string[] | undefined,
): { readonly registered: string[]; readonly added: string[] } {
	if (registry === undefined || tools === undefined)
		return { registered: [], added: [] };
	const registered = tools.filter((tool) => registry.tools.has(tool));
	const added: string[] = [];
	for (const tool of registry.tools.values())
		if (
			!tools.includes(tool.name) &&
			tool.addTo.some(
				(rule) =>
					rule.workflow === workflowName && tools.includes(rule.alongside),
			)
		)
			added.push(tool.name);
	return { registered, added };
}

/** The registry as a dynamic stage keeps it for its generated workers (frozen in the compiled run). */
export function dynamicUserToolSnapshot(
	registry: UserToolRegistry | undefined,
	workflowName: string,
):
	| Record<string, { provider: CompiledToolProvider; alongside: string[] }>
	| undefined {
	if (registry === undefined || registry.tools.size === 0) return undefined;
	return Object.fromEntries(
		[...registry.tools.values()].map((tool) => [
			tool.name,
			{
				provider: userToolProvider(tool),
				alongside: tool.addTo
					.filter((rule) => rule.workflow === workflowName)
					.map((rule) => rule.alongside),
			},
		]),
	);
}

/**
 * User tools a generated worker with `tools` gets from its dynamic stage's snapshot: the registered
 * names it requested, plus the tools added alongside one it has.
 */
export function generatedUserTools(
	snapshot:
		| Readonly<
				Record<string, { provider: CompiledToolProvider; alongside: string[] }>
		  >
		| undefined,
	tools: readonly string[] | undefined,
): { readonly registered: string[]; readonly added: string[] } {
	if (snapshot === undefined || tools === undefined)
		return { registered: [], added: [] };
	const registered = tools.filter((tool) => Object.hasOwn(snapshot, tool));
	const added = Object.entries(snapshot)
		.filter(
			([name, entry]) =>
				!tools.includes(name) &&
				entry.alongside.some((tool) => tools.includes(tool)),
		)
		.map(([name]) => name);
	return { registered, added };
}

/** Names of tools a task gets through an injected user-tool MCP server (never sent as native tools). */
export function userToolNames(
	providers: Readonly<Record<string, CompiledToolProvider>> | undefined,
): string[] {
	return Object.entries(providers ?? {})
		.filter(([, provider]) => provider.userTool !== undefined)
		.map(([name]) => name);
}

/** The task's tools the executor itself provides: its tools without the user tools (served by MCP). */
export function executorToolNames(
	task: Pick<CompiledTask, "runtime">,
): string[] {
	const user = userToolNames(task.runtime.toolProviders);
	return (task.runtime.tools ?? []).filter((tool) => !user.includes(tool));
}

/**
 * Every compiled task that can carry user tools: planned tasks, loop child and exhaustion templates, and
 * dynamic stages (for their workers). Collected by object, not id: a loop child may share its id with a
 * root stage (astra review, finding 2).
 */
export function userToolTasks(
	compiled: Pick<CompiledWorkflow, "tasks" | "stages">,
): CompiledTask[] {
	const tasks = new Set<CompiledTask>(compiled.tasks);
	for (const stage of compiled.stages ?? []) {
		if ((stage as { type?: unknown }).type !== "loop") continue;
		const loop = stage as CompiledLoopStageRecord;
		for (const template of loop.childTemplates ?? []) tasks.add(template);
		if (loop.onExhausted?.template !== undefined)
			tasks.add(loop.onExhausted.template);
	}
	return [...tasks];
}

/** One preview/record notice naming every stage that got a user tool, or undefined when none did. */
export function userToolNotice(
	tasks: readonly CompiledTask[],
	registry: UserToolRegistry,
): string | undefined {
	const stagesByTool = new Map<string, string[]>();
	for (const task of tasks)
		for (const [name, provider] of Object.entries(
			task.runtime.toolProviders ?? {},
		))
			if (provider.userTool !== undefined)
				stagesByTool.set(name, [...(stagesByTool.get(name) ?? []), task.id]);
	const generatedBy = tasks
		.filter((task) => task.dynamic?.userTools !== undefined)
		.map((task) => task.id);
	if (stagesByTool.size === 0 && generatedBy.length === 0) return undefined;
	const uses = [
		...[...stagesByTool].map(
			([tool, stages]) => `${tool} on ${stages.join(", ")}`,
		),
		...(generatedBy.length === 0
			? []
			: [
					`${[...registry.tools.keys()].join(", ")} for workers ${generatedBy.join(", ")} generate${generatedBy.length === 1 ? "s" : ""} when requested or added alongside`,
				]),
	].join("; ");
	return `user tools (${displayPathUnderHome(registry.path)}): ${uses}; each runs as its own MCP server`;
}

/**
 * The run's user tools that declare `evidence`, keyed by MCP tool name (what workers' events show),
 * with the registered tool each belongs to (its server is named after it).
 */
export function userToolEvidenceForms(
	tasks: readonly CompiledTask[],
): Record<string, { tool: string; form: UserToolEvidence }> | undefined {
	const forms: Record<string, { tool: string; form: UserToolEvidence }> = {};
	for (const task of tasks)
		for (const provider of [
			...Object.values(task.runtime.toolProviders ?? {}),
			...Object.values(task.dynamic?.userTools ?? {}).map(
				(entry) => entry.provider,
			),
		])
			if (
				provider.userTool?.evidence !== undefined &&
				provider.mcpServer !== undefined
			)
				forms[
					mcpPrefixedToolName(
						provider.mcpServer.name,
						provider.userTool.mcpTool,
					)
				] = { tool: provider.mcpServer.name, form: provider.userTool.evidence };
	return Object.keys(forms).length > 0 ? forms : undefined;
}

/**
 * The evidence forms that count for one task: only its own user tools (`taskTools`, the task's recorded
 * tools), so another tool with the same MCP name in a task that never got the user tool earns nothing.
 */
export function userToolFormsForTask(
	evidence: NonNullable<WorkflowRunRecord["userToolEvidence"]>,
	taskTools: readonly string[] | undefined,
): Record<string, UserToolEvidence> {
	const forms: Record<string, UserToolEvidence> = {};
	// A bare form (runs recorded on 2026-12-07) names no tool, so it cannot be tied to the task that had
	// it: it earns nothing (astra review, finding 7); those runs keep the results they already have.
	for (const [mcpName, entry] of Object.entries(evidence))
		if (typeof entry !== "string" && taskTools?.includes(entry.tool))
			forms[mcpName] = entry.form;
	return forms;
}

/**
 * Why a task must not start with its user tools, or undefined: in safe mode no executor can enforce
 * what a user's MCP server does, so a task that runs readOnly (declared, or forced by negotiation) is
 * refused. Planned stages are refused at launch, generated workers when built, and every task again
 * before it is submitted.
 */
export function userToolSafeModeRefusal(
	permissionMode: PermissionMode,
	task: Pick<CompiledTask, "id" | "runtime" | "safety">,
	forcedReadOnly = false,
): string | undefined {
	if (permissionMode !== "safe") return undefined;
	if (!(workflowTaskReadOnly(task) || forcedReadOnly)) return undefined;
	const names = userToolNames(task.runtime.toolProviders);
	return names.length === 0 ? undefined : `${task.id}: ${names.join(", ")}`;
}

/** The refusal message for `userToolSafeModeRefusal` lines. */
export function userToolSafeModeMessage(lines: readonly string[]): string {
	return `user tools run as MCP servers whose read-only behavior no executor can enforce, so safe mode refuses them on readOnly tasks (${lines.join("; ")}); nothing was started with them. Run in free mode or remove the tools.`;
}
