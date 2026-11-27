/* glob, grep and read over a repo's files on local disk (see copy.ts). Each returns the result
   text docs/tool-interface.md specifies. glob and grep run ripgrep. */

import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ToolError, blobSha, validateReadPath } from "./github.js";
import { parseDoc, resolveHeading, scanHeadings, sectionSpan } from "./md.js";

const plural = (n: number, word: string, many = word + "s") => `${n.toLocaleString()} ${n === 1 ? word : many}`;

/** A file longer than this, read from its first line, comes with a heading outline. */
const OUTLINE_LINES = 60;
/** Room a header line needs, in characters. */
const HEADER_ROOM = 200;
/** With less of the budget left than this, a file is listed as not shown. */
const MIN_ROOM = 1000;
/** A file that fits within this factor of the budget is shown whole, not cut just short of its end. */
const CUT_SLACK = 1.1;
/** Longest line, in characters, that grep shows whole. */
const LINE_CAP = 500;
/** Characters of a long matched line kept before its first match. */
const LEAD = 100;
/** Past this many characters, the list of files grep left out becomes a count. */
const LEFT_OUT_LIST = 4000;

export type ReadAt = { offset?: number; limit?: number; section?: string };
type Loaded = { rel: string; buf: Buffer } | { rel: string; note: string };

export async function read(label: string, root: string, paths: unknown[], at: ReadAt, budget: number): Promise<string> {
  return show(label, await Promise.all(paths.map((p) => load(root, p))), at, budget);
}

async function load(root: string, p: unknown): Promise<Loaded> {
  let rel: string;
  try {
    rel = validateReadPath(p);
  } catch (err) {
    return { rel: String(p), note: err instanceof Error ? err.message : String(err) };
  }
  const file = path.join(root, rel);
  const st = await stat(file).catch(() => null);
  if (!st) return { rel, note: "does not exist; find it with glob" };
  if (st.isDirectory()) return { rel, note: "is a folder; list it with glob" };
  return { rel, buf: await readFile(file) };
}

const outlineOf = (lines: string[]) => {
  const { headings } = scanHeadings(lines);
  if (!headings.length) return "";
  const parts = headings.map((h, i) => {
    const s = sectionSpan(headings, i, lines.length);
    return `${"#".repeat(h.level)} ${h.text} (${s.start + 1}-${s.end})`;
  });
  return `outline: ${parts.join(" · ")}\n`;
};

function sectionOf(lines: string[], spec: string, rel: string): { from: number; to: number } {
  const scan = scanHeadings(lines);
  let idx: number;
  try {
    idx = resolveHeading(scan, spec, rel);
  } catch (err) {
    throw new ToolError(err instanceof Error ? err.message : String(err));
  }
  const s = sectionSpan(scan.headings, idx, lines.length);
  return { from: s.start + 1, to: s.end };
}

/** The start of a line, never ending on the first half of a surrogate pair. */
const startOf = (line: string, n: number) => line.slice(0, Math.max(0, /[\uD800-\uDBFF]/.test(line.charAt(n - 1)) ? n - 1 : n));

