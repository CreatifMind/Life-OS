#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const targetScript = path.join(__dirname, "lifeos-ctl.ts");

function defaultFileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveTsxBin({
  rootDir: resolvedRootDir = rootDir,
  env = process.env,
  platform = process.platform,
  fileExists = defaultFileExists,
} = {}) {
  const binName = platform === "win32" ? "tsx.cmd" : "tsx";
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const candidates = [];

  const envTsx = env.TSX_BIN?.trim();
  if (envTsx) {
    candidates.push(envTsx);
  }

  candidates.push(pathImpl.join(resolvedRootDir, "node_modules", ".bin", binName));

  const pathEntries = (env.PATH ?? "").split(pathDelimiter).filter(Boolean);
  for (const dir of pathEntries) {
    candidates.push(pathImpl.join(dir, binName));
  }

  return candidates.find((candidate) => fileExists(candidate)) ?? null;
}

export function buildInvocation(args, options = {}) {
  const platform = options.platform ?? process.platform;
  const scriptPath = options.targetScript ?? targetScript;
  const tsxBin = resolveTsxBin(options);
  if (tsxBin) {
    return { command: tsxBin, args: [scriptPath, ...args] };
  }
  const npxBin = platform === "win32" ? "npx.cmd" : "npx";
  return { command: npxBin, args: ["--yes", "tsx", scriptPath, ...args] };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  }
})();

if (isMain) {
  const { command, args } = buildInvocation(process.argv.slice(2));
  const res = spawnSync(command, args, {
    cwd: rootDir,
    stdio: "inherit",
    env: process.env,
  });

  if (res.error) {
    console.error(JSON.stringify({ ok: false, error: res.error.message }));
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}
