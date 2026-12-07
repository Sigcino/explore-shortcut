import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { globToRegExp } from "../src/core/glob";
import { hashContent } from "../src/core/hash";
import { NoteStore, NoteError } from "../src/core/store";
import { searchNotes } from "../src/core/search";
import { coverage } from "../src/core/coverage";
import { lookup } from "../src/core/lookup";
import { DEFAULT_CONFIG, loadConfig } from "../src/core/config";
import { toRelPosix } from "../src/core/paths";

function tmpRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-notes-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

test("glob matching", () => {
  assert.ok(globToRegExp("node_modules/**").test("node_modules/a/b.js"));
  assert.ok(globToRegExp("*.lock").test("deep/dir/yarn.lock"));
  assert.ok(!globToRegExp("*.lock").test("src/lock.ts"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/a/b/c.ts"));
  assert.ok(globToRegExp("src/**/*.ts").test("src/c.ts"));
  assert.ok(!globToRegExp("dist/**").test("src/dist.ts"));
});

test("hash normalizes CRLF", () => {
  assert.equal(hashContent(Buffer.from("a\r\nb\r\n")), hashContent(Buffer.from("a\nb\n")));
});

test("path containment", () => {
  const root = path.resolve("/repo");
  assert.equal(toRelPosix(root, "../etc/passwd"), null);
  assert.equal(toRelPosix(root, path.join(root, "src", "a.ts")), "src/a.ts");
  assert.equal(toRelPosix(root, "."), "");
});

test("file note lifecycle: missing -> fresh -> stale -> orphan", () => {
  const root = tmpRepo({ "src/auth/jwt.ts": "export function verifyToken() {}\n" });
  const store = new NoteStore(root);
  assert.equal(store.getFileStatus("src/auth/jwt.ts").status, "missing");

  store.writeFileNote({
    path: "src/auth/jwt.ts",
    summary: "JWT validation for API requests",
    symbols: [{ name: "verifyToken", kind: "function", line: 1 }],
    tags: ["auth"],
  });
  assert.equal(store.getFileStatus("src/auth/jwt.ts").status, "fresh");

  fs.appendFileSync(path.join(root, "src/auth/jwt.ts"), "// change\n");
  assert.equal(store.getFileStatus("src/auth/jwt.ts").status, "stale");

  fs.unlinkSync(path.join(root, "src/auth/jwt.ts"));
  assert.equal(store.getFileStatus("src/auth/jwt.ts").status, "orphan");
});

test("rejects unsafe or invalid notes", () => {
  const root = tmpRepo({ "a.ts": "x" });
  const store = new NoteStore(root);
  assert.throws(() => store.writeFileNote({ path: "../outside.ts", summary: "x" }), NoteError);
  assert.throws(() => store.writeFileNote({ path: ".agent-notes/config.json", summary: "x" }), NoteError);
  assert.throws(() => store.writeFileNote({ path: "missing.ts", summary: "x" }), NoteError);
  assert.throws(() => store.writeFileNote({ path: "a.ts", summary: "   " }), NoteError);
  assert.throws(() => store.writeFileNote({ path: "a.ts", summary: "x", tags: "nope" as never }), NoteError);
});

test("search ranks symbol/path matches and reports freshness", () => {
  const root = tmpRepo({
    "src/auth/jwt.ts": "export function verifyToken() {}\n",
    "src/billing/invoice.ts": "export class Invoice {}\n",
  });
  const store = new NoteStore(root);
  store.writeFileNote({ path: "src/auth/jwt.ts", summary: "Validates JWT tokens", symbols: [{ name: "verifyToken", kind: "function" }] });
  store.writeFileNote({ path: "src/billing/invoice.ts", summary: "Invoice entity" });
  store.writeExploration({ question: "Where is token verification done?", findings: "src/auth/jwt.ts verifyToken" });

  const hits = searchNotes(store, "verify token");
  assert.ok(hits.length >= 2);
  const first = hits[0]!;
  assert.ok(first.kind === "file" || first.kind === "exploration");
  const fileHit = hits.find((h) => h.kind === "file");
  assert.equal(fileHit?.kind === "file" && fileHit.note.path, "src/auth/jwt.ts");
  assert.equal(fileHit?.kind === "file" && fileHit.status, "fresh");
  assert.deepEqual(searchNotes(store, "   "), []);
});

test("lookup on a folder lists children with status", () => {
  const root = tmpRepo({ "src/a.ts": "a", "src/b.ts": "b", "src/sub/c.ts": "c" });
  const store = new NoteStore(root);
  store.writeFileNote({ path: "src/a.ts", summary: "A" });
  store.writeDirNote({ path: "src", summary: "Sources" });
  const r = lookup(store, "src", DEFAULT_CONFIG);
  assert.equal(r.type, "dir");
  if (r.type !== "dir") return;
  assert.equal(r.note?.summary, "Sources");
  assert.deepEqual(r.files.map((f) => [f.path, f.status]).sort(), [["src/a.ts", "fresh"], ["src/b.ts", "missing"]]);
  assert.deepEqual(r.subdirs.map((d) => d.path), ["src/sub"]);
});

test("coverage respects ignore globs and scope", () => {
  const root = tmpRepo({ "src/a.ts": "a", "src/b.ts": "b", "node_modules/x/index.js": "x", "yarn.lock": "l", "img.png": "\0\0" });
  const store = new NoteStore(root);
  store.writeFileNote({ path: "src/a.ts", summary: "A" });
  const r = coverage(store, DEFAULT_CONFIG, { statuses: undefined });
  assert.deepEqual(r.totals, { fresh: 1, stale: 0, missing: 1, orphan: 0 });
  const scoped = coverage(store, DEFAULT_CONFIG, { scope: "src", statuses: ["missing"] });
  assert.deepEqual(scoped.files.map((f) => f.path), ["src/b.ts"]);
});

test("config falls back per field on bad values", () => {
  const root = tmpRepo({ ".agent-notes/config.json": JSON.stringify({ readMode: "bogus", maxStopBlocks: 5, ignore: "x" }) });
  const cfg = loadConfig(root);
  assert.equal(cfg.readMode, "note-first");
  assert.equal(cfg.maxStopBlocks, 5);
  assert.deepEqual(cfg.ignore, DEFAULT_CONFIG.ignore);
});
