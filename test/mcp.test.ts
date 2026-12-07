import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// End-to-end over stdio against the built CLI bundle (run `npm run build` first; `npm test` does not build it).
const CLI = path.resolve(__dirname, "..", "dist", "agent-notes.cjs");

test("MCP server: record, lookup, search, coverage over stdio", { skip: !fs.existsSync(CLI) && "dist/agent-notes.cjs not built" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-notes-mcp-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "db.ts"), "export function connect() {}\n");
  fs.writeFileSync(path.join(root, "src", "other.ts"), "x\n");

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "--root", root, "mcp"] }));
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["notes_coverage", "notes_lookup", "notes_record_dir", "notes_record_exploration", "notes_record_file", "notes_search"]);
    assert.match(client.getInstructions() ?? "", /BEFORE grepping/);

    const text = (r: any) => r.content[0].text as string;
    const rec = await client.callTool({
      name: "notes_record_file",
      arguments: { path: "src/db.ts", summary: "Postgres connection factory", symbols: [{ name: "connect", kind: "function", line: 1 }], agent: "test" },
    });
    assert.ok(!rec.isError, text(rec));

    const look = JSON.parse(text(await client.callTool({ name: "notes_lookup", arguments: { path: "src/db.ts" } })));
    assert.equal(look.status, "fresh");

    const search = JSON.parse(text(await client.callTool({ name: "notes_search", arguments: { query: "postgres connection" } })));
    assert.equal(search[0].note.path, "src/db.ts");

    const cov = JSON.parse(text(await client.callTool({ name: "notes_coverage", arguments: {} })));
    assert.deepEqual(cov.files.map((f: any) => f.path), ["src/other.ts"]);

    const bad = await client.callTool({ name: "notes_record_file", arguments: { path: "../escape.ts", summary: "x" } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
  }
});
