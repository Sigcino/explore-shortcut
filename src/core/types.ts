export const NOTE_SCHEMA_VERSION = 1;

export interface SymbolNote {
  name: string;
  kind: string;
  line?: number;
  description?: string;
}

export interface FileNote {
  schema: number;
  /** Repo-relative POSIX path. */
  path: string;
  /** sha256 of the file content (CRLF normalized) at the time the note was written. */
  contentHash: string;
  summary: string;
  responsibilities?: string[];
  symbols?: SymbolNote[];
  dependencies?: string[];
  gotchas?: string[];
  tags?: string[];
  author?: string;
  updatedAt: string;
}

export interface DirNote {
  schema: number;
  path: string;
  summary: string;
  keyFiles?: string[];
  author?: string;
  updatedAt: string;
}

export interface ExplorationNote {
  schema: number;
  id: string;
  question: string;
  findings: string;
  files?: string[];
  author?: string;
  createdAt: string;
}

/**
 * fresh   – note exists and hash matches current content
 * stale   – note exists, file changed since
 * missing – file exists, no note
 * orphan  – note exists, file deleted
 */
export type NoteStatus = "fresh" | "stale" | "missing" | "orphan";

export interface FileStatus {
  path: string;
  status: NoteStatus;
  note?: FileNote;
}

export type FileNoteInput = Omit<FileNote, "schema" | "contentHash" | "updatedAt" | "path"> & { path: string };
export type DirNoteInput = Omit<DirNote, "schema" | "updatedAt">;
export type ExplorationInput = Omit<ExplorationNote, "schema" | "id" | "createdAt">;
