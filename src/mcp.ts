/* MCP server: JSON-RPC dispatch and the tools this server exposes.
   No GitHub tool is proxied. This server terminates MCP itself. */

import {
  CommitResult,
  Ctx,
  Edit,
  REPO_NAME_RE,
  ToolError,
  User,
  commitEdits,
  createRepo,
  history,
  listRepos,
  resolveRepo,
  showCommit,
  validatePath,
  validateReadPath,
} from "./github.js";
import { localCopyOf } from "./copy.js";
import { glob, grep, read } from "./files.js";

const KNOWN_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const FALLBACK_VERSION = "2025-06-18";

/* ---------------- tool definitions ---------------- */

const EDIT_PATH = { type: "string", description: 'Repo path ending in .md, e.g. "companies/palantir.md".' };

// No field names the kind: an edit is told apart by which fields it has.
const EDIT_SCHEMA = {
  anyOf: [
    {
      title: "Change text",
      type: "object",
      properties: {
        path: EDIT_PATH,
        old_string: {
          type: "string",
          description: "The exact text to replace, copied from read output. It must appear once in the file unless replace_all is set.",
        },
        new_string: { type: "string", description: "The text that replaces old_string." },
        replace_all: { type: "boolean", description: "Replace every occurrence of old_string. Default false." },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
    {
      title: "Write a whole file",
      type: "object",
      properties: {
        path: EDIT_PATH,
        content: { type: "string", description: "The file's whole new text." },
        sha: {
          type: "string",
          description: "The file's blob SHA, from read or a commit_edits result. Required when the file exists; leave it out to create a new file.",
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    {
      title: "Delete a file",
      type: "object",
      properties: {
        path: EDIT_PATH,
        delete: { type: "boolean", const: true },
        sha: { type: "string", description: "The file's blob SHA, from read or a commit_edits result." },
      },
      required: ["path", "delete", "sha"],
      additionalProperties: false,
    },
  ],
};

const REPO_PROP = { type: "string", description: "The repo to act on, by its name in the list in your instructions." };

export const TOOLS = [
  // docs/tool-interface.md specifies every tool's results.
  {
    name: "glob",
    title: "Find files",
    description:
      "Find files in a repo by path pattern. Returns matching paths and sizes, no content; when there are too many to list, it " +
      "counts them by folder instead. Use it to see what a repo or folder holds, or to check that a file exists before reading or " +
      "creating it.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        pattern: {
          type: "string",
          description:
            'Glob over repo paths. "*" matches within one folder, "**" across folders, and {a,b} either one: "**", ' +
            '"companies/*.md", "**/*palantir*", "{prep,interviews}/**".',
        },
      },
      required: ["repo", "pattern"],
      additionalProperties: false,
    },
    annotations: { title: "Find files", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "grep",
    title: "Search file text",
    description:
      "Search the text of every file in a repo with a regular expression (ripgrep syntax: no lookaround or backreferences), " +
      'case-insensitive unless case_sensitive is set. Search several terms at once with alternation, e.g. "palantir|onsite|recruiter". ' +
      'Three outputs: "lines" (default) gives matching lines with line numbers and the lines around them, grouped by file, ' +
      'most-matched files first ("12:" marks a matching line, "11-" a line around it); "files" gives each matching file with its ' +
      'count of matching lines, which also answers "how many"; "folders" gives the same counts per folder, the quickest way to see ' +
      "where a topic lives in a big repo. The first line always gives the totals and says when the result shows only part of them: " +
      "then lines output shows the first matches of each file and lists the files it left out, and a long line is shortened to the " +
      "part around the match. Read whole files with read, and copy old_string for commit_edits from read output, not from these " +
      "numbered lines.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        pattern: { type: "string", description: "Regular expression." },
        path: {
          type: "string",
          description:
            'Limit the search to a folder ("companies/"), a file ("pipeline.md"), or a glob ("**/*.md", ' +
            '"briefings/2026-11-19*.md", "{decisions,work}/**"). Default: the whole repo.',
        },
        exclude: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: 'A folder or glob to skip, or a list of them, e.g. "research/" or "**/*.csv"; a glob is matched from the repo root.',
        },
        context: { type: "integer", minimum: 0, maximum: 20, description: "Lines shown before and after each match. Default 3." },
        output: { type: "string", enum: ["lines", "files", "folders"], description: 'Default "lines".' },
        word: { type: "boolean", description: "Match whole words only. Default false." },
        case_sensitive: { type: "boolean", description: "Default false; set it for tickers and acronyms such as META." },
      },
      required: ["repo", "pattern"],
      additionalProperties: false,
    },
    annotations: { title: "Search file text", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "read",
    title: "Read files",
    description:
      "Read files from a repo: whole files, several in one call, a window of lines from one file, or one section " +
      "by its heading. Each file comes with its blob SHA, which commit_edits needs to replace or delete it. A long file read from " +
      "its first line also comes with a heading outline and line ranges. When a result is full, it says where to continue.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        paths: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: { type: "string" },
          description:
            'Repo paths, e.g. ["INDEX.md", "companies/palantir.md"]. A path that does not exist reports its own error and the ' +
            "others still return.",
        },
        offset: { type: "integer", minimum: 1, description: "First line to return, 1-based. Only with a single path." },
        limit: { type: "integer", minimum: 1, description: "Number of lines to return from offset. Only with a single path. Default: to the end of the file." },
        section: {
          type: "string",
          description:
            'A heading or the start of one, e.g. "Lean", "SHEIN to production — who builds what", or "BABA > Lean" when the ' +
            "text is not unique; the start must match exactly one heading, and the error names every heading it matched. Returns " +
            "that section with its subsections. Only with a single path, instead of offset and limit.",
        },
      },
      required: ["repo", "paths"],
      additionalProperties: false,
    },
    annotations: { title: "Read files", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "history",
    title: "Commit history",
    description:
      "List recent commits, newest first, with who made each one and when. Pass a path to get only the commits that touched " +
      "that file. Read-only. A commit made through this connector names the person who made the edit, and any other its " +
      "account name or git author name, so this answers who changed what. Use show_commit with a sha from here to see the actual diff.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        path: {
          type: "string",
          description:
            'Optional repo-relative path — a file ("docs/guide.md") or a directory ("docs"). Omit for the whole repository. ' +
            "Does not follow renames: commits from before a rename are listed under the old path.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many commits to return. Default 20." },
      },
      required: ["repo"],
      additionalProperties: false,
    },
    annotations: { title: "Commit history", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "show_commit",
    title: "Show a commit diff",
    description:
      "Show one commit: who made it, its date, full message, and the diff of every file it changed. Read-only. Take the sha from history().",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        sha: { type: "string", description: "The commit SHA, full or abbreviated (at least 7 hex characters)." },
      },
      required: ["repo", "sha"],
      additionalProperties: false,
    },
    annotations: { title: "Show a commit diff", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "commit_edits",
    title: "Commit markdown edits",
    description:
      "Save changes to a repo as EXACTLY ONE commit: every edit applies, or nothing is saved, and a file is unchanged until this " +
      "returns a commit SHA. Put every change the user agreed to into one call; edits apply in order, so a later edit sees the " +
      "result of an earlier one. An edit is one of three kinds, told apart by its fields: change text (old_string and new_string), " +
      "write a whole file (content), or delete a file (delete). To add text, repeat the line it goes after in both old_string and " +
      "new_string. Replacing or deleting a file that exists needs its sha, from read or a commit_edits result. When you add, " +
      "move or remove a file, update the index file that lists that folder's files (usually its index.md or INDEX.md) in the " +
      "same call. Every path must end in .md. The result shows the changed lines and each file's new sha, so you don't need to " +
      "read a file again to check it or to edit it again.",
    inputSchema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        message: { type: "string", minLength: 1, maxLength: 2000, description: "The commit message." },
        edits: { type: "array", minItems: 1, maxItems: 100, items: EDIT_SCHEMA, description: "Applied in order." },
      },
      required: ["repo", "message", "edits"],
      additionalProperties: false,
    },
    annotations: { title: "Commit markdown edits", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "create_repo",
    title: "Create a repository",
    description:
      "Create a new repo for the user's notes, tag it so new chats list it, and seed its INDEX.md with the overview you give. " +
      "The result names the repo that was actually created; pass that name as repo to the other tools straight away. " +
      "Creating, tagging and seeding are three separate changes, reported one by one, because they cannot be one transaction.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: 'The repository name, without the owner. Letters, digits, ".", "-" and "_".' },
        overview: {
          type: "string",
          description:
            "What this repository is for, in markdown. Becomes the body of its INDEX.md under an H1 of the repo name, so write it " +
            "as the document a reader lands on first — what lives here and where to go next — not as a one-line summary.",
        },
        description: { type: "string", description: "The repo's one-line description. Defaults to the overview's first line. Capped at 350 characters." },
        private: { type: "boolean", description: "Default true. Pass false only for a repository that should be world-readable." },
      },
      required: ["name", "overview"],
      additionalProperties: false,
    },
    annotations: { title: "Create a repository", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

/* ---------------- helpers ---------------- */

const text = (s: string) => ({ content: [{ type: "text", text: s }] });
const toolError = (s: string) => ({ content: [{ type: "text", text: s }], isError: true });

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function str(v: unknown, field: string): string {
  if (typeof v !== "string") throw new ToolError(`${field} must be a string.`);
  return v;
}

const flag = (v: unknown, name: string) => {
  if (v !== undefined && typeof v !== "boolean") throw new ToolError(`${name} must be true or false.`);
  return v === true;
};

const int = (v: unknown, name: string) => {
  if (!Number.isInteger(v) || (v as number) < 1) throw new ToolError(`${name} must be a whole number of at least 1.`);
  return v as number;
};

const plural = (n: number, word: string) => `${n.toLocaleString()} ${n === 1 ? word : word + "s"}`;

/** The result budget docs/tool-interface.md sets, and says why it is 60,000. */
const RESULT_BUDGET = 60_000;
const LINE_CAP = 500;
/** The most characters of one file's diff that show_commit returns. */
const PATCH_CAP = 6000;
/** Room kept per file for the newline before its header and one note line after it. */
const TAIL_ROOM = 80;
const clipLine = (s: string) => {
  if (s.length <= LINE_CAP) return s;
  // Never end on the first half of a surrogate pair: a lone one makes the result invalid text.
  const cut = /[\uD800-\uDBFF]/.test(s.charAt(LINE_CAP - 1)) ? LINE_CAP - 1 : LINE_CAP;
  return `${s.slice(0, cut)}… [+${(s.length - cut).toLocaleString()} chars]`;
};

const TEXT_FIELDS = ["old_string", "new_string", "replace_all"];
const EDIT_FIELDS = new Set(["path", "sha", "content", "delete", ...TEXT_FIELDS]);

/** Which fields an edit has decides its kind. claude.ai does not enforce the schema, so a stray
    or mixed field would otherwise be dropped silently. */
function coerceEdit(raw: unknown, i: number): Edit {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ToolError(`edits[${i}] must be an object.`);
  const e = raw as Record<string, unknown>;
  const unknown = Object.keys(e).filter((k) => !EDIT_FIELDS.has(k));
  if (unknown.length) {
    throw new ToolError(
      `edits[${i}] has unknown field(s): ${unknown.join(", ")}. An edit takes path plus old_string and new_string, content, or delete.`
    );
  }
  const path = validatePath(e.path);
  const isText = TEXT_FIELDS.some((k) => k in e);
  const kinds = [isText, "content" in e, "delete" in e].filter(Boolean).length;
  if (!kinds) throw new ToolError(`edits[${i}] needs old_string and new_string to change text, content to write the whole file, or delete: true.`);
  if (kinds > 1) throw new ToolError(`edits[${i}] mixes two kinds of edit. Use old_string and new_string, content, or delete, one kind per edit.`);
  const sha = e.sha === undefined ? undefined : str(e.sha, `edits[${i}].sha`);
  if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha)) throw new ToolError(`edits[${i}].sha must be the 40-character blob sha that read or a commit_edits result gave (got "${sha}").`);

  if (isText) {
    if (sha !== undefined) throw new ToolError(`edits[${i}] changes text, which takes no sha; sha goes with content or delete.`);
    if (e.replace_all !== undefined && typeof e.replace_all !== "boolean") throw new ToolError(`edits[${i}].replace_all must be true or false.`);
    return { path, old_string: str(e.old_string, `edits[${i}].old_string`), new_string: str(e.new_string, `edits[${i}].new_string`), replace_all: e.replace_all === true };
  }
  if ("content" in e) return { path, content: str(e.content, `edits[${i}].content`), sha };
  if (e.delete !== true) throw new ToolError(`edits[${i}].delete must be true.`);
  if (sha === undefined) throw new ToolError(`edits[${i}] deletes ${path}, which needs its sha from read or a commit_edits result so a file is never deleted unseen.`);
  return { path, delete: true, sha };
}

