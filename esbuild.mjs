import { build, context } from "esbuild";
import { readFileSync, readdirSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const watch = process.argv.includes("--watch");
const tests = process.argv.includes("--tests");

const common = {
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  sourcemap: true,
  define: { __AGENT_NOTES_VERSION__: JSON.stringify(pkg.version) },
  logLevel: "info",
};

const configs = tests
  ? [{
      ...common,
      entryPoints: readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`),
      outdir: "dist-test",
      external: ["vscode"],
    }]
  : [
      { ...common, entryPoints: ["src/extension/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] },
      // Self-contained: copied verbatim into <repo>/.agent-notes/bin so agents work without the extension installed.
      { ...common, entryPoints: ["src/cli.ts"], outfile: "dist/agent-notes.cjs", sourcemap: false, minify: true, legalComments: "eof", banner: { js: "#!/usr/bin/env node" } },
    ];

if (watch) {
  for (const c of configs) await (await context(c)).watch();
} else {
  await Promise.all(configs.map((c) => build(c)));
}
