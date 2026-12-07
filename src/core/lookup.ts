import * as fs from "node:fs";
import { AgentNotesConfig } from "./config";
import { isAnnotatable } from "./coverage";
import { makeMatcher } from "./glob";
import { fromRelPosix } from "./paths";
import { NoteStore } from "./store";
import { DirNote, FileNote, NoteStatus } from "./types";

export type LookupResult =
  | { type: "file"; path: string; status: NoteStatus; note?: FileNote; hint: string }
  | {
      type: "dir";
      path: string;
      note?: DirNote;
      files: { path: string; status: NoteStatus; summary?: string }[];
      subdirs: { path: string; summary?: string }[];
      hint: string;
    }
  | { type: "not-found"; path: string; hint: string };

const HINTS: Record<NoteStatus, string> = {
  fresh: "Note matches current file content. Trust it; only read the file if you need exact source.",
  stale: "File changed since the note was written. Read the file, then update the note with notes_record_file.",
  missing: "No note yet. After reading the file, record one with notes_record_file.",
  orphan: "File no longer exists; the note is obsolete.",
};

export function lookup(store: NoteStore, p: string, cfg: AgentNotesConfig): LookupResult {
  const rel = store.rel(p, true);
  const abs = fromRelPosix(store.root, rel);
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(abs);
  } catch {
    /* handled below */
  }

  if (st?.isDirectory()) {
    const isIgnored = makeMatcher(cfg.ignore);
    const files: { path: string; status: NoteStatus; summary?: string }[] = [];
    const subdirs: { path: string; summary?: string }[] = [];
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (isIgnored(childRel)) continue;
      if (e.isDirectory()) {
        subdirs.push({ path: childRel, summary: store.getDirNote(childRel)?.summary });
      } else if (e.isFile() && isAnnotatable(store.root, childRel, cfg, isIgnored)) {
        const s = store.getFileStatus(childRel);
        files.push({ path: childRel, status: s.status, summary: s.note?.summary });
      }
    }
    const missing = files.filter((f) => f.status !== "fresh").length;
    return {
      type: "dir",
      path: rel || ".",
      note: store.getDirNote(rel) ?? undefined,
      files,
      subdirs,
      hint: missing
        ? `${missing} file(s) here lack fresh notes; record them after reading.`
        : "All annotatable files in this folder have fresh notes.",
    };
  }

  const s = store.getFileStatus(rel);
  if (!st && !s.note) return { type: "not-found", path: rel, hint: "No such file or directory, and no note." };
  return { type: "file", path: rel, status: s.status, note: s.note, hint: HINTS[s.status] };
}

export function formatFileNote(n: FileNote): string {
  const lines = [`Summary: ${n.summary}`];
  if (n.responsibilities?.length) lines.push("Responsibilities:", ...n.responsibilities.map((r) => `  - ${r}`));
  if (n.symbols?.length) {
    lines.push("Symbols:");
    for (const s of n.symbols) {
      lines.push(`  - ${s.kind} ${s.name}${s.line ? ` (L${s.line})` : ""}${s.description ? `: ${s.description}` : ""}`);
    }
  }
  if (n.dependencies?.length) lines.push(`Dependencies: ${n.dependencies.join(", ")}`);
  if (n.gotchas?.length) lines.push("Gotchas:", ...n.gotchas.map((g) => `  - ${g}`));
  if (n.tags?.length) lines.push(`Tags: ${n.tags.join(", ")}`);
  lines.push(`Updated: ${n.updatedAt}${n.author ? ` by ${n.author}` : ""}`);
  return lines.join("\n");
}