/** Each changed file with its new blob, then the lines its text edits produced. Every header is
    shown; the lines share what is left of the budget, in file order. */
function savedText(label: string, message: string, r: CommitResult): string {
  const head = (f: CommitResult["files"][number]) =>
    f.kind === "deleted" ? `${f.path} · deleted`
    : f.kind === "edited" ? `${f.path} · +${f.added.length} -${f.removed} · blob ${f.blob}`
    : `${f.path} · ${f.kind} · ${plural(f.lines, "line")} · blob ${f.blob}`;
  const top = `${label}: saved as ${r.sha.slice(0, 7)} "${message.split("\n")[0]}"\n`;
  let left = RESULT_BUDGET - top.length - r.files.reduce((n, f) => n + head(f).length + TAIL_ROOM, 0);
  let out = top;
  for (const f of r.files) {
    out += `\n${head(f)}`;
    if (f.kind !== "edited") continue;
    let shown = 0;
    for (const l of f.added) {
      const row = `\n  ${l.n}: ${clipLine(l.text)}`;
      if (row.length > left) break;
      out += row;
      left -= row.length;
      shown++;
    }
    if (shown < f.added.length) out += `\n  … ${plural(f.added.length - shown, "more changed line")}; read the file to see them`;
  }
  return out;
}

