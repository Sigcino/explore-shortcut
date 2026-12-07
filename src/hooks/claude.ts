import * as fs from "node:fs";
import * as path from "node:path";
import { AgentNotesConfig, loadConfig } from "../core/config";
import { isAnnotatable } from "../core/coverage";
import { makeMatcher } from "../core/glob";
import { formatFileNote } from "../core/lookup";
import { NOTES_DIR_NAME, isInsideNotesDir, toRelPosix } from "../core/paths";
import { NoteStore } from "../core/store";

/**
 * Claude Code hook handler. One entry point for every event; dispatches on `hook_event_name`.
 *
 * Session state is an append-only JSONL log: Claude Code may run hooks for parallel tool calls concurrently, and
 * appends of small lines don't clobber each other the way read-modify-write of a JSON object would.
 */

export interface HookInput {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  stop_hook_active?: boolean;
  cwd?: string;
}

export interface HookOutput {
  /** JSON written to stdout; undefined means "no opinion" (exit 0, no output). */
  stdout?: unknown;
}

type StateEvent = { t: "touch" | "shown" | "searchWarned" | "stopBlock" | "stopClear"; p?: string };

const READ_TOOLS = new Set(["Read"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const MAX_LISTED = 25;
const STATE_TTL_MS = 7 * 24 * 3600 * 1000;

export const MCP_TOOL_PREFIX = "mcp__agent-notes__";

class SessionState {
  private readonly file: string;
  readonly events: StateEvent[];

  constructor(root: string, sessionId: string) {
    const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100) || "default";
    this.file = path.join(root, NOTES_DIR_NAME, ".state", `claude-${safe}.jsonl`);
    this.events = [];
    try {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        if (!line) continue;
        try {
          this.events.push(JSON.parse(line) as StateEvent);
        } catch {
          /* tolerate a torn line */
        }
      }
    } catch {
      /* no state yet */
    }
  }

  has(t: StateEvent["t"], p?: string): boolean {
    return this.events.some((e) => e.t === t && (p === undefined || e.p === p));
  }

  /** Count of `t` events since the most recent `resetBy` event. */
  countSince(t: StateEvent["t"], resetBy: StateEvent["t"]): number {
    let n = 0;
    for (const e of this.events) {
      if (e.t === resetBy) n = 0;
      else if (e.t === t) n++;
    }
    return n;
  }

  paths(t: StateEvent["t"]): string[] {
    return [...new Set(this.events.filter((e) => e.t === t && e.p).map((e) => e.p!))];
  }

  append(e: StateEvent): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(e) + "\n");
    this.events.push(e);
  }
}

function cleanupOldState(root: string): void {
  const dir = path.join(root, NOTES_DIR_NAME, ".state");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      if (fs.statSync(f).mtimeMs < cutoff) fs.unlinkSync(f);
    } catch {
      /* racing cleanup from another session */
    }
  }
}

function targetRel(root: string, input: HookInput): string | null {
  const ti = input.tool_input ?? {};
  const p = (ti.file_path ?? ti.notebook_path ?? ti.path) as unknown;
  if (typeof p !== "string") return null;
  const rel = toRelPosix(root, path.isAbsolute(p) ? p : path.resolve(input.cwd ?? root, p));
  if (rel === null || rel === "" || isInsideNotesDir(rel)) return null;
  return rel;
}

function preToolUseDeny(reason: string): HookOutput {
  return {
    stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } },
  };
}

function onPreToolUse(root: string, cfg: AgentNotesConfig, input: HookInput, state: SessionState): HookOutput {
  const tool = input.tool_name ?? "";

  if (SEARCH_TOOLS.has(tool) && cfg.searchFirst && !state.has("searchWarned")) {
    state.append({ t: "searchWarned" });
    return preToolUseDeny(
      `Agent Notes: before searching the codebase, query the exploration cache with ${MCP_TOOL_PREFIX}notes_search ` +
        `(or \`node ${NOTES_DIR_NAME}/bin/agent-notes.cjs search "<query>"\`). If it doesn't answer your question, ` +
        `re-run this ${tool} call; it will be allowed. This reminder is shown once per session.`,
    );
  }

  if (READ_TOOLS.has(tool) && cfg.readMode === "note-first") {
    const rel = targetRel(root, input);
    if (!rel || state.has("shown", rel)) return {};
    const store = new NoteStore(root);
    const st = store.getFileStatus(rel);
    if (st.status !== "fresh" || !st.note) return {};
    state.append({ t: "shown", p: rel });
    return preToolUseDeny(
      `Agent Notes has a FRESH note for ${rel} (content hash matches the file on disk):\n\n${formatFileNote(st.note)}\n\n` +
        `If this answers your question, do not read the file. If you need the exact source (e.g. to edit it), ` +
        `issue the same Read again; it will be allowed.`,
    );
  }
  return {};
}

