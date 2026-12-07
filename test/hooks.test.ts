import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { handleClaudeHook } from "../src/hooks/claude";
import { NoteStore } from "../src/core/store";
import { install, upsertManagedBlock, INSTRUCTIONS_BLOCK } from "../src/init/installer";

function tmpRepo(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-notes-hook-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

const out = (r: { stdout?: unknown }) => r.stdout as Record<string, any> | undefined;

test("note-first: first Read of a fresh-noted file is denied with the note, second is allowed", () => {
  const root = tmpRepo({ "src/a.ts": "export const a = 1;\n" });
  new NoteStore(root).writeFileNote({ path: "src/a.ts", summary: "Exports constant a" });
  const input = { session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: path.join(root, "src/a.ts") } };

  const first = out(handleClaudeHook(root, input));
  assert.equal(first?.hookSpecificOutput.permissionDecision, "deny");
  assert.match(first?.hookSpecificOutput.permissionDecisionReason, /Exports constant a/);
  assert.equal(handleClaudeHook(root, input).stdout, undefined);
});

test("Read of stale or un-noted file is allowed", () => {
  const root = tmpRepo({ "src/a.ts": "a", "src/b.ts": "b" });
  new NoteStore(root).writeFileNote({ path: "src/a.ts", summary: "A" });
  fs.appendFileSync(path.join(root, "src/a.ts"), "changed");
  for (const f of ["src/a.ts", "src/b.ts"]) {
    const r = handleClaudeHook(root, { session_id: "s", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: path.join(root, f) } });
    assert.equal(r.stdout, undefined);
  }
});

test("searchFirst: first Grep denied once per session", () => {
  const root = tmpRepo({});
  const input = { session_id: "s2", hook_event_name: "PreToolUse", tool_name: "Grep", tool_input: { pattern: "x" } };
  assert.equal(out(handleClaudeHook(root, input))?.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(handleClaudeHook(root, input).stdout, undefined);
  assert.equal(handleClaudeHook(root, { ...input, session_id: "s3", tool_name: "Glob" }).stdout !== undefined, true);
});

test("Stop is blocked until touched files have fresh notes; bounded by maxStopBlocks", () => {
  const root = tmpRepo({ "src/a.ts": "a", "src/b.ts": "b", "yarn.lock": "ignored" });
  const sid = "s4";
  for (const f of ["src/a.ts", "src/b.ts", "yarn.lock", "../outside.ts"]) {
    handleClaudeHook(root, { session_id: sid, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: path.join(root, f) } });
  }
  const blocked = out(handleClaudeHook(root, { session_id: sid, hook_event_name: "Stop" }));
  assert.equal(blocked?.decision, "block");
  assert.match(blocked?.reason, /src\/a\.ts \(missing\)/);
  assert.match(blocked?.reason, /src\/b\.ts \(missing\)/);
  assert.doesNotMatch(blocked?.reason, /yarn\.lock|outside/);

  const store = new NoteStore(root);
  store.writeFileNote({ path: "src/a.ts", summary: "A" });
  store.writeFileNote({ path: "src/b.ts", summary: "B" });
  assert.equal(handleClaudeHook(root, { session_id: sid, hook_event_name: "Stop", stop_hook_active: true }).stdout, undefined);

  // Editing makes the note stale -> blocked again (counter was reset by the successful stop).
  handleClaudeHook(root, { session_id: sid, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: path.join(root, "src/a.ts") } });
  fs.appendFileSync(path.join(root, "src/a.ts"), "edit");
  assert.match(out(handleClaudeHook(root, { session_id: sid, hook_event_name: "Stop" }))?.reason, /src\/a\.ts \(stale\)/);
  assert.equal(out(handleClaudeHook(root, { session_id: sid, hook_event_name: "Stop", stop_hook_active: true }))?.decision, "block");
  // maxStopBlocks (2) reached: agent is allowed to stop rather than loop forever.
  assert.equal(handleClaudeHook(root, { session_id: sid, hook_event_name: "Stop", stop_hook_active: true }).stdout, undefined);
});

test("track-only mode never denies reads", () => {
  const root = tmpRepo({ "a.ts": "a", ".agent-notes/config.json": JSON.stringify({ readMode: "track-only", searchFirst: false }) });
  new NoteStore(root).writeFileNote({ path: "a.ts", summary: "A" });
  const r = handleClaudeHook(root, { session_id: "s5", hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: path.join(root, "a.ts") } });
  assert.equal(r.stdout, undefined);
});

test("managed block upsert is idempotent and preserves user content", () => {
  const once = upsertManagedBlock("# My rules\n\nBe nice.\n", INSTRUCTIONS_BLOCK);
  const twice = upsertManagedBlock(once, INSTRUCTIONS_BLOCK);
  assert.equal(once, twice);
  assert.match(twice, /^# My rules/);
});

test("install merges into existing configs and is idempotent", () => {
  const root = tmpRepo({
    ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] }, permissions: { allow: ["Bash(ls)"] } }),
    ".mcp.json": JSON.stringify({ mcpServers: { other: { command: "x" } } }),
    ".vscode/mcp.json": "// jsonc comment\n{ \"servers\": {} }",
  });
  const cli = path.join(root, "fake-cli.cjs");
  fs.writeFileSync(cli, "// cli");
  const r1 = install({ root, cliSource: cli, version: "1.0.0", integrations: ["claude", "copilot", "agentsMd", "vscodeMcp"] });
  assert.ok(r1.written.includes(".agent-notes/bin/agent-notes.cjs"));
  assert.equal(r1.warnings.length, 1, "JSONC file must be reported, not rewritten");
  assert.match(fs.readFileSync(path.join(root, ".vscode/mcp.json"), "utf8"), /jsonc comment/);

  const settings = JSON.parse(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"));
  assert.equal(settings.hooks.Stop.length, 2);
  assert.ok(settings.permissions.allow.includes("Bash(ls)"));
  const mcp = JSON.parse(fs.readFileSync(path.join(root, ".mcp.json"), "utf8"));
  assert.ok(mcp.mcpServers.other && mcp.mcpServers["agent-notes"]);

  const r2 = install({ root, cliSource: cli, version: "1.0.0", integrations: ["claude", "copilot", "agentsMd", "vscodeMcp"] });
  assert.deepEqual(r2.written, []);
  const settings2 = JSON.parse(fs.readFileSync(path.join(root, ".claude/settings.json"), "utf8"));
  assert.equal(settings2.hooks.Stop.length, 2);
});
