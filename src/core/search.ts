import { NoteStore } from "./store";
import { DirNote, ExplorationNote, FileNote, NoteStatus } from "./types";

export function tokenize(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

type Field = [text: string | undefined, weight: number];

function score(queryTokens: string[], phrase: string, fields: Field[]): number {
  let total = 0;
  for (const [text, weight] of fields) {
    if (!text) continue;
    const lower = text.toLowerCase();
    const toks = new Set(tokenize(text));
    for (const q of queryTokens) {
      if (toks.has(q)) total += weight * 2;
      else if (lower.includes(q)) total += weight;
    }
    if (phrase.length > 3 && lower.includes(phrase)) total += weight * 3;
  }
  return total;
}

export type SearchHit =
  | { kind: "file"; score: number; status: NoteStatus; note: FileNote }
  | { kind: "dir"; score: number; note: DirNote }
  | { kind: "exploration"; score: number; note: ExplorationNote };

export function searchNotes(store: NoteStore, query: string, limit = 15): SearchHit[] {
  const q = tokenize(query ?? "");
  if (q.length === 0) return [];
  const phrase = query.trim().toLowerCase();
  const hits: SearchHit[] = [];

  for (const n of store.listFileNotes()) {
    const s = score(q, phrase, [
      [n.path, 3],
      [n.symbols?.map((x) => `${x.name} ${x.description ?? ""}`).join(" "), 3],
      [n.tags?.join(" "), 2],
      [n.summary, 2],
      [n.responsibilities?.join(" "), 1],
      [n.dependencies?.join(" "), 1],
      [n.gotchas?.join(" "), 1],
    ]);
    if (s > 0) hits.push({ kind: "file", score: s, status: "fresh", note: n });
  }
  for (const n of store.listDirNotes()) {
    const s = score(q, phrase, [[n.path, 3], [n.summary, 2], [n.keyFiles?.join(" "), 1]]);
    if (s > 0) hits.push({ kind: "dir", score: s, note: n });
  }
  for (const n of store.listExplorations()) {
    const s = score(q, phrase, [[n.question, 3], [n.findings, 2], [n.files?.join(" "), 1]]);
    if (s > 0) hits.push({ kind: "exploration", score: s, note: n });
  }

  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, Math.max(1, Math.min(limit, 100)));
  // Status is only computed for returned hits: hashing every noted file per query would dominate latency.
  for (const h of top) if (h.kind === "file") h.status = store.getFileStatus(h.note.path).status;
  return top;
}
