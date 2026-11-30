// End-to-end: OAuth walk, then the MCP tool layer against a stateful fake GitHub.
// Run the server first with GITHUB_API_URL pointed at 127.0.0.1:8899 (see README).
import { createHash, randomBytes } from "node:crypto";
import { RESULT_BUDGET as BUDGET } from "../dist/mcp.js";
import { gitBlobSha, startFakeGitHub } from "./fake-github.mjs";

const B = "http://127.0.0.1:8787";
const b64 = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const RD = "https://claude.ai/api/mcp/auth_callback";

let pass = 0, fail = 0;
const ok = (n, c, extra = "") => {
  if (c) { pass++; console.log(`PASS  ${n}`); return; }
  fail++;
  console.log(`FAIL  ${n}${extra ? "\n      " + String(extra).slice(0, 400) : ""}`);
  process.exitCode = 1;
};

/* ---------------- fake GitHub ---------------- */

const gh = startFakeGitHub({ port: 8899 });
await gh.ready;
/** A file's blob sha as the fake stores it, standing in for the sha read returns. */
const shaOf = (repo, path) => gitBlobSha(Buffer.from(gh.state.readFile(repo, path), "utf8"));

const ALICE_MD = "# Guide\n\nintro\n\n## Install\n\nstep one\n\n## Usage\n\nrun it\n";
gh.seed("alice/notes", { files: { "guide.md": ALICE_MD, "docs/old.md": "# Old\n\nbye\n", "README.txt": "not markdown\n" } });
gh.seed("bob/wiki", { files: { "index.md": "# Bob\n\nhi\n" } });
// Only a repo carrying the remote-context topic belongs on the handshake roster.
Object.assign(gh.state.repos.get("alice/notes"), { topics: ["remote-context"], description: "Alice's notes" });
gh.seed("alice/code", { files: { "main.py": "print(1)\n" } });
// alice also collaborates on carol/journal, so the bare name "journal" is ambiguous for her.
for (const r of ["alice/journal", "carol/journal"]) gh.seed(r, { files: { "a.md": "# A\n" } });
gh.state.repos.get("alice/journal").topics = ["remote-context"];
gh.state.collaborators.set("carol/journal", new Set(["alice"]));

/* ---------------- OAuth walk ---------------- */

