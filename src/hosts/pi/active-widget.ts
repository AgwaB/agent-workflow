// TUI widget below the editor for the project's workflow runs, styled like pi-subagent's
// activity widget (owner 2026-11-30): one summary line; with an empty editor ↓ selects a line
// (shared with pi-subagent's through below-editor-focus.ts, so ↓/↑ move between the two), Enter
// opens the list and the selected run's details, ↑↓ select, Enter opens the run on the /aw board,
// Esc returns to the editor. Re-installed on every update so it sits below pi-subagent's widget.
// RPC, print and JSON modes keep the text lines of active-ui.ts.
import type { WorkflowRunRecord } from "../../core/types.js";
import { AW_ACTIVE_WIDGET_KEY } from "./active-ui.js";
import {
	firstFocusKey,
	focusedKey,
	joinFocus,
	leaveFocus,
	moveFocus,
	setFocus,
} from "./below-editor-focus.js";
import type { PiExtensionContext } from "./pi-types.js";
import {
	matchesKey,
	type Theme,
	truncateToWidth,
	visibleWidth,
} from "./tui-kit.js";

const SPINNER_MS = 120;
/** Below pi-subagent's line (rank 100) in the shared selection. */
const FOCUS_RANK = 200;
/** Finished runs stay in the widget this long after they settle. */
export const RECENT_TERMINAL_MS = 30_000;
const MAX_LIST_ROWS = 6;
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const ACTIVE = new Set(["running", "pending"]);

export type WidgetRun = Pick<
	WorkflowRunRecord,
	"runId" | "name" | "createdAt" | "updatedAt" | "taskSummary" | "status"
> & {
	/** No live process drives the run (it needs `resume`). */
	stalled?: boolean;
};

type WidgetTui = {
	requestRender?: () => void;
	getFocusedComponent?: () => unknown;
	hasOverlay?: () => boolean;
};

interface EditorLike {
	getText(): string;
	isShowingAutocomplete?(): boolean;
}

type InputResult = { consume: true } | undefined;

export interface WidgetUi {
	setWidget?: (
		key: string,
		content: ((tui: unknown, theme: unknown) => unknown) | undefined,
		options?: { placement?: "aboveEditor" | "belowEditor" },
	) => void;
	onTerminalInput?: (handler: (data: string) => InputResult) => () => void;
}

/** The TUI widget needs component widgets and terminal input (Pi TUI mode). */
export function activeWidgetAvailable(ctx: PiExtensionContext): boolean {
	// SAFETY: Pi's TUI ui object has setWidget/onTerminalInput with these shapes; both are
	// checked to be functions below before anything is called.
	const ui = ctx.ui as unknown as WidgetUi;
	return (
		ctx.hasUI === true &&
		ctx.mode === "tui" &&
		typeof ui.setWidget === "function" &&
		typeof ui.onTerminalInput === "function"
	);
}

export function isActiveRun(run: WidgetRun): boolean {
	return ACTIVE.has(run.status);
}

