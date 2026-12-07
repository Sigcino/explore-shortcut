import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { hashContent } from "./hash";
import { NOTES_DIR_NAME, fromRelPosix, isInsideNotesDir, toRelPosix } from "./paths";
import {
  DirNote, DirNoteInput, ExplorationInput, ExplorationNote, FileNote, FileNoteInput, FileStatus,
  NOTE_SCHEMA_VERSION, SymbolNote,
} from "./types";

export class NoteError extends Error {}

const MAX_TEXT = 4000;
const MAX_LIST = 100;

function cleanStr(v: unknown, field: string, required: boolean): string | undefined {
  if (v === undefined || v === null || v === "") {
    if (required) throw new NoteError(`'${field}' is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new NoteError(`'${field}' must be a string`);
  const t = v.trim();
  if (required && !t) throw new NoteError(`'${field}' must not be empty`);
  return t.slice(0, MAX_TEXT) || undefined;
}

function cleanList(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new NoteError(`'${field}' must be an array of strings`);
  const out = v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
  return out.length ? out.slice(0, MAX_LIST).map((s) => s.slice(0, MAX_TEXT)) : undefined;
}

function cleanSymbols(v: unknown): SymbolNote[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new NoteError(`'symbols' must be an array`);
  const out: SymbolNote[] = [];
  for (const s of v.slice(0, MAX_LIST)) {
    if (!s || typeof s !== "object") continue;
    const o = s as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    if (!name) continue;
    out.push({
      name,
      kind: typeof o.kind === "string" && o.kind.trim() ? o.kind.trim() : "symbol",
      line: typeof o.line === "number" && Number.isInteger(o.line) && o.line > 0 ? o.line : undefined,
      description: typeof o.description === "string" && o.description.trim() ? o.description.trim().slice(0, MAX_TEXT) : undefined,
    });
  }
  return out.length ? out : undefined;
}

/** Atomic write: concurrent agents never observe a half-written note. */
function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function walkJson(dir: string, onFile: (abs: string) => void): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walkJson(abs, onFile);
    else if (e.isFile() && e.name.endsWith(".json")) onFile(abs);
  }
}

export class NoteStore {
  readonly notesDir: string;

  constructor(readonly root: string) {
    this.notesDir = path.join(root, NOTES_DIR_NAME);
  }

  /** Validates a user/agent supplied path; throws for anything outside the workspace or inside the notes dir. */
  rel(p: string, allowRoot = false): string {
    const rel = toRelPosix(this.root, p);
    if (rel === null) throw new NoteError(`Path is outside the workspace: ${p}`);
    if (rel === "" && !allowRoot) throw new NoteError(`Path must not be the workspace root`);
    if (isInsideNotesDir(rel)) throw new NoteError(`Paths inside ${NOTES_DIR_NAME}/ cannot be annotated`);
    return rel;
  }

  fileNotePath(rel: string): string {
    return path.join(this.notesDir, "files", ...rel.split("/")) + ".json";
  }

  dirNotePath(rel: string): string {
    return path.join(this.notesDir, "dirs", ...(rel ? rel.split("/") : []), "__dir__.json");
  }

  getFileNote(rel: string): FileNote | null {
    const n = readJson<FileNote>(this.fileNotePath(rel));
    return n && typeof n.summary === "string" ? { ...n, path: rel } : null;
  }

  getDirNote(rel: string): DirNote | null {
    const n = readJson<DirNote>(this.dirNotePath(rel));
    return n && typeof n.summary === "string" ? { ...n, path: rel } : null;
  }

  currentHash(rel: string): string | null {
    try {
      return hashContent(fs.readFileSync(fromRelPosix(this.root, rel)));
    } catch {
      return null;
    }
  }

  async currentHashAsync(rel: string): Promise<string | null> {
    try {
      return hashContent(await fs.promises.readFile(fromRelPosix(this.root, rel)));
    } catch {
      return null;
    }
  }

  getFileStatus(rel: string): FileStatus {
    return this.statusFrom(rel, this.getFileNote(rel), this.currentHash(rel));
  }

  async getFileStatusAsync(rel: string): Promise<FileStatus> {
    return this.statusFrom(rel, this.getFileNote(rel), await this.currentHashAsync(rel));
  }

  private statusFrom(rel: string, note: FileNote | null, hash: string | null): FileStatus {
    if (!note) return { path: rel, status: hash === null ? "orphan" : "missing" };
    if (hash === null) return { path: rel, status: "orphan", note };
    return { path: rel, status: note.contentHash === hash ? "fresh" : "stale", note };
  }

  writeFileNote(input: FileNoteInput): FileNote {
    if (!input || typeof input !== "object") throw new NoteError("note must be an object");
    const rel = this.rel(input.path);
    const abs = fromRelPosix(this.root, rel);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new NoteError(`File does not exist: ${rel}`);
    }
    if (!stat.isFile()) throw new NoteError(`Not a file (use notes_record_dir for folders): ${rel}`);
    const hash = this.currentHash(rel);
    if (!hash) throw new NoteError(`Cannot read file: ${rel}`);

    const note: FileNote = {
      schema: NOTE_SCHEMA_VERSION,
      path: rel,
      contentHash: hash,
      summary: cleanStr(input.summary, "summary", true)!,
      responsibilities: cleanList(input.responsibilities, "responsibilities"),
      symbols: cleanSymbols(input.symbols),
      dependencies: cleanList(input.dependencies, "dependencies"),
      gotchas: cleanList(input.gotchas, "gotchas"),
      tags: cleanList(input.tags, "tags"),
      author: cleanStr(input.author, "author", false),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.fileNotePath(rel), note);
    return note;
  }

  writeDirNote(input: DirNoteInput): DirNote {
    if (!input || typeof input !== "object") throw new NoteError("note must be an object");
    const rel = this.rel(input.path ?? "", true);
    const abs = fromRelPosix(this.root, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new NoteError(`Not a directory: ${rel || "."}`);
    const note: DirNote = {
      schema: NOTE_SCHEMA_VERSION,
      path: rel,
      summary: cleanStr(input.summary, "summary", true)!,
      keyFiles: cleanList(input.keyFiles, "keyFiles"),
      author: cleanStr(input.author, "author", false),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.dirNotePath(rel), note);
    return note;
  }

  writeExploration(input: ExplorationInput): ExplorationNote {
    if (!input || typeof input !== "object") throw new NoteError("exploration must be an object");
    const question = cleanStr(input.question, "question", true)!;
    const createdAt = new Date().toISOString();
    const slug = question.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "exploration";
    const id = `${createdAt.replace(/[:.]/g, "-")}-${slug}`;
    const files = cleanList(input.files, "files")
      ?.map((f) => toRelPosix(this.root, f))
      .filter((f): f is string => f !== null && f !== "");
    const note: ExplorationNote = {
      schema: NOTE_SCHEMA_VERSION,
      id,
      question,
      findings: cleanStr(input.findings, "findings", true)!,
      files: files?.length ? files : undefined,
      author: cleanStr(input.author, "author", false),
      createdAt,
    };
    writeJsonAtomic(path.join(this.notesDir, "explorations", `${id}.json`), note);
    return note;
  }

  listFileNotes(): FileNote[] {
    const base = path.join(this.notesDir, "files");
    const out: FileNote[] = [];
    walkJson(base, (abs) => {
      const rel = path.relative(base, abs).split(path.sep).join("/").replace(/\.json$/, "");
      const n = readJson<FileNote>(abs);
      if (n && typeof n.summary === "string") out.push({ ...n, path: rel });
    });
    return out;
  }

  listDirNotes(): DirNote[] {
    const base = path.join(this.notesDir, "dirs");
    const out: DirNote[] = [];
    walkJson(base, (abs) => {
      if (path.basename(abs) !== "__dir__.json") return;
      const rel = path.relative(base, path.dirname(abs)).split(path.sep).join("/");
      const n = readJson<DirNote>(abs);
      if (n && typeof n.summary === "string") out.push({ ...n, path: rel });
    });
    return out;
  }

  listExplorations(): ExplorationNote[] {
    const out: ExplorationNote[] = [];
    walkJson(path.join(this.notesDir, "explorations"), (abs) => {
      const n = readJson<ExplorationNote>(abs);
      if (n && typeof n.question === "string" && typeof n.findings === "string") out.push(n);
    });
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Notes for direct children of a directory: what an agent would otherwise learn by opening each file. */
  listChildFileNotes(dirRel: string): FileNote[] {
    const base = path.join(this.notesDir, "files", ...(dirRel ? dirRel.split("/") : []));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: FileNote[] = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".json")) continue;
      const rel = (dirRel ? dirRel + "/" : "") + e.name.slice(0, -5);
      const n = this.getFileNote(rel);
      if (n) out.push(n);
    }
    return out;
  }

  deleteFileNote(rel: string): boolean {
    try {
      fs.unlinkSync(this.fileNotePath(rel));
      return true;
    } catch {
      return false;
    }
  }
}