/** A commit with the header of every changed file that fits the budget. The diffs share what is
    left of it in file order, and a diff that does not fit is left out whole. */
function commitText(label: string, c: Awaited<ReturnType<typeof showCommit>>): string {
  const head = (f: (typeof c.files)[number]) =>
    `--- ${f.filename} (${f.status}${f.previousFilename ? ` from ${f.previousFilename}` : ""}, +${f.additions} -${f.deletions}) ---`;
  let top = `commit ${c.sha} in ${label}\nedited by: ${c.author}${c.email ? ` <${c.email}>` : ""}\ndate:      ${c.date}\n\n${c.message}`;
  if (c.messageClipped) top += `\n… message truncated`;
  top += "\n";
  if (!c.files.length) top += `\n(no file changes visible in this commit)\n`;
  // Long paths can make the headers alone pass the budget. The first TAIL_ROOM taken holds the note.
  let left = RESULT_BUDGET - top.length - TAIL_ROOM;
  const files: typeof c.files = [];
  for (const f of c.files) {
    if (head(f).length + TAIL_ROOM > left) break;
    files.push(f);
    left -= head(f).length + TAIL_ROOM;
  }
  const total = c.pagedByGitHub ? `${c.filesTotal} or more` : String(c.filesTotal);
  const note = files.length < c.filesTotal || c.pagedByGitHub ? `\nnote: showing the first ${files.length} of ${total} changed files` : "";
  let out = top;
  for (const f of files) {
    out += `\n${head(f)}\n`;
    const patch = f.patch.slice(0, PATCH_CAP);
    if (f.noDiff) out += "(no text diff: a binary file, a pure rename, or too large to diff)";
    else if (!patch) out += "(empty diff)";
    else if (patch.length > left) out += "(diff not shown: the result is full; read the file for its current text)";
    else {
      out += patch;
      left -= patch.length;
      if (patch.length < f.patch.length) out += `\n… diff cut at ${PATCH_CAP.toLocaleString()} characters; read the file for its current text`;
    }
    out += "\n";
  }
  return out + note;
}

