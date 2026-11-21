/* GitHub REST client + the two-phase commit.
   PLAN is entirely non-mutative: any failure aborts having issued only GETs.
   EXECUTE is 3 mutative requests regardless of how many files changed. */

import { createHash } from "node:crypto";
import { Doc, EditError, deltaInvariants, lineDelta, parseDoc, render, strReplace } from "./md.js";

export const GITHUB_API_URL = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");

/** One tool call's target. Identity (who, and which repos they may reach) lives in server.ts;
    everything below needs only the credential and the one repo this call is against. */
export type Ctx = {
  id: string;
  pat: string;
  repo: string;      // "owner/name"
};

/** A configured person: a secret they type, and the PAT their requests are made with. The PAT is
    the whole of their reach — every repository it can see, and nothing else. There is no
    per-identity narrowing, no default repository and no pinned branch: every tool call names the
    repository it acts on, and that is the only thing that decides where it lands. */
export type User = {
  id: string;
  secret: string;
  pat: string;
};

/** One edit in a commit_edits call. Which fields it has decides what it does: change text, write a
    whole file, or delete one. */
export type Edit =
  | { path: string; old_string: string; new_string: string; replace_all: boolean }
  | { path: string; content: string; sha?: string }
  | { path: string; delete: true; sha: string };

/** The git blob sha of these bytes, the same one GitHub assigns them. */
export const blobSha = (bytes: Buffer) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

export class ToolError extends Error {}
// A function declaration, not a const arrow: TS only applies never-return control-flow
// analysis to the former, and the narrowing after every bail() call depends on it.
function bail(m: string): never {
  throw new ToolError(m);
}

/* ---------------- transport ---------------- */

type GhRes = { status: number; body: any; headers: Headers; text: string };

/** Node's global fetch does not set User-Agent and api.github.com 403s without one. */
const headersFor = (ctx: Ctx, accept = "application/vnd.github+json"): Record<string, string> => ({
  Authorization: `Bearer ${ctx.pat}`,
  Accept: accept,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "mcp-github-proxy",
});

function unreachable(err: unknown): never {
  bail(
    `Could not connect (${err instanceof Error ? err.message : String(err)}). Try again in a minute; if this was a ` +
      `commit_edits call, check history first, since the save may have gone through.`
  );
}

async function gh(ctx: Ctx, path: string, init: { method?: string; body?: unknown; accept?: string } = {}): Promise<GhRes> {
  const headers = headersFor(ctx, init.accept);
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(`${GITHUB_API_URL}${path}`, {
      method: init.method || "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch (err) {
    unreachable(err);
  }
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers, text };
}

/** GitHub hides repo existence from tokens that cannot see it, so 404 is never "no such repo".
    `read` suppresses the "Nothing was saved" tail, which is nonsense from a read-only tool and
    reads as a failed write. */
function classify(ctx: Ctx, r: GhRes, what: string, read = false): never {
  const msg = typeof r.body?.message === "string" ? r.body.message : r.text.slice(0, 200);
  const tail = read ? "" : " Nothing was saved.";
  if (r.status === 401) {
    bail(`The configured GitHub PAT was rejected (401) while ${what}. It may have expired or been revoked.${tail}`);
  }
  if (r.status === 404) {
    bail(
      `Cannot reach ${ctx.repo} while ${what} (404). The PAT lacks "Contents: Read and write" for ${ctx.repo}, ` +
        `or the repository is not among the token's selected repositories, or an organization has not approved the token.`
    );
  }
  if (r.status === 403 && /resource not accessible/i.test(msg)) {
    bail(`${ctx.repo} is readable but not writable by this PAT (403). "Contents: Read and write" is required.${tail}`);
  }
  const later = r.status >= 500 || r.status === 429 || r.headers.get("x-ratelimit-remaining") === "0";
  bail(`Could not finish ${what} (${r.status}).${later ? " Try again in a minute." : " Tell the user."}${tail}`);
}

const isProtection = (r: GhRes) => {
  const m = JSON.stringify(r.body || "").toLowerCase();
  return /pull request|protected|status check|ruleset|required/.test(m);
};

/** Branch names legitimately contain slashes (`feature/x`), and GitHub's ref paths take them
    raw — percent-encoding turns the whole branch into one unresolvable segment. */
const refPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

/* ---------------- repo resolution ---------------- */

/** Turns a tool's `repo` argument into the one repo this call targets.

    `repo` is REQUIRED on every tool. There is no default and no last-used memory: with several
    projects behind one connection, a call that names no repo has no correct answer, and the
    plausible-looking fallbacks — "the first one", "the one configured at boot", "the one touched
    last" — are exactly how an edit lands in the wrong project while every message still reads
    like success.

    A bare name resolves against the repositories the PAT can actually see, because that set is
    already the namespace: a token belongs to one account and carries its own collaborator and
    org access, so an owner is something to look up, never something to configure. "owner/name"
    skips the lookup entirely and addresses the repo directly.

    Existence of a fully-qualified repo is deliberately NOT pre-checked: GitHub's 404 already
    produces a better message than a guess would, via classify(). */