function show(label: string, files: Loaded[], at: ReadAt, budget: number): string {
  let out = `${label}: ${plural(files.length, "file")}\n`;
  const start = out.length;
  for (const f of files) {
    if ("note" in f) {
      out += `\n=== ${f.rel}: ${f.note} ===\n`;
      continue;
    }
    const { rel, buf } = f;
    if (buf.subarray(0, 8000).includes(0)) {
      out += `\n=== ${rel} · ${plural(buf.length, "byte")}: not a text file ===\n`;
      continue;
    }
    const lines = parseDoc(buf.toString("utf8")).lines;
    const total = buf.length === 0 ? 0 : lines.length;
    const room = budget - out.length;
    if (room < MIN_ROOM) {
      out += `\n=== ${rel} · ${plural(total, "line")} · ${plural(buf.length, "byte")}: not shown, this result is full; read it on its own ===\n`;
      continue;
    }

    let from = at.offset ?? 1;
    let to = at.limit === undefined ? total : Math.min(total, from + at.limit - 1);
    if (at.section !== undefined) ({ from, to } = sectionOf(lines, at.section, rel));
    if (from > Math.max(total, 1)) throw new ToolError(`offset ${from} is past the end of ${rel}, which has ${plural(total, "line")}.`);

    // An outline takes at most a quarter of what is left, cut between two headings.
    let outline = from === 1 && at.section === undefined && total > OUTLINE_LINES ? outlineOf(lines) : "";
    if (outline.length > room / 4) {
      const end = outline.lastIndexOf(" · ", room / 4);
      outline = end > 0 ? `${outline.slice(0, end)} · …\n` : "";
    }
    const left = room - HEADER_ROOM - outline.length;

    let chunk = lines.slice(from - 1, to);
    let tail = "";
    if (chunk.join("\n").length > left + budget * (CUT_SLACK - 1)) {
      let used = 0;
      let k = 0;
      while (k < chunk.length && used + chunk[k]!.length + 1 <= left) used += chunk[k++]!.length + 1;
      if (k) {
        chunk = chunk.slice(0, k);
        const last = from + k - 1;
        tail = `--- cut at line ${last} of ${total}: the result is full. Continue with offset ${last + 1}, or read one section with section ---\n`;
      } else if (out.length > start) {
        // Earlier files took the room; on its own this line may well fit.
        out += `\n=== ${rel} · ${plural(total, "line")} · ${plural(buf.length, "byte")}: not shown, this result is full; read it on its own ===\n`;
        continue;
      } else {
        const line = chunk[0]!;
        chunk = [startOf(line, left)];
        tail =
          `--- line ${from} of ${total} is cut after ${chunk[0]!.length.toLocaleString()} of its ${line.length.toLocaleString()} ` +
          `characters: it is longer than one result can hold.${from < total ? ` Continue with offset ${from + 1}.` : ""} ---\n`;
      }
    }
    const shownTo = from + chunk.length - 1;
    const body = chunk.join("\n");

    const sha = blobSha(buf);
    out += !tail && from === 1 && shownTo === total
      ? `\n=== ${rel} · ${plural(total, "line")} · ${plural(buf.length, "byte")} · blob ${sha} ===\n`
      : `\n=== ${rel} · ${at.section !== undefined ? `section "${at.section}", ` : ""}lines ${from}-${shownTo} of ${total} · blob ${sha} ===\n`;
    out += outline;
    if (body) out += `${body}\n`;
    out += tail;
  }
  return out.trimEnd();
}

type Rg = { code: number; stdout: string; stderr: string };

/** ripgrep, run without blocking the server. Exit 1 means nothing matched; 2 means an error, such
    as a bad pattern or glob. */
function rg(args: string[], cwd: string): Promise<Rg> {
  return new Promise((done, fail) => {
    execFile("rg", args, { cwd, maxBuffer: 1 << 28, encoding: "utf8" }, (err, stdout, stderr) => {
      const code = err ? (err as { code?: unknown }).code : 0;
      if (typeof code !== "number") return fail(err);
      done({ code, stdout, stderr });
    });
  });
}

/** Every file in the copy is searched, hidden ones too, whatever a committed .gitignore, .ignore or
    .rgignore says, and no ripgrep config file on the machine changes how. */
const ALL = ["--no-config", "--no-ignore", "--hidden"];

