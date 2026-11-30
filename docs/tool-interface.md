# Tool interface

Status: every tool is built as this file gives it. The definitions models see (names, arguments,
descriptions) are in `TOOLS` in `src/mcp.ts`. This file specifies what every result looks like
and how it is cut, which the descriptions only summarize. Examples below are shortened.

The design of `glob`, `grep` and `read` comes from three blind trials. Agents that saw only the
handshake and these definitions ran 17 tasks over copies of the four context repos: facts deep in
60 to 140 KB files, questions worded unlike the notes, counts across a table, router-following, a
question the notes cannot answer, and three edits. All 51 answers were correct and every edit
applied on the first try. The changes between runs cut the slowest tasks from 6, 5 and 4 rounds
of calls to 3. The counts of past use below come from the 63 Claude Code sessions that used this
connector before the redesign.

## Every tool

`repo` is required on every tool except `create_repo`: a name as the handshake lists it, bare or
`owner/name`; any other repo the token can see also resolves.

**Result budget: 100,000 characters**, set for claude.ai chat, where this connector is mostly
used. claude.ai is thought to cut a tool result at about 150,000 characters, which has not been
checked yet. Claude Code saves a result over about 50,000 characters to a file and shows the model
a 2 KB preview, so a full result there costs the model an extra read. The trials used 20,000, and three tasks lost a round to it.
A cut result always says what was cut and, when another call can get the rest, how to narrow or
continue.

**Errors** name the path or repo and the next step, e.g.
`companies/x.md does not exist in recruiting; find it with glob.` An error names GitHub only when
the fix is in GitHub's settings, such as a token missing a permission. GitHub's own messages never
reach the model bare.

No result carries a footer. `glob`, `grep` and `read` see the branch as it stands when they are
called.

## glob

Paths in path order, with sizes. No content. A pattern is matched from the repo root, so `*.md`
lists the root's files and `**/*.md` every folder's.

    recruiting: 7 files match "companies/h*"

    companies/halyard-collective.md   1.2 KB
    companies/harvey.md               1.9 KB

When the list does not fit, files are counted by folder one level below the folder every match
shares, and the e.g. pattern in the message names the folder with the most files, when there is
a folder to name:

    silky-context: 607 files match "**", too many to list, so here they are by folder. Narrow the pattern to list one, e.g. "work/**".

    architecture/                       8 files     82.2 KB
    (files directly in the repo root)   5 files     21.3 KB

No match is an answer, not an error: `recruiting: no files match "companies/x*".`

## grep

ripgrep over every file in the repo, hidden ones included and binary ones skipped,
case-insensitive unless `case_sensitive`. A match count counts matching lines. `exclude` given a
folder skips `folder/**`; given a glob, skips what the glob matches. Globs in `path` and
`exclude` are matched from the repo root, as in `glob`.

**lines** (default). Files most-matched first, ties in path order. Inside a file, passages in
line order: a match with its context, merged where windows touch, `--` between passages, and no
`--` at `context: 0`.

    recruiting: 5 matches in 2 files for /palantir/, most-matched files first

    pipeline.md
    65-- **Mon 2026-11-09 ...
    66:- **Wed 2026-11-18, 10:30-11:15 PST**: Palantir technical interview ...

When everything does not fit, it tries 10, 5, 3, 2, then 1 match per file, each with its
context, before dropping the least-matched files, then lists what it left out:

    recruiting: 59 matches in 13 files for /.../; showing 12 from the 12 most-matched files (the first match of each), the rest are listed at the end
    ...
    Also matching, not shown:
    leetcode/log.md   1 match

When that list is itself long, it says how many files were left out and points to
`output: "folders"`. A file showing fewer than all its matches ends with
`… N more matches in this file; grep with path "<file>" for all of them`.

A line over 500 characters is shortened to 500 characters starting 100 before its first match,
marked `[N chars] …` at the front and `… [+N chars]` at the end.

**files**. Each matching file with its count, most first. When the list does not fit, it falls
back to the folders view and says so.

