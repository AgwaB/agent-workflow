// Local byte grounding only: never fetch URLs or interpret opaque web refs.
// A quote may be an exact substring of a declared numeric range. Legacy
// textual excerpt locations have no range grammar, so their quote is checked
// against the bounded file and explicitly recorded with matchScope=file.
import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

const MAX_BYTES = 4 * 1024 * 1024;

const LOCAL_PREFIX_RE = /^(?:local_repo|local|file|repo):\s*/i;
// "local_repo src/a.ts symbol b: ...": a path, then free text.
const LOCAL_WORD_PREFIX_RE = /^local_repo\s+/i;
// `path:12`, `path:12-20`, `path:L12-L20`, `path:L12:name()`.
const LINE_SUFFIX_RE =
  /^(?<path>[^:]+):L?(?<start>\d+)(?:[-\u2013]L?(?<end>\d+))?(?::\D.*)?$/iu;
// `lines 12-20` in the free text, before any quoted words.
const LINE_WORDS_RE =
  /^[^"'`\u2018\u201c]*?\blines?\s+L?(?<start>\d+)(?:\s*[-\u2013]\s*L?(?<end>\d+))?/iu;

// The one reading of a local locator, for every comparison and for the byte
// check: the path without its prefix, `#` fragment, `:line` suffix or trailing
// free text. `lines` is the suffix or the free text's line numbers; `fragment`
// keeps its own, exact range rule. With `cwd`, a file whose real name ends like
// a suffix ("logs/12T10:15") is that file.
export function parseLocalRef(value, cwd) {
  const text = String(value ?? "").trim();
  if (LOCAL_WORD_PREFIX_RE.test(text)) {
    const rest = text.replace(LOCAL_WORD_PREFIX_RE, "");
    const first = rest.split(/\s/u, 1)[0];
    const ref = splitLocalRef(first.replace(/[:,;]+$/u, ""), cwd);
    if (/\.[a-z][\w-]*$/iu.test(ref.path))
      return {
        ...ref,
        lines: ref.lines ?? lineRange(rest.slice(first.length).match(LINE_WORDS_RE)),
      };
    return splitLocalRef(rest, cwd);
  }
  return splitLocalRef(text.replace(LOCAL_PREFIX_RE, ""), cwd);
}

function lineRange(match) {
  if (!match) return undefined;
  const { start, end } = match.groups;
  return [Number(start), Number(end ?? start)];
}

function splitLocalRef(text, cwd) {
  const [path, fragment] = text.split("#");
  const suffix = path.match(LINE_SUFFIX_RE);
  return suffix && !existsInRunFolder(path, cwd)
    ? { path: suffix.groups.path, fragment, lines: lineRange(suffix) }
    : { path, fragment, lines: undefined };
}

// Null for the run folder itself and for every path outside it.
function pathInRunFolder(path, cwd) {
  const rel = relative(resolve(cwd), resolve(cwd, path));
  return !rel || rel === ".." || rel.startsWith(`..${sep}`) ? null : rel;
}

export function existsInRunFolder(path, cwd) {
  if (!cwd || !path || pathInRunFolder(path, cwd) === null) return false;
  // A dangling link is a local entry too. Only a missing path can be
  // treated as a label instead of going through the local checks.
  try {
    return lstatSync(resolve(cwd, path), { throwIfNoEntry: false }) !== undefined;
  } catch (error) {
    return error.code !== "ENOTDIR" && error.code !== "ENAMETOOLONG";
  }
}

// The identity of a local file: relative to the run folder when inside it.
export function localFileIdentity(value, cwd) {
  const { path } = parseLocalRef(value, cwd);
  if (!path) return null;
  if (!cwd) return normalize(path);
  return pathInRunFolder(path, cwd) ?? resolve(cwd, path);
}

// The file a local ref means, only to compare a candidate with its evidence:
// what may be opened never depends on it. As in task-named-files.mjs, `~/` is
// the home folder and only a link the system keeps in `/` (`/tmp` on macOS) is
// followed; the run folder is one under its real path, too. Letter case counts.
export function comparedLocalFile(value, cwd) {
  const identity = localFileIdentity(value, cwd);
  if (!identity || !cwd) return identity;
  const { path } = parseLocalRef(value, cwd);
  // The run folder can have a folder that is really named `~`.
  const inHome = path.startsWith("~/") && !existsInRunFolder(path, cwd);
  try {
    const full = inHome ? homedir() + path.slice(1) : identity;
    if (!isAbsolute(full)) return identity;
    const [first, ...rest] = resolve(full).split(sep).filter(Boolean);
    if (rest.length === 0) return resolve(full);
    const file = join(realpathSync.native(join(sep, first)), ...rest);
    return pathInRunFolder(file, realpathSync.native(cwd)) ?? file;
  } catch {
    return identity;
  }
}

// A bare name whose "extension" starts with a digit ("sdk-docs-1.5.2") may be a
// version-like source label or a file ("app.log.1"): beside a URL it is a label
// when the run folder has no such file.
function isDottedLabel(value, cwd) {
  const name = value.trim().split("#", 1)[0];
  return (
    /^[\w.-]+\.\d[\w-]*$/u.test(name) &&
    Boolean(cwd) &&
    !existsInRunFolder(name, cwd)
  );
}

// A locator can be an explicitly local path, a remotely attested workflow/web
// reference, or an opaque value whose meaning is not known from its spelling.
// Opaque values are allowed into the local byte gate only as a fail-closed
// probe; they are never treated as remote URLs or as proof of local bytes.
// A bare name with a `local:` prefix or a line suffix ("README.md:12") stays
// opaque: next to a typed path it is a short name of that file, not a second one.
export function classifyLocator(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "opaque";
  if (/^(?:https?):\/\//i.test(text) || /^wsrc_[a-f0-9]{32}$/i.test(text))
    return "remote";
  if (/^(?:file|repo):/i.test(text)) return "local";
  const path = text.split("#", 1)[0];
  if (
    path.startsWith("./") ||
    path.startsWith("../") ||
    path.includes("/") ||
    /^[\w.-]+\.[\w-]+$/u.test(path)
  )
    return "local";
  return "opaque";
}

export function isLocalLocator(value) {
  return classifyLocator(value) === "local";
}

// A small, conservative compatibility allowance for extensionless repository
// documents.  It is still byte-gated below; the name alone never verifies a
// quote.  Arbitrary opaque values (including opaque web references) are not
// treated as paths.
const EXTENSIONLESS_LOCAL_NAME_RE = /^README$/u;

export function isConservativeLocalLocator(value) {
  const text = typeof value === "string" ? value.trim().split("#", 1)[0] : "";
  return (
    classifyLocator(value) === "local" ||
    (text.length > 0 && EXTENSIONLESS_LOCAL_NAME_RE.test(text))
  );
}

export const TYPED_LOCAL_ALIASES = ["file", "path", "repoPath", "localPath"];
const AMBIGUOUS_LOCATOR_ALIASES = ["source", "sourceRef", "url", "sourceUrl"];

function hasRemoteLocator(row) {
  return [...TYPED_LOCAL_ALIASES, ...AMBIGUOUS_LOCATOR_ALIASES].some(
    (key) => classifyLocator(row?.[key]) === "remote",
  );
}

const HTTP_URL_RE = /^https?:\/\//i;
const ROW_URL_KEYS = [
  "url",
  "sourceUrl",
  "sourceUrls",
  "source",
  "sourceRef",
  "sourceRefs",
  ...TYPED_LOCAL_ALIASES,
];

// The http(s) URLs a row (or candidate) itself declares in its locator fields.
export function rowHttpUrls(row) {
  if (!row || typeof row !== "object") return [];
  const urls = [];
  for (const key of ROW_URL_KEYS) {
    for (const value of Array.isArray(row[key]) ? row[key] : [row[key]]) {
      if (typeof value === "string" && HTTP_URL_RE.test(value.trim()))
        urls.push(value.trim());
    }
  }
  return urls;
}

function pathSegments(value) {
  return value.split("/").filter((part) => part.length > 0);
}

// The segments of a plain relative path; null for absolute, parent-relative
// and dot-segment paths and for one that says it is local, which never name a
// file of a URL.
function relativeSegments(path) {
  if (typeof path !== "string" || HTTP_URL_RE.test(path.trim())) return null;
  if (/^(?:local_repo[:\s]|local:)/iu.test(path.trim())) return null;
  const text = parseLocalRef(path).path.replace(/^\.\//u, "");
  if (text.startsWith("/")) return null;
  const segments = pathSegments(text);
  return segments.length === 0 ||
    segments.some((part) => part === "." || part === "..")
    ? null
    : segments;
}

function parseUrl(url) {
  try {
    const { hostname, pathname } = new URL(url.trim());
    return {
      hostname,
      pathname,
      segments: pathSegments(pathname).map((part) => decodeURIComponent(part)),
    };
  } catch {
    return null;
  }
}

// True when a typed relative path names the same file as the URL: the URL
// path ends with the path's whole segments (GitHub raw/blob URLs, unpkg, ...).
// Absolute, parent-relative and dot-segment paths never match; neither does a
// partial segment ("a.ts" does not name ".../data.ts").
export function pathNamesUrl(path, url) {
  const segments = relativeSegments(path);
  const urlSegments = parseUrl(url)?.segments;
  if (!segments || !urlSegments || urlSegments.length < segments.length)
    return false;
  const tail = urlSegments.slice(urlSegments.length - segments.length);
  return tail.every((part, index) => part === segments[index]);
}

// A GitHub page that shows a diff names many files, none of them in its URL:
// a relative path next to it is a path inside that remote repository.
const GITHUB_DIFF_PATH_RE =
  /^\/[^/]+\/[^/]+\/(?:pull\/\d+(?:\.diff$|\.patch$|\/(?:files|changes|commits)(?:\/|$))|commit\/|compare\/)/u;

function pathInUrlDiff(path, url) {
  const target = parseUrl(url);
  return (
    target?.hostname === "github.com" &&
    GITHUB_DIFF_PATH_RE.test(target.pathname) &&
    relativeSegments(path) !== null
  );
}

// `repo: "owner/name"` (optionally `@ref`) names the URL's own repository: its
// whole segments appear together in the URL.
function repoNamesUrl(repo, url) {
  const segments = relativeSegments(repo.replace(/@[^@/]*$/u, ""));
  const target = parseUrl(url);
  if (!segments || segments.length < 2 || !target) return false;
  const lower = (parts) => `/${parts.join("/").toLowerCase()}/`;
  return lower([target.hostname, ...target.segments]).includes(lower(segments));
}

// For a row that carries an http(s) URL, the fields that do not name a local
// file (isNonLocal): `source` is a display label; a sourceRef that is a dotted
// label (options.cwd) or that the workflow recognizes as one of its own source
// ids (options.isWorkflowSourceId) is a reference to a research source. A typed
// path that names the URL's own file (namesUrl), or that is a file of the diff
// the URL shows, or a `repo` that names its repository (describesUrl), is
// coherent with the URL, so it is no local/remote conflict; a path stays a
// local ref, and the byte gate still checks it when the file exists in the
// workflow cwd (a clone plus its URL). What describesUrl identifies no source:
// other repositories have that path too. Rows without a URL: null.
export function nonLocalFieldsOfUrlRow(row, options = {}) {
  const urls = rowHttpUrls(row);
  if (urls.length === 0) return null;
  const isWorkflowSourceId =
    typeof options.isWorkflowSourceId === "function"
      ? options.isWorkflowSourceId
      : () => false;
  return {
    urls,
    isNonLocal(key, value) {
      if (typeof value !== "string") return false;
      if (key === "source") return true;
      if (key === "sourceRef" || key === "sourceRefs")
        return (
          isDottedLabel(value, options.cwd) || isWorkflowSourceId(value.trim())
        );
      return false;
    },
    namesUrl(key, value) {
      return (
        typeof value === "string" &&
        TYPED_LOCAL_ALIASES.includes(key) &&
        urls.some((url) => pathNamesUrl(value, url))
      );
    },
    describesUrl(key, value) {
      if (typeof value !== "string" || this.namesUrl(key, value)) return false;
      if (key === "repo") return urls.some((url) => repoNamesUrl(value, url));
      return (
        TYPED_LOCAL_ALIASES.includes(key) &&
        urls.some((url) => pathInUrlDiff(value, url))
      );
    },
  };
}

// Resolve aliases with their field semantics before reading. `source` is often
// a display label, so a typed local locator wins and the label is ignored.
// An extensionless source/sourceRef is accepted only for the conservative
// README compatibility case and only when no remote citation is present.
export function localEvidenceRefs(
  row,
  isLocalRef = isLocalLocator,
  options = {},
) {
  if (!row || typeof row !== "object") return [];
  const urlRow = nonLocalFieldsOfUrlRow(row, options);
  const hasTypedLocal = TYPED_LOCAL_ALIASES.some((key) =>
    isConservativeLocalLocator(row[key]),
  );
  const hasRemote = hasRemoteLocator(row);
  const refs = [];
  const seen = new Set();
  const add = (key) => {
    const value = row[key];
    if (typeof value !== "string" || !value.trim()) return;
    const kind = classifyLocator(value);
    if (kind === "remote") return;
    if (urlRow?.isNonLocal(key, value)) return;
    const extensionless = isConservativeLocalLocator(value) && kind === "opaque";
    const typed = TYPED_LOCAL_ALIASES.includes(key);
    const sourceLabel = key === "source" && hasTypedLocal;
    const ambiguousExtensionless =
      extensionless &&
      (key === "url" || key === "sourceUrl" || key === "sourceRef" ||
        (key === "source" && !hasTypedLocal && !hasRemote));
    if (sourceLabel || (!typed && !isLocalRef(value) && !ambiguousExtensionless))
      return;
    const text = value.trim();
    if (!seen.has(text)) {
      seen.add(text);
      refs.push(text);
    }
  };
  for (const key of [...TYPED_LOCAL_ALIASES, ...AMBIGUOUS_LOCATOR_ALIASES])
    add(key);
  return refs;
}

// Where a cited path is read: inside the run folder, or a file outside it that
// the user's task names (`namedFile`, see task-named-files.mjs).
async function locateFile(cwd, file, namedFile) {
  const root = await realpath(resolve(cwd));
  const target = resolve(root, file);
  const rel = relative(root, target);
  const outside =
    !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  const named =
    outside || file.startsWith("~/") ? await namedFile?.(file) : null;
  if (named) return named;
  if (outside) throw new Error("path escapes workflow cwd");
  return { root, target };
}

async function readLocalText(cwd, file, signal, namedFile) {
  signal?.throwIfAborted();
  const { root, target } = await locateFile(cwd, file, namedFile);
  let path = root;
  let info;
  for (const part of relative(root, target).split(sep)) {
    path = resolve(path, part);
    info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error("symlinked evidence path");
  }
  // Checked before opening too: a device can react to being opened.
  if (!info.isFile())
    throw new Error("not a bounded regular file inside workflow cwd");
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.size > MAX_BYTES ||
      (await realpath(target)) !== target
    )
      throw new Error("not a bounded regular file inside workflow cwd");
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(
        buffer,
        size,
        buffer.length - size,
        size,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(target);
    if (
      size > MAX_BYTES ||
      size !== before.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      current.isSymbolicLink() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      (await realpath(target)) !== target
    )
      throw new Error("evidence file changed during read");
    return new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, size),
    );
  } finally {
    await handle.close();
  }
}

