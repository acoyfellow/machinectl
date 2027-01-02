import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

const esbuildCandidates = [
  resolve(process.cwd(), "node_modules/.bin/esbuild"),
];

const esbuildBin = esbuildCandidates.find((candidate) => existsSync(candidate));
const runner = esbuildBin ?? (process.platform === "win32" ? "npx.cmd" : "npx");
const prefixArgs = esbuildBin ? [] : ["--yes", "esbuild"];

mkdirSync(resolve(process.cwd(), "dist"), { recursive: true });
const outFile = resolve(process.cwd(), "dist/machinectl.mjs");

execFileSync(
  runner,
  [
    ...prefixArgs,
    "src/index.ts",
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--target=node20",
    "--banner:js=import { createRequire as __mcCreateRequire } from 'node:module'; const require = __mcCreateRequire(import.meta.url);",
    `--outfile=${outFile}`,
  ],
  { stdio: "inherit" },
);

chmodSync(outFile, 0o755);
execFileSync(process.execPath, [outFile, "--self-check"], { stdio: "inherit" });
const sizeKb = Math.round(statSync(outFile).size / 1024);
console.log(`[bundle] built self-contained ${outFile} (${sizeKb} KiB)`);
