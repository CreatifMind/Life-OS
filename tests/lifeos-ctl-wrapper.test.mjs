import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildInvocation, resolveTsxBin } from '../scripts/lifeos-ctl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const wrapperPath = path.join(rootDir, 'scripts', 'lifeos-ctl.mjs');

test('scripts/lifeos-ctl.mjs has no hardcoded user or external project paths', () => {
  const source = fs.readFileSync(wrapperPath, 'utf8');
  assert.doesNotMatch(source, /\/Users\//);
  assert.doesNotMatch(source, /\/HQ\/node_modules/);
});

test('resolveTsxBin checks TSX_BIN, local node_modules, then PATH, and returns null if absent', () => {
  const existing = new Set([
    '/custom/bin/tsx',
    '/repo/node_modules/.bin/tsx',
    '/usr/local/bin/tsx',
  ]);
  const fileExists = (p) => existing.has(p);

  assert.equal(
    resolveTsxBin({
      rootDir: '/repo',
      env: { TSX_BIN: '  /custom/bin/tsx  ', PATH: '/usr/local/bin' },
      platform: 'darwin',
      fileExists,
    }),
    '/custom/bin/tsx'
  );

  assert.equal(
    resolveTsxBin({
      rootDir: '/repo',
      env: { TSX_BIN: '/missing/tsx', PATH: '/usr/local/bin' },
      platform: 'darwin',
      fileExists,
    }),
    '/repo/node_modules/.bin/tsx'
  );

  assert.equal(
    resolveTsxBin({
      rootDir: '/other-repo',
      env: { PATH: '/opt/bin:/usr/local/bin' },
      platform: 'darwin',
      fileExists,
    }),
    '/usr/local/bin/tsx'
  );

  assert.equal(
    resolveTsxBin({
      rootDir: '/other-repo',
      env: { PATH: '/opt/bin' },
      platform: 'darwin',
      fileExists,
    }),
    null
  );
});

test('buildInvocation uses resolved tsx binary or falls back to npx --yes tsx across platforms', () => {
  assert.deepEqual(
    buildInvocation(['reminders', 'complete', '--uid', 'abc'], {
      rootDir: '/repo',
      targetScript: '/repo/scripts/lifeos-ctl.ts',
      env: {},
      platform: 'darwin',
      fileExists: (p) => p === '/repo/node_modules/.bin/tsx',
    }),
    {
      command: '/repo/node_modules/.bin/tsx',
      args: ['/repo/scripts/lifeos-ctl.ts', 'reminders', 'complete', '--uid', 'abc'],
    }
  );

  assert.deepEqual(
    buildInvocation(['--help'], {
      rootDir: '/repo',
      targetScript: '/repo/scripts/lifeos-ctl.ts',
      env: {},
      platform: 'darwin',
      fileExists: () => false,
    }),
    {
      command: 'npx',
      args: ['--yes', 'tsx', '/repo/scripts/lifeos-ctl.ts', '--help'],
    }
  );

  assert.deepEqual(
    buildInvocation(['--help'], {
      rootDir: 'C:\\repo',
      targetScript: 'C:\\repo\\scripts\\lifeos-ctl.ts',
      env: {},
      platform: 'win32',
      fileExists: (p) => p === 'C:\\repo\\node_modules\\.bin\\tsx.cmd',
    }),
    {
      command: 'C:\\repo\\node_modules\\.bin\\tsx.cmd',
      args: ['C:\\repo\\scripts\\lifeos-ctl.ts', '--help'],
    }
  );

  assert.deepEqual(
    buildInvocation(['--help'], {
      rootDir: 'C:\\repo',
      targetScript: 'C:\\repo\\scripts\\lifeos-ctl.ts',
      env: {},
      platform: 'win32',
      fileExists: () => false,
    }),
    {
      command: 'npx.cmd',
      args: ['--yes', 'tsx', 'C:\\repo\\scripts\\lifeos-ctl.ts', '--help'],
    }
  );
});

test('lifeos-ctl.mjs forwards args and exit status when invoked via TSX_BIN', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifeos-ctl-test-'));
  const fakeTsx = path.join(tempDir, 'fake-tsx.mjs');
  fs.writeFileSync(
    fakeTsx,
    [
      '#!/usr/bin/env node',
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));',
      'process.exit(0);',
    ].join('\n'),
    { mode: 0o755 }
  );

  try {
    const res = spawnSync(process.execPath, [wrapperPath, 'gmail', 'search', '--query', 'test'], {
      env: { ...process.env, TSX_BIN: fakeTsx },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed.argv, [
      path.join(rootDir, 'scripts', 'lifeos-ctl.ts'),
      'gmail',
      'search',
      '--query',
      'test',
    ]);
    assert.equal(fs.realpathSync(parsed.cwd), fs.realpathSync(rootDir));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