// `suffix`: the `:line` suffix of the ref. It is how a ref points near its
// quote (often only the first line), so next to a declared range it only has
// to overlap; alone it is the range.
function rangeOf(row, fragment, suffix) {
  const ranges = [];
  const number = (value) =>
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  const add = (start, end = start) => {
    start = number(start);
    end = number(end);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      end < start
    )
      throw new Error("invalid local line range");
    ranges.push([start, end]);
  };
  if (row.lineStart !== undefined || row.lineEnd !== undefined)
    add(row.lineStart ?? row.line, row.lineEnd ?? row.lineStart ?? row.line);
  else if (row.line !== undefined) add(row.line);
  if (
    row.lineStart !== undefined &&
    row.line !== undefined &&
    number(row.line) !== number(row.lineStart)
  )
    throw new Error("conflicting local line range");
  for (const location of [fragment, row.lines, row.excerptLocation]) {
    if (location === undefined || location === "") continue;
    const match = String(location).match(
      /^(?:#?L|lines?\s*)?(\d+)(?:\s*-\s*L?(\d+))?$/i,
    );
    if (match) add(match[1], match[2] ?? match[1]);
    else if (location === fragment || location === row.lines)
      throw new Error("unparseable local line range");
  }
  if (ranges.some(([a, b]) => a !== ranges[0][0] || b !== ranges[0][1]))
    throw new Error("conflicting local line ranges");
  if (!suffix) return ranges[0];
  const declared = ranges[0];
  add(...suffix);
  if (declared && (suffix[1] < declared[0] || suffix[0] > declared[1]))
    throw new Error("conflicting local line ranges");
  return declared ?? suffix;
}

