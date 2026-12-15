import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  cleanNextCache,
  isCloudConflictName,
  isRootCacheConflictName,
} from "../scripts/clean-next-cache.mjs";

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "life-os-next-cache-"));
}

function writeFile(root, relPath, content = "") {
  const fullPath = path.join(root, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

test("conflict name matchers identify cloud duplicates without matching legitimate cache files", () => {
  assert.equal(isCloudConflictName("validator 2.ts"), true);
  assert.equal(isCloudConflictName("routes 2.d.ts"), true);
  assert.equal(isCloudConflictName("app 2"), true);
  assert.equal(isCloudConflictName("page (Chris's conflicted copy 2026-12-15).ts"), true);

  assert.equal(isCloudConflictName("validator.ts"), false);
  assert.equal(isCloudConflictName("routes.d.ts"), false);
  assert.equal(isCloudConflictName("chunk-123.js"), false);
  assert.equal(isCloudConflictName("page.js.map"), false);

  assert.equal(isRootCacheConflictName(".next 2"), true);
  assert.equal(isRootCacheConflictName(".next (conflicted copy)"), true);
  assert.equal(isRootCacheConflictName("tsconfig 2.tsbuildinfo"), true);
  assert.equal(isRootCacheConflictName("next-env 2.d.ts"), true);

  assert.equal(isRootCacheConflictName(".next"), false);
  assert.equal(isRootCacheConflictName("tsconfig.tsbuildinfo"), false);
  assert.equal(isRootCacheConflictName("next-env.d.ts"), false);
  assert.equal(isRootCacheConflictName("README 2.md"), false);
});

test("conflicts-only mode removes duplicate sync artifacts while preserving healthy cache and source files", () => {
  const root = makeTempProject();
  try {
    writeFile(root, "app/page.tsx", "export default function Page() { return null; }");
    writeFile(root, "next-env.d.ts", "/// <reference types=\"next\" />");
    writeFile(root, "tsconfig.tsbuildinfo", "{}");
    writeFile(root, "README 2.md", "keep non-cache files");

    writeFile(root, ".next/types/validator.ts", "export {};");
    writeFile(root, ".next/types/validator 2.ts", "broken");
    writeFile(root, ".next/types/app/page.ts", "export {};");
    writeFile(root, ".next/types/app/page 2.ts", "broken");
    writeFile(root, ".next/types/app 2/page.ts", "broken");
    writeFile(root, ".next/types/routes (conflicted copy).d.ts", "broken");
    writeFile(root, ".next 2/types/validator.ts", "broken");
    writeFile(root, "tsconfig 2.tsbuildinfo", "broken");
    writeFile(root, "next-env 2.d.ts", "broken");

    const xattrCalls = [];
    const result = cleanNextCache(root, {
      mode: "conflicts-only",
      platform: "darwin",
      exec: (cmd, args) => xattrCalls.push([cmd, args]),
    });

    assert.equal(result.excludedFromICloud, true);
    assert.equal(xattrCalls.length, 1);
    assert.deepEqual(xattrCalls[0], [
      "xattr",
      ["-w", "com.apple.fileprovider.ignore#P", "1", path.join(root, ".next")],
    ]);

    // Healthy files preserved
    assert.equal(fs.existsSync(path.join(root, "app/page.tsx")), true);
    assert.equal(fs.existsSync(path.join(root, "next-env.d.ts")), true);
    assert.equal(fs.existsSync(path.join(root, "tsconfig.tsbuildinfo")), true);
    assert.equal(fs.existsSync(path.join(root, "README 2.md")), true);
    assert.equal(fs.existsSync(path.join(root, ".next/types/validator.ts")), true);
    assert.equal(fs.existsSync(path.join(root, ".next/types/app/page.ts")), true);

    // Conflict files removed
    assert.equal(fs.existsSync(path.join(root, ".next/types/validator 2.ts")), false);
    assert.equal(fs.existsSync(path.join(root, ".next/types/app/page 2.ts")), false);
    assert.equal(fs.existsSync(path.join(root, ".next/types/app 2")), false);
    assert.equal(fs.existsSync(path.join(root, ".next/types/routes (conflicted copy).d.ts")), false);
    assert.equal(fs.existsSync(path.join(root, ".next 2")), false);
    assert.equal(fs.existsSync(path.join(root, "tsconfig 2.tsbuildinfo")), false);
    assert.equal(fs.existsSync(path.join(root, "next-env 2.d.ts")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prepare mode creates .next and skips xattr on non-macOS platforms", () => {
  const root = makeTempProject();
  try {
    let execCalled = false;
    const result = cleanNextCache(root, {
      mode: "prepare",
      platform: "linux",
      exec: () => {
        execCalled = true;
      },
    });

    assert.equal(fs.existsSync(path.join(root, ".next")), true);
    assert.equal(result.excludedFromICloud, false);
    assert.equal(execCalled, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("full mode deletes .next and tsbuildinfo while leaving project source intact", () => {
  const root = makeTempProject();
  try {
    writeFile(root, "app/page.tsx", "export default function Page() { return null; }");
    writeFile(root, "next-env.d.ts", "/// <reference types=\"next\" />");
    writeFile(root, "tsconfig.json", "{}");
    writeFile(root, ".next/types/validator.ts", "export {};");
    writeFile(root, ".next 2/types/validator.ts", "broken");
    writeFile(root, "tsconfig.tsbuildinfo", "{}");
    writeFile(root, "tsconfig 2.tsbuildinfo", "{}");
    writeFile(root, "next-env 2.d.ts", "broken");

    const result = cleanNextCache(root, { mode: "full", platform: "darwin" });

    assert.equal(result.excludedFromICloud, false);
    assert.equal(fs.existsSync(path.join(root, ".next")), false);
    assert.equal(fs.existsSync(path.join(root, ".next 2")), false);
    assert.equal(fs.existsSync(path.join(root, "tsconfig.tsbuildinfo")), false);
    assert.equal(fs.existsSync(path.join(root, "tsconfig 2.tsbuildinfo")), false);
    assert.equal(fs.existsSync(path.join(root, "next-env 2.d.ts")), false);

    assert.equal(fs.existsSync(path.join(root, "app/page.tsx")), true);
    assert.equal(fs.existsSync(path.join(root, "next-env.d.ts")), true);
    assert.equal(fs.existsSync(path.join(root, "tsconfig.json")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