/* ---------------- tool execution ---------------- */

async function callTool(user: User, name: string, args: Record<string, unknown>) {
  // create_repo is the one tool that does not act on an existing repository, so it is the one
  // tool that does not take a repo argument.
  if (name === "create_repo") return createRepoTool(user, args);

  const ctx = await resolveRepo(user, args.repo);

  if (name === "glob") {
    const pattern = str(args.pattern, "pattern");
    if (!pattern) throw new ToolError('pattern must not be empty; "**" lists every file.');
    return text(await glob(args.repo as string, await localCopyOf(ctx), pattern, RESULT_BUDGET));
  }

  if (name === "grep") {
    const pattern = str(args.pattern, "pattern");
    if (!pattern) throw new ToolError("pattern must not be empty.");
    const path = args.path === undefined ? undefined : str(args.path, "path");
    const exclude = args.exclude === undefined ? [] : Array.isArray(args.exclude) ? args.exclude : [args.exclude];
    if (exclude.some((e) => typeof e !== "string" || !e)) throw new ToolError("exclude must be a folder, a glob, or a list of them.");
    const context = args.context ?? 3;
    if (!Number.isInteger(context) || (context as number) < 0 || (context as number) > 20) throw new ToolError("context must be a whole number from 0 to 20.");
    const output = args.output ?? "lines";
    if (output !== "lines" && output !== "files" && output !== "folders") throw new ToolError('output must be "lines", "files" or "folders".');
    const at = { pattern, path, exclude, context: context as number, output, word: flag(args.word, "word"), caseSensitive: flag(args.case_sensitive, "case_sensitive") } as const;
    return text(await grep(args.repo as string, await localCopyOf(ctx), at, RESULT_BUDGET));
  }

  if (name === "read") {
    const paths = args.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 20) throw new ToolError("paths must be a list of 1 to 20 repo paths.");
    const offset = args.offset === undefined ? undefined : int(args.offset, "offset");
    const limit = args.limit === undefined ? undefined : int(args.limit, "limit");
    const section = args.section === undefined ? undefined : str(args.section, "section");
    if (section !== undefined && !section.trim()) throw new ToolError("section must name a heading.");
    if ((offset ?? limit ?? section) !== undefined && paths.length !== 1) throw new ToolError("offset, limit and section work only with a single path.");
    if (section !== undefined && (offset !== undefined || limit !== undefined)) throw new ToolError("section replaces offset and limit; pass one or the other.");
    return text(await read(args.repo as string, await localCopyOf(ctx), paths, { offset, limit, section }, RESULT_BUDGET));
  }

  if (name === "commit_edits") {
    const message = str(args.message, "message");
    // The schema advertises these bounds; nothing else enforces them.
    if (!message.trim()) throw new ToolError("message must not be empty.");
    if (message.length > 2000) throw new ToolError(`message is ${message.length} characters; the maximum is 2000.`);
    if (!Array.isArray(args.edits) || !args.edits.length) throw new ToolError("edits must be a non-empty array.");
    if (args.edits.length > 100) throw new ToolError(`edits has ${args.edits.length} edits; the maximum is 100. Split it into several calls.`);
    const edits = args.edits.map(coerceEdit);
    return text(savedText(args.repo as string, message, await commitEdits(ctx, message, edits)));
  }

  if (name === "history") {
    // Deliberately NOT validatePath: history is read-only, and directory or non-markdown
    // filters are exactly what "who changed what" questions are made of.
    const path = args.path === undefined ? undefined : validateReadPath(args.path);
    const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.min(100, Math.max(1, Math.floor(args.limit))) : 20;
    // At most 100 rows of about 140 characters, so the result never nears the budget.
    const commits = await history(ctx, path, limit);
    const touching = path ? ` touching ${path}` : "";
    if (!commits.length) return text(`${args.repo}: no commits${touching}.`);
    const rows = commits
      .map((c) => `${c.sha.slice(0, 7)}  ${(c.date || "").slice(0, 10)}  ${clip(c.author, 20).padEnd(20)}  ${clip(c.message, 100)}`)
      .join("\n");
    let out =
      `${args.repo}: ${plural(commits.length, "commit")}${touching}, newest first\n\n` +
      `sha      date        edited by             message\n${rows}\n\n` +
      `Use show_commit with a sha to see the diff.`;
    if (path) out += `\nNote: this follows the path as it is named now; commits from before a rename are listed under the old path.`;
    return text(out);
  }

  if (name === "show_commit") {
    return text(commitText(args.repo as string, await showCommit(ctx, str(args.sha, "sha"))));
  }

  return null; // unknown tool -> caller emits a protocol error
}