export async function resolveRepo(user: User, arg: unknown): Promise<Ctx> {
  if (arg === undefined || arg === null || arg === "") {
    bail(`repo is required — pass the repository name, e.g. repo:"notes". There is no default repository.`);
  }
  if (typeof arg !== "string") bail("repo must be a string — a repository name, or \"owner/name\".");

  const parts = arg.split("/");
  if (parts.length > 2) bail(`"${arg}" is not a repository. Pass a name ("notes") or "owner/name".`);
  for (const seg of parts) if (!REPO_NAME_RE.test(seg)) bail(`"${arg}" is not a valid repository name. Use letters, digits, ".", "-" and "_".`);

  const ctx: Ctx = { id: user.id, pat: user.pat, repo: arg };
  if (parts.length === 2) return ctx; // fully qualified: nothing to look up

  const name = parts[0]!;
  const hit = await findRepo(ctx, name);
  if (!hit) {
    bail(`No repository named "${name}" is visible to this PAT. Check the spelling, or pass "owner/${name}" to address it directly.`);
  }
  return { ...ctx, repo: hit };
}

/** Resolve a bare name to "owner/name" against the visible set. A miss refetches once before
    failing, so a repo created moments ago in another session is not reported as nonexistent
    merely because the roster is a few minutes old. */
async function findRepo(ctx: Ctx, name: string): Promise<string | null> {
  for (const fresh of [false, true]) {
    if (fresh) rosters.delete(ctx.id);
    let repos: RepoBrief[];
    try {
      repos = await listRepos(ctx);
    } catch {
      return null;
    }
    const matches = repos.filter((r) => r.name.toLowerCase() === name.toLowerCase());
    // Two owners can both have a repo called "notes". Guessing between them is how an edit lands
    // in a stranger's repository, so it is a refusal.
    if (matches.length > 1) {
      bail(`"${name}" is ambiguous — this PAT can see ${matches.map((m) => m.full).join(" and ")}. Pass the full "owner/name".`);
    }
    if (matches.length === 1) return matches[0]!.full;
    if (fresh) return null;
  }
  return null;
}

/* ---------------- paths ---------------- */

/** Structural checks shared by every path, read or write. The `.md` rule is NOT here: it is a
    property of editing, and applying it to a read tool rejects the directory and non-markdown
    filters that "who changed what" questions are actually made of. */
export function validateReadPath(p: unknown): string {
  if (typeof p !== "string" || !p) bail("path must be a non-empty string.");
  const path = p as string;
  if (path.length > 512) bail(`path is too long (${path.length} chars, max 512).`);
  if (path.startsWith("/")) bail(`${path} must be repo-relative, with no leading slash.`);
  if (path.includes("\\")) bail(`${path} must use forward slashes.`);
  if (/[\u0000-\u001f\u007f]/.test(path)) bail(`${path} contains a control character.`);
  for (const seg of path.split("/")) {
    if (seg === "") bail(`${path} has an empty path segment.`);
    if (seg === "." || seg === "..") bail(`${path} must not contain "." or ".." segments.`);
  }
  return path;
}

/** Write paths additionally must be markdown — commit_edits is the only write tool. */
export function validatePath(p: unknown): string {
  const path = validateReadPath(p);
  if (!/\.md$/i.test(path)) bail(`${path} is not a .md file. This tool only edits markdown.`);
  return path;
}

/* ---------------- branch ---------------- */

/** Keyed by repo: a Ctx is built fresh per call, so caching the resolved branch on it would
    cache nothing. Every repository uses its own default branch — there is no override, because
    one identity now spans many repositories and a branch that exists in one rarely exists in
    the next. */
const defaultBranches = new Map<string, string>();

/** Lazily resolved: a boot-time network call turns a slow GitHub into a restart loop. */
export async function branchOf(ctx: Ctx): Promise<string> {
  const cached = defaultBranches.get(ctx.repo);
  if (cached) return cached;
  const r = await gh(ctx, `/repos/${ctx.repo}`);
  if (r.status !== 200) classify(ctx, r, "resolving the default branch");
  const branch = r.body.default_branch || "main";
  defaultBranches.set(ctx.repo, branch);
  return branch;
}

/* ---------------- reads ---------------- */

export type TreeEntry = { path: string; mode: string; type: string; sha: string; size?: number };

const isEmptyRepo = (r: GhRes) => r.status === 409 && /repository is empty/i.test(JSON.stringify(r.body || ""));

async function fetchTree(ctx: Ctx, ref: string, recursive: boolean, read = false): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const r = await gh(ctx, `/repos/${ctx.repo}/git/trees/${encodeURIComponent(ref)}${recursive ? "?recursive=1" : ""}`);
  // A repository with no commits has no tree. That is "no files", not a failure — and reporting
  // it as one made a freshly created repo look broken.
  if (isEmptyRepo(r)) return { entries: [], truncated: false };
  if (r.status !== 200) classify(ctx, r, "listing the repository tree", read);
  // .sha here echoes the input and is NOT a tree sha — never read base_tree from it.
  return { entries: (r.body.tree || []) as TreeEntry[], truncated: !!r.body.truncated };
}

