import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { loadConfig } from "../core/config";
import { coverage } from "../core/coverage";
import { formatFileNote } from "../core/lookup";
import { NOTES_DIR_NAME, isInsideNotesDir, toRelPosix } from "../core/paths";
import { NoteStore } from "../core/store";
import { NoteStatus } from "../core/types";
import { ALL_INTEGRATIONS, Integration, installedCliVersion, install, syncCli } from "../init/installer";

declare const __AGENT_NOTES_VERSION__: string;
const VERSION = __AGENT_NOTES_VERSION__;

const isInitialized = (root: string) => fs.existsSync(path.join(root, NOTES_DIR_NAME, "config.json"));

function folderFor(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
  return uri.scheme === "file" ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
}

/** Explorer badges: ✓ fresh, ! stale. Status is cached per URI and invalidated by file watchers. */
class NoteDecorations implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private readonly cache = new Map<string, Promise<NoteStatus | null>>();

  async provideFileDecoration(uri: vscode.Uri): Promise<vscode.FileDecoration | undefined> {
    if (!vscode.workspace.getConfiguration("agentNotes").get<boolean>("decorations.enabled", true)) return undefined;
    const status = await this.status(uri);
    if (status === "fresh") return { badge: "✓", tooltip: "Agent note: fresh", color: new vscode.ThemeColor("charts.green") };
    if (status === "stale") return { badge: "!", tooltip: "Agent note: stale (file changed)", color: new vscode.ThemeColor("charts.yellow") };
    return undefined;
  }

  private status(uri: vscode.Uri): Promise<NoteStatus | null> {
    const key = uri.toString();
    let p = this.cache.get(key);
    if (!p) {
      p = (async () => {
        const folder = folderFor(uri);
        if (!folder || !isInitialized(folder.uri.fsPath)) return null;
        const rel = toRelPosix(folder.uri.fsPath, uri.fsPath);
        if (!rel || isInsideNotesDir(rel)) return null;
        try {
          return (await new NoteStore(folder.uri.fsPath).getFileStatusAsync(rel)).status;
        } catch {
          return null;
        }
      })();
      this.cache.set(key, p);
    }
    return p;
  }

  invalidate(uri?: vscode.Uri): void {
    if (uri) {
      this.cache.delete(uri.toString());
      this.emitter.fire(uri);
    } else {
      this.cache.clear();
      this.emitter.fire(undefined);
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Maps .agent-notes/files/<rel>.json back to the source file URI so note edits refresh the right badge. */
function sourceUriForNote(noteUri: vscode.Uri): vscode.Uri | undefined {
  const folder = folderFor(noteUri);
  if (!folder) return undefined;
  const rel = toRelPosix(folder.uri.fsPath, noteUri.fsPath);
  const prefix = `${NOTES_DIR_NAME}/files/`;
  if (!rel?.startsWith(prefix) || !rel.endsWith(".json")) return undefined;
  return vscode.Uri.joinPath(folder.uri, ...rel.slice(prefix.length, -5).split("/"));
}

async function pickFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length <= 1) return folders[0];
  return vscode.window.showWorkspaceFolderPick({ placeHolder: "Workspace folder" });
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("Agent Notes");
  const cliSource = context.asAbsolutePath(path.join("dist", "agent-notes.cjs"));
  const decorations = new NoteDecorations();
  context.subscriptions.push(output, decorations, vscode.window.registerFileDecorationProvider(decorations));

  // Keep the committed CLI copy in step with the extension so hooks/MCP pick up fixes without re-running init.
  if (vscode.workspace.getConfiguration("agentNotes").get<boolean>("autoUpdateCli", true)) {
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      const root = f.uri.fsPath;
      if (!isInitialized(root) || installedCliVersion(root) === VERSION) continue;
      try {
        const r = { written: [] as string[], warnings: [] as string[] };
        syncCli(root, cliSource, VERSION, r);
        if (r.written.length) output.appendLine(`[${f.name}] updated ${r.written.join(", ")} to ${VERSION}`);
      } catch (e) {
        output.appendLine(`[${f.name}] CLI sync failed: ${(e as Error).message}`);
      }
    }
  }

  const watcher = vscode.workspace.createFileSystemWatcher("**/*");
  const onFs = (uri: vscode.Uri) => {
    const src = sourceUriForNote(uri);
    decorations.invalidate(src ?? uri);
  };
  context.subscriptions.push(watcher, watcher.onDidChange(onFs), watcher.onDidCreate(onFs), watcher.onDidDelete(onFs));

  context.subscriptions.push(
    vscode.commands.registerCommand("agentNotes.init", async () => {
      const folder = await pickFolder();
      if (!folder) return void vscode.window.showWarningMessage("Agent Notes: open a folder first.");
      const labels: Record<Integration, string> = {
        copilot: "GitHub Copilot (.github/copilot-instructions.md)",
        vscodeMcp: "VS Code MCP server (.vscode/mcp.json) — used by Copilot agent mode",
        claude: "Claude Code (CLAUDE.md, .mcp.json, enforcement hooks in .claude/settings.json)",
        agentsMd: "AGENTS.md (read by most other agents)",
      };
      const picks = await vscode.window.showQuickPick(
        ALL_INTEGRATIONS.map((i) => ({ label: labels[i], id: i, picked: true })),
        { canPickMany: true, title: "Agent Notes: integrations to install" },
      );
      if (!picks) return;
      try {
        const r = install({ root: folder.uri.fsPath, cliSource, version: VERSION, integrations: picks.map((p) => p.id) });
        output.appendLine(`[${folder.name}] init: wrote ${r.written.length ? r.written.join(", ") : "nothing (up to date)"}`);
        for (const w of r.warnings) output.appendLine(`WARNING: ${w}`);
        if (r.warnings.length) output.show(true);
        decorations.invalidate();
        vscode.window.showInformationMessage(
          `Agent Notes initialized (${r.written.length} file(s) written${r.warnings.length ? `, ${r.warnings.length} warning(s)` : ""}). Commit .agent-notes/ to share notes.`,
        );
      } catch (e) {
        vscode.window.showErrorMessage(`Agent Notes init failed: ${(e as Error).message}`);
      }
    }),

    vscode.commands.registerCommand("agentNotes.showNote", async (arg?: vscode.Uri) => {
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      const folder = uri && folderFor(uri);
      if (!uri || !folder) return void vscode.window.showWarningMessage("Agent Notes: no workspace file selected.");
      const rel = toRelPosix(folder.uri.fsPath, uri.fsPath);
      if (!rel) return;
      const store = new NoteStore(folder.uri.fsPath);
      const st = await store.getFileStatusAsync(rel);
      if (!st.note) return void vscode.window.showInformationMessage(`No agent note for ${rel}.`);
      const choice = await vscode.window.showInformationMessage(
        `${rel} [${st.status}]`,
        { modal: true, detail: formatFileNote(st.note) },
        "Open Note File",
      );
      if (choice) await vscode.window.showTextDocument(vscode.Uri.file(store.fileNotePath(rel)));
    }),

    vscode.commands.registerCommand("agentNotes.coverage", async () => {
      const folder = await pickFolder();
      if (!folder) return;
      if (!isInitialized(folder.uri.fsPath)) {
        return void vscode.window.showWarningMessage("Agent Notes is not initialized in this folder. Run 'Agent Notes: Initialize'.");
      }
      const report = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Agent Notes: computing coverage" },
        async () => coverage(new NoteStore(folder.uri.fsPath), loadConfig(folder.uri.fsPath), { limit: 2000 }),
      );
      const t = report.totals;
      const total = t.fresh + t.stale + t.missing;
      const pct = total ? Math.round((t.fresh / total) * 100) : 100;
      const md = [
        `# Agent Notes coverage — ${folder.name}`,
        "",
        `**${pct}%** fresh · ${t.fresh} fresh · ${t.stale} stale · ${t.missing} missing · ${t.orphan} orphaned notes`,
        "",
        ...report.files.map((f) => `- \`${f.status}\` ${f.path}`),
        report.truncated ? "\n_(truncated)_" : "",
      ].join("\n");
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: "markdown", content: md }));
    }),

    vscode.commands.registerCommand("agentNotes.refresh", () => decorations.invalidate()),
  );
}

export function deactivate(): void {}