**folders**. Match and file counts per folder, one level below the folder every match shares,
most matches first:

    silky-context: 7,643 matches in 318 files for /shein/, by folder

    work/        4,114 matches in 123 files
    reference/   1,086 matches in 37 files

No match: `life-stuff: no matches for /dentist/ in the 21 files searched.` An invalid pattern is
an error that quotes ripgrep's message.

## read

The stored text with no line numbers, as `old_string` is matched against it: CRLF line endings
read as plain newlines and a leading byte-order mark is dropped. The result opens with
`recruiting: 2 files`, then each file under its header:

    === companies/palantir.md · 88 lines · 4,210 bytes · blob <40 hex> ===
    === pipeline.md · lines 200-240 of 363 · blob <40 hex> ===
    === briefings/2026-11-19-close-deep-dive.md · section "BABA > Lean", lines 368-376 of 991 · blob <40 hex> ===

The heading outline (`outline: ## Stages (5-10) · ## To do (11-79) · ...`) comes only with a
read from line 1 of a file over 60 lines, not with later windows or section reads. An outline
takes at most a quarter of what is left of the budget; a longer one stops between two headings
and ends `· …`.

`section` names a markdown heading: a `#` line, or a line underlined with `===` or `---`, never
one inside a code block. It matches the heading's text with runs of spaces counted as one, and
case ignored when nothing matches exactly; then a path such as `BABA > Lean` when the text
repeats under different parents, or `Notes#2` for the second of two; then the start of exactly one heading. A
start that matches several is an error that lists them:

    "SHEIN to production" matches 4 headings in decisions/settled/shein.md; pass more of the one you want:
      SHEIN to production — who builds what (2026-09-18, Josh proposed, Edward agreed) (line 95)

A section runs from its heading to the next heading of the same or a shallower level (an H2
section ends at the next H2 or H1), so it includes its subsections.

When the budget runs out, a file stops at a line boundary, unless the rest fits within 10% over
the budget, and ends with:

    --- cut at line 68 of 363: the result is full. Continue with offset 69, or read one section with section ---

A single line longer than the budget is cut inside the line, never between the two halves of a
character:

    --- line 1 of 1 is cut after 99,781 of its 320,012 characters: it is longer than one result can hold. ---

Files after that in the same call report `not shown, this result is full; read it on its own`
with their line count and size. A missing path reports `does not exist; find it with glob`, a
folder `is a folder; list it with glob`, a file with a NUL byte in its first 8,000 bytes `not a
text file`, and the other paths still return. An offset past the end of the file is an error that
gives the file's length. A repo over 100 MB compressed, or 512 MB unpacked, is refused as too
large to read.

## commit_edits

One call is one commit: every edit applies, or nothing is saved. Edits apply in order, so a later
edit to the same file sees the earlier one's result. Up to 100 edits, and every path ends in
`.md`. A repo too large to read (see read) cannot be edited either. An edit is one of three
kinds, told apart by its fields:

| Edit | Fields |
| --- | --- |
| Change text | `path`, `old_string`, `new_string`, optional `replace_all` |
| Write a whole file | `path`, `content`, and `sha` when the file exists |
| Delete a file | `path`, `delete: true`, `sha` |

- `old_string` must appear exactly once unless `replace_all` is set. Text is added by repeating
  the line it goes after in both `old_string` and `new_string`.
- `sha` is the blob SHA that `read` or the last `commit_edits` result gave. Writing a whole file
  that exists without it is refused, and so is a `sha` that no longer matches, so an edit never
  replaces or deletes text the model has not seen. A `sha` for a file that does not exist is
  refused too.
- A whole-file write ends with a newline; one is added when non-empty content has none.
- An edit with fields from two kinds, or a field no kind has, is refused. claude.ai doesn't enforce
  the schema, so the server checks.

Result:

    recruiting: saved as 3f9c2a1 "Log Palantir onsite"

    pipeline.md · +1 -1 · blob <40 hex>
      66: - **Wed 2026-11-18, 10:30-11:15 PST**: Palantir onsite, 4 rounds
    companies/anduril.md · created · 41 lines · blob <40 hex>
    notes.md · replaced · 120 lines · blob <40 hex>
    old.md · deleted