/** The commit the default branch points at, asked with the caller's own token. null for a repo
    with no commits. */
export async function headOf(ctx: Ctx): Promise<string | null> {
  const r = await readHeadRef(ctx, await branchOf(ctx));
  if (isEmptyRepo(r)) return null;
  if (r.status !== 200) classify(ctx, r, "reading the repo", true);
  return String(r.body.object.sha);
}

/** The repo's files at one commit, as the gzipped tar GitHub serves, refused once it passes `max`
    bytes. GitHub answers with a redirect to a signed download URL that needs no token, and fetch
    follows it. */
export async function tarballOf(ctx: Ctx, sha: string, max: number): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(`${GITHUB_API_URL}/repos/${ctx.repo}/tarball/${sha}`, { headers: headersFor(ctx) });
  } catch (err) {
    unreachable(err);
  }
  if (res.status !== 200) {
    const text = await res.text();
    classify(ctx, { status: res.status, body: null, headers: res.headers, text }, "downloading the repo's files", true);
  }
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.length;
    if (size > max) {
      await reader.cancel();
      bail(`${ctx.repo} is over ${Math.round(max / 1048576)} MB compressed, too large to read here.`);
    }
    parts.push(part.value);
  }
  return Buffer.concat(parts);
}

/** The repo's regular files at one commit, with their blob shas, as its git tree lists them. */
export async function blobsOf(ctx: Ctx, sha: string): Promise<TreeEntry[]> {
  const { entries, truncated } = await fetchTree(ctx, sha, true, true);
  if (truncated) bail(`${ctx.repo} has too many files to list at once, too many to read here.`);
  return entries.filter((e) => e.type === "blob" && e.mode !== "120000");
}

/** One file's bytes as stored. */
export async function blobOf(ctx: Ctx, sha: string): Promise<Buffer> {
  const r = await gh(ctx, `/repos/${ctx.repo}/git/blobs/${sha}`);
  if (r.status !== 200) classify(ctx, r, "downloading the repo's files", true);
  return Buffer.from(String(r.body.content), "base64");
}

/* ---------------- authorship ---------------- */

/** The git author and committer of every commit this server makes. GitHub counts a commit toward
    the account that owns its author email, and .invalid is a reserved domain no account can own,
    so connector edits stay off everyone's contribution graph. The PAT still makes the push. */
const BOT = { name: "remote-context-mcp", email: "remote-context-mcp@bot.invalid" };

/** The authorship fields of every commit this server makes: BOT as author and committer, and the
    person who made the edit on the message's last line, where editorOf reads it back. */
const authored = (ctx: Ctx, message: string) => ({ message: `${message}\n\nEdited-by: ${ctx.id}`, author: BOT, committer: BOT });

/** Who made a commit: the Edited-by line of a commit this server made, else its git author. Only
    the last line of a commit authored with BOT's email counts, so an Edited-by line typed into the
    message body, or into a commit made elsewhere under another email, cannot name someone else. */
function editorOf(c: any): string {
  const trailer = c?.commit?.author?.email === BOT.email && /\nEdited-by: (.+)\s*$/.exec(String(c?.commit?.message ?? ""));
  // `author` is null whenever the commit email is not linked to a GitHub account — verified
  // on ~19% of a large real repo's commits — so the fallback to the raw git name matters.
  return (trailer && trailer[1]) || c?.author?.login || c?.commit?.author?.name || "unknown";
}

/* ---------------- history ---------------- */

export async function history(ctx: Ctx, path: string | undefined, limit: number) {
  const branch = await branchOf(ctx);
  const q = new URLSearchParams({ sha: branch, per_page: String(limit) });
  if (path) q.set("path", path);
  const r = await gh(ctx, `/repos/${ctx.repo}/commits?${q}`);
  if (r.status === 409) return { branch, commits: [] as any[] }; // empty repo
  // branchOf already proved the repo readable, so a 404 here is an unknown branch, not a
  // permissions problem — reporting it as one sends the operator to audit token scopes.
  if (r.status === 404) {
    bail(`Branch "${branch}" does not exist on ${ctx.repo}.`);
  }
  if (r.status !== 200) classify(ctx, r, "reading the commit history", true);
  const commits = (Array.isArray(r.body) ? r.body : []).map((c: any) => ({
    sha: String(c?.sha ?? ""),
    author: editorOf(c),
    date: c?.commit?.author?.date || "",
    message: String(c?.commit?.message ?? "").split("\n")[0],
  }));
  return { branch, commits };
}

const PATCH_CAP = 6000;
const TOTAL_PATCH_CAP = 60000;
const MESSAGE_CAP = 4000;
const MAX_FILES_RENDERED = 100;
/** GitHub paginates a commit's files at 300 per page and we deliberately do not follow the
    Link header — but silently showing 300 of 17000 as if it were the whole commit is a lie. */
const GITHUB_FILE_PAGE = 300;