function onPostToolUse(root: string, input: HookInput, state: SessionState): HookOutput {
  const tool = input.tool_name ?? "";
  if (!READ_TOOLS.has(tool) && !WRITE_TOOLS.has(tool)) return {};
  const rel = targetRel(root, input);
  if (rel && !state.has("touch", rel)) state.append({ t: "touch", p: rel });
  return {};
}

export function pendingNotes(root: string, cfg: AgentNotesConfig, touched: string[]): { path: string; status: string }[] {
  const store = new NoteStore(root);
  const isIgnored = makeMatcher(cfg.ignore);
  const out: { path: string; status: string }[] = [];
  for (const rel of touched) {
    if (!isAnnotatable(root, rel, cfg, isIgnored)) continue;
    const s = store.getFileStatus(rel);
    if (s.status === "missing" || s.status === "stale") out.push({ path: rel, status: s.status });
  }
  return out;
}

function onStop(root: string, cfg: AgentNotesConfig, input: HookInput, state: SessionState): HookOutput {
  if (!cfg.enforceOnStop) return {};
  const pending = pendingNotes(root, cfg, state.paths("touch"));
  const consecutive = state.countSince("stopBlock", "stopClear");
  if (pending.length === 0) {
    if (consecutive > 0) state.append({ t: "stopClear" });
    return {};
  }
  // Bounded per stop attempt: an agent that cannot call the tools (e.g. MCP server down) must still be able to finish.
  if (consecutive >= cfg.maxStopBlocks) {
    state.append({ t: "stopClear" });
    return {};
  }
  state.append({ t: "stopBlock" });

  const listed = pending.slice(0, MAX_LISTED).map((p) => `  - ${p.path} (${p.status})`).join("\n");
  const more = pending.length > MAX_LISTED ? `\n  ... and ${pending.length - MAX_LISTED} more` : "";
  return {
    stdout: {
      decision: "block",
      reason:
        `Agent Notes: you read or modified files that have no up-to-date exploration note. Before finishing, call ` +
        `${MCP_TOOL_PREFIX}notes_record_file for each (summary, responsibilities, key symbols with line numbers, ` +
        `dependencies, gotchas). Fallback if MCP is unavailable: ` +
        `node ${NOTES_DIR_NAME}/bin/agent-notes.cjs record <path> --json '<note-json>'.\n${listed}${more}`,
    },
  };
}

function onSessionStart(root: string): HookOutput {
  cleanupOldState(root);
  const store = new NoteStore(root);
  const fileCount = store.listFileNotes().length;
  const exploreCount = store.listExplorations().length;
  return {
    stdout: {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          `This repository has an Agent Notes exploration cache (${fileCount} file notes, ${exploreCount} recorded explorations). ` +
          `Query it with ${MCP_TOOL_PREFIX}notes_search / notes_lookup BEFORE exploring code, and record notes for files ` +
          `you read or change (notes_record_file). Stopping is blocked while touched files lack fresh notes.`,
      },
    },
  };
}

export function handleClaudeHook(root: string, input: HookInput): HookOutput {
  const cfg = loadConfig(root);
  const state = new SessionState(root, input.session_id ?? "default");
  switch (input.hook_event_name) {
    case "PreToolUse":
      return onPreToolUse(root, cfg, input, state);
    case "PostToolUse":
      return onPostToolUse(root, input, state);
    case "Stop":
    case "SubagentStop":
      return onStop(root, cfg, input, state);
    case "SessionStart":
      return onSessionStart(root);
    default:
      return {};
  }
}