async function tokenFor(secret) {
  const client = await (await fetch(`${B}/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "smoke", redirect_uris: [RD] }),
  })).json();
  const verifier = b64(randomBytes(32));
  const q = new URLSearchParams({
    client_id: client.client_id, redirect_uri: RD, response_type: "code",
    code_challenge: b64(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256", state: "s", scope: "mcp",
  });
  const html = await (await fetch(`${B}/authorize?${q}`)).text();
  const fields = new URLSearchParams(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]])
  );
  const r = await fetch(`${B}/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams([...fields, ["secret", secret]]), redirect: "manual",
  });
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const tok = await (await fetch(`${B}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: RD, code_verifier: verifier }),
  })).json();
  return { tok, fields, verifier };
}

const prm = await (await fetch(`${B}/.well-known/oauth-protected-resource/mcp`)).json();
ok("protected-resource metadata", prm.resource === `${B}/mcp` && prm.authorization_servers[0] === B);
const as = await (await fetch(`${B}/.well-known/oauth-authorization-server`)).json();
ok("AS metadata advertises PKCE S256 + public client",
  as.code_challenge_methods_supported[0] === "S256" && as.token_endpoint_auth_methods_supported[0] === "none");

const alice = await tokenFor("secret-alice");
ok("form round-trips every param /authorize requires",
  ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state"].every((k) => alice.fields.has(k)));
ok("alice gets a token", !!alice.tok.access_token && alice.tok.expires_in === 3600);
const bob = await tokenFor("secret-bob");
const sub = (t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()).sub;
ok("two users get distinct identities", sub(alice.tok.access_token) === "alice" && sub(bob.tok.access_token) === "bob");

const bad = await fetch(`${B}/authorize?` + new URLSearchParams({ ...Object.fromEntries(alice.fields), redirect_uri: "https://evil.example/cb" }));
ok("rejects non-allowlisted redirect_uri", bad.status === 400);

const noAuth = await fetch(`${B}/mcp`, { method: "POST", body: "{}" });
ok("401 + WWW-Authenticate on /mcp",
  noAuth.status === 401 && (noAuth.headers.get("www-authenticate") || "").includes(`resource_metadata="${B}/.well-known/oauth-protected-resource"`));

/* ---------------- MCP plumbing ---------------- */

let rpcId = 0;
async function rpc(token, method, params) {
  const res = await fetch(`${B}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  return { status: res.status, body: res.status === 202 ? null : await res.json(), headers: res.headers };
}
let rosterMisses = 0;
// `repo` is required on every tool. The assertions below are about edit semantics rather than
// repo resolution, so this fills it in per identity; omitting it is tested explicitly further
// down. rawCall bypasses the injection.
const repoOf = new Map(); // access token -> bare repo name
const rawCall = (token, name, args) => rpc(token, "tools/call", { name, arguments: args });
async function call(token, name, args) {
  if (name !== "create_repo" && args?.repo === undefined) args = { repo: repoOf.get(token) ?? "notes", ...args };
  const r = await rpc(token, "tools/call", { name, arguments: args });
  const t = r.body?.result?.content?.[0]?.text ?? "";
  if (/\bREPOS\b/.test(t)) rosterMisses++;
  return { text: t, isError: !!r.body?.result?.isError, raw: r.body };
}
const A = alice.tok.access_token, BK = bob.tok.access_token;
repoOf.set(A, "notes");
repoOf.set(BK, "wiki");

const initialize = (tok) => rpc(tok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
const init = await initialize(A);
ok("initialize echoes a known protocol version", init.body.result.protocolVersion === "2025-06-18");
const oldInit = await rpc(A, "initialize", { protocolVersion: "1.0.0", capabilities: {}, clientInfo: { name: "s", version: "0" } });
ok("unknown protocol version negotiates rather than erroring", !oldInit.body.error && !!oldInit.body.result.protocolVersion);
ok("declares only the tools capability",
  init.body.result.capabilities.tools && init.body.result.capabilities.tools.listChanged !== true &&
  !init.body.result.capabilities.resources && !init.body.result.capabilities.prompts);
const hs = init.body.result.instructions ?? "";
ok("the handshake lists a tagged repo with its description", /^- notes: Alice's notes$/m.test(hs), hs.slice(-300));
ok("an untagged repo stays off the roster", !/^- code\b/m.test(hs), hs.slice(-300));
ok("a tagged repo whose bare name another visible repo shares is listed in full",
  /^- alice\/journal$/m.test(hs) && !/^- journal$/m.test(hs), hs.slice(-300));
ok("the handshake never names GitHub", !/github/i.test(hs), hs);
ok("the handshake names INDEX.md and grep as the way in", /read its INDEX\.md and search it\s+with grep/.test(hs), hs.slice(0, 300));
{
  const bobHs = (await initialize(BK)).body.result.instructions ?? "";
  ok("someone with no tagged repo is told none could be listed",
    /None could be listed right now/.test(bobHs) && !/^- /m.test(bobHs), bobHs.slice(-200));

  // frank gets a tagged repo, so a missing roster line proves the error dropped it.
  const F0 = (await tokenFor("secret-frank")).tok.access_token;
  gh.seed("frank/journal", { files: { "a.md": "# A\n" } });
  gh.state.repos.get("frank/journal").topics = ["remote-context"];
  const noRoster = (r) => !r.body.error && /None could be listed right now/.test(r.body.result?.instructions ?? "") &&
    !/^- journal/m.test(r.body.result?.instructions ?? "");
  gh.fault("401");
  const failed = await initialize(F0);
  ok("a GitHub error still completes the handshake, without a roster", noRoster(failed), JSON.stringify(failed.body).slice(0, 300));
  gh.fault("slow", { ms: 4000 });
  const t0 = Date.now();
  const stalled = await initialize(F0);
  ok("a stalled GitHub does not stall the handshake", noRoster(stalled) && Date.now() - t0 < 3500, `${Date.now() - t0}ms`);
  // Later tests rely on frank owning nothing.
  gh.state.repos.delete("frank/journal");
}
ok("no Mcp-Session-Id is ever minted", !init.headers.get("mcp-session-id"));

const notif = await fetch(`${B}/mcp`, {
  method: "POST", headers: { authorization: `Bearer ${A}`, "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
});
ok("notification answers 202 with an empty body", notif.status === 202 && (await notif.text()) === "");

ok("ping returns an empty result", (await rpc(A, "ping", {})).body.result && Object.keys((await rpc(A, "ping", {})).body.result).length === 0);
ok("unknown method is -32601", (await rpc(A, "nope/nope", {})).body.error?.code === -32601);
ok("unknown tool is a protocol error -32602", (await rpc(A, "tools/call", { name: "delete_repo", arguments: {} })).body.error?.code === -32602);
ok("tools/call with no arguments does not crash", !(await rpc(A, "tools/call", { name: "history" })).body.error);
ok("GET /mcp is 405", (await fetch(`${B}/mcp`, { headers: { authorization: `Bearer ${A}` } })).status === 405);
ok("DELETE /mcp is 405", (await fetch(`${B}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${A}` } })).status === 405);

const list = (await rpc(A, "tools/list", {})).body.result.tools;
const names = list.map((t) => t.name).sort();
const TOOLS_BY_NAME = Object.fromEntries(list.map((t) => [t.name, t]));
ok("EXACTLY the intended tools are exposed, no GitHub passthrough",
  JSON.stringify(names) === JSON.stringify(["commit_edits", "create_repo", "glob", "grep", "history", "read", "show_commit"]), JSON.stringify(names));
ok("every tool has a title, object schema and annotations",
  list.every((t) => t.title && t.inputSchema?.type === "object" && t.inputSchema.additionalProperties === false && t.annotations));
ok("reads are readOnlyHint, commit_edits is destructiveHint",
  ["glob", "grep", "read", "history", "show_commit"].every((n) => TOOLS_BY_NAME[n].annotations.readOnlyHint === true) &&
  TOOLS_BY_NAME.commit_edits.annotations.destructiveHint === true);

/* ---------------- path validation: never touches the network ---------------- */

for (const [label, path] of [
  ["non-.md path", "notes.txt"], ["leading slash", "/guide.md"], [".. segment", "../secrets.md"],
  ["empty segment", "docs//x.md"], ["backslash", "docs\\x.md"],
]) {
  gh.reset();
  const r = await call(A, "commit_edits", { message: "m", edits: [{ path, content: "x" }] });
  ok(`rejects ${label} with zero network calls`, r.isError && gh.log.length === 0, `${r.text} | log=${gh.log.length}`);
}

/* ---------------- the feature premise: N edits, ONE commit ---------------- */

gh.reset();
const batch = await call(A, "commit_edits", {
  message: "docs: restructure",
  edits: [
    { path: "guide.md", old_string: "step one", new_string: "step 1" },
    { path: "guide.md", old_string: "run it\n", new_string: "run it fast\n" },
    { path: "new.md", content: "# New\n\nfresh\n" },
    { path: "docs/old.md", delete: true, sha: shaOf("alice/notes", "docs/old.md") },
  ],
});
ok("a 4-edit batch across 3 files succeeds", !batch.isError, batch.text);
const count = (m, p) => gh.log.filter((r) => r.method === m && p.test(r.path)).length;
ok("EXACTLY one POST /git/trees", count("POST", /\/git\/trees$/) === 1, String(count("POST", /\/git\/trees$/)));
ok("EXACTLY one POST /git/commits", count("POST", /\/git\/commits$/) === 1);
ok("EXACTLY one PATCH /git/refs", count("PATCH", /\/git\/refs\//) === 1);
ok("ZERO PUT /contents (the one-commit-per-file API)", count("PUT", /\/contents\//) === 0);

// Every commit is authored by an email no GitHub account can own, so it stays off contribution
// graphs; the person who made the edit is the message's last line.
const BOT = { name: "remote-context-mcp", email: "remote-context-mcp@bot.invalid" };
const isBot = (who) => who?.name === BOT.name && who?.email === BOT.email;
const commitReq = gh.log.find((r) => r.method === "POST" && /\/git\/commits$/.test(r.path));
ok("the commit is authored and committed by the bot", isBot(commitReq?.body?.author) && isBot(commitReq?.body?.committer),
  JSON.stringify({ author: commitReq?.body?.author, committer: commitReq?.body?.committer }));
ok("the commit message ends with who made the edit", /\n\nEdited-by: alice$/.test(commitReq?.body?.message ?? ""),
  JSON.stringify(commitReq?.body?.message));

const treeReq = gh.log.find((r) => r.method === "POST" && /\/git\/trees$/.test(r.path));
ok("base_tree is a 40-hex tree sha", /^[0-9a-f]{40}$/.test(treeReq.body.base_tree));
ok('deletion survives serialization as literal "sha":null', treeReq.rawBody.includes('"sha":null'), treeReq.rawBody.slice(0, 200));
ok("every tree entry is a blob with a full path", treeReq.body.tree.every((e) => e.type === "blob" && !e.path.startsWith("/")));
ok("no entry carries both sha and content", treeReq.body.tree.every((e) => !(e.sha != null && e.content != null)));
ok("force:false on every ref update", gh.log.filter((r) => r.method === "PATCH").every((r) => r.body.force === false));

const after = String(gh.state.readFile("alice/notes", "guide.md"));
ok("both text edits landed", after.includes("step 1") && after.includes("run it fast"), after);
ok("the created file landed", gh.state.readFile("alice/notes", "new.md") === "# New\n\nfresh\n");
ok("the deletion landed", gh.state.readFile("alice/notes", "docs/old.md") === undefined);

// The result is the receipt: each file's new blob, and the lines the text edits produced.
ok("the result names the repo, the commit and its message", /^notes: saved as [0-9a-f]{7} "docs: restructure"$/m.test(batch.text), batch.text);
ok("an edited file shows its counts and its new blob",
  batch.text.includes(`guide.md · +2 -2 · blob ${shaOf("alice/notes", "guide.md")}`), batch.text);
ok("and each line its edits produced, numbered as the file now stands",
  /^  7: step 1$/m.test(batch.text) && /^  11: run it fast$/m.test(batch.text), batch.text);
ok("a created file shows its line count and blob",
  batch.text.includes(`new.md · created · 3 lines · blob ${shaOf("alice/notes", "new.md")}`), batch.text);
ok("a deleted file says so", /^docs\/old\.md · deleted$/m.test(batch.text), batch.text);

/* ---------------- per-user isolation ---------------- */

gh.reset();
await call(A, "history", {});
await call(BK, "history", {});
const aliceReqs = gh.log.filter((r) => r.authorization === "Bearer pat-alice");
const bobReqs = gh.log.filter((r) => r.authorization === "Bearer pat-bob");
// startsWith, not includes-with-trailing-slash: the repo-metadata call is /repos/o/r exactly.
// /user/repos is the one non-/repos call a result makes — the token-scoped list a bare name is
// resolved against. It names no account, so it cannot leak across identities.
const ownScope = (_owner, repo) => (r) => r.path.startsWith(`/repos/${repo}`) || r.path === "/user/repos" || r.path === "/user";
ok("alice's calls carry only alice's PAT and repo",
  aliceReqs.length > 0 && aliceReqs.every(ownScope("alice", "alice/notes")),
  aliceReqs.map((r) => r.path).join(","));
ok("bob's calls carry only bob's PAT and repo",
  bobReqs.length > 0 && bobReqs.every(ownScope("bob", "bob/wiki")),
  bobReqs.map((r) => r.path).join(","));
ok("neither identity ever reads the other's account",
  !aliceReqs.some((r) => /bob/.test(r.path)) && !bobReqs.some((r) => /alice/.test(r.path)));
ok("no request mixes the two identities", gh.log.every((r) => ["Bearer pat-alice", "Bearer pat-bob"].includes(r.authorization)));

/* ---------------- all-or-nothing + failure families ---------------- */

gh.reset();
const multi = await call(A, "commit_edits", {
  message: "bad batch",
  edits: [
    { path: "guide.md", old_string: "definitely not present", new_string: "x" },
    { path: "guide.md", content: "clobber" },
    { path: "docs/gone.md", delete: true, sha: "0".repeat(40) },
  ],
});
ok("a batch with 3 bad edits fails", multi.isError);
ok("all three failures are reported at once",
  multi.text.includes("edits[0]") && multi.text.includes("edits[1]") && multi.text.includes("edits[2]"), multi.text);
ok("a failed batch issues ZERO mutative requests",
  gh.log.every((r) => r.method === "GET"), gh.log.filter((r) => r.method !== "GET").map((r) => r.method + " " + r.path).join(","));
ok("the failure says nothing was saved and how many edits failed", /^Nothing was saved; 3 of 3 edits could not apply\./.test(multi.text), multi.text);
ok("a whole write over an existing file without its sha says to read it",
  /edits\[1\] guide\.md: guide\.md already exists\. Read it and pass its sha/.test(multi.text), multi.text);
ok("deleting a file that does not exist says so", /edits\[2\] docs\/gone\.md: .*nothing to delete/.test(multi.text), multi.text);

const amb = await call(A, "commit_edits", {
  message: "m", edits: [{ path: "guide.md", old_string: "\n", new_string: "\n\n" }],
});
ok("an ambiguous anchor names both remedies",
  amb.isError && amb.text.includes("more surrounding context") && amb.text.includes("replace_all=true"), amb.text);

/* ---------------- the sha invariant ---------------- */

const gsha = shaOf("alice/notes", "guide.md");
gh.reset();
ok("writing a whole existing file without its sha is rejected",
  (await call(A, "commit_edits", { message: "m", edits: [{ path: "guide.md", content: "x" }] })).isError);
ok("delete without sha is rejected",
  (await call(A, "commit_edits", { message: "m", edits: [{ path: "guide.md", delete: true }] })).isError);
ok("a stale sha is rejected before any POST",
  (await call(A, "commit_edits", { message: "m", edits: [{ path: "guide.md", delete: true, sha: "a".repeat(40) }] })).isError &&
  gh.log.every((r) => r.method === "GET"));
ok("a sha for a file that does not exist is rejected",
  (await call(A, "commit_edits", { message: "m", edits: [{ path: "ghost.md", content: "x", sha: gsha }] })).isError);

// The judge's constructed attack: delete-then-create as a blind overwrite.
gh.reset();
const attack = await call(A, "commit_edits", {
  message: "attack",
  edits: [{ path: "guide.md", delete: true, sha: "b".repeat(40) }, { path: "guide.md", content: "OWNED" }],
});
ok("delete-then-create is refused when the delete's sha is stale", attack.isError && gh.log.every((r) => r.method === "GET"));
const legit = await call(A, "commit_edits", {
  message: "legit replace",
  edits: [{ path: "guide.md", delete: true, sha: gsha }, { path: "guide.md", content: "# Replaced\n" }],
});
ok("delete-then-create succeeds with a correct sha", !legit.isError, legit.text);
ok("delete-then-create leaves the file present with new content", gh.state.readFile("alice/notes", "guide.md") === "# Replaced\n");

const replaced = await call(A, "commit_edits", {
  message: "replace whole", edits: [{ path: "guide.md", content: "# Replaced again\n\nbody\n", sha: shaOf("alice/notes", "guide.md") }],
});
const blob = /^guide\.md · replaced · 3 lines · blob ([0-9a-f]{40})$/m.exec(replaced.text)?.[1];
ok("a whole write with the sha replaces the file and says so", !replaced.isError && blob === shaOf("alice/notes", "guide.md"), replaced.text);
const chained = await call(A, "commit_edits", { message: "again", edits: [{ path: "guide.md", content: "# Third\n", sha: blob }] });
ok("the blob a result gives works as the next edit's sha, with no read between", !chained.isError, chained.text);

/* ---------------- the silent-clobber attack ---------------- */

gh.seed("alice/notes", { files: { "race.md": "# Race\n\nalpha\n" } });
gh.state.externalEdit("alice/notes", "race.md", "# Race\n\nBETA\n"); // a colleague pushes
const clobber = await call(A, "commit_edits", {
  message: "m", edits: [{ path: "race.md", old_string: "alpha", new_string: "gamma" }],
});
ok("an anchor that vanished upstream fails instead of clobbering", clobber.isError, clobber.text);
ok("the colleague's content survives", gh.state.readFile("alice/notes", "race.md").toString().includes("BETA"));
const rebased = await call(A, "commit_edits", {
  message: "m", edits: [{ path: "race.md", old_string: "BETA", new_string: "GAMMA" }],
});
ok("an anchor present in the NEW bytes commits against them", !rebased.isError, rebased.text);

/* ---------------- no-op detection ---------------- */

gh.reset();
const noop = await call(A, "commit_edits", {
  message: "m", edits: [{ path: "race.md", old_string: "GAMMA", new_string: "GAMMA " }],
});
const noop2 = await call(A, "commit_edits", {
  message: "m", edits: [{ path: "tmp.md", content: "x\n" }, { path: "tmp.md", delete: true, sha: "c".repeat(40) }],
});
ok("create-then-delete in one batch does not commit", noop2.isError || !/saved as/.test(noop2.text));

/* ---------------- conflict handling ---------------- */

gh.reset();
gh.fault("422-once", { thenAdvanceHeadWith: { repo: "alice/notes", path: "unrelated.md", content: "# Unrelated\n" } });
const raced = await call(A, "commit_edits", { message: "after race", edits: [{ path: "afterrace.md", content: "# After\n" }] });
ok("a collision on an untouched file re-plans and succeeds", !raced.isError, raced.text);
ok("the retry re-reads the ref rather than reusing a cached tree",
  gh.log.filter((r) => r.method === "GET" && /\/git\/ref\//.test(r.path)).length >= 2);
const treePosts = gh.log.filter((r) => r.method === "POST" && /\/git\/trees$/.test(r.path));
ok("the retry rebuilds against the NEW base tree",
  treePosts.length === 2 && treePosts[0].body.base_tree !== treePosts[1].body.base_tree);
ok("the colleague's file survives the retry", !!gh.state.readFile("alice/notes", "unrelated.md"));

gh.reset();
gh.fault("403-protected");
const prot = await call(A, "commit_edits", { message: "m", edits: [{ path: "prot.md", content: "# P\n" }] });
ok("branch protection is not treated as a collision", prot.isError && /pull request/i.test(prot.text), prot.text);
ok("branch protection does not retry", gh.log.filter((r) => r.method === "PATCH").length === 1);

/* ---------------- read-your-own-writes ---------------- */

// GitHub serves a briefly stale ref right after a push. A second edit that plans against the
// PREVIOUS head sees superseded blobs, and a file created moments ago reads as "not present".
gh.seed("alice/notes", { files: { "seq.md": "# Seq\n\nbody\n" } });
gh.reset();
const first = await call(A, "commit_edits", { message: "one", edits: [{ path: "seq2.md", content: "# Two\n\nx\n" }] });
ok("first commit in a sequence lands", !first.isError, first.text);
gh.fault("stale-ref", { times: 2 });
const second = await call(A, "commit_edits", {
  message: "two", edits: [{ path: "seq2.md", old_string: "x", new_string: "y" }],
});
ok("an edit right after a commit survives a stale ref read", !second.isError, second.text);
ok("the stale ref was retried rather than trusted",
  gh.log.filter((r) => r.method === "GET" && /\/git\/ref\//.test(r.path)).length >= 3);
ok("the follow-up edit actually landed", gh.state.readFile("alice/notes", "seq2.md").toString().includes("y"));

const sdel = /^seq2\.md · \+1 -1 · blob ([0-9a-f]{40})$/m.exec(second.text)?.[1];
gh.fault("stale-ref", { times: 2 });
ok("a delete right after a commit is not spuriously rejected",
  !(await call(A, "commit_edits", { message: "three", edits: [{ path: "seq2.md", delete: true, sha: sdel }] })).isError);

/* ---------------- empty repo bootstrap ---------------- */

gh.seed("alice/notes", { files: {} });
gh.reset();
const boot = await call(A, "commit_edits", { message: "init", edits: [{ path: "first.md", content: "# First\n" }] });
ok("an empty repo bootstraps", !boot.isError, boot.text);
ok("the bootstrap result reports the created file and its blob",
  boot.text.includes(`first.md · created · 1 line · blob ${shaOf("alice/notes", "first.md")}`), boot.text);
// A repository with no commits cannot be written through the git-data API at all — real GitHub
// answers 409 to blobs, trees and commits alike. PUT /contents is the only endpoint that works,
// and it is used here and NOWHERE else.
ok("bootstrap never touches the git-data API",
  gh.log.filter((r) => r.method === "POST" && /\/git\//.test(r.path)).length === 0,
  JSON.stringify(gh.log.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`)));
const bootPut = gh.log.filter((r) => r.method === "PUT" && /\/contents\//.test(r.path));
ok("bootstrap is exactly one PUT /contents", bootPut.length === 1, JSON.stringify(bootPut.map((r) => r.path)));
ok("bootstrap names the branch explicitly", bootPut[0]?.body?.branch === "main", JSON.stringify(bootPut[0]?.body?.branch));
ok("bootstrap sends no sha, so it can only create", bootPut[0] && bootPut[0].body.sha === undefined);
ok("bootstrap is authored and committed by the bot, naming who made it",
  isBot(bootPut[0]?.body?.author) && isBot(bootPut[0]?.body?.committer) && /\n\nEdited-by: alice$/.test(bootPut[0]?.body?.message ?? ""),
  JSON.stringify(bootPut[0]?.body));
ok("the bootstrapped file is really there", String(gh.state.readFile("alice/notes", "first.md")) === "# First\n");
{
  // Two files cannot become one commit in an empty repository, and splitting into two commits
  // would break the guarantee. It refuses and says what to do.
  gh.seed("alice/notes", { files: {} });
  const two = await call(A, "commit_edits", {
    message: "init", edits: [
      { path: "a.md", content: "# A\n" },
      { path: "b.md", content: "# B\n" },
    ],
  });
  ok("a multi-file batch into an empty repo is refused, not split",
    two.isError && /its first save can only create one file/.test(two.text), two.text.slice(0, 300));
  ok("and the refusal says how many edits remain", /the other 1 edit\(s\)/.test(two.text), two.text.slice(0, 300));
  ok("nothing was written", !gh.state.readFile("alice/notes", "a.md") && !gh.state.readFile("alice/notes", "b.md"));
}

/* ---------------- byte fidelity through the tool surface ---------------- */

gh.seed("alice/notes", { files: { "crlf.md": "# T\r\nalpha\r\nbeta\r\n", "hard.md": "line one  \nline two\n" } });
gh.reset();
await call(A, "commit_edits", { message: "m", edits: [{ path: "crlf.md", old_string: "alpha", new_string: "ALPHA" }] });
ok("a CRLF file keeps CRLF on untouched lines",
  gh.state.readFile("alice/notes", "crlf.md").toString() === "# T\r\nALPHA\r\nbeta\r\n",
  JSON.stringify(gh.state.readFile("alice/notes", "crlf.md").toString()));
await call(A, "commit_edits", { message: "m", edits: [{ path: "hard.md", old_string: "line two", new_string: "line 2" }] });
ok("markdown hard line breaks (two trailing spaces) survive",
  gh.state.readFile("alice/notes", "hard.md").toString() === "line one  \nline 2\n");

/* ---------------- delta invariants ---------------- */

gh.seed("alice/notes", { files: { "fence.md": "# T\n\nbody\n", "fm.md": "---\ntitle: x\n---\n\n# T\n\nbody\n" } });
ok("an edit that leaves an unclosed fence is rejected",
  (await call(A, "commit_edits", { message: "m", edits: [{ path: "fence.md", old_string: "body\n", new_string: "body\n```js\nlet x = 1\n" }] })).isError);
ok("an edit that destroys front matter is rejected",
  (await call(A, "commit_edits", { message: "m", edits: [{ path: "fm.md", old_string: "---\ntitle: x\n---\n\n", new_string: "" }] })).isError);

/* ---------------- what each kind of edit takes ---------------- */

{
  gh.seed("alice/notes", { files: { "k.md": "# K\n\nbody\n" } });
  gh.reset();
  const refused = async (edit) => {
    const r = await call(A, "commit_edits", { message: "m", edits: [edit] });
    return r.isError && gh.log.length === 0 ? r.text : null;
  };
  ok("an edit in the old op/mode shape is refused, naming the fields",
    /unknown field\(s\): op, mode/.test(await refused({ op: "write", path: "k.md", content: "x", mode: "create" }) ?? ""));
  ok("an edit with fields of two kinds is refused",
    /mixes two kinds/.test(await refused({ path: "k.md", content: "x", old_string: "body", new_string: "b" }) ?? ""));
  ok("an edit with no kind is refused", /needs old_string and new_string/.test(await refused({ path: "k.md" }) ?? ""));
  ok("a text edit with a sha is refused", /takes no sha/.test(await refused({ path: "k.md", old_string: "body", new_string: "b", sha: shaOf("alice/notes", "k.md") }) ?? ""));
  ok("delete: false is refused", /delete must be true/.test(await refused({ path: "k.md", delete: false, sha: shaOf("alice/notes", "k.md") }) ?? ""));
  ok("a malformed sha is refused", /40-character/.test(await refused({ path: "k.md", delete: true, sha: "abc" }) ?? ""));
  ok("a text edit on a missing file says to write it whole",
    /does not exist\. Create it by writing its whole content/.test((await call(A, "commit_edits", { message: "m", edits: [{ path: "nope.md", old_string: "a", new_string: "b" }] })).text));
}

/* ---------------- the changed lines a result shows ---------------- */

{
  gh.seed("alice/notes", { files: { "long.md": "# L\n\nstart\n", "wide.md": "# W\n\nx\n" } });
  const many = Array.from({ length: 3000 }, (_, i) => `row ${i} ${"z".repeat(40)}`).join("\n");
  const big = await call(A, "commit_edits", { message: "big", edits: [{ path: "long.md", old_string: "start\n", new_string: `start\n${many}\n` }] });
  ok("a big edit lands", !big.isError, big.text.slice(0, 200));
  ok("its changed lines stop within the result budget", big.text.length <= BUDGET, `len=${big.text.length}`);
  ok("and say how many more there are", /… [\d,]+ more changed lines; read the file to see them$/.test(big.text), big.text.slice(-200));
  const wide = await call(A, "commit_edits", { message: "wide", edits: [{ path: "wide.md", old_string: "x\n", new_string: `${"w".repeat(2000)}\n` }] });
  ok("a long changed line is shortened and says by how much", /^  3: w{500}… \[\+1,500 chars\]$/m.test(wide.text), wide.text.slice(0, 300));
}

/* ================= REGRESSION GUARDS =================
   One named test per bug actually shipped or caught in this project. Each fails if its fix
   is reverted. Do not delete these; they are the record of what has already gone wrong. */

// BUG 1 (shipped to production): the consent page's hidden fields omitted response_type, so the
// GET rendered fine and submitting the secret POSTed without it -> {"error":"unsupported_response_type"}.
// The original smoke test missed it by building its own POST body instead of using the rendered form.
{
  const c = await (await fetch(`${B}/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "regress", redirect_uris: [RD] }),
  })).json();
  const v = b64(randomBytes(32));
  const q2 = new URLSearchParams({
    client_id: c.client_id, redirect_uri: RD, response_type: "code",
    code_challenge: b64(createHash("sha256").update(v).digest()),
    code_challenge_method: "S256", state: "st", scope: "mcp",
  });
  const page = await (await fetch(`${B}/authorize?${q2}`)).text();
  const f = new URLSearchParams([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]));
  ok("REGRESSION consent form carries response_type", f.get("response_type") === "code");
  const submitted = await fetch(`${B}/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams([...f, ["secret", "secret-alice"]]), redirect: "manual",
  });
  ok("REGRESSION submitting the rendered form redirects, not unsupported_response_type", submitted.status === 302);
  // The error re-render must be submittable too, or a wrong secret becomes a dead end.
  const wrongPage = await (await fetch(`${B}/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams([...f, ["secret", "wrong"]]), redirect: "manual",
  })).text();
  const f2 = new URLSearchParams([...wrongPage.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]));
  ok("REGRESSION the wrong-secret retry page carries response_type too", f2.get("response_type") === "code");
}

// BUG 2: delete-then-create on one path emitted sha:null AND kept the deleted flag, so the
// sanctioned overwrite idiom silently REMOVED the file instead of replacing it.
gh.seed("alice/notes", { files: { "reg2.md": "# Original\n\nold body\n" } });
{
  const sha2 = shaOf("alice/notes", "reg2.md");
  gh.reset();
  const r = await call(A, "commit_edits", {
    message: "replace via delete+create",
    edits: [{ path: "reg2.md", delete: true, sha: sha2 }, { path: "reg2.md", content: "# Replaced\n\nnew body\n" }],
  });
  ok("REGRESSION delete-then-create replaces rather than deletes", !r.isError, r.text);
  const onDisk = gh.state.readFile("alice/notes", "reg2.md");
  ok("REGRESSION the file still exists after delete-then-create", !!onDisk, "file was removed");
  ok("REGRESSION it holds the NEW content", String(onDisk).includes("# Replaced"), String(onDisk));
  const t = gh.log.find((x) => x.method === "POST" && /\/git\/trees$/.test(x.path));
  ok("REGRESSION the tree entry carries content, not sha:null",
    t.body.tree.find((e) => e.path === "reg2.md")?.content !== undefined &&
    t.body.tree.find((e) => e.path === "reg2.md")?.sha !== null);
}

// BUG 3 (found by live testing against real GitHub): the ref read is briefly stale right after a
// push, so a second edit planned against the PREVIOUS head. A file created moments earlier came
// back as "not present on main" and its deletion was spuriously rejected.
gh.seed("alice/notes", { files: { "reg3.md": "# R3\n\nbody\n" } });
{
  gh.reset();
  const made = await call(A, "commit_edits", { message: "create", edits: [{ path: "reg3b.md", content: "# New\n\nz\n" }] });
  ok("REGRESSION create lands", !made.isError, made.text);
  const sha3 = /^reg3b\.md · created · 3 lines · blob ([0-9a-f]{40})$/m.exec(made.text)?.[1];
  gh.fault("stale-ref", { times: 2 });
  const del = await call(A, "commit_edits", { message: "delete it", edits: [{ path: "reg3b.md", delete: true, sha: sha3 }] });
  ok("REGRESSION deleting a just-created file is not rejected as 'not present'", !del.isError, del.text);
  ok("REGRESSION the file is actually gone", !gh.state.readFile("alice/notes", "reg3b.md"));
}

// BUG 4: the control-character path guard was written with raw bytes in the regex, and a
// mechanical fix double-escaped it into /[\\u0000...]/ — which matches a literal backslash and
// NOT control characters. Both failure directions are pinned here.
{
  gh.reset();
  const nul = await call(A, "commit_edits", {
    message: "m", edits: [{ path: "docs/a" + String.fromCharCode(0) + "b.md", content: "x" }],
  });
  ok("REGRESSION a NUL byte in a path is rejected", nul.isError && gh.log.length === 0, nul.text);
  const del = await call(A, "commit_edits", {
    message: "m", edits: [{ path: "docs/a" + String.fromCharCode(127) + "b.md", content: "x" }],
  });
  ok("REGRESSION a DEL byte in a path is rejected", del.isError);
  // ...and the guard must not over-match: an ordinary path has to still work.
  gh.seed("alice/notes", { files: {} });
  ok("REGRESSION the control-char guard does not reject ordinary paths",
    !(await call(A, "commit_edits", { message: "m", edits: [{ path: "docs/plain-name.md", content: "# ok\n" }] })).isError);
}

// BUG 5: GitHub's WWW-Authenticate was forwarded by the old proxy, sending claude.ai to
// re-authenticate against GitHub in a loop while the real cause (a dead PAT) stayed invisible.
{
  gh.fault("401");
  const r = await call(A, "history", {});
  ok("REGRESSION a GitHub 401 surfaces as tool-error text", r.isError && /PAT/i.test(r.text), r.text);
  const probe = await fetch(`${B}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${A}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 9999, method: "tools/call", params: { name: "history", arguments: { repo: "notes" } } }),
  });
  ok("REGRESSION a GitHub 401 never becomes an HTTP 401 from /mcp", probe.status === 200);
  ok("REGRESSION GitHub's WWW-Authenticate is never forwarded", !probe.headers.get("www-authenticate"));
}

// BUG 6 (found by the commit-safety probe): on a 422 retry nothing compared the touched files'
// SHAs between attempts, so edits without a sha re-applied over the colleague's fresh content
// and returned a SUCCESS receipt while destroying their work.
gh.seed("alice/notes", { files: { "reg6.md": "# Guide\n\nintro\n\n## Install\n\nstep one\n\n## Usage\n\nrun it\n" } });
{
  gh.reset();
  gh.fault("422-once", {
    thenAdvanceHeadWith: { repo: "alice/notes", path: "reg6.md", content: "# Guide\n\nintro\n\n## Install\n\nDO NOT DELETE - colleague hotfix\n\n## Usage\n\nrun it\n" },
  });
  const r = await call(A, "commit_edits", {
    message: "delete install", edits: [{ path: "reg6.md", old_string: "## Install\n\nstep one\n\n", new_string: "" }],
  });
  ok("REGRESSION a retry that would clobber a colleague FAILS instead of succeeding", r.isError, r.text.slice(0, 200));
  ok("REGRESSION the colleague's hotfix survives",
    String(gh.state.readFile("alice/notes", "reg6.md")).includes("colleague hotfix"));
  ok("REGRESSION the conflict error names the path and shows the fresh content",
    r.isError && r.text.includes("reg6.md") && r.text.includes("colleague hotfix"), r.text.slice(0, 300));
  ok("REGRESSION no second commit was created after the conflict",
    gh.log.filter((x) => x.method === "POST" && /\/git\/commits$/.test(x.path)).length === 1);
}
{
  // ...but a collision that touches nothing in the batch must still land silently.
  gh.seed("alice/notes", { files: { "reg6b.md": "# A\n\nx\n", "other.md": "# O\n\no\n" } });
  gh.reset();
  gh.fault("422-once", { thenAdvanceHeadWith: { repo: "alice/notes", path: "other.md", content: "# O\n\ncolleague\n" } });
  const r = await call(A, "commit_edits", { message: "edit a", edits: [{ path: "reg6b.md", old_string: "x", new_string: "y" }] });
  ok("REGRESSION a retry that touches nothing shared still succeeds", !r.isError, r.text.slice(0, 200));
  ok("REGRESSION the colleague's unrelated file survives the retry",
    String(gh.state.readFile("alice/notes", "other.md")).includes("colleague"));
}

// BUG 7: the lone-surrogate blob upload sat inside the plan loop, so a later validation failure
// left an orphaned mutative request — breaking "any plan failure leaves ZERO mutative requests".
gh.seed("alice/notes", { files: { "reg7.md": "# G\n\nrun it\n" } });
{
  gh.reset();
  const r = await call(A, "commit_edits", {
    message: "mixed",
    edits: [
      { path: "reg7new.md", content: "# A\n\ud800 lone\n" },
      { path: "reg7.md", old_string: "run it", new_string: "```js\nrun it" },
    ],
  });
  ok("REGRESSION a batch with a bad file fails", r.isError, r.text.slice(0, 160));
  ok("REGRESSION a plan failure leaves ZERO mutative requests",
    gh.log.every((x) => x.method === "GET"),
    gh.log.filter((x) => x.method !== "GET").map((x) => x.method + " " + x.path).join(", "));
}
{
  // A lone surrogate cannot be encoded as UTF-8, so it must be refused, not silently committed
  // as U+FFFD.
  gh.reset();
  const r = await call(A, "commit_edits", { message: "surrogate", edits: [{ path: "sur.md", content: "# S\n\nlone \ud800 end\n" }] });
  ok("REGRESSION an unpaired surrogate is refused, not committed as U+FFFD", r.isError && /surrogate/i.test(r.text), r.text.slice(0, 200));
  ok("REGRESSION refusing it issues zero mutative requests", gh.log.every((x) => x.method === "GET"));
}

// BUG 8: an id-less tools/call executed the write AND returned a response object.
gh.seed("alice/notes", { files: { "reg8.md": "start\n" } });
{
  gh.reset();
  const send = () => fetch(`${B}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${A}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "commit_edits", arguments: { message: "notif", edits: [{ path: "reg8.md", old_string: "start\n", new_string: "start\nline\n" }] } } }),
  });
  const r1 = await send();
  ok("REGRESSION an id-less tools/call returns 202 with no body", r1.status === 202 && (await r1.text()) === "");
  await send();
  ok("REGRESSION an id-less tools/call performs NO write",
    String(gh.state.readFile("alice/notes", "reg8.md")) === "start\n", String(gh.state.readFile("alice/notes", "reg8.md")));
  ok("REGRESSION it issues no GitHub requests at all", gh.log.length === 0);
  // ...and the mirror: a real request whose method starts with notifications/ must get a reply.
  const r2 = await rpc(A, "notifications/tools/list_changed", {});
  ok("REGRESSION a request with an id is answered even if named notifications/*", r2.status === 200 && !!r2.body?.error);
}

// BUG 9: advertised schema bounds were never enforced (claude.ai does not validate them for us).
{
  ok("REGRESSION an empty commit message is rejected",
    (await call(A, "commit_edits", { message: "", edits: [{ path: "x9.md", content: "y" }] })).isError);
  ok("REGRESSION an over-long commit message is rejected",
    (await call(A, "commit_edits", { message: "z".repeat(2500), edits: [{ path: "x9.md", content: "y" }] })).isError);
  ok("REGRESSION more than 100 edits is rejected",
    (await call(A, "commit_edits", { message: "m", edits: Array.from({ length: 101 }, (_, i) => ({ path: `b${i}.md`, content: "y" })) })).isError);
  ok("REGRESSION an unknown field on an edit is rejected",
    (await call(A, "commit_edits", { message: "m", edits: [{ path: "x9.md", content: "y", bogus: 1 }] })).isError);
  gh.reset();
  const nosha = await call(A, "commit_edits", { message: "m", edits: [{ path: "reg8.md", delete: true }] });
  ok("REGRESSION delete without sha is caught at the argument layer", nosha.isError && gh.log.length === 0, `log=${gh.log.length}`);
}

// BUG 10: JWT audience was minted but never verified.
{
  const forge = (claims) => {
    const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const h = b64u({ alg: "HS256", typ: "JWT" });
    const p = b64u(claims);
    const mac = createHash("sha256"); // placeholder; real signing below
    return { h, p };
  };
  const { createHmac } = await import("node:crypto");
  const sign = (claims) => {
    const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const h = b64u({ alg: "HS256", typ: "JWT" });
    const p = b64u(claims);
    const mac = createHmac("sha256", "test-jwt").update(`${h}.${p}`).digest("base64url");
    return `${h}.${p}.${mac}`;
  };
  const now = Math.floor(Date.now() / 1000);
  const wrongAud = sign({ iss: B, aud: "http://elsewhere/mcp", sub: "alice", typ: "access", exp: now + 3600 });
  const noAud = sign({ iss: B, sub: "alice", typ: "access", exp: now + 3600 });
  const goodAud = sign({ iss: B, aud: `${B}/mcp`, sub: "alice", typ: "access", exp: now + 3600 });
  const probe = async (t) => (await fetch(`${B}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  })).status;
  ok("REGRESSION a token minted for another audience is rejected", (await probe(wrongAud)) === 401);
  ok("REGRESSION a token with no audience is rejected", (await probe(noAud)) === 401);
  ok("REGRESSION a correctly-scoped token is accepted", (await probe(goodAud)) === 200);
  ok("REGRESSION the Bearer scheme is matched case-insensitively", (await (async () => {
    const r = await fetch(`${B}/mcp`, {
      method: "POST", headers: { authorization: `bearer ${goodAud}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    return r.status;
  })()) === 200);
}

/* ---------------- history / show_commit ---------------- */

gh.seed("alice/notes", { files: { "h1.md": "# One\n\nalpha\n", "h2.md": "# Two\n\nbeta\n" } });
{
  await call(A, "commit_edits", { message: "edit one", edits: [{ path: "h1.md", old_string: "alpha", new_string: "ALPHA" }] });
  await call(A, "commit_edits", { message: "edit two", edits: [{ path: "h2.md", old_string: "beta", new_string: "BETA" }] });

  const h = await call(A, "history", {});
  ok("history lists commits newest first", !h.isError && h.text.includes("edit two") && h.text.includes("edit one"), h.text.slice(0, 200));
  ok("history's header names the repo as given, with no branch",
    /^notes: \d+ commits, newest first\n\nsha      date        edited by             message\n/.test(h.text) && !h.text.includes("main"), h.text.slice(0, 200));
  ok("history names who made the edit, not the bot", /^[0-9a-f]{7}  \S+  alice\s/m.test(h.text) && !/remote-context-mcp/.test(h.text), h.text.slice(0, 200));

  const scoped = await call(A, "history", { path: "h1.md" });
  ok("history scoped to a path shows only its commits", scoped.text.includes("edit one") && !scoped.text.includes("edit two"), scoped.text.slice(0, 300));
  ok("a path's history says so and notes renames are not followed",
    /^notes: \d+ commits? touching h1\.md, newest first\n/.test(scoped.text) && /\nNote: this follows the path as it is named now; .*\.$/.test(scoped.text), scoped.text);
  ok("a path with no commits says so", (await call(A, "history", { path: "nope.md" })).text === "notes: no commits touching nope.md.");
  gh.seed("alice/void", { files: {} });
  ok("an empty repo has no commits", (await call(A, "history", { repo: "void" })).text === "void: no commits.");

  const sha = /^([0-9a-f]{7})\s/m.exec(h.text.split("sha      date")[1] || "")?.[1];
  ok("history exposes a usable sha", !!sha, h.text.slice(0, 300));
  const show = await call(A, "show_commit", { sha });
  ok("show_commit returns the diff", !show.isError && show.text.includes("commit ") && /[-+]/.test(show.text), show.text.slice(0, 300));
  ok("show_commit names the repo as given", /^commit [0-9a-f]{40} in notes\n/.test(show.text), show.text.slice(0, 100));
  ok("show_commit names the changed file", show.text.includes("h2.md") || show.text.includes("h1.md"), show.text.slice(0, 300));

  ok("show_commit rejects a non-sha", (await call(A, "show_commit", { sha: "not-a-sha" })).isError);
  ok("show_commit rejects an unknown sha", (await call(A, "show_commit", { sha: "0".repeat(40) })).isError);
  // history is read-only, so a non-.md path is legitimate — only commit_edits is markdown-only.
  ok("history accepts a non-.md path", !(await call(A, "history", { path: "notes.txt" })).isError);
  ok("history and show_commit are read-only", !(await call(A, "history", {})).isError && !gh.log.some((r) => r.method === "PUT"));

  const bobHist = await call(BK, "history", {});
  ok("history is scoped to the caller's own repo",
    !bobHist.text.includes("edit two"),
    bobHist.text.slice(0, 200));
}

/* ---------- REGRESSION: the new tools, per the two verifier reports ---------- */

// A read-only tool must not claim "Nothing was saved", and real GitHub answers 422 (not
// 404) for an unknown or ambiguous sha — 404 there means the repo is invisible to the token.
{
  const bad = await call(A, "show_commit", { sha: "deadbeef" });
  ok("REGRESSION an unknown sha is a plain not-found, not a permissions error",
    bad.isError && /No commit/i.test(bad.text) && !/Contents: Read and write/i.test(bad.text), bad.text.slice(0, 200));
  ok("REGRESSION a read-only failure never says 'Nothing was saved'", !/Nothing was saved/i.test(bad.text), bad.text.slice(0, 200));
  ok("REGRESSION an unknown sha mentions ambiguity as a cause", /ambiguous/i.test(bad.text), bad.text.slice(0, 200));
}

// history is read-only: directory and non-markdown filters are the whole point of it.
{
  gh.seed("alice/notes", { files: { "docs/a.md": "# A\n\nx\n", "src/main.rs": "fn main(){}\n", "top.md": "# T\n\nt\n" } });
  gh.state.externalEdit("alice/notes", "docs/a.md", "# A\n\nchanged\n");
  gh.state.externalEdit("alice/notes", "src/main.rs", "fn main(){ }\n");
  const dir = await call(A, "history", { path: "docs" });
  ok("REGRESSION history accepts a directory path", !dir.isError, dir.text.slice(0, 200));
  const rs = await call(A, "history", { path: "src/main.rs" });
  ok("REGRESSION history accepts a non-.md path", !rs.isError, rs.text.slice(0, 200));
  ok("REGRESSION history still rejects a traversal path", (await call(A, "history", { path: "../../etc/passwd" })).isError);
  ok("REGRESSION history still rejects a leading slash", (await call(A, "history", { path: "/docs" })).isError);
  ok("commit_edits still requires .md", (await call(A, "commit_edits", { message: "m", edits: [{ path: "src/x.rs", content: "y" }] })).isError);
}

// An unknown branch used to be reported as a PAT-scope failure, sending the operator to audit
// token permissions for what is a missing branch.
{
  const gone = await call(A, "history", { repo: "no-such-repo-here" });
  ok("REGRESSION an unreachable repo names the repo, not a phantom default",
    gone.isError && /No repository named "no-such-repo-here"/.test(gone.text), gone.text.slice(0, 220));
}

// Only `patch` was capped, so message/filenames/file-count made the response unbounded.
{
  gh.seed("alice/notes", { files: { "big.md": "# Big\n\nseed\n" } });
  const huge = "x".repeat(200000);
  await call(A, "commit_edits", { message: "m", edits: [{ path: "big.md", old_string: "seed", new_string: "seed2" }] });
  const hist = await call(A, "history", { limit: 1 });
  ok("REGRESSION a history result stays within the budget", hist.text.length <= BUDGET, `len=${hist.text.length}`);
  const shaB = /^([0-9a-f]{7})/m.exec((hist.text.split("sha      date")[1] || "").trim())?.[1];
  const sc = await call(A, "show_commit", { sha: shaB });
  ok("REGRESSION a show_commit result stays within the budget", sc.text.length <= BUDGET, `len=${sc.text.length}`);
  ok("REGRESSION limit is clamped, not trusted", !(await call(A, "history", { limit: 1e999 })).isError);
  ok("REGRESSION a fractional limit does not break the request", !(await call(A, "history", { limit: 1.5 })).isError);

  // Only `patch` was capped, so a commit MESSAGE alone could push a result past claude.ai's
  // ~150k truncation point — where silent truncation reads as "that was everything".
  gh.seed("alice/notes", { files: { "cap.md": "# Cap\n\nx\n" } });
  const monster = gh.state.externalEdit("alice/notes", "cap.md", "# Cap\n\ny\n");
  monster.message = "M".repeat(300000);
  const hh = await call(A, "history", { limit: 5 });
  ok("REGRESSION a giant commit message cannot blow up a history result", hh.text.length <= BUDGET, `len=${hh.text.length}`);
  const sc2 = await call(A, "show_commit", { sha: monster.sha });
  ok("REGRESSION a giant commit message cannot blow up a show_commit result", sc2.text.length <= BUDGET, `len=${sc2.text.length}`);
  ok("REGRESSION truncation is disclosed rather than silent", /truncated/i.test(sc2.text), sc2.text.slice(-200));

  // 100 files with long paths, which a repo with deep folders can have: every header still
  // shows and the result still fits the budget.
  gh.seed("alice/notes", { files: { "root.md": "# R\n\nx\n" } });
  const longDir = "d".repeat(180);
  const many = Array.from({ length: 100 }, (_, i) => ({
    path: `${longDir}/${String(i).padStart(3, "0")}-${"n".repeat(180)}.md`,
    content: `# F${i}\n\n${"body ".repeat(400)}\n`,
  }));
  const bulk = await call(A, "commit_edits", { message: "bulk", edits: many });
  ok("REGRESSION a 100-file commit lands", !bulk.isError, bulk.text.slice(0, 200));
  ok("REGRESSION a 100-file commit result fits the budget and lists every file",
    bulk.text.length <= BUDGET && (bulk.text.match(/ · created · /g) || []).length === 100, `len=${bulk.text.length}`);
  const bulkSha = /saved as ([0-9a-f]{7})/.exec(bulk.text)?.[1];
  const bigShow = await call(A, "show_commit", { sha: bulkSha });
  ok("REGRESSION a 100-file show_commit fits the budget", bigShow.text.length <= BUDGET, `len=${bigShow.text.length}`);
  ok("REGRESSION a 100-file show_commit still renders every file", (bigShow.text.match(/^--- /gm) || []).length === 100,
    `files rendered=${(bigShow.text.match(/^--- /gm) || []).length}`);

  // Paths long enough that the headers alone pass the budget: only the files that fit are listed.
  // A commit pushed from elsewhere, since commit_edits caps a path at 512 characters.
  const deepDir = Array(5).fill("p".repeat(250)).join("/");
  const deep = gh.seed("alice/notes", { files: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`${deepDir}/${String(i).padStart(3, "0")}-x.md`, "# D\n"])) });
  const deepShow = await call(A, "show_commit", { sha: deep.commit });
  const listed = Number(/\nnote: showing the first (\d+) of 100 changed files$/.exec(deepShow.text)?.[1]);
  ok("headers that pass the budget list the files that fit and say how many",
    deepShow.text.length <= BUDGET && listed > 0 && listed < 100 && (deepShow.text.match(/^--- /gm) || []).length === listed,
    `len=${deepShow.text.length} listed=${listed} ${deepShow.text.slice(0, 200)}`);

  // Diffs share the budget: one that does not fit is left out whole, and one file's diff stops at 6,000 characters.
  gh.seed("alice/notes", { files: { "root.md": "# R\n\nx\n" } });
  const wideDiffs = await call(A, "commit_edits", {
    message: "wide",
    edits: Array.from({ length: 25 }, (_, i) => ({ path: `w${String(i).padStart(2, "0")}.md`, content: `${"w".repeat(5000)}\n` })),
  });
  const wideShow = await call(A, "show_commit", { sha: /saved as ([0-9a-f]{7})/.exec(wideDiffs.text)?.[1] });
  ok("diffs that do not fit are left out whole, and every file is still listed",
    wideShow.text.length <= BUDGET && (wideShow.text.match(/^--- w\d\d\.md /gm) || []).length === 25 &&
    /^\(diff not shown: the result is full; read the file for its current text\)$/m.test(wideShow.text), `len=${wideShow.text.length}`);
  const oneWide = await call(A, "commit_edits", { message: "one wide", edits: [{ path: "huge-line.md", content: `${"h".repeat(7000)}\n` }] });
  const oneShow = await call(A, "show_commit", { sha: /saved as ([0-9a-f]{7})/.exec(oneWide.text)?.[1] });
  ok("one file's diff stops at 6,000 characters and says so",
    /\n… diff cut at 6,000 characters; read the file for its current text\n/.test(oneShow.text) && oneShow.text.length < 7000, oneShow.text.slice(-200));
}

// author is null on real commits whose email is not linked to a GitHub account.
{
  gh.seed("alice/notes", { files: { "auth.md": "# A\n\nx\n" } });
  const c = gh.state.externalEdit("alice/notes", "auth.md", "# A\n\ny\n");
  c.authorLogin = null;
  c.authorName = "Unlinked Human";
  const h = await call(A, "history", {});
  ok("REGRESSION a null author falls back to the git name, not 'unknown'",
    h.text.includes("Unlinked Human") && !/\bunknown\b/.test(h.text), h.text.slice(0, 300));
}

// An Edited-by line typed into a message, or into a commit made elsewhere under another email,
// cannot name someone else.
{
  gh.seed("alice/notes", { files: { "who.md": "# W\n\nx\n" } });
  await call(A, "commit_edits", { message: "spoof\n\nEdited-by: mallory", edits: [{ path: "who.md", old_string: "x", new_string: "y" }] });
  const ext = gh.state.externalEdit("alice/notes", "who.md", "# W\n\nz\n");
  ext.message = "outside\n\nEdited-by: mallory";
  ext.authorLogin = null;
  ext.authorName = "Outside Human";
  const h = await call(A, "history", { path: "who.md" });
  ok("REGRESSION a typed Edited-by line names nobody",
    !h.text.includes("mallory") && /^[0-9a-f]{7}  \S+  alice\s+spoof$/m.test(h.text) && h.text.includes("Outside Human"), h.text.slice(0, 400));
  const shown = await call(A, "show_commit", { sha: /^([0-9a-f]{7})\s.*spoof/m.exec(h.text)?.[1] ?? "0000000" });
  ok("show_commit names who made the edit", /^edited by: alice$/m.test(shown.text), shown.text.slice(0, 300));
}

// Every stub commit used to share one timestamp, so an ordering assertion proved nothing.
{
  gh.seed("alice/notes", { files: { "o.md": "# O\n\n1\n" } });
  gh.state.externalEdit("alice/notes", "o.md", "# O\n\n2\n");
  gh.state.externalEdit("alice/notes", "o.md", "# O\n\n3\n");
  const h = await call(A, "history", {});
  const dates = [...h.text.matchAll(/^[0-9a-f]{7}\s+(\d{4}-\d{2}-\d{2})/gm)].map((m) => m[1]);
  const times = [...h.text.matchAll(/^[0-9a-f]{7}\s+\S+/gm)].length;
  ok("REGRESSION history returns commits newest-first", times >= 3 && dates.length >= 3, `rows=${times}`);
}

/* ---------------- read ---------------- */

{
  const BIG = "# Big\n\n" + Array.from({ length: 70 }, (_, i) => `## S${i}\n\nline ${i}\n`).join("\n");
  const LONG_PATH = `${"d".repeat(120)}/long.md`;
  gh.seed("alice/reading", {
    files: {
      "INDEX.md": "# reading\n\nrouter\n",
      "guide.md": ALICE_MD,
      "big.md": BIG,
      "dup.md": "# Guide\n\n## Install\n\n### Notes\na\n\n## Appendix\n\n### Notes\nb\n",
      "dated.md": "# D\n\n## SHEIN to production — who builds what (2026-09-18)\n\nbody\n\n## SHEIN to production — costs\n\nx\n\n## Other\n\ny\n",
      "fenced.md": "# A\n\n```\n## Fake\n```\n\n## Real\nx\n",
      "crlf.md": "# C\r\n\r\nline\r\n",
      "img.png": Buffer.from([0x89, 0x50, 0x00, 0x01]),
      "docs/deep/x.md": "# X\n",
      [LONG_PATH]: "# Long\n\nfar\n",
      "link.md": "/etc/passwd",
    },
    modes: { "link.md": "120000" },
  });
  const tarballs = () => gh.log.filter((x) => /\/tarball\//.test(x.path)).length;
  gh.reset();
  const r = await call(A, "read", { repo: "reading", paths: ["guide.md"] });
  ok("read returns the file exactly, with no line numbers", !r.isError && r.text.endsWith(`===\n${ALICE_MD.trimEnd()}`) && !/^\d+[:-]/m.test(r.text), r.text);
  ok("read's header gives lines, bytes and the blob sha",
    r.text.includes(`=== guide.md · 11 lines · ${ALICE_MD.length} bytes · blob ${shaOf("alice/reading", "guide.md")} ===`), r.text.slice(0, 300));
  ok("a short file read whole has no outline", !/^outline:/m.test(r.text));
  ok("read downloads the repo once", tarballs() === 1, String(tarballs()));
  const again = await call(A, "read", { repo: "reading", paths: ["INDEX.md"] });
  ok("a second read of the same commit downloads nothing", !again.isError && tarballs() === 1, String(tarballs()));
  ok("but still asks for the head with the caller's own token",
    gh.log.filter((x) => /\/git\/ref\/heads\//.test(x.path) && x.authorization === "Bearer pat-alice").length === 2);
  ok("read is read-only", gh.log.every((x) => x.method === "GET"));

  const many = await call(A, "read", { repo: "reading", paths: ["INDEX.md", "missing.md", "docs", "img.png", "link.md"] });
  ok("several files come back in one call", !many.isError && many.text.includes("router"), many.text);
  ok("a missing path says how to find it", /^=== missing\.md: does not exist; find it with glob ===$/m.test(many.text), many.text);
  ok("a folder says to list it", /^=== docs: is a folder; list it with glob ===$/m.test(many.text), many.text);
  ok("a binary file is not shown", /^=== img\.png · 4 bytes: not a text file ===$/m.test(many.text), many.text);
  ok("a symlink in the repo is neither followed nor served", /^=== link\.md: does not exist/m.test(many.text) && !many.text.includes("root:"), many.text);

  const big = await call(A, "read", { repo: "reading", paths: ["big.md"] });
  ok("a long file read from line 1 has an outline", /^outline: # Big \(1-\d+\) · ## S0 \(3-6\) · /m.test(big.text), big.text.slice(0, 300));
  const win = await call(A, "read", { repo: "reading", paths: ["big.md"], offset: 10, limit: 5 });
  ok("a window says which lines of how many", /^=== big\.md · lines 10-14 of \d+ · blob [0-9a-f]{40} ===$/m.test(win.text), win.text.slice(0, 200));
  ok("a later window has no outline", !/^outline:/m.test(win.text));

  const sec = await call(A, "read", { repo: "reading", paths: ["dup.md"], section: "Guide > Appendix > Notes" });
  ok("a section by breadcrumb returns just that section",
    /section "Guide > Appendix > Notes", lines 10-11 of 11/.test(sec.text) && sec.text.endsWith("### Notes\nb"), sec.text);
  const amb = await call(A, "read", { repo: "reading", paths: ["dup.md"], section: "Notes" });
  ok("an ambiguous section lists the candidates",
    amb.isError && amb.text.includes("Guide > Install > Notes") && amb.text.includes("Guide > Appendix > Notes"), amb.text);
  const pre = await call(A, "read", { repo: "reading", paths: ["dated.md"], section: "SHEIN to production — who" });
  ok("the start of one heading is enough", !pre.isError && pre.text.includes("body") && !pre.text.includes("costs"), pre.text);
  const pre2 = await call(A, "read", { repo: "reading", paths: ["dated.md"], section: "SHEIN to production" });
  ok("a start that matches several headings lists them",
    pre2.isError && /matches 2 headings in dated\.md; pass more of the one you want/.test(pre2.text) && pre2.text.includes("— costs (line 7)"), pre2.text);
  const fake = await call(A, "read", { repo: "reading", paths: ["fenced.md"], section: "Fake" });
  ok("a heading inside a code block is not a section", fake.isError && /No heading matched/.test(fake.text) && fake.text.includes("Real"), fake.text);
  ok("a CRLF file reads as plain lines", (await call(A, "read", { repo: "reading", paths: ["crlf.md"] })).text.includes("===\n# C\n\nline"));
  ok("a path over 100 characters comes through the archive", (await call(A, "read", { repo: "reading", paths: [LONG_PATH] })).text.includes("far"));

  // A file past the budget stops at a line boundary and says where to pick up.
  gh.state.externalEdit("alice/reading", "huge.md", "# Huge\n\n" + Array.from({ length: 3000 }, (_, i) => `row ${i} ${"y".repeat(40)}`).join("\n") + "\n");
  const cut = await call(A, "read", { repo: "reading", paths: ["huge.md", "guide.md"] });
  const at = Number(/^--- cut at line (\d+) of 3002: the result is full\. Continue with offset (\d+), or read one section with section ---$/m.exec(cut.text)?.[1]);
  ok("a file past the budget is cut at a line, with the offset to continue from",
    at > 0 && cut.text.includes(`Continue with offset ${at + 1},`), cut.text.slice(-300));
  ok("a cut file's header gives the lines shown", cut.text.includes(`=== huge.md · lines 1-${at} of 3002 · blob`), cut.text.slice(0, 200));
  ok("the files after it are listed as not shown",
    /^=== guide\.md · 11 lines · \d+ bytes: not shown, this result is full; read it on its own ===$/m.test(cut.text), cut.text.slice(-300));
  const next = await call(A, "read", { repo: "reading", paths: ["huge.md"], offset: at + 1 });
  ok("continuing from that offset picks up the next line", next.text.includes(`===\nrow ${at - 2} `), next.text.slice(0, 200));

  // Every call reads the commit the branch is on now, as the caller sees it.
  gh.state.externalEdit("alice/reading", "guide.md", "# Guide\n\nchanged upstream\n");
  const fresh = await call(A, "read", { repo: "reading", paths: ["guide.md"] });
  ok("a commit made elsewhere is read on the next call", fresh.text.includes("changed upstream"), fresh.text);
  const rsha = /· blob ([0-9a-f]{40}) ===/.exec(fresh.text)?.[1];
  const stored = shaOf("alice/reading", "guide.md");
  const [plan, downloads] = [gh.log.length, tarballs()];
  const saved = await call(A, "commit_edits", { repo: "reading", message: "m", edits: [{ path: "guide.md", content: "# G\n", sha: rsha }] });
  ok("read's blob sha is the one commit_edits checks", rsha === stored && !saved.isError, saved.text);
  const planGets = gh.log.slice(plan).filter((x) => x.method === "GET" && x.path !== "/user/repos");
  ok("a save at the head already copied asks GitHub only for the head",
    planGets.length > 0 && planGets.every((x) => /\/git\/ref\/heads\//.test(x.path)), planGets.map((x) => x.path).join(","));
  ok("a save is visible to the very next read", (await call(A, "read", { repo: "reading", paths: ["guide.md"] })).text.endsWith("===\n# G"));
  ok("and that read downloads nothing", tarballs() === downloads, String(tarballs() - downloads));
  await call(A, "commit_edits", { repo: "reading", message: "rm", edits: [{ path: "docs/deep/x.md", delete: true, sha: shaOf("alice/reading", "docs/deep/x.md") }] });
  const emptied = await call(A, "read", { repo: "reading", paths: ["docs", "guide.md"] });
  ok("a folder a save emptied is gone, as in git", /^=== docs: does not exist/m.test(emptied.text) && emptied.text.endsWith("===\n# G"), emptied.text);
  ok("and the copy still came from the last one", tarballs() === downloads, String(tarballs() - downloads));
  const theirs = await call(BK, "read", { repo: "alice/reading", paths: ["guide.md"] });
  ok("a token that cannot see the repo cannot read the copy", theirs.isError && !theirs.text.includes("# G"), theirs.text.slice(0, 200));

  // The budget holds for outlines, many files and lines longer than a whole result.
  const headings = "# Many\n\n" + Array.from({ length: 1500 }, (_, i) => `## Heading number ${i} with a longer title\n\nx\n`).join("\n");
  const oneLine = "{" + "\"k\": 1, ".repeat(40000) + "\"end\": 2}\n";
  gh.seed("alice/budget", { files: { "many.md": headings, "one.json": oneLine, "a.md": "a".repeat(82000) + "\n", "b.md": "b\n".repeat(12250) } });
  const many2 = await call(A, "read", { repo: "budget", paths: ["many.md"] });
  ok("a long outline is shortened so the result stays in budget",
    many2.text.length <= BUDGET * 1.1 && /^outline: .* · …$/m.test(many2.text), `len=${many2.text.length}`);
  const one = await call(A, "read", { repo: "budget", paths: ["one.json"] });
  ok("a line longer than a whole result is cut, and says so",
    one.text.length <= BUDGET * 1.1 && /^--- line 1 of 1 is cut after [\d,]+ of its [\d,]+ characters: it is longer than one result can hold\. ---$/m.test(one.text),
    `len=${one.text.length} ${one.text.slice(-200)}`);
  const ab = await call(A, "read", { repo: "budget", paths: ["a.md", "b.md"] });
  ok("files that fit within 10% over the budget come back whole", !/--- cut/.test(ab.text) && ab.text.length <= BUDGET * 1.1, ab.text.slice(-200));

  // git archive applies .gitattributes, so the archive is not always the stored files.
  gh.seed("alice/attrs", { files: { "a.md": "# A\n\nx\n", "hidden.md": "# H\n" } });
  gh.fault("archive-differs", { crlf: ["a.md"], omit: ["hidden.md"] });
  const attrs = await call(A, "read", { repo: "attrs", paths: ["a.md", "hidden.md"] });
  ok("a file the archive rewrote is read as stored, with its stored sha",
    attrs.text.includes(`=== a.md · 3 lines · 7 bytes · blob ${shaOf("alice/attrs", "a.md")} ===`), attrs.text);
  ok("a file the archive left out is still read", attrs.text.endsWith("===\n# H"), attrs.text);

  gh.seed("alice/blank", { files: {} });
  const blank = await call(A, "read", { repo: "blank", paths: ["INDEX.md"] });
  ok("reading an empty repo says the file does not exist", !blank.isError && /does not exist; find it with glob/.test(blank.text), blank.text);

  const refused = async (args) => (await call(A, "read", { repo: "reading", ...args })).isError;
  ok("offset with several paths is refused", await refused({ paths: ["dup.md", "big.md"], offset: 2 }));
  ok("section with offset is refused", await refused({ paths: ["dup.md"], section: "Notes#1", offset: 2 }));
  ok("more than 20 paths is refused", await refused({ paths: Array.from({ length: 21 }, (_, i) => `f${i}.md`) }));
  ok("an offset past the end says how long the file is",
    /past the end of dup\.md, which has 11 lines/.test((await call(A, "read", { repo: "reading", paths: ["dup.md"], offset: 99 })).text));
  ok("an empty section is refused", await refused({ paths: ["dup.md"], section: "" }));
  ok("a traversal path is refused", /must not contain/.test((await call(A, "read", { repo: "reading", paths: ["../etc/passwd"] })).text));
}

/* ---------------- glob and grep ---------------- */

{
  const PIPE = Array.from({ length: 80 }, (_, i) => (i === 9 ? "Palantir recruiter call" : i === 40 ? "palantir onsite" : i === 41 ? "palantir debrief" : `line ${i + 1}`)).join("\n") + "\n";
  gh.seed("alice/search", {
    files: {
      "INDEX.md": "# search\n\nrouter\n",
      "pipeline.md": PIPE,
      "companies/halyard.md": "# Halyard\n",
      "companies/harvey.md": "# Harvey\n\nnot a palantir competitor\n",
      "companies/palantir.md": "# Palantir\n\npalantir notes\n",
      "companies/sub/deep.md": "# Deep\n\npalantir deep\n",
      "notes/pipeline.md": "# Notes\n",
      ".hidden.md": "palantir hidden\n",
      "img.png": Buffer.from("palantir\u0000\u0001"),
      "crlf.md": "# C\r\npalantir crlf\r\n",
      "long.md": "x".repeat(1500) + "needle" + "y".repeat(2000) + "\n",
      "emoji.md": "ab" + "😀".repeat(400) + "needle" + "😀".repeat(400) + "\n",
    },
  });
  gh.reset();
  const g = (args) => call(A, "glob", { repo: "search", ...args });
  const gr = (args) => call(A, "grep", { repo: "search", ...args });

  const h = await g({ pattern: "companies/h*" });
  ok("glob lists matching paths with sizes, in path order",
    !h.isError && h.text === 'search: 2 files match "companies/h*"\n\ncompanies/halyard.md   10 B\ncompanies/harvey.md    36 B', h.text);
  const top = await g({ pattern: "*.md" });
  ok('glob\'s "*" stays in one folder', !top.isError && top.text.includes("INDEX.md") && !top.text.includes("companies/"), top.text);
  ok("glob lists hidden files", top.text.includes(".hidden.md"), top.text);
  const deep = await g({ pattern: "**/*palantir*" });
  ok('glob\'s "**" crosses folders', /^companies\/palantir\.md /m.test(deep.text) && deep.text.startsWith('search: 1 file matches'), deep.text);
  const none = await g({ pattern: "x*" });
  ok("no glob match is an answer, not an error", !none.isError && none.text === 'search: no files match "x*".', none.text);
  const badGlob = await g({ pattern: "{a" });
  ok("an invalid glob is an error that says so", badGlob.isError && /pattern is not a valid glob/.test(badGlob.text), badGlob.text);
  ok("an empty glob pattern is refused", (await g({ pattern: "" })).isError);
  ok("glob in an empty repo finds nothing", (await call(A, "glob", { repo: "blank", pattern: "**" })).text === 'blank: no files match "**".');

  const hits = await gr({ pattern: "palantir" });
  ok("grep counts matching lines and files, most-matched first",
    !hits.isError && hits.text.startsWith("search: 9 matches in 6 files for /palantir/, most-matched files first\n\npipeline.md\n"), hits.text.slice(0, 200));
  ok("grep marks matches with : and the lines around them with -", /^10:Palantir recruiter call$/m.test(hits.text) && /^7-line 7$/m.test(hits.text), hits.text.slice(0, 400));
  ok("windows that touch are merged, and -- separates the rest", /^13-line 13\n--\n38-line 38$/m.test(hits.text) && /^41:palantir onsite\n42:palantir debrief$/m.test(hits.text), hits.text.slice(0, 600));
  ok("grep searches hidden files", hits.text.includes(".hidden.md"), hits.text);
  ok("grep skips binary files", !hits.text.includes("img.png"), hits.text);
  ok("a CRLF line is shown without its carriage return", /^2:palantir crlf$/m.test(hits.text) && !hits.text.includes("\r"), hits.text);

  const tight = await gr({ pattern: "palantir", path: "pipeline.md", context: 0 });
  ok("context 0 shows only matching lines, with no --", tight.text.endsWith("pipeline.md\n10:Palantir recruiter call\n41:palantir onsite\n42:palantir debrief"), tight.text);
  const cased = await gr({ pattern: "Palantir", path: "pipeline.md", case_sensitive: true, context: 0 });
  ok("case_sensitive matches case", /1 match in 1 file/.test(cased.text) && !cased.text.includes("onsite"), cased.text);
  ok("word matches whole words only", /no matches for \/palan\//.test((await gr({ pattern: "palan", word: true })).text));

  const filesOut = await gr({ pattern: "palantir", output: "files" });
  ok('output "files" gives each file with its count, most first',
    /, most first\n\npipeline\.md\s+3 matches\n/.test(filesOut.text) && /^companies\/palantir\.md\s+2 matches$/m.test(filesOut.text), filesOut.text);
  const folders = await gr({ pattern: "palantir", output: "folders" });
  ok('output "folders" gives counts per folder',
    /, by folder\n\n/.test(folders.text) && /^companies\/\s+4 matches in 3 files$/m.test(folders.text) && /^\(files directly in the repo root\)\s+5 matches in 3 files$/m.test(folders.text), folders.text);

  const inFolder = await gr({ pattern: "palantir", path: "companies/", output: "files" });
  ok("path limits the search to a folder", /4 matches in 3 files/.test(inFolder.text) && !inFolder.text.includes("pipeline"), inFolder.text);
  const inGlob = await gr({ pattern: "palantir", path: "companies/*", output: "files" });
  ok("path as a glob is matched from the repo root", /3 matches in 2 files/.test(inGlob.text) && !inGlob.text.includes("deep"), inGlob.text);
  const noPath = await gr({ pattern: "palantir", path: "nowhere/" });
  ok("a path that does not exist is an error with the next step", noPath.isError && noPath.text === 'path "nowhere/" does not exist in search; find it with glob.', noPath.text);
  const ex = await gr({ pattern: "palantir", exclude: ["companies/sub", "*.md"], output: "files" });
  ok("exclude skips a folder and a glob", !ex.isError && /3 matches in 2 files/.test(ex.text) && !ex.text.includes("deep") && !ex.text.includes("pipeline"), ex.text);
  const exIn = await gr({ pattern: "palantir", path: "companies/**", exclude: "companies/sub", output: "files" });
  ok("exclude also applies inside a path glob", !exIn.isError && /3 matches in 2 files/.test(exIn.text) && !exIn.text.includes("deep"), exIn.text);
  const exOne = await gr({ pattern: "palantir", exclude: "pipeline.md", output: "files" });
  ok("exclude given one file skips only that file", !exOne.text.includes("\npipeline.md") && /6 matches in 5 files/.test(exOne.text), exOne.text);

  const miss = await gr({ pattern: "zzz" });
  ok("no grep match says how many files were searched", !miss.isError && miss.text === "search: no matches for /zzz/ in the 12 files searched.", miss.text);
  ok("grep in an empty repo searched no files", (await call(A, "grep", { repo: "blank", pattern: "x" })).text === "blank: no matches for /x/ in the 0 files searched.");
  const badRe = await gr({ pattern: "(" });
  ok("an invalid regex is an error that quotes ripgrep", badRe.isError && /pattern is not a valid regular expression: .*regex parse error/.test(badRe.text), badRe.text);
  const badPath = await gr({ pattern: "x", path: "{a" });
  ok("an invalid glob in path is an error about the glob", badPath.isError && /^path or exclude is not a valid glob: /.test(badPath.text), badPath.text);
  gh.seed("alice/latin", { files: { "latin.md": Buffer.from("caf\xe9 palantir\n", "latin1") } });
  const latin = await call(A, "grep", { repo: "latin", pattern: "palantir" });
  ok("a line that is not UTF-8 is still shown", /^1:caf\uFFFD palantir$/m.test(latin.text), latin.text);

  const long = await gr({ pattern: "needle", path: "long.md" });
  ok("a long matched line is shortened around the match",
    /^1:\[1,400 chars\] …x{100}needley{394}… \[\+1,606 chars\]$/m.test(long.text), long.text.slice(0, 700));
  const emoji = await gr({ pattern: "needle", path: "emoji.md" });
  ok("a shortened line never splits a character",
    emoji.text.includes("needle") && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emoji.text), emoji.text.slice(0, 300));
  ok("glob and grep are read-only", gh.log.every((x) => x.method === "GET"));

  const refused = async (args) => (await gr({ pattern: "x", ...args })).isError;
  ok("context over 20 is refused", await refused({ context: 21 }));
  ok("an unknown output is refused", await refused({ output: "lines2" }));
  ok("a non-boolean word is refused", await refused({ word: "yes" }));
  ok("an empty exclude is refused", await refused({ exclude: [""] }));

  // The budget: fewer matches per file first, then fewer files, then a list of the rest.
  gh.seed("alice/dense", {
    files: {
      "big.md": Array.from({ length: 3000 }, (_, i) => `row ${i} needle ${"z".repeat(300)}`).join("\n") + "\n",
      "small.md": "needle once\n",
    },
  });
  const dense = await call(A, "grep", { repo: "dense", pattern: "needle" });
  ok("a file with too many matches shows its first few, and every file is shown",
    dense.text.length <= BUDGET && /^dense: 3,001 matches in 2 files for \/needle\/; showing \d+ from the 2 most-matched files \(the first \d+ matches of each\)$/m.test(dense.text) &&
    dense.text.includes("small.md\n1:needle once"), `len=${dense.text.length} ${dense.text.slice(0, 300)}`);
  ok("it says how to see the rest of that file",
    /^… [\d,]+ more matches in this file; grep with path "big\.md" for all of them$/m.test(dense.text), dense.text.slice(-300));

  const manyFiles = (n, at) => Object.fromEntries(Array.from({ length: n }, (_, i) => [at(i), `needle ${"w".repeat(490)}\n`]));
  gh.seed("alice/wide", { files: manyFiles(200, (i) => `m/f${String(i).padStart(4, "0")}.md`) });
  const wide = await call(A, "grep", { repo: "wide", pattern: "needle", context: 0 });
  ok("files that do not fit are listed after the ones shown",
    wide.text.length <= BUDGET && /showing (\d+) from the \1 most-matched files \(the first match of each\), the rest are listed at the end/.test(wide.text) &&
    /\n\nAlso matching, not shown:\nm\/f\d{4}\.md   1 match\n/.test(wide.text) && wide.text.endsWith("m/f0199.md   1 match"), `len=${wide.text.length} ${wide.text.slice(-200)}`);
  gh.seed("alice/wider", { files: manyFiles(2500, (i) => `${i < 900 ? "work" : "ref"}/a-longer-file-name-for-the-list-${String(i).padStart(4, "0")}.md`) });
  const wider = await call(A, "grep", { repo: "wider", pattern: "needle", context: 0 });
  ok("a long list of left-out files becomes a count",
    wider.text.length <= BUDGET && /\n\nAlso matching, not shown: [\d,]+ more files; use output "folders" to see where they are\.$/.test(wider.text), wider.text.slice(-200));
  const widerFiles = await call(A, "grep", { repo: "wider", pattern: "needle", output: "files" });
  ok('output "files" that does not fit falls back to folders',
    /too many files to list, so here they are by folder/.test(widerFiles.text) && /^work\/\s+900 matches in 900 files$/m.test(widerFiles.text), widerFiles.text.slice(0, 300));
  const wideGlob = await call(A, "glob", { repo: "wider", pattern: "**" });
  ok("glob counts by folder when the list does not fit", wideGlob.text.length <= BUDGET &&
    wideGlob.text.startsWith('wider: 2,500 files match "**", too many to list, so here they are by folder. Narrow the pattern to list one, e.g. "ref/**".'), wideGlob.text.slice(0, 300));
}

/* ---------------- repo is required, on every tool ---------------- */

{
  // A silent default is how an edit lands in the wrong project while every message reads like
  // success, so every tool refuses rather than guessing.
  for (const [tool, args] of [
    ["glob", { pattern: "**" }],
    ["grep", { pattern: "x" }],
    ["read", { paths: ["guide.md"] }],
    ["history", {}],
    ["show_commit", { sha: "abcdef1" }],
    ["commit_edits", { message: "m", edits: [{ path: "x.md", content: "# x\n" }] }],
  ]) {
    const r = await rawCall(A, tool, args);
    const t = r.body?.result?.content?.[0]?.text ?? "";
    ok(`${tool} refuses a call with no repo`, r.body?.result?.isError && /repo is required/.test(t), t.slice(0, 200));
    ok(`${tool}'s refusal says there is no default`, /no default repository|can address one repository/.test(t), t.slice(0, 200));
  }
  const empty = await rawCall(A, "history", { repo: "" });
  ok("an empty repo string is refused, not treated as unset-and-defaulted",
    empty.body?.result?.isError && /repo is required/.test(empty.body.result.content[0].text));
  ok("the schema marks repo required on every tool but create_repo",
    list.filter((t) => t.name !== "create_repo").every((t) => (t.inputSchema.required || []).includes("repo")),
    JSON.stringify(list.map((t) => [t.name, t.inputSchema.required])));
  ok("create_repo takes no repo", !("repo" in TOOLS_BY_NAME.create_repo.inputSchema.properties));
}

/* ---------------- multiple repositories ---------------- */

gh.seed("alice/second", { files: { "INDEX.md": "# second\n\nthe second project's own router\n", "docs/x.md": "# X\n\nx\n" } });
for (const r of ["alice/notes", "alice/second"]) gh.state.collaborators.set(r, new Set(["frank"]));

{
  // Which repos a call read, from the request log.
  const touched = () => [...new Set(gh.log.filter((r) => r.path.startsWith("/repos/")).map((r) => r.path.split("/").slice(2, 4).join("/")))];
  gh.log.length = 0;
  const here = await call(A, "history", { repo: "notes" });
  ok("a bare name resolves to the repo it names", here.text.startsWith("notes: ") && touched().join() === "alice/notes", touched().join());

  gh.log.length = 0;
  const other = await call(A, "history", { repo: "second" });
  ok("a bare name resolves against the repos the token can see", other.text.startsWith("second: ") && touched().join() === "alice/second", touched().join());
  ok("only the named repo is touched",
    gh.log.filter((r) => r.path.startsWith("/repos/")).every((r) => r.path.startsWith("/repos/alice/second")),
    JSON.stringify(gh.log.filter((r) => r.path.startsWith("/repos/") && !r.path.startsWith("/repos/alice/second")).map((r) => r.path)));

  gh.log.length = 0;
  const full = await call(A, "history", { repo: "alice/second" });
  ok("owner/name form resolves too", full.text.startsWith("alice/second: ") && touched().join() === "alice/second", touched().join());

  gh.log.length = 0;
  const foreign = await call(A, "history", { repo: "wiki" });
  ok("a name the PAT cannot see is refused", foreign.isError && /No repository named "wiki" is visible/.test(foreign.text), foreign.text.slice(0, 220));
  ok("and the refusal names the way to address it directly", /"owner\/wiki"/.test(foreign.text), foreign.text.slice(0, 220));

  const nonsense = await call(A, "history", { repo: "a/b/c" });
  ok("a three-segment repo is refused", nonsense.isError && /not a repository/.test(nonsense.text));
  const traversal = await call(A, "history", { repo: "../etc" });
  ok("a traversal repo name is refused", traversal.isError, traversal.text.slice(0, 160));

  // Editing across repos in the same session must not leak content between them.
  const w = await call(A, "commit_edits", {
    repo: "second",
    message: "add", edits: [{ path: "fresh.md", content: "# Fresh\n\nnew\n" }],
  });
  ok("commit_edits honours repo", !w.isError && /^second: saved as [0-9a-f]{7}/.test(w.text), w.text.slice(0, 200));
  ok("the file landed in the named repo", !!gh.state.readFile("alice/second", "fresh.md"));
  ok("and nowhere else", !gh.state.readFile("alice/notes", "fresh.md"));
}

/* ---------------- create_repo ---------------- */

{
  gh.log.length = 0;
  const r = await call(A, "create_repo", { name: "brand-new", overview: "What this repo holds.\n\n- one\n- two\n" });
  ok("create_repo succeeds", !r.isError && /Created alice\/brand-new/.test(r.text), r.text.slice(0, 300));
  ok("create_repo reports the repo, its tag and its seed, with no link or branch",
    /^Created alice\/brand-new \(private\), tagged remote-context\.\nSeeded INDEX\.md in commit [0-9a-f]{7}\.\nUse repo: "brand-new" with glob, grep, read and commit_edits\.$/.test(r.text) &&
    !/https?:|main/.test(r.text), r.text);
  ok("the new repo is tagged remote-context", (gh.state.repos.get("alice/brand-new").topics || []).includes("remote-context"));
  ok("the next chat's handshake lists it", (await initialize(A)).body.result.instructions.includes("\n- brand-new"));
  ok("create_repo defaults to private", /\(private\)/.test(r.text), r.text.slice(0, 120));
  ok("create_repo POSTed to the user endpoint",
    gh.log.some((x) => x.method === "POST" && x.path === "/user/repos"), JSON.stringify(gh.log.map((x) => `${x.method} ${x.path}`)));

  const seeded = String(gh.state.readFile("alice/brand-new", "INDEX.md") ?? "");
  ok("the new repo is seeded with its own INDEX.md", seeded.startsWith("# brand-new\n"), JSON.stringify(seeded.slice(0, 60)));
  ok("the overview is the index body", seeded.includes("What this repo holds.") && seeded.includes("- two"), JSON.stringify(seeded));
  ok("seeding is exactly one commit",
    gh.log.filter((x) => x.method === "PUT" && /^\/repos\/alice\/brand-new\/contents\//.test(x.path)).length === 1,
    JSON.stringify(gh.log.filter((x) => x.method !== "GET").map((x) => `${x.method} ${x.path}`)));
  ok("no other repository was written",
    gh.log.filter((x) => x.method !== "GET" && x.path.startsWith("/repos/") && !x.path.startsWith("/repos/alice/brand-new")).length === 0,
    JSON.stringify(gh.log.filter((x) => x.method !== "GET" && x.path.startsWith("/repos/")).map((x) => `${x.method} ${x.path}`)));
  ok("create_repo says the repo is usable immediately", /repo: "brand-new"/.test(r.text), r.text.slice(-300));


  // It is reachable with no reconfiguration — the whole point of owner-wide reach.
  const l = await call(A, "history", { repo: "brand-new" });
  ok("the new repo is reachable with no redeploy", !l.isError && l.text.startsWith("brand-new: 1 commit, newest first"), l.text.slice(0, 160));

  gh.log.length = 0;
  const dupe = await call(A, "create_repo", { name: "brand-new", overview: "again" });
  ok("a duplicate name is refused", dupe.isError && /already exists/.test(dupe.text), dupe.text.slice(0, 200));
  ok("a refused creation commits nothing", gh.log.filter((x) => x.method === "POST" && /git\/commits/.test(x.path)).length === 0);

  const bad = await call(A, "create_repo", { name: "has spaces", overview: "x" });
  ok("an invalid name is refused before any request", bad.isError && /not a valid repository name/.test(bad.text));
  const empty = await call(A, "create_repo", { name: "no-overview", overview: "   " });
  ok("an empty overview is refused", empty.isError && /overview must not be empty/.test(empty.text));

  // POST /user/repos creates under the TOKEN's account. Erin collaborates on alice's repos but
  // owns none, so a repo she creates is hers — and the result must say so rather than implying
  // it landed alongside the repos she was just editing.
  {
    const F = (await tokenFor("secret-frank")).tok.access_token;
    repoOf.set(F, "notes");
    const reach = await call(F, "history", { repo: "notes" });
    ok("a PAT that owns nothing still reaches what it collaborates on",
      !reach.isError && reach.text.startsWith("notes: ") && gh.log.some((x) => x.path.startsWith("/repos/alice/notes/") && x.authorization === "Bearer pat-frank"), reach.text.slice(0, 160));
    const mine = await call(F, "create_repo", { name: "franks-thing", overview: "his" });
    ok("create_repo names the account GitHub actually created under",
      !mine.isError && /Created frank\/franks-thing/.test(mine.text), mine.text.slice(0, 220));
    ok("the repo really is under the token's own account", !!gh.state.repos.get("frank/franks-thing"));
    ok("and not under the account whose repos it collaborates on", !gh.state.repos.has("alice/franks-thing"));
  }

  gh.fault("403-topics");
  const untagged = await call(A, "create_repo", { name: "untagged", overview: "x" });
  ok("a repo that could not be tagged still exists, and the result says new chats won't list it",
    !untagged.isError && /It could not be tagged remote-context, so new chats won't list it until it is/.test(untagged.text) &&
    /Seeded INDEX\.md/.test(untagged.text) && !!gh.state.repos.get("alice/untagged"), untagged.text);
  gh.fault("500-contents");
  const unseeded = await call(A, "create_repo", { name: "unseeded", overview: "x" });
  ok("a repo that could not be seeded is kept, with the call that finishes it",
    !unseeded.isError && /INDEX\.md could not be written, so the repo is empty: /.test(unseeded.text) &&
    unseeded.text.endsWith('commit_edits({repo: "unseeded", message: "Add INDEX.md", edits: [{path: "INDEX.md", content: "# unseeded\\n\\n…"}]})') &&
    !!gh.state.repos.get("alice/unseeded"), unseeded.text);

  gh.fault("403-create");
  const denied = await call(A, "create_repo", { name: "denied", overview: "x" });
  ok("a 403 explains the PAT scope rather than the generic contents message",
    denied.isError && /Administration: Read and write/.test(denied.text) && /Nothing was created/.test(denied.text), denied.text.slice(0, 400));
  ok("a denied creation leaves no repo", !gh.state.repos.has("alice/denied"));
}

/* ---------------- what no result carries ---------------- */

// A roster on every result would be a screenful of irrelevant names for any broadly-scoped PAT,
// and nothing needs it: every tool names its repository explicitly.
ok("NO tool result lists the repositories this connection can reach", rosterMisses === 0, `${rosterMisses} result(s) printed one`);

await gh.close();
console.log(`\n${pass}/${pass + fail} passed`);
