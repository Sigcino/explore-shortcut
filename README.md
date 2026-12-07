# Agent Notes — shared exploration cache for coding agents

A VS Code extension that makes coding agents write down what each file and folder holds, and serves those notes
to later agents so they skip re-exploring the codebase.

Agents look up notes through an MCP server. Claude Code is **forced** to use it by hooks. Copilot and other MCP
clients get instructions telling them to.

## How it works

```
.agent-notes/
├── config.json                 enforcement settings (committed)
├── bin/agent-notes.cjs         self-contained CLI + MCP server + hook handler (committed; no npm install needed)
├── files/<path>.json           one note per source file (summary, responsibilities, symbols+lines, deps, gotchas)
├── dirs/<path>/__dir__.json    folder notes
├── explorations/*.json         answers to cross-cutting questions ("where is X handled?")
└── .state/                     per-session hook state (gitignored)
```

- **Freshness:** each file note stores a `sha256` of the file content (CRLF normalized). On lookup, a note is
  `fresh` (hash matches), `stale` (file changed), `missing`, or `orphan` (file deleted). Agents trust fresh notes
  and refresh stale ones, so notes never silently go out of date.
- **Sharing:** notes are small JSON files, one per source file. They merge cleanly in git, so committing
  `.agent-notes/` shares them with every teammate, CI run and cloud agent.

### MCP tools (all agents)

| Tool | Purpose |
|---|---|
| `notes_search` | Ranked search over file/folder notes and past explorations, including freshness |
| `notes_lookup` | Note for a file, or for a folder: its note plus a summary and status for each file in it |
| `notes_record_file` | Write or replace a file note. The server computes the content hash |
| `notes_record_dir` | Write a folder note |
| `notes_record_exploration` | Save the answer to a question so `notes_search` finds it next time |
| `notes_coverage` | List stale/missing/orphaned notes for a scope |

### Enforcement per agent

| Agent | Mechanism | Strength |
|---|---|---|
| **Claude Code** | `.claude/settings.json` hooks (see below), plus `.mcp.json` and `CLAUDE.md` | **Hard**: Stop is blocked until notes exist |
| **GitHub Copilot (agent mode)** | `.vscode/mcp.json` and `.github/copilot-instructions.md` | Advisory: Copilot has no blocking hook surface this extension relies on |
| **Other MCP clients** (Cursor, Cline, Codex, …) | `AGENTS.md` and the MCP server (`node .agent-notes/bin/agent-notes.cjs mcp`) | Advisory |

Claude Code hooks (one handler, `agent-notes.cjs hook claude`):

- **SessionStart**: tells the agent the cache exists and how big it is.
- **PreToolUse `Grep|Glob`** (`searchFirst`): the first search of a session is denied with "query `notes_search` first". Running it again is allowed.
- **PreToolUse `Read`** (`readMode: "note-first"`): the first `Read` of a file that has a **fresh** note is denied and the note is returned instead. Running the same `Read` again is allowed, for when the agent needs the exact source (for example, to edit).
- **PostToolUse `Read|Edit|Write|MultiEdit|NotebookEdit`**: records which files the session touched.
- **Stop / SubagentStop**: if a touched file has a missing or stale note, Stop is **blocked** and the agent is told which files to record. This is capped at `maxStopBlocks` blocks in a row, so an agent that can't comply (for example, because the MCP server is down) still finishes.

## Install

```bash
npm install
```

```bash
npm run package
```

Install the resulting `agent-notes-<version>.vsix` with **Extensions → … → Install from VSIX**, then run
**Agent Notes: Initialize / Update Workspace Integration** and choose the integrations you want. Commit the
generated files.

You can also set up a repo without VS Code (for example, in CI):

```bash
node dist/agent-notes.cjs --root /path/to/repo init --only claude,agentsMd
```

## Extension features

- Explorer badges: `✓` marks a fresh note and `!` marks a stale one.
- **Agent Notes: Show Note for Current File** (also in the Explorer context menu).
- **Agent Notes: Coverage Report** opens a markdown report of stale and missing notes.
- When the extension updates, it copies the new CLI over `.agent-notes/bin/agent-notes.cjs` (setting `agentNotes.autoUpdateCli`).

## Configuration (`.agent-notes/config.json`)

| Key | Default | Meaning |
|---|---|---|
| `readMode` | `"note-first"` | `"track-only"` never denies reads |
| `searchFirst` | `true` | Deny the first Grep/Glob of each session with a reminder |
| `enforceOnStop` | `true` | Block Stop while touched files lack fresh notes |
| `maxStopBlocks` | `2` | Most Stop blocks in a row before the agent is allowed to stop |
| `maxFileBytes` | `524288` | Larger files are never required to have notes |
| `ignore` | lockfiles, build output, binaries, … | Glob patterns (`**`, `*`, `?`) excluded from enforcement and coverage |

## CLI

```
node .agent-notes/bin/agent-notes.cjs search "where are JWTs validated"
node .agent-notes/bin/agent-notes.cjs lookup src/auth
node .agent-notes/bin/agent-notes.cjs record src/auth/jwt.ts --json '{"summary":"..."}'
node .agent-notes/bin/agent-notes.cjs coverage src --all
```

## Requirements and caveats

- VS Code ≥ 1.99 (MCP support in `.vscode/mcp.json`) and Node ≥ 18 on `PATH`. Agents run the CLI with `node`.
- The hooks quote `$CLAUDE_PROJECT_DIR`, which needs a POSIX-style shell. Claude Code on Windows runs hooks through Git Bash. If yours doesn't, change the command to an absolute path.
- `.mcp.json` uses a path relative to the repo root, so Claude Code must be started from the repo root.
- JSONC files (with comments) are never rewritten. Init prints the snippet to add by hand.
- The note-first Read deny costs one extra round trip whenever the agent really does need the source.

## Development

```bash
npm test
```

`npm test` builds the extension and CLI, then runs unit tests and an end-to-end MCP test over stdio.
