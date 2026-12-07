import * as fs from "node:fs";
import * as path from "node:path";

export const NOTES_DIR_NAME = ".agent-notes";

/**
 * Converts an absolute or root-relative path into a repo-relative POSIX path.
 * Returns null for paths outside the root so callers can never write notes (or read files) outside the workspace.
 */
export function toRelPosix(root: string, p: string): string | null {
  if (typeof p !== "string" || p.trim() === "") return null;
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  if (rel === "") return "";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

export function fromRelPosix(root: string, rel: string): string {
  return rel === "" ? root : path.join(root, ...rel.split("/"));
}

export function isInsideNotesDir(rel: string): boolean {
  return rel === NOTES_DIR_NAME || rel.startsWith(NOTES_DIR_NAME + "/");
}

/**
 * Root resolution order: explicit > env > the CLI's own location (<root>/.agent-notes/bin) > nearest ancestor of cwd
 * containing .agent-notes > cwd. Using the script location keeps hooks correct regardless of the agent's cwd.
 */
export function resolveRoot(opts: { explicit?: string; scriptDir?: string; cwd?: string }): string {
  if (opts.explicit) return path.resolve(opts.explicit);
  const env = process.env.AGENT_NOTES_ROOT;
  if (env) return path.resolve(env);
  if (opts.scriptDir) {
    const binParent = path.dirname(opts.scriptDir);
    if (path.basename(opts.scriptDir) === "bin" && path.basename(binParent) === NOTES_DIR_NAME) {
      return path.dirname(binParent);
    }
  }
  let dir = path.resolve(opts.cwd ?? process.cwd());
  for (;;) {
    if (fs.existsSync(path.join(dir, NOTES_DIR_NAME))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(opts.cwd ?? process.cwd());
}