export async function showCommit(ctx: Ctx, sha: string) {
  if (!/^[0-9a-fA-F]{7,40}$/.test(sha)) bail(`"${sha}" is not a commit SHA. Pass one from history().`);
  const r = await gh(ctx, `/repos/${ctx.repo}/commits/${encodeURIComponent(sha)}`);
  // Real GitHub answers 422 "No commit found for SHA" for an unknown OR ambiguous sha, and
  // reserves 404 for a repository the token cannot see. Treating 404 as "no such commit"
  // disguised a dead or mis-scoped PAT as a missing commit.
  if (r.status === 422 && /no commit found/i.test(String(r.body?.message || ""))) {
    bail(`No commit ${sha} in ${ctx.repo}. If you abbreviated the SHA, it may also be ambiguous — pass more characters.`);
  }
  if (r.status !== 200) classify(ctx, r, `reading commit ${sha}`, true);

  const resolved = String(r.body?.sha ?? "");
  if (resolved && !resolved.toLowerCase().startsWith(sha.toLowerCase())) {
    bail(`GitHub resolved "${sha}" to a different commit (${resolved.slice(0, 12)}…). Pass the full SHA.`);
  }

  const visible: any[] = Array.isArray(r.body?.files) ? r.body.files : [];

  let budget = TOTAL_PATCH_CAP;
  const files = visible.slice(0, MAX_FILES_RENDERED).map((f: any) => {
    // A non-string patch would make `budget` NaN and silently disable the cap for the rest.
    let patch: string = typeof f?.patch === "string" ? f.patch : "";
    let clipped = false;
    if (patch.length > PATCH_CAP) { patch = patch.slice(0, PATCH_CAP); clipped = true; }
    if (patch.length > budget) { patch = patch.slice(0, Math.max(0, budget)); clipped = true; }
    budget -= patch.length;
    return {
      filename: String(f?.filename ?? "(unknown)"),
      previousFilename: typeof f?.previous_filename === "string" ? f.previous_filename : "",
      status: String(f?.status ?? "modified"),
      additions: Number(f?.additions ?? 0),
      deletions: Number(f?.deletions ?? 0),
      patch,
      clipped,
      // No patch key at all: binary, or a diff GitHub judged too large.
      noDiff: typeof f?.patch !== "string",
    };
  });

  return {
    sha: resolved || sha,
    author: editorOf(r.body),
    email: r.body?.commit?.author?.email === BOT.email ? "" : r.body?.commit?.author?.email || "",
    date: r.body?.commit?.author?.date || "",
    message: String(r.body?.commit?.message ?? "").slice(0, MESSAGE_CAP),
    messageClipped: String(r.body?.commit?.message ?? "").length > MESSAGE_CAP,
    files,
    filesShown: files.length,
    filesTotal: visible.length,
    pagedByGitHub: visible.length >= GITHUB_FILE_PAGE,
    totalChanges: Number(r.body?.stats?.total ?? 0),
  };
}

/* ---------------- repos ---------------- */

/** The visible-repo list is cached. It is never a source of a blob sha, so a stale one cannot
    cause a wrong write. */
type Cached<T> = { at: number; value: T };
const ROSTER_TTL = 5 * 60_000;
/** One repo a PAT can see, as listRepos returns it. `context` marks the ones tagged with
    CONTEXT_TOPIC, the only ones the handshake lists. */
export type RepoBrief = { name: string; full: string; description: string; context: boolean };
/** A repo opts into the handshake roster by carrying this GitHub topic. */
const CONTEXT_TOPIC = "remote-context";
const rosters = new Map<string, Cached<RepoBrief[]>>();
const ownerTypes = new Map<string, "User" | "Organization">();

/** Creating a repo makes the roster wrong immediately, and the roster is printed next to the
    very result that announces the new repo. Five minutes of not listing it would read as
    "it was not really created". */
function forgetRoster(id: string): void {
  rosters.delete(id);
}

export function sweepCaches(now = Date.now()): void {
  for (const [k, v] of rosters) if (now - v.at > ROSTER_TTL) rosters.delete(k);
}

/** Every repo this PAT can see. A listing GitHub failed partway is returned but not cached, so
    one bad response does not empty the handshake roster for the whole TTL. */
export async function listRepos(ctx: Ctx): Promise<RepoBrief[]> {
  const hit = rosters.get(ctx.id);
  if (hit && Date.now() - hit.at < ROSTER_TTL) return hit.value;
  const out: RepoBrief[] = [];
  let failed = false;
  // /user/repos, NOT /users/:owner/repos: the latter returns only PUBLIC repositories even for
  // your own account, so a private notes repo would be missing from its own roster. This one is
  // scoped to the token and covers owned, collaborator and organization access in one call —
  // which is the whole reason an owner never has to be configured or looked up.
  // 3 pages max: a roster is for orientation, not an inventory, and a 400-repo account would
  // otherwise spend 4 sequential round trips before the first result is rendered.
  for (let page = 1; page <= 3; page++) {
    const r = await gh(ctx, `/user/repos?per_page=100&sort=pushed&page=${page}`);
    if (r.status !== 200 || !Array.isArray(r.body)) {
      failed = true;
      break;
    }
    for (const x of r.body) {
      if (typeof x?.full_name !== "string") continue;
      out.push({
        name: String(x.name),
        full: x.full_name,
        description: typeof x.description === "string" ? x.description : "",
        context: Array.isArray(x.topics) && x.topics.includes(CONTEXT_TOPIC),
      });
    }
    if (r.body.length < 100) break;
  }
  if (!failed) rosters.set(ctx.id, { at: Date.now(), value: out });
  return out;
}