const isGlob = (p: string) => /[*?[{]/.test(p);
/** ripgrep matches a glob without a "/" at any depth; a leading "/" matches it from the repo root,
    so "*.md" is the root's files only. */
const anchored = (p: string) => "/" + p.replace(/^\/+/, "");
const firstLine = (s: string) => s.split("\n").find((l) => l.trim()) ?? "";

/** Two columns, the first padded to its widest entry. */
const columns = (keys: string[], values: string[]) => {
  const w = keys.reduce((n, k) => Math.max(n, k.length), 0);
  return keys.map((k, i) => `${k.padEnd(w)}   ${values[i]}`).join("\n");
};

const fileSize = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);

/** Groups paths one folder below the folder they all share, so a long list still says where
    things are. A file directly in that folder is grouped under "(files directly in …)". */
function byFolder(paths: string[], weights: number[]): Map<string, { files: number; sum: number }> {
  const dirs = paths.map((p) => p.split("/").slice(0, -1));
  let depth = 0;
  while (dirs.every((d) => d.length > depth && d[depth] === dirs[0]![depth])) depth++;
  const groups = new Map<string, { files: number; sum: number }>();
  paths.forEach((p, i) => {
    const parts = p.split("/");
    const key =
      parts.length > depth + 1
        ? parts.slice(0, depth + 1).join("/") + "/"
        : `(files directly in ${depth ? parts.slice(0, depth).join("/") + "/" : "the repo root"})`;
    const g = groups.get(key) ?? { files: 0, sum: 0 };
    groups.set(key, { files: g.files + 1, sum: g.sum + weights[i]! });
  });
  return groups;
}

export async function glob(label: string, root: string, pattern: string, budget: number): Promise<string> {
  const r = await rg(["--files", ...ALL, "--sort", "path", "-g", anchored(pattern)], root);
  if (r.code === 2) throw new ToolError(`pattern is not a valid glob: ${firstLine(r.stderr)}`);
  const files = r.stdout.split("\n").filter(Boolean);
  if (!files.length) return `${label}: no files match "${pattern}".`;
  const sizes = await Promise.all(files.map(async (f) => (await stat(path.join(root, f))).size));
  const head = `${label}: ${plural(files.length, "file")} ${files.length === 1 ? "matches" : "match"} "${pattern}"`;
  const body = columns(files, sizes.map(fileSize));
  if (head.length + body.length < budget) return `${head}\n\n${body}`;

  const groups = byFolder(files, sizes);
  const rows = columns([...groups.keys()], [...groups.values()].map((g) => `${plural(g.files, "file").padEnd(10)}  ${fileSize(g.sum)}`));
  const biggest = [...groups].filter(([k]) => k.endsWith("/")).sort((x, y) => y[1].files - x[1].files)[0]?.[0];
  const eg = biggest ? `, e.g. "${biggest}**"` : "";
  return `${head}, too many to list, so here they are by folder. Narrow the pattern to list one${eg}.\n\n${rows}`;
}

type Line = { n: number; text: string; match: boolean; col: number };
type Hit = { path: string; lines: Line[]; matches: number };

/** grep's arguments, checked. `path` and each `exclude` are a folder, a file or a glob. */
export type GrepAt = {
  pattern: string;
  path?: string;
  exclude: string[];
  context: number;
  output: "lines" | "files" | "folders";
  word: boolean;
  caseSensitive: boolean;
};

export async function grep(label: string, root: string, at: GrepAt, budget: number): Promise<string> {
  const { hits, searched } = await search(label, root, at);
  return showHits(label, at, hits, searched, budget);
}

/** Every matching file in path order, with its matching lines and the lines around them. When
    nothing matches, `searched` counts the files that were searched. */
async function search(label: string, root: string, at: GrepAt): Promise<{ hits: Hit[]; searched: number }> {
  const filters = [...ALL];
  let where = ".";
  if (at.path !== undefined) {
    if (isGlob(at.path)) filters.push("-g", anchored(at.path));
    else {
      where = validateReadPath(at.path.replace(/\/+$/, ""));
      if (!(await stat(path.join(root, where)).catch(() => null))) throw new ToolError(`path "${at.path}" does not exist in ${label}; find it with glob.`);
    }
  }
  // ripgrep lets a later glob win, so the excludes go after path's. A folder's glob also excludes
  // everything under it.
  for (const ex of at.exclude) filters.push("-g", "!" + anchored(isGlob(ex) ? ex : validateReadPath(ex.replace(/\/+$/, ""))));

  const args = ["--json", ...filters, "--sort", "path", "-C", String(at.context)];
  if (!at.caseSensitive) args.push("-i");
  if (at.word) args.push("-w");
  // An explicit path always: with none, ripgrep searches its stdin.
  const r = await rg([...args, "-e", at.pattern, "--", where], root);
  if (r.code === 2) {
    if (/error parsing glob/.test(r.stderr)) throw new ToolError(`path or exclude is not a valid glob: ${firstLine(r.stderr)}`);
    throw new ToolError(`pattern is not a valid regular expression: ${r.stderr.split("\n").filter(Boolean).slice(0, 4).join(" ")}`);
  }

  const hits: Hit[] = [];
  for (const raw of r.stdout.split("\n")) {
    if (!raw) continue;
    const ev = JSON.parse(raw);
    const cur = hits[hits.length - 1];
    if (ev.type === "begin") hits.push({ path: String(ev.data.path.text).replace(/^\.\//, ""), lines: [], matches: 0 });
    else if ((ev.type === "match" || ev.type === "context") && cur) {
      // A line that is not valid UTF-8 comes as base64 bytes.
      const bytes = ev.data.lines.text !== undefined ? Buffer.from(ev.data.lines.text) : Buffer.from(ev.data.lines.bytes, "base64");
      const text = bytes.toString();
      const sub = ev.data.submatches?.[0];
      // ripgrep reports byte offsets; the column is in characters.
      const col = ev.type === "match" && sub ? bytes.subarray(0, sub.start).toString().length : 0;
      cur.lines.push({ n: ev.data.line_number, text: text.replace(/\r?\n$/, ""), match: ev.type === "match", col });
      if (ev.type === "match") cur.matches++;
    }
  }
  if (hits.length) return { hits, searched: 0 };
  const listed = await rg(["--files", ...filters, "--", where], root);
  return { hits, searched: listed.stdout.split("\n").filter(Boolean).length };
}

function showHits(label: string, at: GrepAt, files: Hit[], searched: number, budget: number): string {
  const { pattern, context, output } = at;
  if (!files.length) return `${label}: no matches for /${pattern}/ in the ${plural(searched, "file")} searched.`;
  const total = files.reduce((n, f) => n + f.matches, 0);
  const summary = `${plural(total, "match", "matches")} in ${plural(files.length, "file")} for /${pattern}/`;
  // ripgrep gave the files in path order, and a stable sort keeps it for ties.
  const byCount = [...files].sort((x, y) => y.matches - x.matches);
  const room = budget - HEADER_ROOM - label.length - summary.length;

  const folderView = () => {
    const groups = byFolder(files.map((f) => f.path), files.map((f) => f.matches));
    const rows = [...groups].sort((x, y) => y[1].sum - x[1].sum);
    return columns(rows.map(([k]) => k), rows.map(([, g]) => `${plural(g.sum, "match", "matches")} in ${plural(g.files, "file")}`));
  };
  const filesView = (list: Hit[]) => columns(list.map((f) => f.path), list.map((f) => plural(f.matches, "match", "matches")));

  if (output === "folders") return `${label}: ${summary}, by folder\n\n${folderView()}`;
  if (output === "files") {
    const body = filesView(byCount);
    if (body.length <= room) return `${label}: ${summary}, most first\n\n${body}`;
    return `${label}: ${summary}, too many files to list, so here they are by folder. Narrow with path to list one folder's files.\n\n${folderView()}`;
  }

  // A long line keeps LEAD characters before its first match, so the match always shows.
  const clip = (l: Line) => {
    if (l.text.length <= LINE_CAP) return l.text;
    let start = l.match ? Math.max(0, Math.min(l.col - LEAD, l.text.length - LINE_CAP)) : 0;
    if (/[\uDC00-\uDFFF]/.test(l.text.charAt(start))) start++;
    const kept = startOf(l.text.slice(start), LINE_CAP);
    const end = start + kept.length;
    return `${start ? `[${start.toLocaleString()} chars] …` : ""}${kept}${end < l.text.length ? `… [+${(l.text.length - end).toLocaleString()} chars]` : ""}`;
  };
  // A file's first `most` matches with the lines around them, "--" between windows that do not
  // touch. It stops at the next match or past the context after the last one shown.
  const render = (f: Hit, most: number) => {
    const rows: string[] = [];
    let shown = 0;
    let last = 0;
    for (const [i, l] of f.lines.entries()) {
      if (shown === most && (l.match || l.n > last + context)) break;
      if (i && context && l.n > f.lines[i - 1]!.n + 1) rows.push("--");
      rows.push(`${l.n}${l.match ? ":" : "-"}${clip(l)}`);
      if (l.match) {
        shown++;
        last = l.n;
      }
    }
    let text = `${f.path}\n${rows.join("\n")}\n`;
    if (shown < f.matches) text += `… ${plural(f.matches - shown, "more match", "more matches")} in this file; grep with path "${f.path}" for all of them\n`;
    return { text, shown };
  };
  // The most-matched files that fit in `space`, each with its first `most` matches.
  const fill = (most: number, space: number) => {
    let body = "";
    let shown = 0;
    let k = 0;
    for (const f of byCount) {
      const b = render(f, most);
      if (body.length + b.text.length > space) break;
      body += (body ? "\n" : "") + b.text;
      shown += b.shown;
      k++;
    }
    return { body: body.trimEnd(), shown, k };
  };
  const showing = (most: number, got: ReturnType<typeof fill>, tail: string) =>
    `${label}: ${summary}; showing ${got.shown} from the ${plural(got.k, "most-matched file")}` +
    ` (the first ${most === 1 ? "match" : `${most} matches`} of each)${tail ? ", the rest are listed at the end" : ""}\n\n${got.body}${tail}`;

  // Fewer matches per file before fewer files: every matching file gets seen before any one
  // file gets all of its matches shown.
  for (const most of [Infinity, 10, 5, 3, 2, 1]) {
    const got = fill(most, room);
    if (got.k < byCount.length) continue;
    return most === Infinity ? `${label}: ${summary}, most-matched files first\n\n${got.body}` : showing(most, got, "");
  }
  // One match each is still too much: show the most-matched files and list the rest.
  const got = fill(1, room - LEFT_OUT_LIST - HEADER_ROOM);
  const list = filesView(byCount.slice(got.k));
  const tail = list.length <= LEFT_OUT_LIST
    ? `\n\nAlso matching, not shown:\n${list}`
    : `\n\nAlso matching, not shown: ${plural(byCount.length - got.k, "more file")}; use output "folders" to see where they are.`;
  return showing(1, got, tail);
}
