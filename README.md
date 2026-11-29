# remote-context

A small MCP server that lets a **claude.ai custom connector** do surgical markdown edits across
the GitHub repositories of one account, batching any number of changes into **exactly one commit**.

Claude authenticates with OAuth 2.1 + DCR (which the connector form requires). Each person's
consent secret selects their own GitHub PAT and their own account. Zero npm runtime dependencies, no
database, all state in memory.

This is **not** a GitHub MCP passthrough. It exposes seven tools and nothing else.
`docs/tool-interface.md` specifies every tool's results and how they are cut.

## The tools

| Tool | What it does |
| --- | --- |
| `glob` | Finds files by path pattern. Read-only. |
| `grep` | Searches file text with a regular expression. Read-only. |
| `read` | Reads whole files, a line window or one section by heading. Read-only. |
| `history` | Recent commits — who made each, when, and the message. Optional path filter. Read-only. |
| `show_commit` | One commit — who made it, the message, and per-file diff. Read-only. |
| `commit_edits` | Applies an ordered list of edits and pushes them as **one** commit. The only tool that edits markdown. |
| `create_repo` | Creates a repository, tags it `remote-context` and seeds it with its own `INDEX.md`. |

Every tool except `create_repo` **requires** `repo`: a bare name (`"notes"`) or `"owner/name"`.
The model is pointed at the handshake's list, but any repository the PAT can see resolves.

## Many repositories, one connection

An identity reaches **every repository its PAT can see** — owned, collaborated on, or via an
organization. There is no owner to configure: a token already belongs to one account and already
carries its own access, so the set of repositories it can see *is* the namespace. Configuring that
again would only create a second source of truth that can disagree with the token.

A bare `repo:"notes"` is resolved against that visible set; `repo:"owner/notes"` skips the lookup
and addresses the repository directly. A name visible under two owners is a refusal naming both,
not a guess. Nothing is enumerated at boot, so a repository made by `create_repo` resolves on the
very next call with no redeploy.

### There is no default repository

`repo` is required, and a call that omits it is an error rather than a guess. With several
projects behind one connection there is no such thing as "the" repository, and every plausible
fallback — the first one, the one configured at boot, the one touched last — is a way for an edit
to land in the wrong project while every message still reads like success. A wrong-repo commit is
also the one mistake here that `sha` cannot catch, because the blob it guards is in a
repository nobody is looking at.

**The handshake lists only context repositories**: the ones carrying the `remote-context` GitHub
topic among the 300 most recently pushed, so the model knows which notes exist before its first
call. A repository opts in by being tagged, by `create_repo` for the repositories it makes or with
`gh repo edit owner/name --add-topic remote-context` for any other, so there is no list to
configure.
`handshakeFor` in `src/mcp.ts` builds the roster per person at connect time; its docstring says
what goes out when GitHub is slow or failing. Nothing else lists repositories. Every other visible
repository is used only to resolve a bare name, because a roster of everything a broadly-scoped
PAT can see would be a screenful of code repos.

That resolution reads `GET /user/repos`, not `GET /users/:owner/repos` — the latter returns only
*public* repositories even for your own account, so a private notes repo would not resolve by name
at all. The handshake uses a listing up to five minutes old, so a newly tagged repository can
take that long to reach it. A bare name resolves against a listing up to an hour old, so a
repository renamed or deleted, or a second repository given the same name, can take that long to
be noticed. A listing GitHub failed is not cached, and a miss refetches once before failing, so a
repository created moments ago somewhere else still resolves.

### Nothing narrows a connection except its PAT

There is no pinned repository, no repository allowlist, no name prefix, no branch override and no
subtree confinement. Earlier versions had all of them; they were removed. Each was a second
boundary sitting next to the PAT's own scopes, able only to disagree with it, and each made
`create_repo` incoherent — a repository that does not exist yet cannot be on an allowlist written
at boot. Every repository uses its own default branch, for the same reason: one identity spans many
repositories, and a branch that exists in one rarely exists in the next.

The PAT is the boundary. Scope it in GitHub, where it actually holds.

### Each repository documents itself

There is deliberately **no cross-repository index file**. Each repository documents itself in its
own root `INDEX.md`, which is the file `create_repo` seeds and the file the handshake sends the
model to first. A registry in one repo would be a second place the truth lives, and it would go
stale the first time someone renamed a project outside the connector.

### Reading from a local copy

`glob`, `grep` and `read` run over a copy of the repository's files on the server's disk
(`src/copy.ts`). `glob` and `grep` run ripgrep over it, which the `Dockerfile` installs; a local
run needs `rg` on the `PATH`. Every
call first asks GitHub for the branch head with the caller's own PAT, so a copy is never served
to a token that cannot see the repository, and a commit made anywhere is seen on the next call.
Only a new head costs a download: one tarball, unpacked under the system temp folder, fetched
alongside the commit and its tree listing, plus one fetch per file that `.gitattributes` changed
in the tarball. `commit_edits` plans from the copy, so a save at a copied head asks GitHub only for
the head before its three mutative requests. Its commit costs no download either, because the new
copy is made from the one it was planned from; only the first commit to an empty repository,
which goes through `PUT /contents`, does. A repository the server cannot copy (too large, too many
files to list, or over 200 files that `.gitattributes` changes) cannot be edited. Only
regular files are unpacked, so a symlink in a repository cannot point a read at a file elsewhere
on the server. Blob shas in `read` headers are computed from the
bytes, the same way git does, so they are the shas `commit_edits` checks.