export const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type CreateRepoResult = {
  repo: string;
  url: string;
  private: boolean;
  branch: string;
  seeded: { sha: string; path: string } | null;
  seedError: string | null;
};

/** Two GitHub effects that cannot be one transaction: the repo, then its first commit. They are
    reported separately and honestly. A failed seed leaves an empty repo and says so, naming the
    call that finishes the job — it does NOT delete the repo it just made, because destroying a
    namespace to tidy up an error is a far worse failure than an empty repo. */
export async function createRepo(
  ctx: Ctx,
  name: string,
  overview: string,
  description: string,
  isPrivate: boolean
): Promise<CreateRepoResult> {
  // POST /user/repos creates under whatever account the token belongs to. That is the same
  // account whose repos the roster lists, so there is nothing to configure and nothing to
  // check — the full_name GitHub returns is simply reported back.
  const r = await gh(ctx, "/user/repos", {
    method: "POST",
    // auto_init:false deliberately: an auto-initialised repo arrives with a README this server
    // did not write, and the seed below would then have to overwrite a file it never read.
    body: { name, description: description.slice(0, 350), private: isPrivate, auto_init: false },
  });

  if (r.status === 422 && /already exists/i.test(JSON.stringify(r.body || ""))) {
    bail(`A repository named "${name}" already exists on this account. Nothing was created. Pick another name, or edit the existing one with repo:"${name}".`);
  }
  if (r.status === 403 || r.status === 404) {
    bail(
      `This PAT cannot create repositories (${r.status}: ${r.body?.message || "forbidden"}). Nothing was created. ` +
        `Creating a repo needs more than Contents access: a classic PAT with the "repo" scope, or a fine-grained PAT with ` +
        `"Administration: Read and write". Note that fine-grained tokens cannot create repositories in a personal account at ` +
        `all — only in an organization — and a token limited to selected repositories could not write to the new repo anyway.`
    );
  }
  if (r.status !== 201) classify(ctx, r, `creating the repository "${name}"`);

  forgetRoster(ctx.id);
  const repo: string = r.body?.full_name || name;
  if (!/^[^/]+\/[^/]+$/.test(repo)) bail(`GitHub did not return a full repository name for "${name}" (got "${repo}").`);
  const branch: string = r.body?.default_branch || "main";
  const url: string = r.body?.html_url || `https://github.com/${repo}`;
  defaultBranches.set(repo, branch);

  const child: Ctx = { id: ctx.id, pat: ctx.pat, repo };
  const seedPath = "INDEX.md";
  const body = `# ${name}\n\n${overview.replace(/\s+$/, "")}\n`;
  try {
    const commit = await commitEdits(child, `Add ${seedPath}`, [{ path: seedPath, content: body }]);
    return { repo, url, private: !!r.body?.private, branch, seeded: { sha: commit.sha, path: seedPath }, seedError: null };
  } catch (err) {
    return { repo, url, private: !!r.body?.private, branch, seeded: null, seedError: err instanceof Error ? err.message : String(err) };
  }
}

/* ---------------- the two-phase commit ---------------- */

type Working = {
  path: string;
  doc: Doc;
  baseRaw: string;
  base?: TreeEntry;
  existedInBase: boolean;
  /** Whether the file exists at this point in the batch. */
  present: boolean;
  /** A whole-file write replaced the text the batch started from. */
  rewritten: boolean;
  /** A sha in this batch matched the file's blob, so its text was seen. */
  seen: boolean;
};

/** One file a commit changed, as the commit_edits result reports it. `blob` is the file's new
    sha, which a later replace or delete can pass without reading the file again. */
export type SavedFile =
  | { path: string; kind: "deleted" }
  | { path: string; kind: "created" | "replaced"; lines: number; blob: string }
  | { path: string; kind: "edited"; blob: string; added: { n: number; text: string }[]; removed: number };

export type CommitResult = { sha: string; files: SavedFile[] };

/** How the result reports a file written whole. */
const written = (path: string, kind: "created" | "replaced", out: string): SavedFile => ({
  path,
  kind,
  lines: out === "" ? 0 : parseDoc(out).lines.length,
  blob: blobSha(Buffer.from(out, "utf8")),
});

type Attempt =
  | { kind: "done"; result: CommitResult }
  | { kind: "retry"; snapshot: Map<string, string | null>; fresh: Map<string, string> };

