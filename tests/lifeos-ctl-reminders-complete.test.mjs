import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const dbState = {
  appSettings: new Map(),
  writes: [],
  failReads: false,
  failWrites: false,
};
globalThis.__testLifeosCtlRemindersState = dbState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pg') {
      return { url: 'test-stub://pg', shortCircuit: true };
    }
    if (specifier === '../lib/caldav' || specifier === '@/lib/caldav') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/caldav.ts')).href, shortCircuit: true };
    }
    if (
      specifier === '../lib/db' ||
      specifier === '@/lib/db' ||
      (specifier === './db' && context.parentURL?.includes('/lib/'))
    ) {
      return { url: pathToFileURL(path.join(rootDir, 'lib/db.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/types' || specifier === './types') {
      return { url: 'test-stub://types', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source: `
          export const CalendarEvent = undefined;
          export const ReminderTask = undefined;
          export const DailyBriefing = undefined;
          export const EmailThread = undefined;
          export const ConnectedGmailAccount = undefined;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://pg') {
      return {
        format: 'module',
        source: `
          class FakePool {
            async query(sql, params = []) {
              const state = globalThis.__testLifeosCtlRemindersState;
              const trimmed = String(sql).trim().toUpperCase();
              if (trimmed.startsWith('SELECT VALUE FROM APP_SETTINGS')) {
                if (state.failReads) {
                  throw new Error('simulated db read failure');
                }
                const key = params[0];
                if (!state.appSettings.has(key)) return { rows: [] };
                return { rows: [{ value: state.appSettings.get(key) }] };
              }
              if (trimmed.startsWith('INSERT INTO APP_SETTINGS')) {
                if (state.failWrites) {
                  throw new Error('simulated db write failure');
                }
                const [key, value] = params;
                state.writes.push(key);
                state.appSettings.set(key, value);
                return { rows: [], rowCount: 1 };
              }
              return { rows: [] };
            }
          }
          export default { Pool: FakePool };
          export { FakePool as Pool };
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const caldav = await import('../lib/caldav.ts');
const cli = await import('../scripts/lifeos-ctl.ts');

const originalDatabaseUrl = process.env.DATABASE_URL;

function resetState() {
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/lifeos_test';
  dbState.appSettings.clear();
  dbState.writes = [];
  dbState.failReads = false;
  dbState.failWrites = false;
}

test.beforeEach(() => {
  resetState();
});

test.afterEach(() => {
  resetState();
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

test('parseCompleteReminderArgs accepts --uid or positional uid, trims whitespace, and rejects missing/blank input', () => {
  assert.deepEqual(cli.parseCompleteReminderArgs(['--uid', '  rem-123  ']), {
    uid: 'rem-123',
  });
  assert.deepEqual(cli.parseCompleteReminderArgs(['  rem-456  ']), {
    uid: 'rem-456',
  });

  for (const badArgs of [[], ['--uid'], ['--uid', '   '], ['   '], ['--other', 'rem-1']]) {
    assert.throws(
      () => cli.parseCompleteReminderArgs(badArgs),
      /Usage: reminders complete --uid <uid>/
    );
  }
});

test('completeReminder rejects with a clear error when UID does not match any synced or pending reminder', async () => {
  const synced = [
    { id: 'rem-1', uid: 'rem-1', title: 'Buy groceries', isCompleted: false },
  ];
  const pending = [
    { id: 'lifeos-2', uid: 'lifeos-2', title: 'Call dentist', isCompleted: false },
  ];
  dbState.appSettings.set('SYNCED_REMINDERS', JSON.stringify(synced));
  dbState.appSettings.set('PENDING_REMINDERS', JSON.stringify(pending));

  await assert.rejects(
    () => cli.completeReminder('nonexistent-uid'),
    /Reminder not found for uid "nonexistent-uid"/
  );

  assert.deepEqual(dbState.writes, [], 'No DB writes should occur when UID does not match');
  assert.deepEqual(JSON.parse(dbState.appSettings.get('SYNCED_REMINDERS')), synced);
  assert.deepEqual(JSON.parse(dbState.appSettings.get('PENDING_REMINDERS')), pending);
});

test('completeReminder completes a matching synced reminder (by uid or id) and removes mirrored pending entry', async () => {
  dbState.appSettings.set(
    'SYNCED_REMINDERS',
    JSON.stringify([
      { id: 'id-only-1', title: 'Submit report', isCompleted: false },
      { id: 'rem-2', uid: 'uid-2', title: 'Pay electricity bill', isCompleted: false },
    ])
  );
  dbState.appSettings.set(
    'PENDING_REMINDERS',
    JSON.stringify([
      { id: 'uid-2', uid: 'uid-2', title: 'Pay electricity bill', isCompleted: false },
      { id: 'lifeos-3', uid: 'lifeos-3', title: 'Keep me', isCompleted: false },
    ])
  );

  const resByUid = await cli.completeReminder('  uid-2  ');
  assert.deepEqual(resByUid, { ok: true, uid: 'uid-2' });

  const afterUid = JSON.parse(dbState.appSettings.get('SYNCED_REMINDERS'));
  assert.equal(afterUid[0].isCompleted, false);
  assert.equal(afterUid[1].isCompleted, true);
  assert.ok(afterUid[1].completedAt);

  const remainingPending = JSON.parse(dbState.appSettings.get('PENDING_REMINDERS'));
  assert.deepEqual(
    remainingPending.map((r) => r.uid),
    ['lifeos-3']
  );

  const resById = await cli.completeReminder('id-only-1');
  assert.deepEqual(resById, { ok: true, uid: 'id-only-1' });
  const afterId = JSON.parse(dbState.appSettings.get('SYNCED_REMINDERS'));
  assert.equal(afterId[0].isCompleted, true);
});

test('completeReminder succeeds when UID matches a pending-only reminder', async () => {
  dbState.appSettings.set('SYNCED_REMINDERS', JSON.stringify([]));
  dbState.appSettings.set(
    'PENDING_REMINDERS',
    JSON.stringify([
      { id: 'lifeos-pending-1', uid: 'lifeos-pending-1', title: 'Book flights', isCompleted: false },
    ])
  );

  const result = await cli.completeReminder('lifeos-pending-1');
  assert.deepEqual(result, { ok: true, uid: 'lifeos-pending-1' });
  assert.deepEqual(JSON.parse(dbState.appSettings.get('PENDING_REMINDERS')), []);
});

test('markAppleReminderComplete returns boolean reflecting whether reminder was updated', async () => {
  dbState.appSettings.set(
    'SYNCED_REMINDERS',
    JSON.stringify([
      { id: 'rem-10', uid: 'rem-10', title: 'Renew passport', isCompleted: false },
    ])
  );

  assert.equal(await caldav.markAppleReminderComplete('missing-id', true), false);
  assert.equal(await caldav.markAppleReminderComplete('rem-10', true), true);
});

test('completeReminder propagates database read and write failures', async () => {
  dbState.failReads = true;
  await assert.rejects(
    () => cli.completeReminder('rem-1'),
    /simulated db read failure/
  );

  dbState.failReads = false;
  dbState.failWrites = true;
  dbState.appSettings.set(
    'SYNCED_REMINDERS',
    JSON.stringify([{ id: 'rem-1', uid: 'rem-1', title: 'File taxes', isCompleted: false }])
  );
  await assert.rejects(
    () => cli.completeReminder('rem-1'),
    /simulated db write failure/
  );
});