async function createRepoTool(user: User, args: Record<string, unknown>) {
  const name = str(args.name, "name");
  if (!REPO_NAME_RE.test(name) || name.length > 100) {
    throw new ToolError(`"${name}" is not a valid repository name. Use letters, digits, ".", "-" and "_", starting with a letter or digit, up to 100 characters.`);
  }
  const overview = str(args.overview, "overview");
  if (!overview.trim()) throw new ToolError("overview must not be empty — it becomes the body of the new repository's INDEX.md.");
  if (overview.length > 20000) throw new ToolError(`overview is ${overview.length} characters; the maximum is 20000.`);
  const description = args.description === undefined ? overview.split("\n").find((l) => l.trim()) || name : str(args.description, "description");
  const isPrivate = args.private === undefined ? true : args.private === true;

  // No repo exists yet, so this Ctx exists only to carry the PAT.
  const ctx: Ctx = { id: user.id, pat: user.pat, repo: "(new repository)" };
  const r = await createRepo(ctx, name, overview, description, isPrivate);
  // The account is GitHub's answer, not a configured guess: a token that collaborates on someone
  // else's repos still creates new ones in its OWN account, and saying which is the point.
  let out = `Created ${r.repo} (${r.private ? "private" : "public"})`;
  out += r.tagged
    ? ", tagged remote-context."
    : `. It could not be tagged remote-context, so new chats won't list it until it is; the user can add that topic in the repo's settings on GitHub.`;
  if (r.seeded) {
    out += `\nSeeded ${r.seeded.path} in commit ${r.seeded.sha.slice(0, 7)}.\nUse repo: "${name}" with glob, grep, read and commit_edits.`;
  } else {
    out +=
      `\nINDEX.md could not be written, so the repo is empty: ${r.seedError}\n` +
      `The repo was not deleted. Finish it with one call:\n` +
      `commit_edits({repo: "${name}", message: "Add INDEX.md", edits: [{path: "INDEX.md", content: "# ${name}\\n\\n…"}]})`;
  }
  return text(out);
}

