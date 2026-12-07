import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_CONFIG, configPath } from "../core/config";
import { NOTES_DIR_NAME } from "../core/paths";
import { SERVER_INSTRUCTIONS } from "../core/instructions";

export type Integration = "copilot" | "claude" | "agentsMd" | "vscodeMcp";
export const ALL_INTEGRATIONS: Integration[] = ["copilot", "claude", "agentsMd", "vscodeMcp"];

export interface InstallResult {
  written: string[];
  warnings: string[];
}

const BEGIN = "<!-- agent-notes:begin -->";
const END = "<!-- agent-notes:end -->";
const CLI_REL = `${NOTES_DIR_NAME}/bin/agent-notes.cjs`;
const HOOK_MARKER = "agent-notes.cjs";

export const INSTRUCTIONS_BLOCK = `${BEGIN}
## Agent Notes — exploration cache (REQUIRED)

This repository keeps a committed cache of what each file and folder holds in \`${NOTES_DIR_NAME}/\`.
Use it to avoid re-exploring code other agents already understood.

${SERVER_INSTRUCTIONS}

Tools (MCP server \`agent-notes\`): \`notes_search\`, \`notes_lookup\`, \`notes_record_file\`, \`notes_record_dir\`,
\`notes_record_exploration\`, \`notes_coverage\`.

If the MCP tools are unavailable, use the CLI:
- \`node ${CLI_REL} search "<query>"\`
- \`node ${CLI_REL} lookup <path>\`
- \`node ${CLI_REL} record <path> --json '{"summary":"...","symbols":[{"name":"X","kind":"class","line":10}]}'\`
${END}`;

function writeIfChanged(file: string, content: string, result: InstallResult, root: string): void {
  let prev: string | null = null;
  try {
    prev = fs.readFileSync(file, "utf8");
  } catch {
    /* new file */
  }
  if (prev === content) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  result.written.push(path.relative(root, file).split(path.sep).join("/"));
}

/** Idempotent: replaces the managed block if present, otherwise appends it; user content outside the markers is preserved. */
export function upsertManagedBlock(existing: string | null, block: string): string {
  if (!existing) return block + "\n";
  const b = existing.indexOf(BEGIN);
  const e = existing.indexOf(END);
  if (b !== -1 && e > b) return existing.slice(0, b) + block + existing.slice(e + END.length);
  return existing.replace(/\s*$/, "") + "\n\n" + block + "\n";
}

/**
 * Strict JSON only. JSONC files (comments/trailing commas) are left untouched and reported, rather than risk
 * silently dropping a user's comments by round-tripping through JSON.parse.
 */
function mergeJsonFile(
  root: string,
  rel: string,
  mutate: (obj: Record<string, unknown>) => void,
  result: InstallResult,
  manualSnippet: unknown,
): void {
  const file = path.join(root, ...rel.split("/"));
  let obj: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, "utf8");
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        obj = parsed as Record<string, unknown>;
      } catch {
        result.warnings.push(
          `${rel} is not strict JSON (comments?); not modified. Add manually:\n${JSON.stringify(manualSnippet, null, 2)}`,
        );
        return;
      }
    }
  }
  mutate(obj);
  writeIfChanged(file, JSON.stringify(obj, null, 2) + "\n", result, root);
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const hookCommand = `node "$CLAUDE_PROJECT_DIR/${CLI_REL}" hook claude`;

export function claudeHooksSnippet() {
  const h = [{ type: "command", command: hookCommand, timeout: 30 }];
  return {
    PreToolUse: [{ matcher: "Read|Grep|Glob", hooks: h }],
    PostToolUse: [{ matcher: "Read|Edit|Write|MultiEdit|NotebookEdit", hooks: h }],
    Stop: [{ hooks: h }],
    SubagentStop: [{ hooks: h }],
    SessionStart: [{ hooks: h }],
  };
}

function mergeClaudeHooks(settings: Record<string, unknown>): void {
  const hooks = asObject(settings.hooks);
  for (const [event, groups] of Object.entries(claudeHooksSnippet())) {
    const existing = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const kept = existing.filter((g) => !JSON.stringify(g).includes(HOOK_MARKER));
    hooks[event] = [...kept, ...groups];
  }
  settings.hooks = hooks;
}

