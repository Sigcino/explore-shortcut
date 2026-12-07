import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { AgentNotesConfig } from "./config";
import { makeMatcher } from "./glob";
import { isProbablyBinary } from "./hash";
import { NoteStore } from "./store";
import { FileStatus, NoteStatus } from "./types";

/** Prefers git (respects .gitignore); falls back to a filesystem walk when git is unavailable or root isn't a repo. */
export function listWorkspaceFiles(root: string, isIgnored: (rel: string) => boolean): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter((p) => p && !isIgnored(p) && fs.existsSync(path.join(root, p)));
  } catch {
    const out: string[] = [];
    const walk = (dir: string, relDir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (isIgnored(rel)) continue;
        if (e.isDirectory()) walk(path.join(dir, e.name), rel);
        else if (e.isFile()) out.push(rel);
      }
    };
    walk(root, "");
    return out;
  }
}

/** True when the file is something an agent should be required to annotate. */
export function isAnnotatable(root: string, rel: string, cfg: AgentNotesConfig, isIgnored = makeMatcher(cfg.ignore)): boolean {
  if (isIgnored(rel)) return false;
  const abs = path.join(root, ...rel.split("/"));
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > cfg.maxFileBytes || st.size === 0) return false;
    const fd = fs.openSync(abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(st.size, 8000));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return !isProbablyBinary(buf);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export interface CoverageReport {
  scope: string;
  totals: Record<NoteStatus, number>;
  files: FileStatus[];
  truncated: boolean;
}

export function coverage(
  store: NoteStore,
  cfg: AgentNotesConfig,
  opts: { scope?: string; statuses?: NoteStatus[]; limit?: number } = {},
): CoverageReport {
  const isIgnored = makeMatcher(cfg.ignore);
  const scope = opts.scope ? store.rel(opts.scope, true) : "";
  const inScope = (p: string) => !scope || p === scope || p.startsWith(scope + "/");
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 5000));
  const totals: Record<NoteStatus, number> = { fresh: 0, stale: 0, missing: 0, orphan: 0 };
  const files: FileStatus[] = [];
  const want = (s: NoteStatus) => !opts.statuses || opts.statuses.includes(s);

  for (const rel of listWorkspaceFiles(store.root, isIgnored)) {
    if (!inScope(rel) || !isAnnotatable(store.root, rel, cfg, isIgnored)) continue;
    const st = store.getFileStatus(rel);
    totals[st.status]++;
    if (want(st.status)) files.push({ path: rel, status: st.status });
  }
  for (const n of store.listFileNotes()) {
    if (!inScope(n.path)) continue;
    if (store.currentHash(n.path) === null) {
      totals.orphan++;
      if (want("orphan")) files.push({ path: n.path, status: "orphan" });
    }
  }
  const order: Record<NoteStatus, number> = { stale: 0, missing: 1, orphan: 2, fresh: 3 };
  files.sort((a, b) => order[a.status] - order[b.status] || a.path.localeCompare(b.path));
  return { scope: scope || ".", totals, files: files.slice(0, limit), truncated: files.length > limit };
}