/* ---------------- handshake ---------------- */

// Read by the model before its first tool call, in claude.ai and Claude Code alike. It says what
// the repos are for and never names GitHub: the model should know them as notes.
const HANDSHAKE =
  "The repos below are the user's own notes, kept so any conversation can pick up where the last left off.\n\n" +
  "When the conversation touches a repo's subject, before answering and without asking, read its INDEX.md and search it " +
  "with grep in the same round, then read what they point to. If unsure whether it does, search anyway.\n\n" +
  "When something worth keeping comes up, offer to save it. Save nothing until the user agrees or asks you to; " +
  "then put every change they agreed to in one commit_edits call per repo.\n\n" +
  "If grep, glob, read or commit_edits fails, tell the user and don't act as if it worked.\n\n" +
  "Repos:\n";
const ROSTER_WAIT_MS = 2000;

/** The handshake with this person's roster: their repos tagged as context, by bare name with
    their description, or by owner/name when another visible repo shares the bare name.
    Best-effort by construction: a slow or failing GitHub must never fail or stall `initialize`,
    so an empty roster, a failure before any tagged repo is listed, or no listing within
    ROSTER_WAIT_MS all send it out saying none could be listed. */
async function handshakeFor(user: User): Promise<string> {
  const ctx = { id: user.id, pat: user.pat, repo: "" };
  const listed = await Promise.race([
    listRepos(ctx).catch(() => []),
    new Promise<[]>((done) => setTimeout(() => done([]), ROSTER_WAIT_MS).unref()),
  ]);
  // A bare name another visible repo shares is one findRepo refuses as ambiguous, so it is listed in full.
  const shared = (name: string) => listed.filter((o) => o.name.toLowerCase() === name.toLowerCase()).length > 1;
  const roster = listed
    .filter((r) => r.context)
    .map((r) => `- ${shared(r.name) ? r.full : r.name}${r.description ? `: ${r.description}` : ""}`);
  return HANDSHAKE + (roster.length ? roster.join("\n") : "None could be listed right now; ask the user which repo they mean.");
}

