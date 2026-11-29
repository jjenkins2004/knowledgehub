/* A copy of a repo's files on local disk at its current head, so glob, grep and read run over
   real files and commit_edits plans from them. README.md's "Reading from a local copy" gives the
   access check. */

import { randomBytes } from "node:crypto";
import { cp, mkdir, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { Ctx, ToolError, TreeEntry, blobOf, blobSha, headOf, isRegular, tarballOf, treeOf } from "./github.js";

const ROOT = path.join(tmpdir(), "remote-context");
const EMPTY = path.join(ROOT, "empty");
/** A repo whose compressed archive is bigger than this is refused. */
const MAX_TARBALL = 100 * 1024 * 1024;
/** A repo that unpacks to more than this is refused; gzip can inflate about 1,000 times. */
const MAX_UNPACKED = 512 * 1024 * 1024;
/** More files than this that the archive changed are not fetched one by one. */
const MAX_FETCHED = 200;
/** How long a replaced copy stays on disk, for calls still reading it. */
const OLD_COPY_MS = 60_000;

/** A repo's files on disk at one commit. `entries` holds the commit's tree entries other than
    folders, by path; `tree` is its root tree sha. A copy's folder never changes once made. */
export type Copy = { sha: string; tree: string; dir: string; entries: Map<string, TreeEntry> };

const newest = new Map<string, Copy>(); // repo -> its newest copy
const writing = new Map<string, Promise<Copy>>(); // "repo@sha" -> the copy being written
/** Copies left by an earlier run of the server are never reused, so the first call clears them. */
let cleared: Promise<void> | undefined;

/** The folder holding the repo's files at its current head. An empty repo is an empty folder. */
export async function localCopyOf(ctx: Ctx): Promise<string> {
  const copy = await headCopy(ctx);
  if (copy) return copy.dir;
  await mkdir(EMPTY, { recursive: true });
  return EMPTY;
}

/** The repo's copy at its current head, or null for a repo with no commits. A head with no copy
    yet waits for one to be made, by download unless advance is already making it; a repo too
    large to copy throws a ToolError. */
export async function headCopy(ctx: Ctx): Promise<Copy | null> {
  const sha = await headOf(ctx);
  await (cleared ??= rm(ROOT, { recursive: true, force: true }));
  if (!sha) return null;
  const have = newest.get(ctx.repo);
  if (have?.sha === sha) return have;
  return writing.get(`${ctx.repo}@${sha}`) ?? start(ctx.repo, sha, () => download(ctx, sha));
}

/** Records a commit this server made on top of `from`. Its copy is made from `from`'s folder, so
    the next call downloads nothing; a call that asks for it meanwhile waits for it. */
export function advance(
  ctx: Ctx,
  from: Copy,
  to: { sha: string; tree: string },
  written: { path: string; mode: string; content: string }[],
  deleted: string[]
): void {
  // A read that saw the new head before this call could have started its copy already.
  if (newest.get(ctx.repo)?.sha === to.sha || writing.has(`${ctx.repo}@${to.sha}`)) return;
  // A failure reaches the calls waiting on this copy; the calls after them download the commit.
  start(ctx.repo, to.sha, () => derive(ctx.repo, from, to, written, deleted)).catch(() => {});
}

/** Makes the copy of `repo` at `sha`, then publishes it. Calls that ask for it meanwhile get the same job. */
function start(repo: string, sha: string, make: () => Promise<Copy>): Promise<Copy> {
  const key = `${repo}@${sha}`;
  const job = make()
    .then((copy) => {
      publish(repo, copy);
      return copy;
    })
    .finally(() => writing.delete(key));
  writing.set(key, job);
  return job;
}

/** Makes `copy` the repo's newest, and removes the copy it replaces after OLD_COPY_MS. */
function publish(repo: string, copy: Copy): void {
  const old = newest.get(repo);
  if (old?.sha === copy.sha) return;
  newest.set(repo, copy);
  if (old) setTimeout(() => void rm(old.dir, { recursive: true, force: true }), OLD_COPY_MS).unref();
}

/** Unique per copy, so a replaced copy's delayed removal can never hit a newer copy of the same
    commit. */
const dirFor = (repo: string, sha: string) => path.join(ROOT, repo.replace("/", "__"), `${sha}-${randomBytes(4).toString("hex")}`);

async function download(ctx: Ctx, sha: string): Promise<Copy> {
  const [gz, { tree, entries }] = await Promise.all([tarballOf(ctx, sha, MAX_TARBALL), treeOf(ctx, sha)]);
  let tar: Buffer;
  try {
    tar = await promisify(gunzip)(gz, { maxOutputLength: MAX_UNPACKED });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ERR_BUFFER_TOO_LARGE") throw err;
    throw new ToolError(`${ctx.repo} unpacks to over ${MAX_UNPACKED / 1048576} MB, too large to read here.`);
  }
  const dir = dirFor(ctx.repo, sha);
  const partial = `${dir}.partial`;
  try {
    await mkdir(partial, { recursive: true });
    const archived = new Map<string, string>(); // path -> blob sha of the bytes the archive held
    for (const { rel, body } of regularFiles(tar)) {
      await put(partial, rel, body);
      archived.set(rel, blobSha(body));
    }
    // git archive applies .gitattributes (eol, ident, export-subst, export-ignore), so a file can
    // differ from its stored blob or be missing. Those are fetched as stored.
    const differ = entries.filter((e) => isRegular(e) && archived.get(e.path) !== e.sha && isSafe(e.path));
    if (differ.length > MAX_FETCHED) {
      throw new ToolError(`${ctx.repo} has ${differ.length} files that its .gitattributes changes on download, too many to fetch one at a time.`);
    }
    for (const e of differ) await put(partial, e.path, await blobOf(ctx, e.sha));
    await rename(partial, dir);
  } catch (err) {
    await rm(partial, { recursive: true, force: true });
    throw err;
  }
  return { sha, tree, dir, entries: new Map(entries.map((e) => [e.path, e])) };
}

/** `from`'s files with a commit's writes and deletions applied. */
async function derive(
  repo: string,
  from: Copy,
  to: { sha: string; tree: string },
  written: { path: string; mode: string; content: string }[],
  deleted: string[]
): Promise<Copy> {
  const dir = dirFor(repo, to.sha);
  const partial = `${dir}.partial`;
  const entries = new Map(from.entries);
  try {
    await cp(from.dir, partial, { recursive: true });
    for (const f of written) {
      const body = Buffer.from(f.content, "utf8");
      await put(partial, f.path, body);
      entries.set(f.path, { path: f.path, mode: f.mode, type: "blob", sha: blobSha(body) });
    }
    for (const rel of deleted) {
      const regular = isRegular(entries.get(rel)!);
      entries.delete(rel);
      if (!regular) continue;
      await rm(path.join(partial, rel));
      // git keeps no empty folders, so neither does a copy.
      for (let d = path.dirname(rel); d !== "." && !(await readdir(path.join(partial, d))).length; d = path.dirname(d)) {
        await rmdir(path.join(partial, d));
      }
    }
    await rename(partial, dir);
  } catch (err) {
    await rm(partial, { recursive: true, force: true });
    throw err;
  }
  return { sha: to.sha, tree: to.tree, dir, entries };
}

async function put(dir: string, rel: string, body: Buffer): Promise<void> {
  const file = path.join(dir, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
}

const isSafe = (rel: string) => !!rel && !rel.split("/").some((s) => s === "" || s === "." || s === "..");

/** The regular files in a tar, without the one top folder GitHub puts everything under. Links and
    every other entry type are skipped, so a repo cannot point a read at a file elsewhere on this
    server. */
function* regularFiles(tar: Buffer): Generator<{ rel: string; body: Buffer }> {
  let longName: string | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(field(h, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(h[156]!);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;

    if (type === "x") longName = paxPath(body) ?? longName;
    if (type === "x" || type === "g") continue; // "g" is GitHub's global header, naming the commit
    const name = longName ?? ustarName(h);
    longName = null;
    if (type !== "0" && type !== "\0") continue;
    const rel = name.split("/").slice(1).join("/");
    if (isSafe(rel)) yield { rel, body };
  }
}

const field = (h: Buffer, at: number, len: number) => h.toString("utf8", at, at + len).replace(/\0[\s\S]*$/, "");

/** A ustar name of over 100 bytes is split into a prefix field and a name field. */
function ustarName(h: Buffer): string {
  const name = field(h, 0, 100);
  const prefix = h.toString("ascii", 257, 262) === "ustar" ? field(h, 345, 155) : "";
  return prefix ? `${prefix}/${name}` : name;
}

/** The path in a pax extended header, whose records read `<bytes> <key>=<value>\n`. */
function paxPath(body: Buffer): string | null {
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(0x20, at);
    const len = parseInt(body.toString("ascii", at, space), 10);
    if (space < 0 || !(len > 0)) return null;
    const record = body.toString("utf8", space + 1, at + len - 1);
    if (record.startsWith("path=")) return record.slice(5);
    at += len;
  }
  return null;
}