A file changed by text edits gives how many lines were added and removed, then lists the added
lines, numbered as the file now stands; a line over 500 characters is shortened and ends
`… [+N chars]`. The blob is the file's new SHA, so a later replace or delete needs no new read.
Every file's header is shown; when the added lines do not fit the budget, a file ends with
`… N more changed lines; read the file to see them`.

A failure saves nothing and lists every edit that could not apply, so a batch with three defects
costs one round:

    Nothing was saved; 2 of 5 edits could not apply.

    edits[1] pipeline.md: No replacement was performed: old_string did not appear verbatim in pipeline.md. The text must match exactly, including whitespace and indentation.

    edits[3] notes.md: notes.md changed since it was read (its blob is now <40 hex>). Read it again.

A malformed edit, such as one mixing two kinds, is refused before any edit is tried, and only the
first is named.

An `old_string` that is not in the file also lists the lines that nearly match. Other refusals read the same way:

    edits[0] companies/anduril.md: companies/anduril.md already exists. Read it and pass its sha to replace it, or change it with old_string.
    edits[2] pipeline.md: Found 5 matches for old_string in pipeline.md (lines 12, 40, 66, 90, 131). Provide more surrounding context to target one, or set replace_all=true to change all 5.

## history

    recruiting: 3 commits touching pipeline.md, newest first

    sha      date        edited by             message
    3f9c2a1  2026-11-18  josh                  Log Palantir onsite

    Use show_commit with a sha to see the diff.

With a path, a last line notes that renames are not followed. No commits:
`recruiting: no commits touching pipeline.md.`

## show_commit

    commit <40 hex> in recruiting
    edited by: josh
    date:      2026-11-18T19:02:11Z

    Log Palantir onsite

    --- pipeline.md (modified, +1 -1) ---
    @@ -66 +66 @@
    -...
    +...

Every changed file's header is shown, up to 100 files and as many as fit the budget. The diffs
share what is left of the budget in file order; one that does not fit says
`(diff not shown: the result is full; read the file for its current text)`, and each file's diff
stops at 6,000 characters with `… diff cut at 6,000 characters; read the file for its current
text`. A commit with more files than are shown ends with a note such as
`note: showing the first 100 of 300 or more changed files`, and a file with no diff says
`(no text diff: a binary file, a pure rename, or too large to diff)`.

## create_repo

Creates the repository in the account the token belongs to, tags it `remote-context` so the next
chat's handshake lists it, and seeds `INDEX.md` with `# <name>` and the overview. The three
changes cannot be one transaction, so each is reported:

    Created owner/health (private), tagged remote-context.
    Seeded INDEX.md in commit a1b2c3d.
    Use repo: "health" with glob, grep, read and commit_edits.

If tagging fails, the repo still exists, and the result says new chats won't list it until it is
tagged, which the user can do in the repo's settings on GitHub. If seeding fails, the repo is
empty and is not deleted, and the result gives the call that finishes it:

    commit_edits({repo: "health", message: "Add INDEX.md", edits: [{path: "INDEX.md", content: "# health\n\n…"}]})

## Removed

- `overview`, `list_md` and `read_md`: `glob`, `grep` and `read` cover them.
- `agent_instructions`: no calls in past sessions, and the handshake carries what its block said.
- `retry_ref` and the failed batch the server held for it: 23 `commit_edits` calls failed in
  past sessions, and none was retried with it; the model sent the edits again.
- The `PENDING: nothing…` line that ended every result. The `commit_edits` description already
  says a file is unchanged until a commit SHA comes back.
- `op`, `mode`, `edit_section` and appending: 308 of the 1,874 edits in past sessions were
  appends, and each becomes a text edit that repeats the line the text goes after.
- The note after three single-file commits in ten minutes: 503 of 562 calls already carried
  several edits, and the handshake asks for one call per repo.

## Still open

- The handshake says "read its INDEX.md", but a repo's root index may be `index.md` or
  `README.md`, and a `read` of `INDEX.md` there reports `does not exist; find it with glob`.