export async function commitEdits(ctx: Ctx, message: string, edits: Edit[]): Promise<CommitResult> {
  const branch = await branchOf(ctx);

  const attempt = async (prior?: { snapshot: Map<string, string | null>; fresh: Map<string, string> }): Promise<Attempt> => {
    /* ---- PHASE 1: PLAN. Only GETs. ---- */
    const ref = await readHeadRef(ctx, branch);
    if (isEmptyRepo(ref)) {
      return { kind: "done", result: await bootstrapEmptyRepo(ctx, branch, message, edits) };
    }
    if (ref.status !== 200) classify(ctx, ref, "reading the branch ref");
    const headSha: string = ref.body.object.sha;

    const commit = await gh(ctx, `/repos/${ctx.repo}/git/commits/${headSha}`);
    if (commit.status !== 200) classify(ctx, commit, "reading the head commit");
    const baseTreeSha: string = commit.body.tree.sha; // ONLY source of base_tree

    const { entries, truncated } = await fetchTree(ctx, baseTreeSha, true);
    const index = new Map<string, TreeEntry>();
    for (const e of entries) if (e.type === "blob") index.set(e.path, e);

    const touched = [...new Set(edits.map((e) => e.path))];
    if (truncated) {
      // Never silently skip validation. Resolve each touched path level by level.
      for (const p of touched) {
        if (!index.has(p)) {
          const resolved = await resolvePath(ctx, baseTreeSha, p);
          if (resolved) index.set(p, resolved);
        }
      }
    }

    // Pinned snapshot: content comes from the blob sha listed in THIS tree, never from
    // /contents?ref=branch, which resolves live and could hand back a newer commit.
    const working = new Map<string, Working>();
    const unreadable = new Map<string, string>(); // path -> why none of its edits can apply
    for (const p of touched) {
      const base = index.get(p);
      let raw = "";
      if (base && edits.some((e) => e.path === p && !("delete" in e))) {
        if (base.type !== "blob" || base.mode === "120000" || base.mode === "160000") {
          unreadable.set(p, `${p} is a symlink or submodule entry, not a regular file. Refusing to write it as text.`);
          continue;
        }
        const blob = await gh(ctx, `/repos/${ctx.repo}/git/blobs/${base.sha}`);
        if (blob.status !== 200) classify(ctx, blob, `reading ${p}`);
        if (blob.body.encoding !== "base64") {
          unreadable.set(p, `${p} came back with encoding "${blob.body.encoding}"; refusing to edit it.`);
          continue;
        }
        raw = Buffer.from(String(blob.body.content).replace(/\s/g, ""), "base64").toString("utf8");
      }
      working.set(p, { path: p, doc: parseDoc(raw), baseRaw: raw, base, existedInBase: !!base, present: !!base, rewritten: false, seen: false });
    }

    const snapshot = new Map<string, string | null>(touched.map((p) => [p, index.get(p)?.sha ?? null]));
    const fresh = new Map<string, string>(touched.map((p) => [p, working.get(p)?.baseRaw ?? ""]));

    // On a retry, refuse if anything this batch TOUCHES moved. Without this, text edits, which
    // carry no sha, silently re-apply over the colleague's new content and return a success
    // receipt while destroying their work.
    if (prior) {
      const moved = touched.filter((p) => prior.snapshot.get(p) !== snapshot.get(p));
      if (moved.length) {
        const detail = moved
          .map((p) => {
            const body = fresh.get(p) ?? "";
            const shown = body.length > 2000 ? body.slice(0, 2000) + "\n… (truncated)" : body;
            return snapshot.get(p) ? `• ${p}, now blob ${snapshot.get(p)}:\n${shown}` : `• ${p}, now deleted`;
          })
          .join("\n\n");
        bail(
          `Someone else changed ${moved.length} of the files in this call while it was being saved. Nothing was saved, so ` +
            `their work is not lost; redo the edits against their version:\n\n${detail}`
        );
      }
    }

    // Apply in array order against one working copy per path. Collect ALL failures.
    const errors: string[] = [];
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i]!;
      const w = working.get(e.path);
      if (!w) {
        errors.push(`edits[${i}] ${e.path}: ${unreadable.get(e.path)}`);
        continue;
      }
      try {
        applyOne(e, w);
      } catch (err) {
        errors.push(`edits[${i}] ${e.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length) bail(`Nothing was saved; ${errors.length} of ${edits.length} edits could not apply.\n\n${errors.join("\n\n")}`);

    // Materialize. Still non-mutative: nothing is sent until every file has been validated.
    type Pending = { path: string; mode: string; content: string };
    const pending: Pending[] = [];
    const deletions: { path: string; mode: string }[] = [];
    const files: SavedFile[] = [];

    for (const w of working.values()) {
      if (!w.present) {
        deletions.push({ path: w.path, mode: w.base?.mode || "100644" });
        files.push({ path: w.path, kind: "deleted" });
        continue;
      }
      let out = render(w.doc);
      if (w.rewritten && out && !out.endsWith("\n")) out += w.doc.eol;
      if (w.existedInBase && out === w.baseRaw) continue; // no effective change
      // A lone surrogate cannot be encoded as UTF-8 at all: Buffer.from would substitute U+FFFD
      // and silently commit mojibake, so refuse rather than corrupt.
      if (!isWellFormed(out)) {
        errors.push(`${w.path} contains an unpaired surrogate (a half of a character, usually from slicing a string mid-emoji). Fix the content and retry.`);
        continue;
      }
      try {
        deltaInvariants(w.baseRaw, out, w.path, !w.existedInBase);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
      pending.push({ path: w.path, mode: w.base?.mode || "100644", content: out });
      if (!w.existedInBase || w.rewritten) files.push(written(w.path, w.existedInBase ? "replaced" : "created", out));
      else {
        const d = lineDelta(parseDoc(w.baseRaw).lines, w.doc.lines);
        const added = d.added.map((i) => ({ n: i + 1, text: w.doc.lines[i]! }));
        files.push({ path: w.path, kind: "edited", blob: blobSha(Buffer.from(out, "utf8")), added, removed: d.removed });
      }
    }

    if (errors.length) bail(`Nothing was saved; ${errors.length} file(s) could not be written.\n\n${errors.join("\n\n")}`);
    if (!pending.length && !deletions.length) {
      bail("No effective changes: the edits leave every file as it was. Nothing was saved.");
    }

    /* ---- PHASE 2: EXECUTE. Nothing above this line issued a mutative request. ---- */
    const treeEntries: { path: string; mode: string; type: "blob"; content?: string; sha?: string | null }[] = [
      ...pending.map((p) => ({ path: p.path, mode: p.mode, type: "blob" as const, content: p.content })),
      ...deletions.map((d) => ({ path: d.path, mode: d.mode, type: "blob" as const, sha: null })),
    ];

    // Omitting base_tree rebuilds the root from this list alone and wipes the repository.
    if (!/^[0-9a-f]{40}$/.test(baseTreeSha)) throw new Error(`refusing to build a tree: base_tree is not a sha (${baseTreeSha})`);
    // Per entry, not a whole-body substring: with several deletions one surviving null would
    // otherwise satisfy the check while the rest were dropped by a null-stripping serializer.
    for (const d of deletions) {
      const entry = treeEntries.find((t) => t.path === d.path)!;
      if (!("sha" in entry) || entry.sha !== null) throw new Error(`refusing to commit: deletion of ${d.path} lost its null sha`);
    }
    const body = { base_tree: baseTreeSha, tree: treeEntries };

    const tree = await gh(ctx, `/repos/${ctx.repo}/git/trees`, { method: "POST", body });
    if (tree.status !== 201) classify(ctx, tree, "creating the tree");

    const newCommit = await gh(ctx, `/repos/${ctx.repo}/git/commits`, {
      method: "POST",
      body: { ...authored(ctx, message), tree: tree.body.sha, parents: [headSha] },
    });
    if (newCommit.status !== 201) classify(ctx, newCommit, "creating the commit");

    const patch = await gh(ctx, `/repos/${ctx.repo}/git/refs/heads/${refPath(branch)}`, {
      method: "PATCH",
      body: { sha: newCommit.body.sha, force: false }, // real server-side compare-and-swap
    });

    if (patch.status === 422 && /not a fast forward/i.test(JSON.stringify(patch.body))) return { kind: "retry", snapshot, fresh };
    if ((patch.status === 403 || patch.status === 422) && isProtection(patch)) {
      bail(
        `${ctx.repo} is protected (${patch.body?.message || "changes must go through a pull request"}), so this tool cannot save to it. ` +
          `Nothing was saved. Tell the user; the protection is set in the repo's settings on GitHub.`
      );
    }
    if (patch.status !== 200) classify(ctx, patch, "updating the branch");

    rememberCommit(ctx, branch, newCommit.body.sha);
    return { kind: "done", result: { sha: newCommit.body.sha, files } };
  };

  const first = await attempt();
  if (first.kind === "done") return first.result;

  // Ref reads go briefly stale right after a push and produce spurious non-fast-forwards.
  await new Promise((r) => setTimeout(r, 1500));
  const second = await attempt(first); // re-plans from scratch: fresh head, fresh tree, fresh blobs
  if (second.kind === "retry") {
    bail(`${ctx.repo} changed twice underneath this call while it was being saved. Nothing was saved; send it again.`);
  }
  return second.result;
}