### Who edited what

Every commit is authored and committed by `remote-context-mcp <remote-context-mcp@bot.invalid>`,
so connector edits stay off everyone's contribution graph. The
person who made the edit is the `Edited-by: <USER<N>_NAME>` line that ends the message, and their
own PAT still makes the push. `history` answers "who changed this file" from that line, and
`show_commit` shows the actual diff. Outside the app, `git blame` and GitHub show the bot; the
person is in the message.

Two limits worth knowing. `history(path)` does not follow renames, so commits from before a
rename are listed under the old path — same as `git log` without `--follow`. And a commit's
file list is paginated by GitHub at 300 files; the tool reports when it has hit that boundary
rather than presenting a partial list as complete.

### Creating a repository

`create_repo({name, overview})` creates the repository under the connection's owner and seeds it
with an `INDEX.md` of `# <name>` plus the overview. The overview is meant to be the document a
reader lands on first, not a one-line summary — it is that repository's router.

Its effects on GitHub — the repository, its `remote-context` tag, then its first commit —
**cannot be one transaction**, so they are reported separately. If the seeding commit
fails, the result says the repository exists and is empty, and names the exact `commit_edits` call that finishes the job. It does not delete the
repository it just made: destroying a namespace to tidy up an error is a far worse failure than an
empty repository.

### Writing to a repository that has no commits

A brand-new repository cannot be written through GitHub's git-data API at all: blobs, trees and
commits all answer `409 Git Repository is empty.` The only endpoint that works is
`PUT /contents`, which creates the branch and the initial commit in one request — so that is what
`create_repo` seeds with, and it is the **only** place this server ever calls `PUT /contents`.

It writes exactly one file, so exactly one file is what a batch into an empty repository may
carry. A multi-file batch is refused with instructions rather than split across two commits,
because "one call, one commit" is the guarantee the whole design rests on.

`POST /user/repos` creates under **the account the token belongs to**, not under a name in the
request body — so a PAT that merely collaborates on someone else's repositories creates new ones in
its *own* account. The result reports the `full_name` GitHub returned rather than a name this server
assumed. It resolves by name on the very next call.

Creating a repository needs more than `Contents: Read and write`. A classic PAT with the `repo`
scope works; a fine-grained PAT needs `Administration: Read and write`, cannot create repositories
in a *personal* account at all (only in an organization), and if it is limited to selected
repositories it could not write to the new repository anyway — so multi-repo use wants
**All repositories**. A 403 says exactly this instead of the generic contents message.

`commit_edits` takes three kinds of edit, told apart by their fields; `docs/tool-interface.md` gives
each kind's fields and refusals.

### Why there is no start_commit / end_commit

The obvious design is a staging area you open and later close with a message. It was rejected
deliberately: it creates a place where finished-looking work can sit unpublished, so "I made the
edits and forgot to commit" becomes constructible. Three independent design reviews converged on
the same conclusion.

Instead there is **no staging area at all**. `commit_edits` is atomic — a whole batch of changes
across many files, applied and pushed in one call, or nothing sent to GitHub whatsoever. The agent
accumulates its plan in its own context (the one store a model reads reliably) and spends it in a
single call. A failed batch is not held either: the model sends its edits again.

There is also **no auto-commit timer**, at any timeout. An idle timer publishes work nobody
approved — a retracted deletion, a half-finished restructure. Zero unwanted commits is a designed
property, not an omission. On shutdown the server commits nothing.

### Atomicity, precisely

`commit_edits` runs two phases and the boundary is the guarantee.

- **Plan** — validation, reading the snapshot from the local copy, `sha` checks, applying every edit to in-memory
  buffers. Any failure aborts here having issued only `GET`s. Not "rolled back": no mutative
  request was ever sent. All failures in a batch are reported together, so a batch of 12 edits with
  3 defects costs one turn rather than three.
- **Execute** — three mutative requests (`POST /git/trees`, `POST /git/commits`,
  `PATCH /git/refs`) regardless of how many files changed. Only the final `PATCH` is observable.

So after any call there are exactly two observable states: one commit exists, or the branch is
byte-identical to before.

`sha` is required exactly where an edit replaces or deletes a whole file that exists. You cannot
wholesale replace or remove a file whose current text you have not seen.

### Concurrency

Content is re-read at commit time from a single pinned snapshot, so the read-modify-write window is
about a second rather than the length of a conversation. `PATCH ... force:false` is a real
server-side compare-and-swap; `force: true` is never sent anywhere. On a collision the whole plan
re-runs against the new head: if nothing the batch touches moved, it lands silently; if something
did, it stops and returns the fresh upstream content inline rather than clobbering.

