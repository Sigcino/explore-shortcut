import * as fs from "node:fs";
import * as path from "node:path";
import { NOTES_DIR_NAME } from "./paths";

export interface AgentNotesConfig {
  /**
   * note-first: the first Read of a file with a fresh note is denied and the note is returned instead;
   *             a repeated Read of the same file is allowed (agent needs exact source, e.g. to edit).
   * track-only: reads are never blocked; only Stop enforcement applies.
   */
  readMode: "note-first" | "track-only";
  /** Deny the first Grep/Glob of a session with a reminder to query notes_search first. */
  searchFirst: boolean;
  /** Block Stop/SubagentStop while files the agent read or edited lack fresh notes. */
  enforceOnStop: boolean;
  /** Upper bound on consecutive Stop blocks per session; prevents an agent that cannot comply from looping forever. */
  maxStopBlocks: number;
  /** Files larger than this are never required to have notes. */
  maxFileBytes: number;
  /** Glob patterns excluded from enforcement and coverage. */
  ignore: string[];
}

export const DEFAULT_CONFIG: AgentNotesConfig = {
  readMode: "note-first",
  searchFirst: true,
  enforceOnStop: true,
  maxStopBlocks: 2,
  maxFileBytes: 512 * 1024,
  ignore: [
    ".git/**", "node_modules/**", ".agent-notes/**", "dist/**", "build/**", "bin/**", "obj/**", "out/**",
    "*.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "*.min.js", "*.map",
    "*.png", "*.jpg", "*.jpeg", "*.gif", "*.ico", "*.svg", "*.pdf", "*.zip", "*.dll", "*.exe",
  ],
};

export function configPath(root: string): string {
  return path.join(root, NOTES_DIR_NAME, "config.json");
}

/** Invalid or partially-typed config values fall back to defaults field-by-field rather than failing the hook. */
export function loadConfig(root: string): AgentNotesConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(root), "utf8"));
  } catch {
    return { ...DEFAULT_CONFIG, ignore: [...DEFAULT_CONFIG.ignore] };
  }
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    readMode: r.readMode === "track-only" || r.readMode === "note-first" ? r.readMode : DEFAULT_CONFIG.readMode,
    searchFirst: typeof r.searchFirst === "boolean" ? r.searchFirst : DEFAULT_CONFIG.searchFirst,
    enforceOnStop: typeof r.enforceOnStop === "boolean" ? r.enforceOnStop : DEFAULT_CONFIG.enforceOnStop,
    maxStopBlocks:
      typeof r.maxStopBlocks === "number" && Number.isFinite(r.maxStopBlocks) && r.maxStopBlocks >= 0
        ? Math.floor(r.maxStopBlocks)
        : DEFAULT_CONFIG.maxStopBlocks,
    maxFileBytes:
      typeof r.maxFileBytes === "number" && r.maxFileBytes > 0 ? r.maxFileBytes : DEFAULT_CONFIG.maxFileBytes,
    ignore: Array.isArray(r.ignore) ? r.ignore.filter((x): x is string => typeof x === "string") : [...DEFAULT_CONFIG.ignore],
  };
}