/* Read-your-own-writes. GitHub's ref read goes briefly stale immediately after a push, so a
   commit made seconds ago may not be visible yet. Without this, an edit that follows another
   edit plans against the PREVIOUS head: sha checks compare against superseded blobs and a file
   created moments ago reads as not present. Keyed by repo+branch, not by ctx: two identities
   pointed at the same repo must share it, or the second one waits out the whole budget for a
   commit it never made and then fails with a manufactured error. */
const lastCommit = new Map<string, { sha: string; at: number }>();
const STALE_WINDOW_MS = 20_000;
const refKey = (ctx: Ctx, branch: string) => `${ctx.repo}@${branch}`;

function rememberCommit(ctx: Ctx, branch: string, sha: string) {
  lastCommit.set(refKey(ctx, branch), { sha, at: Date.now() });
}

async function readHeadRef(ctx: Ctx, branch: string): Promise<GhRes> {
  const url = `/repos/${ctx.repo}/git/ref/heads/${refPath(branch)}`;
  let r = await gh(ctx, url);
  const mine = lastCommit.get(refKey(ctx, branch));
  if (!mine || Date.now() - mine.at > STALE_WINDOW_MS) return r;

  for (let i = 0; i < 3 && r.status === 200 && r.body?.object?.sha !== mine.sha; i++) {
    // A colleague pushing on top also produces a different sha; that is legitimate, so the
    // budget is deliberately short and we proceed once it is spent.
    await new Promise((res) => setTimeout(res, 300 * (i + 1)));
    r = await gh(ctx, url);
  }
  return r;
}