## Environment

| Var | Notes |
| --- | --- |
| `JWT_SECRET` | Signs the tokens this server issues. |
| `PUBLIC_URL` | This service's own base URL, no trailing slash. |
| `PORT` | Pinned to 3000 to match the generated Railway domain. |
| `GITHUB_API_URL` | Defaults to `https://api.github.com`. The testing seam. |

One numbered triple per person:

| Var | Notes |
| --- | --- |
| `USER<N>_SECRET` | What that person types on the consent page. Identity is the secret. |
| `USER<N>_PAT` | That person's GitHub PAT. Used only for their own requests, and the whole of their reach. |
| `USER<N>_NAME` | Optional label, defaults to `user<N>`. Becomes the token `sub` and the `Edited-by:` name on their commits. |

That is the entire per-person configuration: a secret and a PAT. There is nothing else to set —
every repository the PAT can see is reachable, and every call names the one it acts on.

`USER<N>_NAME` is an identity key, not a label: renaming someone invalidates their live tokens and
they must reconnect. Changing their `PAT` takes effect immediately with no reconnect.

**Migrating an older deployment**: delete `USER<N>_REPO`, `USER<N>_OWNER`, `USER<N>_REPOS`,
`USER<N>_REPO_PREFIX`, `USER<N>_BRANCH` and `USER<N>_ROOT` if you have any of them. None are read
any more, and a secret plus a PAT is the whole configuration.

## Connect from claude.ai

1. Settings → Connectors → **Add custom connector**.
2. **URL**: `<PUBLIC_URL>/mcp`.
3. Leave client ID and secret empty.
4. **Connect**, then type your own `USER<N>_SECRET`.

Both people add the same URL; the secret each types binds their session to their own PAT and repo.

## Tests

```bash
npm install && npm run build
npm run test:unit       # 87 assertions: scanner, text edits, line deltas, byte fidelity — no network

# integration: 337 assertions against a stateful fake GitHub
USER1_NAME=alice USER1_SECRET=secret-alice USER1_PAT=pat-alice \
USER2_NAME=bob   USER2_SECRET=secret-bob   USER2_PAT=pat-bob \
USER3_NAME=frank USER3_SECRET=secret-frank USER3_PAT=pat-frank \
JWT_SECRET=test-jwt PUBLIC_URL=http://127.0.0.1:8787 PORT=8787 \
GITHUB_API_URL=http://127.0.0.1:8899 npm start &
npm run test:smoke
```

`tests/fake-github.mjs` is a stateful fake with a real git-blob-SHA implementation, a commit DAG,
per-token repository visibility (owned plus collaborated-on, so name resolution proves something), a
request log and injectable faults, so a commit made through the server is observable by a later
read. It is what lets the suite assert the things that actually matter: that N edits produce
exactly one commit and zero `PUT /contents` calls, that a deletion survives serialization as a
literal `"sha":null`, that `force:false` appears on every ref update, that a failed batch leaves
zero mutative requests, that a colleague's concurrent push is never clobbered, that a call naming
one repository issues requests to no other, that `create_repo` produces exactly one commit in
exactly the new repository and reports the account GitHub really created it under.

## Deploying

```bash
railway up --service mcp-github-proxy --detach
```

Builds via the `Dockerfile`, deliberately. Railway's default builder (railpack) fails this service
with `failed to solve: secret RAILWAY_GIT_REPO_OWNER not found` — its generated plan declares the
`RAILWAY_GIT_*` build secrets, which only exist when the service's source is a connected GitHub
repo, not a CLI tarball upload.

## Notes

- The markdown scanner is a real CommonMark block scanner, not a `^#{1,6}` regex. Front matter's
  closing `---` is a legal setext H2 underline, so a naive scan invents a phantom heading named
  after the last YAML line, and `read` would list it in the outline and accept it as a `section`.
  Headings inside fences, indented code, HTML blocks and blockquotes are correctly not addressable.
- Byte fidelity is deliberate: CRLF files keep CRLF on untouched lines, a BOM is split off so a
  start-anchored `old_string` can match, and nothing is ever trimmed — two trailing spaces are a
  markdown hard line break.
- `read` returns content **without** line-number gutters, because numbers next to text the model
  is about to copy into `old_string` is exactly how a gutter ends up in the needle.
- A GitHub 401 is surfaced as tool-error text and never as an HTTP 401 from `/mcp`. The old proxy
  forwarded GitHub's `WWW-Authenticate`, which sent claude.ai to re-authenticate against GitHub and
  produced a reauth loop while the real problem — a dead PAT — stayed invisible.
- The PAT is the real security boundary, and now it is also the only one that decides reach:
  nothing in this server's configuration narrows it. Scope the PAT itself in GitHub. Note the tension
  with `create_repo`: it wants a token that can reach repositories that did not exist when the
  token was made, which is the opposite of a selected-repositories fine-grained PAT.