function isKeyRelease(data: string): boolean {
	return !data.includes("\u001b[200~") && /:3[u~ABCDHF]/.test(data);
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function cleanLabel(text: string): string {
	return text
		.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

function pad(text: string, width: number): string {
	const visible = visibleWidth(text);
	return visible >= width
		? truncateToWidth(text, width)
		: text + " ".repeat(width - visible);
}

/** mm:ss from the run's start to now (active) or its last update (settled). */
export function formatWidgetElapsed(run: WidgetRun, nowMs: number): string {
	const start = Date.parse(run.createdAt);
	const end = isActiveRun(run) ? nowMs : Date.parse(run.updatedAt);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return "—";
	const seconds = Math.max(0, Math.floor((end - start) / 1_000));
	return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export interface ActiveWorkflowWidgetOptions {
	openRun: (runId: string) => Promise<void>;
	now?: () => number;
	/** Tests render by hand. */
	timers?: boolean;
}

export class ActiveWorkflowWidget {
	private runs: WidgetRun[] = [];
	private shown: WidgetRun[] = [];
	private expanded = false;
	private selectedId: string | undefined;
	private installed = false;
	private tui: WidgetTui | undefined;
	private theme: Theme | undefined;
	private spinTimer: ReturnType<typeof setInterval> | undefined;
	private unsubscribeInput: (() => void) | undefined;
	private disposed = false;
	private readonly now: () => number;
	private readonly timers: boolean;

	constructor(
		private readonly ui: WidgetUi,
		private readonly options: ActiveWorkflowWidgetOptions,
	) {
		this.now = options.now ?? Date.now;
		this.timers = options.timers !== false;
	}

	dispose(): void {
		this.disposed = true;
		this.stopSpinner();
		this.uninstall();
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	/** New run list (every poll): re-installs the widget so it stays below later widgets. */
	update(runs: WidgetRun[]): void {
		if (this.disposed) return;
		this.runs = runs;
		this.refreshShown();
	}

	handleInput(data: string): InputResult {
		if (this.disposed || !this.installed || this.shown.length === 0)
			return undefined;
		if (isKeyRelease(data)) return undefined;
		const editor = this.focusedEditor();
		if (this.expanded) return this.handleDrawerInput(data, editor);
		const focused = focusedKey();
		if (focused === undefined) {
			if (
				editor !== undefined &&
				matchesKey(data, "down") &&
				editor.getText().length === 0 &&
				editor.isShowingAutocomplete?.() !== true
			) {
				setFocus(firstFocusKey());
				return { consume: true };
			}
			return undefined;
		}
		// Another widget's line is selected: its listener handles the keys.
		if (focused !== AW_ACTIVE_WIDGET_KEY) return undefined;
		// A dialog or the board took focus: give the selection back and leave its keys alone.
		if (editor === undefined) {
			setFocus(undefined);
			return undefined;
		}
		if (matchesKey(data, "down") || matchesKey(data, "up")) {
			moveFocus(AW_ACTIVE_WIDGET_KEY, matchesKey(data, "down") ? "down" : "up");
			return { consume: true };
		}
		if (matchesKey(data, "enter")) {
			this.expanded = true;
			this.selectedId = this.shown[0]?.runId;
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			setFocus(undefined);
			return { consume: true };
		}
		// Any other key goes back to the editor.
		setFocus(undefined);
		return undefined;
	}

	private handleDrawerInput(
		data: string,
		editor: EditorLike | undefined,
	): InputResult {
		// A dialog or the board took focus: fold away and leave its keys alone.
		if (editor === undefined) {
			this.collapse();
			setFocus(undefined);
			return undefined;
		}
		const index = Math.max(
			0,
			this.shown.findIndex((run) => run.runId === this.selectedId),
		);
		if (matchesKey(data, "up")) {
			// Past the first row: back to this widget's line.
			if (index === 0) this.collapse();
			else this.select(index - 1);
			return { consume: true };
		}
		if (matchesKey(data, "down")) {
			this.select(Math.min(this.shown.length - 1, index + 1));
			return { consume: true };
		}
		if (matchesKey(data, "enter")) {
			const run = this.shown[index];
			this.collapse();
			setFocus(undefined);
			if (run !== undefined)
				void this.options.openRun(run.runId).catch(() => undefined);
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			this.collapse();
			setFocus(undefined);
			return { consume: true };
		}
		// Any other key goes back to the editor.
		this.collapse();
		setFocus(undefined);
		return undefined;
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		if (this.shown.length === 0) return [];
		if (!this.expanded) return [truncateToWidth(this.summaryLine(), safeWidth)];
		return this.renderDrawer(safeWidth);
	}

	private style(color: string, text: string): string {
		return this.theme?.fg?.(color, text) ?? text;
	}

	private bold(text: string): string {
		return this.theme?.bold?.(text) ?? text;
	}

	private visibleRuns(): WidgetRun[] {
		const now = this.now();
		const previous = new Set(this.shown.map((run) => run.runId));
		const active = this.runs
			.filter(isActiveRun)
			.sort(
				(a, b) =>
					a.createdAt.localeCompare(b.createdAt) ||
					a.runId.localeCompare(b.runId),
			);
		const finished = this.runs
			.filter((run) => !isActiveRun(run))
			.filter((run) => {
				// While the drawer is open, keep what the user is looking at.
				if (this.expanded && previous.has(run.runId)) return true;
				const at = Date.parse(run.updatedAt);
				return Number.isFinite(at) && now - at <= RECENT_TERMINAL_MS;
			})
			.sort(
				(a, b) =>
					b.updatedAt.localeCompare(a.updatedAt) ||
					a.runId.localeCompare(b.runId),
			);
		return [...active, ...finished];
	}

	private refreshShown(): void {
		this.shown = this.visibleRuns();
		if (this.shown.length === 0) {
			this.expanded = false;
			this.selectedId = undefined;
			this.uninstall();
			this.stopSpinner();
			return;
		}
		if (
			this.selectedId === undefined ||
			!this.shown.some((run) => run.runId === this.selectedId)
		)
			this.selectedId = this.shown[0]?.runId;
		this.install();
		if (this.shown.some((run) => isActiveRun(run) && !run.stalled))
			this.startSpinner();
		else this.stopSpinner();
		this.requestRender();
	}

	private select(index: number): void {
		this.selectedId = this.shown[index]?.runId ?? this.selectedId;
		this.requestRender();
	}

	private collapse(): void {
		if (!this.expanded) return;
		this.expanded = false;
		this.refreshShown();
	}

	private focusedEditor(): EditorLike | undefined {
		const tui = this.tui;
		if (tui === undefined || tui.hasOverlay?.() === true) return undefined;
		const focused = tui.getFocusedComponent?.();
		if (
			typeof focused !== "object" ||
			focused === null ||
			typeof (focused as { getText?: unknown }).getText !== "function"
		)
			return undefined;
		return focused as EditorLike;
	}

	/**
	 * Pi keeps below-editor widgets in the order they were last set, and input listeners in the
	 * order they subscribed: setting both again on each update puts this widget after one installed
	 * later (pi-subagent's), on screen and for ↓.
	 */
	private install(): void {
		const set = this.ui.setWidget;
		if (typeof set !== "function") return;
		this.installed = true;
		joinFocus(AW_ACTIVE_WIDGET_KEY, {
			rank: FOCUS_RANK,
			requestRender: () => this.requestRender(),
		});
		try {
			set.call(
				this.ui,
				AW_ACTIVE_WIDGET_KEY,
				(tui, theme) => {
					this.tui = tui as WidgetTui;
					this.theme = theme as Theme;
					return {
						render: (width: number) => this.render(width),
						invalidate: () => undefined,
						dispose: () => undefined,
					};
				},
				{ placement: "belowEditor" },
			);
		} catch {
			// Optional UI.
		}
		this.unsubscribeInput?.();
		this.unsubscribeInput = this.ui.onTerminalInput?.call(this.ui, (data) =>
			this.handleInput(data),
		);
	}

	private uninstall(): void {
		this.unsubscribeInput?.();
		this.unsubscribeInput = undefined;
		if (!this.installed) return;
		this.installed = false;
		leaveFocus(AW_ACTIVE_WIDGET_KEY);
		this.tui = undefined;
		try {
			this.ui.setWidget?.call(this.ui, AW_ACTIVE_WIDGET_KEY, undefined, {
				placement: "belowEditor",
			});
		} catch {
			// The UI may already be gone at shutdown.
		}
	}

	private requestRender(): void {
		this.tui?.requestRender?.();
	}

	private startSpinner(): void {
		if (!this.timers || this.spinTimer !== undefined) return;
		this.spinTimer = setInterval(() => this.requestRender(), SPINNER_MS);
		this.spinTimer.unref?.();
	}

	private stopSpinner(): void {
		if (this.spinTimer !== undefined) clearInterval(this.spinTimer);
		this.spinTimer = undefined;
	}

	private runColor(run: WidgetRun): string {
		if (run.stalled || run.status === "blocked" || run.status === "interrupted")
			return "warning";
		if (isActiveRun(run)) return "accent";
		return run.status === "failed" ? "error" : "success";
	}

	private stateText(run: WidgetRun): string {
		return run.stalled ? "stalled" : run.status;
	}

	private icon(run: WidgetRun): string {
		if (run.stalled) return this.style("warning", "!");
		if (isActiveRun(run))
			return this.style(
				"accent",
				SPINNER[Math.floor(this.now() / 100) % SPINNER.length] ?? "•",
			);
		if (run.status === "blocked") return this.style("warning", "!");
		if (run.status === "interrupted") return this.style("warning", "■");
		return run.status === "failed"
			? this.style("error", "✗")
			: this.style("success", "✓");
	}

	private summaryLine(): string {
		const running = this.shown.filter(
			(run) => isActiveRun(run) && !run.stalled,
		);
		const stalled = this.shown.filter((run) => run.stalled).length;
		const finished = this.shown.filter((run) => !isActiveRun(run));
		const count = (status: string) =>
			finished.filter((run) => run.status === status).length;
		const head =
			running.length > 0
				? `${this.icon(running[0] as WidgetRun)} ${this.style("accent", `${plural(running.length, "workflow")} running`)}`
				: stalled > 0
					? `${this.style("warning", "!")} ${this.style("warning", `${plural(stalled, "workflow")} stalled`)}`
					: `${this.style("muted", "●")} ${this.style("muted", `${plural(finished.length, "workflow")} finished`)}`;
		const counts: string[] = [];
		if (running.length > 0 && stalled > 0)
			counts.push(this.style("warning", `${stalled} stalled`));
		if (count("completed") > 0) counts.push(`${count("completed")} done`);
		if (count("failed") > 0)
			counts.push(this.style("error", `${count("failed")} failed`));
		if (count("blocked") > 0)
			counts.push(this.style("warning", `${count("blocked")} blocked`));
		if (count("interrupted") > 0)
			counts.push(this.style("warning", `${count("interrupted")} interrupted`));
		const tail =
			counts.length > 0
				? ` ${this.style("muted", "·")} ${counts.join(this.style("muted", " · "))}`
				: "";
		const focused = focusedKey();
		const selected = focused === AW_ACTIVE_WIDGET_KEY;
		const marker = selected ? this.style("accent", "▸") : " ";
		const hint = selected
			? `${this.style("dim", "enter")} ${this.style("muted", "to view")}`
			: focused === undefined && firstFocusKey() === AW_ACTIVE_WIDGET_KEY
				? `${this.style("dim", "↓")} ${this.style("muted", "to select")}`
				: "";
		return `${marker} ${head}${tail}${hint ? `  ${hint}` : ""}`;
	}

	private listWindow(): { runs: WidgetRun[]; start: number } {
		const index = Math.max(
			0,
			this.shown.findIndex((run) => run.runId === this.selectedId),
		);
		const start = Math.min(
			Math.max(0, this.shown.length - MAX_LIST_ROWS),
			Math.max(0, index - MAX_LIST_ROWS + 1),
		);
		return { runs: this.shown.slice(start, start + MAX_LIST_ROWS), start };
	}

	private listRow(run: WidgetRun, width: number): string {
		const selected = run.runId === this.selectedId;
		const marker = selected ? this.style("accent", "▸") : " ";
		const elapsed = formatWidgetElapsed(run, this.now());
		const labelWidth = Math.max(1, width - visibleWidth(elapsed) - 6);
		const label = pad(
			truncateToWidth(cleanLabel(run.name ?? run.runId), labelWidth),
			labelWidth,
		);
		return `${marker} ${this.icon(run)} ${selected ? this.bold(label) : label} ${this.style("muted", elapsed)}`;
	}

	/** The selected run, under the list rather than beside it. */
	private detailLines(run: WidgetRun | undefined, width: number): string[] {
		if (run === undefined) return [];
		const muted = (text: string) => this.style("muted", text);
		const head = ` ${cleanLabel(run.runId)} `;
		const lines = [
			`${this.style("borderMuted", "──")}${this.bold(head)}${this.style("borderMuted", "─".repeat(Math.max(0, width - visibleWidth(head) - 3)))}`,
		];
		const summary = run.taskSummary;
		const facts = [
			this.style(this.runColor(run), this.stateText(run)),
			`${summary.completed}/${summary.total} ${muted("tasks")}`,
		];
		if (summary.running > 0)
			facts.push(`${muted("running")} ${summary.running}`);
		facts.push(formatWidgetElapsed(run, this.now()));
		lines.push(`    ${facts.join(muted(" · "))}`);
		if (summary.failed > 0)
			lines.push(
				`    ${muted("failed")} ${this.style("error", plural(summary.failed, "task"))}`,
			);
		if (run.stalled)
			lines.push(
				`    ${muted("no process drives it ·")} ${this.style("warning", `/aw resume ${run.runId}`)}`,
			);
		return lines;
	}

	private renderDrawer(width: number): string[] {
		const rowWidth = Math.min(60, width - 1);
		const { runs, start } = this.listWindow();
		const title = " Workflows ";
		const lines = [
			`${this.style("accent", this.bold(title))}${this.style("borderMuted", "─".repeat(Math.max(0, width - title.length - 1)))}`,
			...runs.map((run) => this.listRow(run, rowWidth)),
		];
		if (this.shown.length > runs.length)
			lines.push(
				this.style(
					"muted",
					`  ${start + 1}-${start + runs.length} of ${this.shown.length} · ↑↓ to scroll`,
				),
			);
		lines.push(
			...this.detailLines(
				this.shown.find((run) => run.runId === this.selectedId),
				width,
			),
		);
		lines.push(` ${this.helpText()}`);
		return lines.map((line) => truncateToWidth(line, width));
	}

	private helpText(): string {
		const key = (text: string) => this.style("dim", text);
		const label = (text: string) => this.style("muted", text);
		return [
			`${key("↑↓")} ${label("select")}`,
			`${key("enter")} ${label("details")}`,
			`${key("esc")} ${label("close")}`,
		].join(label(" · "));
	}
}