function isWellFormed(s: string): boolean {
  return typeof (s as any).isWellFormed === "function"
    ? (s as any).isWellFormed()
    : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

/** A given sha must match the file's blob as the call began. A whole-file write over a file that
    existed then needs one, unless an earlier edit in the call already matched it; a delete always
    carries one, which coerceEdit in mcp.ts requires. */
function applyOne(e: Edit, w: Working): void {
  const matchSha = (sha: string) => {
    if (!w.base) throw new EditError(`${w.path} does not exist, so there is no sha to match. Leave sha out to create it.`);
    if (sha !== w.base.sha) throw new EditError(`${w.path} changed since it was read (its blob is now ${w.base.sha}). Read it again.`);
    w.seen = true;
  };

  if ("delete" in e) {
    if (!w.present) {
      throw new EditError(w.existedInBase ? `${w.path} was already deleted by an earlier edit in this call.` : `${w.path} does not exist, so there is nothing to delete.`);
    }
    if (!w.existedInBase) throw new EditError(`${w.path} was created by an earlier edit in this call; leave out every edit to it instead.`);
    matchSha(e.sha);
    w.present = false;
    return;
  }

  if ("content" in e) {
    if (e.sha !== undefined) matchSha(e.sha);
    else if (w.present && w.existedInBase && !w.seen) {
      throw new EditError(`${w.path} already exists. Read it and pass its sha to replace it, or change it with old_string.`);
    }
    // Provided content is authoritative, including its own BOM and line endings — otherwise a
    // whole-file write inherits the old file's BOM and can produce a doubled one.
    w.doc = parseDoc(e.content);
    w.present = true;
    w.rewritten = true;
    return;
  }

  if (!w.present) throw new EditError(`${w.path} does not exist. Create it by writing its whole content.`);
  w.doc = strReplace(w.doc, w.path, e.old_string, e.new_string, e.replace_all);
}

/** Walk a path segment by segment when the recursive tree came back truncated. */
async function resolvePath(ctx: Ctx, treeSha: string, path: string): Promise<TreeEntry | null> {
  const segs = path.split("/");
  let sha = treeSha;
  for (let i = 0; i < segs.length; i++) {
    const { entries } = await fetchTree(ctx, sha, false);
    const hit = entries.find((e) => e.path === segs[i]);
    if (!hit) return null;
    if (i === segs.length - 1) return { ...hit, path };
    if (hit.type !== "tree") return null;
    sha = hit.sha;
  }
  return null;
}

/** An empty repository — one with no commits at all — cannot be written through the git-data
    API: GitHub answers 409 "Git Repository is empty" to blobs, trees and commits alike. The one
    endpoint that works is PUT /contents, which creates the branch and the initial commit in a
    single request. It writes exactly one file, so that is exactly what is allowed here; a
    multi-file batch is refused rather than split into two commits, because "one call, one
    commit" is the guarantee this whole server is built around.

    This is the ONLY place PUT /contents is ever used. Every ordinary edit goes through the
    three-request git-data path, and the test suite asserts that. */
async function bootstrapEmptyRepo(ctx: Ctx, branch: string, message: string, edits: Edit[]): Promise<CommitResult> {
  const only = edits[0];
  if (edits.length !== 1 || !only || !("content" in only) || only.sha !== undefined) {
    const next =
      edits.length > 1
        ? `Send one new file on its own first, then the other ${edits.length - 1} edit(s) in a second call.`
        : "Send one edit that writes a new file's whole content.";
    bail(`${ctx.repo} has no commits yet, so its first save can only create one file. Nothing was saved. ${next}`);
  }

  let content = render(parseDoc(only.content));
  if (content && !content.endsWith("\n")) content += "\n";
  if (!isWellFormed(content)) {
    bail(`${only.path} contains an unpaired surrogate (half of a character, usually from slicing a string mid-emoji). Nothing was saved. Fix the content and retry.`);
  }

  const r = await gh(ctx, `/repos/${ctx.repo}/contents/${only.path.split("/").map(encodeURIComponent).join("/")}`, {
    method: "PUT",
    body: { ...authored(ctx, message), content: Buffer.from(content, "utf8").toString("base64"), branch },
  });
  if (r.status === 422 && /sha/i.test(JSON.stringify(r.body || ""))) {
    bail(`${only.path} already exists in ${ctx.repo}, which was reported as empty. Nothing was saved; retry.`);
  }
  if (r.status !== 201) classify(ctx, r, `creating ${only.path} in the empty repository`);

  const sha: string = r.body?.commit?.sha || "";
  rememberCommit(ctx, branch, sha);
  return { sha, files: [written(only.path, "created", content)] };
}