export default async function localQuoteGate(
  evidence,
  context,
  isLocalRef = isLocalLocator,
  options = {},
) {
  const rows = [];
  const cache = new Map();
  const rowOptions = { cwd: context.cwd, ...options };
  for (const [index, row] of (Array.isArray(evidence)
    ? evidence
    : []
  ).entries()) {
    if (!row || typeof row !== "object") continue;
    const refs = localEvidenceRefs(row, isLocalRef, rowOptions);
    // Typed paths that name a file of the row's own URL: checked like any
    // local ref when the file exists; an absent file (ENOENT/ENOTDIR) only
    // describes the URL and adds no row. Safety failures stay failures.
    const urlRow = nonLocalFieldsOfUrlRow(row, rowOptions);
    const urlNamed = new Set(
      TYPED_LOCAL_ALIASES.filter(
        (key) =>
          urlRow?.namesUrl(key, row[key]) || urlRow?.describesUrl(key, row[key]),
      ).map((key) => localFileIdentity(row[key], context.cwd)),
    );
    for (const ref of refs) {
      context.signal?.throwIfAborted();
      const {
        path: file,
        fragment,
        lines: suffix,
      } = parseLocalRef(ref, context.cwd);
      const isUrlNamed = urlNamed.has(localFileIdentity(ref, context.cwd));
      try {
        if (isUrlNamed && context.cwd && !cache.has(file)) {
          try {
            cache.set(
              file,
              await readLocalText(
                context.cwd,
                file,
                context.signal,
                options.namedFile,
              ),
            );
          } catch (error) {
            if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
            throw error;
          }
        }
        const range = rangeOf(row, fragment, suffix);
        if (!context.cwd) throw new Error("workflow cwd unavailable");
        if (!cache.has(file))
          cache.set(
            file,
            await readLocalText(
              context.cwd,
              file,
              context.signal,
              options.namedFile,
            ),
          );
        const text = cache.get(file);
        const lines = text.split("\n");
        if (range && range[1] > lines.length)
          throw new Error("local range beyond end of file");
        const excerpt = range
          ? lines.slice(range[0] - 1, range[1]).join("\n")
          : text;
        const matches =
          typeof row.quote === "string" &&
          row.quote.trim().length > 0 &&
          excerpt.includes(row.quote);
        rows.push({
          index,
          file,
          matchScope: range ? "range" : "file",
          ...(range ? { lineStart: range[0], lineEnd: range[1] } : {}),
          status: matches ? "verified" : "mismatch",
        });
      } catch (error) {
        context.signal?.throwIfAborted();
        rows.push({
          index,
          file,
          status: "unreadable",
          reason: error.code ?? error.message,
        });
      }
    }
  }
  return rows;
}
