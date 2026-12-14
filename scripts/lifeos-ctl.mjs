#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const targetScript = path.join(__dirname, "lifeos-ctl.ts");

const candidates = [
  path.join(rootDir, "node_modules", ".bin", "tsx"),
  "/Users/chris/Documents/HQ/node_modules/.bin/tsx",
];

const tsxBin = candidates.find((p) => fs.existsSync(p));
const args = process.argv.slice(2);

const res = tsxBin
  ? spawnSync(tsxBin, [targetScript, ...args], {
      cwd: rootDir,
      stdio: "inherit",
      env: process.env,
    })
  : spawnSync("npx", ["tsx", targetScript, ...args], {
      cwd: rootDir,
      stdio: "inherit",
      env: process.env,
    });

if (res.error) {
  console.error(JSON.stringify({ ok: false, error: res.error.message }));
  process.exit(1);
}
process.exit(res.status ?? 1);
