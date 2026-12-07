import { loadConfig } from "./core/config";
import { coverage } from "./core/coverage";
import { formatFileNote, lookup } from "./core/lookup";
import { resolveRoot } from "./core/paths";
import { searchNotes } from "./core/search";
import { NoteError, NoteStore } from "./core/store";
import { handleClaudeHook, HookInput } from "./hooks/claude";
import { ALL_INTEGRATIONS, Integration, install } from "./init/installer";
import { runStdioServer } from "./mcp/server";

declare const __AGENT_NOTES_VERSION__: string;
const VERSION = typeof __AGENT_NOTES_VERSION__ === "string" ? __AGENT_NOTES_VERSION__ : "0.0.0";

const USAGE = `agent-notes ${VERSION}
Usage: agent-notes [--root <dir>] <command>

  mcp                                   Run the MCP server on stdio
  hook claude                           Claude Code hook handler (reads hook JSON on stdin)
  lookup <path>                         Show the note / freshness for a file or folder
  search <query...>                     Search notes and explorations
  record <path> --json '<json>'         Write a file note ({"summary": ..., "symbols": [...], ...}); '-' reads stdin
  record-dir <path> --summary "<text>"  Write a folder note
  coverage [path] [--all]               List files lacking fresh notes
  init [--only copilot,claude,agentsMd,vscodeMcp]   Install workspace integration
`;

function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined) throw new NoteError(`${name} requires a value`);
  args.splice(i, 2);
  return v;
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function print(v: unknown): void {
  process.stdout.write((typeof v === "string" ? v : JSON.stringify(v, null, 2)) + "\n");
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const root = resolveRoot({ explicit: takeFlag(args, "--root"), scriptDir: __dirname });
  const cmd = args.shift();
  const store = new NoteStore(root);

  switch (cmd) {
    case "mcp":
      await runStdioServer(root);
      return -1; // keep process alive; transport owns lifetime

    case "hook": {
      if (args[0] !== "claude") throw new NoteError("Supported hook targets: claude");
      let input: HookInput;
      try {
        input = JSON.parse(await readStdin()) as HookInput;
      } catch {
        // Malformed hook input must never break the agent's tool call: fail open.
        return 0;
      }
      const out = handleClaudeHook(root, input);
      if (out.stdout !== undefined) print(out.stdout);
      return 0;
    }

    case "lookup": {
      if (!args[0]) throw new NoteError("lookup requires a path");
      const r = lookup(store, args[0], loadConfig(root));
      if (r.type === "file" && r.note) print(`${r.path} [${r.status}]\n${formatFileNote(r.note)}\n\n${r.hint}`);
      else print(r);
      return 0;
    }

    case "search": {
      const q = args.join(" ").trim();
      if (!q) throw new NoteError("search requires a query");
      print(searchNotes(store, q));
      return 0;
    }

    case "record": {
      const p = args[0];
      const json = takeFlag(args, "--json");
      if (!p || json === undefined) throw new NoteError("usage: record <path> --json '<json>'");
      const raw = json === "-" ? await readStdin() : json;
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new NoteError("--json is not valid JSON");
      }
      const n = store.writeFileNote({ ...(body as object), path: p, author: (body.author ?? body.agent) as string | undefined } as never);
      print({ saved: n.path, contentHash: n.contentHash });
      return 0;
    }

    case "record-dir": {
      const p = args[0];
      const summary = takeFlag(args, "--summary");
      if (!p || !summary) throw new NoteError("usage: record-dir <path> --summary '<text>'");
      const n = store.writeDirNote({ path: p, summary });
      print({ saved: n.path || "." });
      return 0;
    }

    case "coverage": {
      const all = args.includes("--all");
      const scope = args.filter((a) => !a.startsWith("--"))[0];
      print(coverage(store, loadConfig(root), { scope, statuses: all ? undefined : ["stale", "missing", "orphan"] }));
      return 0;
    }

    case "init": {
      const only = takeFlag(args, "--only");
      const integrations = only
        ? (only.split(",").map((s) => s.trim()) as Integration[]).filter((s) => ALL_INTEGRATIONS.includes(s))
        : ALL_INTEGRATIONS;
      const r = install({ root, cliSource: __filename, version: VERSION, integrations });
      print(r);
      return 0;
    }

    case "--version":
    case "version":
      print(VERSION);
      return 0;

    default:
      process.stderr.write(USAGE);
      return cmd ? 2 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`agent-notes: ${e instanceof NoteError ? e.message : (e as Error)?.stack ?? String(e)}\n`);
    process.exitCode = 1;
  },
);