export function install(opts: {
  root: string;
  cliSource: string;
  version: string;
  integrations: Integration[];
}): InstallResult {
  const { root, cliSource } = opts;
  const result: InstallResult = { written: [], warnings: [] };
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Workspace root not found: ${root}`);
  if (!fs.existsSync(cliSource)) throw new Error(`Bundled CLI not found: ${cliSource}`);
  const notesDir = path.join(root, NOTES_DIR_NAME);

  for (const d of ["files", "dirs", "explorations"]) fs.mkdirSync(path.join(notesDir, d), { recursive: true });
  if (!fs.existsSync(configPath(root))) writeIfChanged(configPath(root), JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", result, root);
  writeIfChanged(path.join(notesDir, ".gitignore"), ".state/\n", result, root);
  for (const d of ["files", "dirs", "explorations"]) {
    const keep = path.join(notesDir, d, ".gitkeep");
    if (!fs.existsSync(keep)) writeIfChanged(keep, "", result, root);
  }
  syncCli(root, cliSource, opts.version, result);

  const set = new Set(opts.integrations);
  const upsertMd = (rel: string) => {
    const file = path.join(root, ...rel.split("/"));
    const prev = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    writeIfChanged(file, upsertManagedBlock(prev, INSTRUCTIONS_BLOCK), result, root);
  };

  if (set.has("agentsMd")) upsertMd("AGENTS.md");
  if (set.has("copilot")) upsertMd(".github/copilot-instructions.md");

  if (set.has("vscodeMcp")) {
    const server = { type: "stdio", command: "node", args: [`\${workspaceFolder}/${CLI_REL}`, "mcp"] };
    mergeJsonFile(root, ".vscode/mcp.json", (o) => {
      o.servers = { ...asObject(o.servers), "agent-notes": server };
    }, result, { servers: { "agent-notes": server } });
  }

  if (set.has("claude")) {
    upsertMd("CLAUDE.md");
    const server = { type: "stdio", command: "node", args: [CLI_REL, "mcp"] };
    mergeJsonFile(root, ".mcp.json", (o) => {
      o.mcpServers = { ...asObject(o.mcpServers), "agent-notes": server };
    }, result, { mcpServers: { "agent-notes": server } });
    mergeJsonFile(root, ".claude/settings.json", (o) => {
      mergeClaudeHooks(o);
      const perms = asObject(o.permissions);
      const allow = Array.isArray(perms.allow) ? (perms.allow as unknown[]).filter((x) => typeof x === "string") as string[] : [];
      if (!allow.includes("mcp__agent-notes")) allow.push("mcp__agent-notes");
      perms.allow = allow;
      o.permissions = perms;
      // .mcp.json servers otherwise require a per-user approval prompt before Claude Code starts them.
      const enabled = Array.isArray(o.enabledMcpjsonServers) ? (o.enabledMcpjsonServers as string[]) : [];
      if (!enabled.includes("agent-notes")) enabled.push("agent-notes");
      o.enabledMcpjsonServers = enabled;
    }, result, { hooks: claudeHooksSnippet(), permissions: { allow: ["mcp__agent-notes"] }, enabledMcpjsonServers: ["agent-notes"] });
  }

  return result;
}

/** Copies the self-contained CLI into the repo so agents, CI and teammates without the extension can run it. */
export function syncCli(root: string, cliSource: string, version: string, result: InstallResult): void {
  const binDir = path.join(root, NOTES_DIR_NAME, "bin");
  const target = path.join(binDir, "agent-notes.cjs");
  if (path.resolve(cliSource) === path.resolve(target)) return;
  fs.mkdirSync(binDir, { recursive: true });
  const src = fs.readFileSync(cliSource);
  const prev = fs.existsSync(target) ? fs.readFileSync(target) : null;
  if (!prev || !prev.equals(src)) {
    fs.writeFileSync(target, src);
    try {
      fs.chmodSync(target, 0o755);
    } catch {
      /* chmod is a no-op / unsupported on some Windows filesystems */
    }
    result.written.push(`${NOTES_DIR_NAME}/bin/agent-notes.cjs`);
  }
  writeIfChanged(path.join(binDir, "VERSION"), version + "\n", result, root);
}

export function installedCliVersion(root: string): string | null {
  try {
    return fs.readFileSync(path.join(root, NOTES_DIR_NAME, "bin", "VERSION"), "utf8").trim();
  } catch {
    return null;
  }
}
