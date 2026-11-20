# Tool interface: glob, grep, read

Status: interface only. The definitions models see (names, arguments, descriptions) are in
`TOOLS` in `src/mcp.ts`, and the handlers answer "not built yet". This file specifies what the
results look like and how they are cut, which the descriptions only summarize. When these three
are built they replace `overview`, `list_md` and `read_md`. Examples below are shortened.

The design comes from three blind trials. Agents that saw only the handshake and these
definitions ran 17 tasks over copies of the four context repos: facts deep in 60 to 140 KB
files, questions worded unlike the notes, counts across a table, router-following, a question
the notes cannot answer, and three edits. All 51 answers were correct and every edit applied on
the first try. The changes between runs cut the slowest tasks from 6, 5 and 4 rounds of calls
to 3.

## Result budget

Every result is cut to stay under the client's limit on one tool result. The number is not set
yet; the trials used 20,000 characters, and three tasks lost a round to it. A cut result always
says what was cut and how to narrow or continue.

## glob

Paths in path order, with sizes. No content.

    recruiting: 7 files match "companies/h*"

    companies/halyard-collective.md   1.2 KB
    companies/harvey.md               1.9 KB

When the list does not fit, files are counted by folder one level below the folder every match
shares, and the e.g. pattern in the message names the folder with the most files:

    silky-context: 607 files match "**", too many to list, so here they are by folder. Narrow the pattern to list one, e.g. "work/**".

    architecture/                       8 files     82.2 KB
    (files directly in the repo root)   5 files     21.3 KB

No match is an answer, not an error: `recruiting: no files match "companies/x*".`

## grep

ripgrep over the repo, case-insensitive unless `case_sensitive`. A match count counts matching
lines. `exclude` given a folder skips `folder/**`; given a glob, skips what the glob matches.

**lines** (default). Files most-matched first, ties in path order. Inside a file, passages in
line order: a match with its context, merged where windows touch, `--` between passages, and no
`--` at `context: 0`.

    recruiting: 5 matches in 2 files for /palantir/, most-matched files first

    pipeline.md
    65-- **Mon 2026-11-09 ...
    66:- **Wed 2026-11-18, 10:30-11:15 PST**: Palantir technical interview ...

When everything does not fit, it tries 10, 5, 3, 2, then 1 passage per file before dropping
the least-matched files, then lists what it left out:

    recruiting: 59 matches in 13 files for /.../; showing 45 from the 12 most-matched files (the first passage of each), the rest are listed at the end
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

The exact stored text, with no line numbers. Headers:

    === companies/palantir.md · 88 lines · 4,210 bytes · blob <40 hex> ===
    === pipeline.md · lines 200-240 of 363 · blob <40 hex> ===
    === briefings/2026-11-19-close-deep-dive.md · section "BABA > Lean", lines 368-376 of 991 · blob <40 hex> ===

The heading outline (`outline: ## Stages (5-10) · ## To do (11-79) · ...`) comes only with a
read from line 1 of a file over 60 lines, not with later windows or section reads.

`section` resolves the way `edit_section` does (literal text, a breadcrumb such as
`BABA > Lean`, or `Notes#2`), then accepts the start of exactly one heading. A start that
matches several is an error that lists them:

    "SHEIN to production" matches 4 headings in decisions/settled/shein.md; pass more of the one you want:
      SHEIN to production — who builds what (2026-09-18, Josh proposed, Edward agreed) (line 95)

A section includes its subsections.

When the budget runs out, a file stops at a line boundary, unless the rest fits within 10% over
the budget, and ends with:

    --- cut at line 68 of 363: the result is full. Continue with offset 69, or read one section with section ---

Files after that in the same call report `not shown, this result is full; read it on its own`
with their line count and size. A missing path reports `does not exist; find it with glob`, a
folder `is a folder; list it with glob`, and the other paths still return.

## commit_edits

Planned: the result shows each changed line after the edit. Today each operation gets a one-line
note and no changed text; only str_replace and a section delete give a line number.

## Still open

- `retry_ref`: offered on every failed commit in the audit of past sessions that used this
  connector, and used zero times. Remove it, or let it replace one operation.
- `agent_instructions`: remove it? The handshake carries what it was for.
- Whether an error may name GitHub when the fix is there, such as a token missing a scope.
- The result budget.
