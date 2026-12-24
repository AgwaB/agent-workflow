// The files outside the run folder that the local quote check may open: only
// those the user's task text names, one by one. Permission-sensitive.
//
// The task names a file when its text has, after a space or an opening bracket
// (or at the start), an absolute or `~/` path that is the cited path once both
// have `~` expanded and `.`/`..` resolved. The path ends
//   - at the closing quote or backtick, when it is quoted (it may have spaces);
//   - else at the next space, without closing punctuation or a Korean particle.
// One brace list in the last segment names each of its files: `~/a/{b,c}.md`.
// Everything else is not a name: a folder, a relative path (also one written
// next to a folder), a glob, `path:12`, another letter case.
//
// A path with a hidden segment (`~/.tool/config`, `/a/.env`) is never a name:
// a task also writes such paths to forbid them, and a quote that matches is
// shown in the report.
//
// Only context.runtimeTask is read: no source, prompt or model output.
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

const TASK_PATH_RE =
	/(?<=^|[\s([{<])(?:(["'`])(?<quoted>~?\/[^\n]*?)\1|[“‘](?<curly>~?\/[^\n“”‘’]*)[”’]|(?<plain>~?\/\S*))/gu;
const PLAIN_TAIL_RE =
	/(?:[)\]>"'`”’.,;:!?…。、，]+|(?<=[\w)\]>"'`”’])(?:에서|으로|[을를은는이가의에와과도로]))$/u;
const BRACE_LIST_RE =
	/^(?<head>[^{}]*\/[^{}/]*)\{(?<items>[^{}/,]+(?:,[^{}/,]+)+)\}(?<tail>[^{}/]*)$/u;

// A segment that starts with a dot, other than `.` and `..`.
const HIDDEN_SEGMENT_RE = /\/\.(?!\.?(?:\/|$))/u;

function* pathsInTask(text) {
	for (const { groups } of text.matchAll(TASK_PATH_RE)) {
		let path = groups.quoted ?? groups.curly ?? groups.plain;
		for (;;) {
			yield path;
			const list = path.match(BRACE_LIST_RE)?.groups;
			for (const item of list?.items.split(",") ?? [])
				yield `${list.head}${item}${list.tail}`;
			const shorter =
				groups.plain === undefined ? path : path.replace(PLAIN_TAIL_RE, "");
			if (shorter === path) break;
			path = shorter;
		}
	}
}

// Where an absolute or `~/` path points; null for any other and for a hidden
// one. Only its first segment may be a link and is resolved (`/tmp` on macOS):
// nobody but the system can place one in `/`. `root` is where the reader's own
// check starts, which refuses every link below it.
async function outsidePath(path) {
	try {
		const absolute = path.startsWith("~/") ? homedir() + path.slice(1) : path;
		if (!isAbsolute(absolute)) return null;
		if (HIDDEN_SEGMENT_RE.test(absolute)) return null;
		const [first, ...rest] = resolve(absolute).split(sep).filter(Boolean);
		if (!first) return null;
		if (rest.length === 0) return { root: sep, target: join(sep, first) };
		const root = await realpath(join(sep, first));
		return { root, target: join(root, ...rest) };
	} catch {
		return null;
	}
}

// The task of a run that another run started was written by that run's
// controller, possibly from model output, so it names nothing. Without a
// readable run record nothing is known to come from the user.
async function userTask(context) {
	try {
		const record = JSON.parse(
			await readFile(
				join(
					context.stateCwd ?? context.cwd,
					".agent-workflow",
					"workflows",
					context.runId,
					"run.json",
				),
				"utf8",
			),
		);
		const own =
			record.runId === context.runId &&
			record.parentRunId === undefined &&
			typeof context.runtimeTask === "string";
		return own ? context.runtimeTask : "";
	} catch {
		return "";
	}
}

// Resolves a cited path to `{ root, target }` when the task names that file,
// else to null.
export async function taskNamedFiles(context) {
	const named = new Set();
	for (const path of new Set(pathsInTask(await userTask(context)))) {
		const place = await outsidePath(path);
		if (place) named.add(place.target);
	}
	return async (cited) => {
		const place = await outsidePath(cited);
		return place && named.has(place.target) ? place : null;
	};
}