/* ---------------- JSON-RPC ---------------- */

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcOk = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });

/** Returns null for notifications (caller answers 202 with an empty body). */
export async function handleMessage(user: User, msg: any): Promise<object | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") return rpcError(null, -32600, "Invalid Request");
  const { id, method } = msg;
  if (typeof method !== "string") return rpcError(id ?? null, -32600, "Invalid Request: method must be a string");
  if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") {
    return rpcError(null, -32600, "Invalid Request: id must be a string or number");
  }

  // A notification is fire-and-forget and MAY be retried by the client, so it must never
  // perform a write and must never get a response. Decided by the absence of `id` alone —
  // keying off the method name both executed id-less tools/call and hung real requests whose
  // method merely started with "notifications/".
  const isNotification = !("id" in msg) || msg.id === undefined;
  if (isNotification) return null;

  if (method === "initialize") {
    const asked = msg.params?.protocolVersion;
    // Never error on an unknown version: a future claude.ai bump must not brick the connector.
    const version = KNOWN_VERSIONS.includes(asked) ? asked : FALLBACK_VERSION;
    return rpcOk(id, {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "remote-context", version: "4.0.0" },
      instructions: await handshakeFor(user),
    });
  }

  if (method === "ping") return rpcOk(id, {});

  if (method === "tools/list") return rpcOk(id, { tools: TOOLS });

  if (method === "tools/call") {
    const name = msg.params?.name;
    const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
    if (!TOOLS.some((t) => t.name === name)) {
      return rpcError(id, -32602, `Unknown tool "${String(name)}". Available: ${TOOLS.map((t) => t.name).join(", ")}.`);
    }
    try {
      const r = await callTool(user, name, args);
      return rpcOk(id, r);
    } catch (err) {
      // SEP-1303: everything the model could fix is a TOOL error, not a protocol error.
      if (err instanceof ToolError) return rpcOk(id, toolError(err.message));
      console.error("tools/call failed:", err);
      return rpcOk(id, toolError(`The server hit an unexpected error: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}
