import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "../core/config";
import { coverage } from "../core/coverage";
import { lookup } from "../core/lookup";
import { searchNotes } from "../core/search";
import { SERVER_INSTRUCTIONS } from "../core/instructions";
import { NoteError, NoteStore } from "../core/store";

declare const __AGENT_NOTES_VERSION__: string;

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] };
}

/** Converts expected validation failures into tool errors the agent can act on; unexpected errors still surface. */
function guarded<A>(fn: (args: A) => unknown): (args: A) => Promise<ToolResult> {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      const msg = e instanceof NoteError ? e.message : `Internal error: ${(e as Error)?.message ?? String(e)}`;
      return { content: [{ type: "text", text: msg }], isError: true };
    }
  };
}

export function createServer(root: string): McpServer {
  const store = new NoteStore(root);
  const server = new McpServer(
    { name: "agent-notes", version: typeof __AGENT_NOTES_VERSION__ === "string" ? __AGENT_NOTES_VERSION__ : "0.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const agent = z.string().max(100).optional().describe("Identifier of the agent writing the note, e.g. 'copilot', 'claude-code'.");

  server.registerTool(
    "notes_lookup",
    {
      title: "Look up notes for a file or folder",
      description:
        "Call BEFORE reading a file or listing a folder. For a file: returns its note and freshness (fresh/stale/missing). " +
        "For a folder: returns the folder note plus one-line summaries and freshness of every file in it.",
      inputSchema: { path: z.string().describe("Workspace-relative or absolute path. Use '.' for the root.") },
      annotations: { readOnlyHint: true },
    },
    guarded(({ path }: { path: string }) => lookup(store, path, loadConfig(root))),
  );

  server.registerTool(
    "notes_search",
    {
      title: "Search exploration notes",
      description:
        "Call FIRST when trying to find where something is implemented or how it works. Searches file notes " +
        "(paths, summaries, symbols, tags), folder notes and prior explorations. Results include freshness.",
      inputSchema: {
        query: z.string().min(1).describe("Natural-language question or keywords, e.g. 'where are JWT tokens validated'."),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guarded(({ query, limit }: { query: string; limit?: number }) => {
      const hits = searchNotes(store, query, limit ?? 15);
      return hits.length ? hits : "No matching notes. Explore normally, then record what you learn.";
    }),
  );

  server.registerTool(
    "notes_record_file",
    {
      title: "Record what a file holds",
      description:
        "Call AFTER reading or editing a file whose note is missing or stale. Replaces any existing note. " +
        "The server hashes the current file content so later agents can tell whether the note is still valid.",
      inputSchema: {
        path: z.string(),
        summary: z.string().min(1).describe("1-3 sentences: what this file is and why it exists."),
        responsibilities: z.array(z.string()).optional().describe("What the file does / owns."),
        symbols: z
          .array(
            z.object({
              name: z.string(),
              kind: z.string().describe("class | function | interface | const | endpoint | ..."),
              line: z.number().int().positive().optional(),
              description: z.string().optional(),
            }),
          )
          .optional()
          .describe("Key exported/important symbols with line numbers."),
        dependencies: z.array(z.string()).optional().describe("Notable files/modules/services it depends on or is used by."),
        gotchas: z.array(z.string()).optional().describe("Non-obvious behaviour, invariants, traps."),
        tags: z.array(z.string()).optional(),
        agent,
      },
    },
    guarded((args: Parameters<NoteStore["writeFileNote"]>[0]) => {
      const n = store.writeFileNote(args);
      return { saved: n.path, contentHash: n.contentHash };
    }),
  );

  server.registerTool(
    "notes_record_dir",
    {
      title: "Record what a folder holds",
      description: "Call after understanding a folder's role. Replaces any existing folder note.",
      inputSchema: {
        path: z.string().describe("Folder path; '.' for the root."),
        summary: z.string().min(1),
        keyFiles: z.array(z.string()).optional().describe("Entry points / most important files in the folder."),
        agent,
      },
    },
    guarded((args: { path: string; summary: string; keyFiles?: string[]; agent?: string }) => {
      const n = store.writeDirNote({ path: args.path, summary: args.summary, keyFiles: args.keyFiles, author: args.agent });
      return { saved: n.path || "." };
    }),
  );

  server.registerTool(
    "notes_record_exploration",
    {
      title: "Record an exploration result",
      description:
        "Call after answering a cross-cutting question ('where is X handled', 'how does Y flow'), so the next agent " +
        "can find the answer via notes_search instead of repeating the search.",
      inputSchema: {
        question: z.string().min(1),
        findings: z.string().min(1).describe("The answer, with file paths and symbol names."),
        files: z.array(z.string()).optional(),
        agent,
      },
    },
    guarded((args: { question: string; findings: string; files?: string[]; agent?: string }) => {
      const n = store.writeExploration({ question: args.question, findings: args.findings, files: args.files, author: args.agent });
      return { saved: n.id };
    }),
  );

  server.registerTool(
    "notes_coverage",
    {
      title: "List files lacking fresh notes",
      description: "Reports fresh/stale/missing/orphan counts for a folder and lists files needing notes (stale first).",
      inputSchema: {
        path: z.string().optional().describe("Folder to scope to; default is the whole workspace."),
        statuses: z.array(z.enum(["fresh", "stale", "missing", "orphan"])).optional(),
        limit: z.number().int().min(1).max(5000).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guarded((args: { path?: string; statuses?: ("fresh" | "stale" | "missing" | "orphan")[]; limit?: number }) =>
      coverage(store, loadConfig(root), {
        scope: args.path,
        statuses: args.statuses ?? ["stale", "missing", "orphan"],
        limit: args.limit,
      }),
    ),
  );

  return server;
}

export async function runStdioServer(root: string): Promise<void> {
  const server = createServer(root);
  await server.connect(new StdioServerTransport());
}
