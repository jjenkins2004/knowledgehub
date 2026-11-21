/* read over a repo's files on local disk (see copy.ts). load reads the files; show turns them
   and the checked arguments into the result text, which docs/tool-interface.md specifies. */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ToolError, blobSha, validateReadPath } from "./github.js";
import { parseDoc, resolveHeading, scanHeadings, sectionSpan } from "./md.js";

const plural = (n: number, word: string) => `${n.toLocaleString()} ${n === 1 ? word : word + "s"}`;

/** A file longer than this, read from its first line, comes with a heading outline. */
const OUTLINE_LINES = 60;
/** Room a file's header needs. */
const HEADER_ROOM = 200;
/** With less of the budget left than this, a file is listed as not shown. */
const MIN_ROOM = 1000;
/** A file that fits within this factor of the budget is shown whole, not cut just short of its end. */
const CUT_SLACK = 1.1;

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
