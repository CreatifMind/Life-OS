#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLOUD_CONFLICT_ENTRY_RE =
  /(?:\s+\d+(?:\.[^/]+)*|\s+\([^)]*conflict[^)]*\)(?:\.[^/]+)*)$/i;

const ROOT_CACHE_CONFLICT_RE =
  /^(?:\.next(?:\s+\d+|\s+\([^)]*conflict[^)]*\))|tsconfig(?:\s+\d+|\s+\([^)]*conflict[^)]*\))\.tsbuildinfo|next-env(?:\s+\d+|\s+\([^)]*conflict[^)]*\))\.d\.ts)$/i;

export function isCloudConflictName(name) {
  return CLOUD_CONFLICT_ENTRY_RE.test(name);
}

export function isRootCacheConflictName(name) {
  return ROOT_CACHE_CONFLICT_RE.test(name);
}

function removePathSafe(targetPath) {
  fs.rmSync(targetPath, { recursive: true, force: true });
}

function pruneConflictEntriesInDir(dirPath, removed) {
  if (!fs.existsSync(dirPath)) return;

  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (isCloudConflictName(entry.name)) {
      removePathSafe(fullPath);
      removed.push(fullPath);
      continue;
    }
    if (entry.isDirectory()) {
      pruneConflictEntriesInDir(fullPath, removed);
    }
  }
}

function pruneRootCacheConflicts(rootDir, removed, { includeAllTsBuildInfo = false } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const isTsBuildInfo = includeAllTsBuildInfo && entry.name.endsWith(".tsbuildinfo");
    if (isRootCacheConflictName(entry.name) || isTsBuildInfo) {
      const fullPath = path.join(rootDir, entry.name);
      removePathSafe(fullPath);
      removed.push(fullPath);
    }
  }
}

export function markExcludedFromICloud(targetPath, { platform = process.platform, exec = execFileSync } = {}) {
  if (platform !== "darwin") return false;
  if (!fs.existsSync(targetPath)) return false;

  try {
    exec("xattr", ["-w", "com.apple.fileprovider.ignore#P", "1", targetPath], {
      stdio: "ignore",
    });
    return true;
  } catch {
    // Non-fatal on filesystems or environments where xattr is unavailable.
    return false;
  }
}

export function cleanNextCache(rootDir, { mode = "conflicts-only", platform = process.platform, exec = execFileSync } = {}) {
  const nextDir = path.join(rootDir, ".next");
  const removed = [];

  if (mode === "full") {
    if (fs.existsSync(nextDir)) {
      removePathSafe(nextDir);
      removed.push(nextDir);
    }
    pruneRootCacheConflicts(rootDir, removed, { includeAllTsBuildInfo: true });
    return { removed, excludedFromICloud: false };
  }

  pruneRootCacheConflicts(rootDir, removed, { includeAllTsBuildInfo: false });
  pruneConflictEntriesInDir(nextDir, removed);

  if (mode === "prepare") {
    fs.mkdirSync(nextDir, { recursive: true });
  }

  const excludedFromICloud = markExcludedFromICloud(nextDir, { platform, exec });
  return { removed, excludedFromICloud };
}

function parseMode(argv) {
  if (argv.includes("--full")) return "full";
  if (argv.includes("--prepare")) return "prepare";
  return "conflicts-only";
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const mode = parseMode(process.argv.slice(2));
  const rootDir = process.cwd();
  const { removed } = cleanNextCache(rootDir, { mode });

  if (removed.length > 0) {
    const label = mode === "full" ? "Cleaned build cache" : "Removed cloud-sync conflict cache entries";
    console.log(`[next-cache] ${label} (${removed.length}).`);
  }
}
