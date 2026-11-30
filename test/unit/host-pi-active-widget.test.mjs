// 2026-11-30 (owner): the TUI runs widget looks and behaves like pi-subagent's activity widget and
// sits below it; ↓ selects a line (shared with pi-subagent's), Enter opens it. A fake Pi UI keeps widgets and input listeners the way Pi 1.5 does: setting a widget
// moves it to the end (interactive-mode setExtensionWidget deletes then sets), and listeners run in
// subscription order until one consumes the input.
import assert from "node:assert/strict";
import test from "node:test";

const { ActiveWorkflowWidget, RECENT_TERMINAL_MS } = await import(
	"../../dist/hosts/pi/active-widget.js"
);
const focus = await import("../../dist/hosts/pi/below-editor-focus.js");

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";

function fakeUi() {
	const widgets = new Map();
	const listeners = new Set();
	const editor = { text: "", getText: () => editor.text };
	const tui = {
		renders: 0,
		requestRender() {
			this.renders += 1;
		},
		getFocusedComponent: () => editor,
		hasOverlay: () => false,
	};
	return {
		widgets,
		listeners,
		editor,
		tui,
		setWidget(key, content) {
			widgets.delete(key);
			if (content !== undefined) widgets.set(key, content(tui, {}));
		},
		onTerminalInput(handler) {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
		/** Pi's TUI input loop: listeners in order, the first consume stops the rest. */
		press(data) {
			for (const listener of [...listeners])
				if (listener(data)?.consume) return true;
			return false;
		},
		lines(key = "agent-workflow-active", width = 80) {
			return widgets.get(key)?.render(width) ?? [];
		},
	};
}

const run = (id, extra = {}) => ({
	runId: `workflow_${id}`,
	name: id,
	status: "running",
	createdAt: new Date(NOW - 125_000).toISOString(),
	updatedAt: new Date(NOW - 1_000).toISOString(),
	taskSummary: {
		total: 13,
		pending: 4,
		running: 2,
		completed: 7,
		failed: 0,
		blocked: 0,
		skipped: 0,
		interrupted: 0,
	},
	...extra,
});

function widget(ui, opened = []) {
	return new ActiveWorkflowWidget(ui, {
		now: () => NOW,
		timers: false,
		openRun: async (runId) => {
			opened.push(runId);
		},
	});
}

test("collapsed: one summary line like pi-subagent's", () => {
	const ui = fakeUi();
	const w = widget(ui);
	w.update([
		run("deep-research"),
		run("deep-review"),
		run("spec-review", {
			status: "completed",
			updatedAt: new Date(NOW - 5_000).toISOString(),
		}),
		run("old", {
			status: "completed",
			updatedAt: new Date(NOW - RECENT_TERMINAL_MS - 1).toISOString(),
		}),
	]);
	assert.deepEqual(ui.lines(), [
		"  ⠋ 2 workflows running · 1 done  ↓ to select",
	]);
	w.update([run("orphan", { stalled: true })]);
	assert.deepEqual(ui.lines(), ["  ! 1 workflow stalled  ↓ to select"]);
	w.update([run("failed", { status: "failed" })]);
	assert.deepEqual(ui.lines(), [
		"  ● 1 workflow finished · 1 failed  ↓ to select",
	]);
	w.update([]);
	assert.equal(ui.widgets.has("agent-workflow-active"), false);
	assert.equal(ui.listeners.size, 0);
});

test("↓ selects the line, Enter opens the list; ↑↓ select, Enter opens the run, Esc returns", () => {
	const ui = fakeUi();
	const opened = [];
	const w = widget(ui, opened);
	w.update([
		run("deep-research", { stalled: true }),
		run("deep-review", { createdAt: new Date(NOW - 60_000).toISOString() }),
	]);
	ui.editor.text = "draft";
	assert.equal(ui.press(DOWN), false, "a non-empty editor keeps ↓");
	ui.editor.text = "";
	assert.equal(ui.press(DOWN), true);
	assert.equal(w.isExpanded(), false, "↓ only selects");
	assert.deepEqual(ui.lines(), [
		"▸ ⠋ 1 workflow running · 1 stalled  enter to view",
	]);
	assert.equal(ui.press(ENTER), true);
	assert.deepEqual(ui.lines(), [
		` Workflows ${"─".repeat(80 - 12)}`,
		`▸ ! ${"deep-research".padEnd(49)} 02:05`,
		`  ⠋ ${"deep-review".padEnd(49)} 01:00`,
		`── workflow_deep-research ${"─".repeat(80 - 27)}`,
		"    stalled · 7/13 tasks · running 2 · 02:05",
		"    no process drives it · /aw resume workflow_deep-research",
		" ↑↓ select · enter details · esc close",
	]);
	assert.equal(ui.press(DOWN), true);
	assert.match(ui.lines()[2], /^▸ ⠋ deep-review/);
	assert.equal(ui.press(DOWN), true, "stays on the last row");
	assert.equal(ui.press(ENTER), true);
	assert.deepEqual(opened, ["workflow_deep-review"]);
	assert.equal(w.isExpanded(), false);
	assert.equal(
		focus.focusedKey(),
		undefined,
		"opening a run returns to the editor",
	);
	ui.press(DOWN);
	ui.press(ENTER);
	assert.equal(ui.press(UP), true, "↑ on the first row folds back to the line");
	assert.equal(w.isExpanded(), false);
	assert.equal(focus.focusedKey(), "agent-workflow-active");
	assert.equal(ui.press(UP), true, "↑ from the line returns to the editor");
	assert.equal(focus.focusedKey(), undefined);
	ui.press(DOWN);
	ui.press(ENTER);
	assert.equal(ui.press(ESC), true);
	assert.equal(w.isExpanded(), false);
	assert.equal(focus.focusedKey(), undefined);
	ui.press(DOWN);
	assert.equal(ui.press("x"), false, "other keys go back to the editor");
	assert.equal(focus.focusedKey(), undefined);
	w.update([]);
});

test("below pi-subagent's line: on screen, and ↓/↑ move the shared selection between the two", () => {
	const ui = fakeUi();
	const opened = [];
	const w = widget(ui, opened);
	w.update([run("deep-research")]);
	// Stand-in for pi-subagent with the shared selection: installs its widget and listener after
	// ours, joins at rank 100 and handles keys only while its own line is selected.
	const subagent = { expanded: false };
	ui.setWidget("subagent-activity", () => ({ render: () => ["subagents"] }));
	focus.joinFocus("subagent-activity", { rank: 100, requestRender: () => {} });
	ui.onTerminalInput((data) => {
		const focused = focus.focusedKey();
		if (focused === undefined && data === DOWN) {
			focus.setFocus(focus.firstFocusKey());
			return { consume: true };
		}
		if (focused !== "subagent-activity") return undefined;
		if (data === DOWN || data === UP) {
			focus.moveFocus("subagent-activity", data === DOWN ? "down" : "up");
			return { consume: true };
		}
		if (data === ENTER) {
			subagent.expanded = true;
			return { consume: true };
		}
		return undefined;
	});
	assert.deepEqual(
		[...ui.widgets.keys()],
		["agent-workflow-active", "subagent-activity"],
	);
	// The next poll moves this widget behind the newcomer.
	w.update([run("deep-research")]);
	assert.deepEqual(
		[...ui.widgets.keys()],
		["subagent-activity", "agent-workflow-active"],
	);
	assert.deepEqual(
		ui.lines(),
		["  ⠋ 1 workflow running"],
		"the hint sits on the top line",
	);
	assert.equal(ui.press(DOWN), true);
	assert.equal(
		focus.focusedKey(),
		"subagent-activity",
		"↓ selects the subagent line first",
	);
	assert.equal(ui.press(DOWN), true);
	assert.equal(
		focus.focusedKey(),
		"agent-workflow-active",
		"↓ moves to the workflow line",
	);
	assert.deepEqual(ui.lines(), ["▸ ⠋ 1 workflow running  enter to view"]);
	assert.equal(ui.press(DOWN), true, "↓ on the last line stays");
	assert.equal(focus.focusedKey(), "agent-workflow-active");
	assert.equal(ui.press(UP), true);
	assert.equal(
		focus.focusedKey(),
		"subagent-activity",
		"↑ goes back to the subagent line",
	);
	assert.equal(ui.press(DOWN), true);
	assert.equal(ui.press(ENTER), true);
	assert.equal(w.isExpanded(), true, "Enter opens only the selected widget");
	assert.equal(subagent.expanded, false);
	assert.equal(ui.press(ENTER), true);
	assert.deepEqual(opened, ["workflow_deep-research"]);
	focus.leaveFocus("subagent-activity");
	w.update([]);
	assert.equal(focus.focusedKey(), undefined);
});
