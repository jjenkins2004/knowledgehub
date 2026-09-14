# Where the agent instruction block lives

The instruction block to paste at an agent that will use this connector lives in
`src/instructions.ts` — that file says why. Three ways to get it, all the same words:

- `agent_instructions(repo:"silky-context")` — the connector's own tool. An agent that just called
  `create_repo` can call this next and hand the block straight back.
- `./connector-prompt.sh silky-context` — fills in the repository name and copies to the clipboard.
  Add `--print` for stdout only.
- Read `src/instructions.ts` between the two `agent instruction template` markers, and replace
  `{{REPO}}` yourself.

## Notes for whoever installs this

- `create_repo(name, overview)` starts a new project repository, seeded with its own
  `INDEX.md` carrying the overview. It is deliberately not in the block: creating
  repositories is usually a human decision. Add a line about it if you want the agent to.
- `history(repo, path)` and `show_commit(repo, sha)` answer "who changed this and when".
  Add them to the block for an agent that needs to audit rather than edit.
- The block names one repository on purpose. An agent that roams several is an agent
  that can put an edit in the wrong one.
