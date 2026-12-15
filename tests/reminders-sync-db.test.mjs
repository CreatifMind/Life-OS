import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const dbState = {
  appSettings: new Map(),
  failSelect: null,
  failWrite: null,
  queries: [],
};
globalThis.__testPgState = dbState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pg') {
      return { url: 'test-stub://pg', shortCircuit: true };
    }
    if (specifier === 'next/server') {
      return { url: 'test-stub://next-server', shortCircuit: true };
    }
    if (specifier === '@/lib/db' || (specifier === './db' && context.parentURL?.includes('/lib/'))) {
      return { url: pathToFileURL(path.join(rootDir, 'lib/db.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/auth') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/auth.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/gmail') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/gmail.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/caldav') {
      return { url: 'test-stub://caldav', shortCircuit: true };
    }
    if (specifier === '@/lib/types' || specifier === './types') {
      return { url: 'test-stub://types', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test-stub://next-server') {
      const serverPath = JSON.stringify(path.join(rootDir, 'node_modules/next/server.js'));
      return {
        format: 'module',
        source: `
          import { createRequire } from 'node:module';
          const req = createRequire(${serverPath});
          const nextServer = req(${serverPath});
          export const NextRequest = nextServer.NextRequest;
          export const NextResponse = nextServer.NextResponse;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source: `
          export const DailyBriefing = undefined;
          export const ReminderTask = undefined;
          export const EmailThread = undefined;
          export const ConnectedGmailAccount = undefined;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://caldav') {
      return {
        format: 'module',
        source: `
          export async function fetchLiveReminders() { return []; }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://pg') {
      return {
        format: 'module',
        source: `
          class FakePool {
            constructor(config) {
              this.config = config;
            }
            async query(sql, params = []) {
              const state = globalThis.__testPgState;
              state.queries.push({ sql, params });
              const trimmed = String(sql).trim().toUpperCase();
              if (trimmed.startsWith('SELECT VALUE FROM APP_SETTINGS')) {
                if (state.failSelect) throw state.failSelect;
                const key = params[0];
                if (!state.appSettings.has(key)) return { rows: [] };
                return { rows: [{ value: state.appSettings.get(key) }] };
              }
              if (trimmed.startsWith('INSERT INTO APP_SETTINGS')) {
                if (state.failWrite) throw state.failWrite;
                const [key, value] = params;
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

const { NextRequest } = await import('next/server');
const db = await import('../lib/db.ts');
const gmail = await import('../lib/gmail.ts');
const remindersSyncRoute = await import('../app/api/reminders/sync/route.ts');
const remindersRoute = await import('../app/api/reminders/route.ts');
const gmailAccountsRoute = await import('../app/api/gmail/accounts/route.ts');

const originalEnv = { ...process.env };

function resetTestState() {
  for (const key of ['NODE_ENV', 'DATABASE_URL', 'SYNC_SECRET', 'DASHBOARD_PASSWORD']) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/lifeos_test';
  process.env.SYNC_SECRET = 'test-sync-secret';
  dbState.appSettings.clear();
  dbState.failSelect = null;
  dbState.failWrite = null;
  dbState.queries.length = 0;
}

test.beforeEach(() => {
  resetTestState();
});

test.afterEach(() => {
  resetTestState();
});

function makeSyncPost(body) {
  return new NextRequest('https://app.example.com/api/reminders/sync', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer test-sync-secret',
    },
    body: JSON.stringify(body),
  });
}

test('POST /api/reminders/sync replaces same-title entries with still-pending Life OS edits', async () => {
  const editedTask = await db.addPendingReminder({
    title: 'Buy milk',
    replaceTitle: 'Buy milk',
    listName: 'Groceries',
    dueDate: '2026-12-20T10:00:00.000Z',
    notes: 'Oat milk preferred',
  });

  const res = await remindersSyncRoute.POST(
    makeSyncPost({
      reminders: [
        {
          title: 'Buy milk',
          listName: 'Reminders',
          dueDate: '2026-12-11T09:00:00.000Z',
          notes: 'Old note',
        },
        {
          title: 'Pay rent',
          listName: 'Reminders',
        },
      ],
    })
  );

  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.success, true);
  assert.equal(payload.syncedReminders.length, 2);

  const buyMilkEntries = payload.syncedReminders.filter(
    r => r.title.toLowerCase() === 'buy milk'
  );
  assert.equal(buyMilkEntries.length, 1);
  assert.equal(buyMilkEntries[0].uid, editedTask.uid);
  assert.equal(buyMilkEntries[0].dueDate, '2026-12-20T10:00:00.000Z');
  assert.equal(buyMilkEntries[0].notes, 'Oat milk preferred');
  assert.equal(buyMilkEntries[0].listName, 'Groceries');
});

test('POST /api/reminders/sync replaces matching replaceTitle entries on pending rename without duplicates', async () => {
  const renamedTask = await db.addPendingReminder({
    title: 'Buy oat milk',
    replaceTitle: 'Buy milk',
    listName: 'Groceries',
    dueDate: '2026-12-21T10:00:00.000Z',
  });

  // Case 1: Apple Reminders still has only the old title
  const res1 = await remindersSyncRoute.POST(
    makeSyncPost({
      reminders: [
        { title: 'Buy milk', listName: 'Reminders', dueDate: '2026-12-11T09:00:00.000Z' },
        { title: 'Walk dog', listName: 'Reminders' },
      ],
    })
  );
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.syncedReminders.length, 2);
  assert.equal(
    body1.syncedReminders.some(r => r.title.toLowerCase() === 'buy milk'),
    false,
    'Old pre-rename title must be replaced, not duplicated'
  );
  assert.equal(body1.syncedReminders[0].uid, renamedTask.uid);
  assert.equal(body1.syncedReminders[0].title, 'Buy oat milk');
  assert.equal(body1.syncedReminders[1].title, 'Walk dog');

  // Case 2: Incoming payload has BOTH old replaceTitle and new title
  const res2 = await remindersSyncRoute.POST(
    makeSyncPost({
      reminders: [
        { title: 'Buy milk', listName: 'Reminders' },
        { title: 'Buy oat milk', listName: 'Reminders', notes: 'Stale Apple copy' },
        { title: 'Walk dog', listName: 'Reminders' },
      ],
    })
  );
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.syncedReminders.length, 2);
  assert.equal(body2.syncedReminders[0].uid, renamedTask.uid);
  assert.equal(body2.syncedReminders[0].title, 'Buy oat milk');
  assert.equal(body2.syncedReminders[0].listName, 'Groceries');
});

test('POST /api/reminders/sync preserves new pending reminders, respects createdPendingUids, and keeps completed history', async () => {
  const newPending = await db.addPendingReminder({
    title: 'Call dentist',
    listName: 'Personal',
  });
  const syncedPending = await db.addPendingReminder({
    title: 'Submit tax form',
    replaceTitle: 'Submit tax form',
    dueDate: '2026-12-25T10:00:00.000Z',
  });

  const res = await remindersSyncRoute.POST(
    makeSyncPost({
      createdPendingUids: [syncedPending.uid],
      reminders: [
        { title: 'Submit tax form', listName: 'Work', dueDate: '2026-12-26T10:00:00.000Z' },
        { title: 'Call dentist', listName: 'Personal', isCompleted: true },
      ],
    })
  );

  assert.equal(res.status, 200);
  const body = await res.json();
  // Should contain: newPending (open), Submit tax form (Apple's cleared version), Call dentist (completed)
  assert.equal(body.syncedReminders.length, 3);
  assert.equal(body.syncedReminders[0].uid, newPending.uid);
  assert.equal(body.syncedReminders[0].isCompleted, false);

  const taxTask = body.syncedReminders.find(r => r.title === 'Submit tax form');
  assert.equal(taxTask.dueDate, '2026-12-26T10:00:00.000Z');
  assert.equal(taxTask.listName, 'Work');

  const completedDentist = body.syncedReminders.find(
    r => r.title === 'Call dentist' && r.isCompleted
  );
  assert.ok(completedDentist, 'Completed reminder with same title should not be overwritten');
});

test('saveAppSetting rethrows DB write errors by default and allows opt-out for best-effort writes', async () => {
  // Missing DATABASE_URL throws by default
  delete process.env.DATABASE_URL;
  await assert.rejects(
    () => db.saveAppSetting('TEST_KEY', 'value'),
    /Database connection is not configured/
  );
  await assert.doesNotReject(() =>
    db.saveAppSetting('TEST_KEY', 'value', { throwOnError: false })
  );

  // Query error throws by default
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/lifeos_test';
  dbState.failWrite = new Error('relation "app_settings" does not exist');

  await assert.rejects(
    () => db.saveAppSetting('TEST_KEY', 'value'),
    /Failed to save TEST_KEY to database: relation "app_settings" does not exist/
  );
  await assert.doesNotReject(() =>
    db.saveAppSetting('TEST_KEY', 'value', { throwOnError: false })
  );
});

test('mutating endpoints surface HTTP 500 when DB writes fail while read cleanup stays resilient', async () => {
  // Seed initial synced reminder and google account before injecting write failure
  await db.saveSyncedReminders([
    {
      id: 'task-1',
      uid: 'task-1',
      title: 'Existing task',
      listName: 'Reminders',
      isCompleted: false,
      priority: 0,
    },
  ]);
  await db.saveAppSetting(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'bad-entry', refreshToken: 'x' },
      { email: 'user@example.com', refreshToken: 'tok-1', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  dbState.failWrite = new Error('disk full / write rejected');

  // Read path with opportunistic cleanup must NOT throw when cleanup write fails
  const accounts = await gmail.getConnectedGoogleAccounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].email, 'user@example.com');

  // POST /api/reminders -> 500
  const postRes = await remindersRoute.POST(
    new Request('https://app.example.com/api/reminders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'New task' }),
    })
  );
  assert.equal(postRes.status, 500);
  const postJson = await postRes.json();
  assert.equal(postJson.success, false);
  assert.match(postJson.error, /Failed to save PENDING_REMINDERS/);

  // PUT /api/reminders -> 500
  const putRes = await remindersRoute.PUT(
    new Request('https://app.example.com/api/reminders', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ oldTitle: 'Existing task', title: 'Renamed task' }),
    })
  );
  assert.equal(putRes.status, 500);

  // PATCH /api/reminders -> 500
  const patchRes = await remindersRoute.PATCH(
    new Request('https://app.example.com/api/reminders', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uid: 'task-1', isCompleted: true, title: 'Existing task' }),
    })
  );
  assert.equal(patchRes.status, 500);

  // POST /api/reminders/sync -> 500
  const syncRes = await remindersSyncRoute.POST(
    makeSyncPost({ reminders: [{ title: 'Apple task' }] })
  );
  assert.equal(syncRes.status, 500);
  const syncJson = await syncRes.json();
  assert.equal(syncJson.success, false);
  assert.match(syncJson.error, /Failed to save SYNCED_REMINDERS/);

  // DELETE /api/gmail/accounts -> 500
  const deleteAccountRes = await gmailAccountsRoute.DELETE(
    new NextRequest('https://app.example.com/api/gmail/accounts', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com' }),
    })
  );
  assert.equal(deleteAccountRes.status, 500);
});

test('scripts/init-db.mjs defines CREATE TABLE IF NOT EXISTS app_settings', () => {
  const initDbPath = path.join(rootDir, 'scripts/init-db.mjs');
  const source = fs.readFileSync(initDbPath, 'utf8');
  assert.match(source, /CREATE TABLE IF NOT EXISTS app_settings\s*\(/i);
  assert.match(source, /key\s+TEXT\s+PRIMARY KEY/i);
  assert.match(source, /value\s+TEXT\s+NOT NULL/i);
  assert.match(source, /updated_at\s+TIMESTAMPTZ/i);
});

test('completeSyncedReminderByTitleDetailed prefers exact open match and leaves partial matches & pending items untouched', async () => {
  await db.saveSyncedReminders([
    { id: 'r-done', uid: 'r-done', title: 'Pay rent', listName: 'Home', isCompleted: true },
    { id: 'r-exact', uid: 'r-exact', title: 'Pay rent', listName: 'Home', isCompleted: false },
    { id: 'r-partial', uid: 'r-partial', title: 'Pay rent deposit', listName: 'Home', isCompleted: false },
  ]);
  await db.saveAppSetting(
    'PENDING_REMINDERS',
    JSON.stringify([
      { id: 'r-partial', uid: 'r-partial', title: 'Pay rent deposit', listName: 'Home', isCompleted: false },
    ])
  );

  const result = await db.completeSyncedReminderByTitleDetailed('Pay rent');
  assert.equal(result.status, 'completed');
  assert.equal(result.matchedBy, 'exact');
  assert.equal(result.matchedTitle, 'Pay rent');

  const synced = await db.getSyncedReminders();
  assert.equal(synced.find(r => r.uid === 'r-exact')?.isCompleted, true);
  assert.equal(synced.find(r => r.uid === 'r-partial')?.isCompleted, false);

  const pending = await db.getPendingReminders();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].uid, 'r-partial');
});

test('completeSyncedReminderByTitleDetailed refuses to complete anything when multiple open reminders match', async () => {
  await db.saveSyncedReminders([
    { id: 'r-1', uid: 'r-1', title: 'Submit Q4 report', listName: 'Work', isCompleted: false },
    { id: 'r-2', uid: 'r-2', title: 'Review Q4 report', listName: 'Work', isCompleted: false },
  ]);
  await db.saveAppSetting(
    'PENDING_REMINDERS',
    JSON.stringify([
      { id: 'r-2', uid: 'r-2', title: 'Review Q4 report', listName: 'Work', isCompleted: false },
    ])
  );

  const detailed = await db.completeSyncedReminderByTitleDetailed('Q4 report');
  assert.equal(detailed.status, 'ambiguous');
  assert.equal(detailed.matchCount, 2);
  assert.deepEqual(
    detailed.matches.map(m => m.title),
    ['Submit Q4 report', 'Review Q4 report']
  );

  const boolResult = await db.completeSyncedReminderByTitle('Q4 report');
  assert.equal(boolResult, false);

  const synced = await db.getSyncedReminders();
  assert.equal(synced.every(r => !r.isCompleted), true, 'No reminder may be completed on ambiguous match');
  const pending = await db.getPendingReminders();
  assert.equal(pending.length, 1, 'Pending reminders must remain untouched on ambiguous match');
});

test('completeSyncedReminderByTitleDetailed refuses duplicate exact titles unless disambiguated by listName', async () => {
  await db.saveSyncedReminders([
    { id: 'r-work', uid: 'r-work', title: 'Call John', listName: 'Work', isCompleted: false },
    { id: 'r-personal', uid: 'r-personal', title: 'Call John', listName: 'Personal', isCompleted: false },
  ]);
  await db.saveAppSetting(
    'PENDING_REMINDERS',
    JSON.stringify([
      { id: 'r-personal', uid: 'r-personal', title: 'Call John', listName: 'Personal', isCompleted: false },
    ])
  );

  const ambiguous = await db.completeSyncedReminderByTitleDetailed('Call John');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.matchCount, 2);

  const disambiguated = await db.completeSyncedReminderByTitleDetailed('Call John', { listName: 'Work' });
  assert.equal(disambiguated.status, 'completed');
  assert.equal(disambiguated.matchedBy, 'exact');
  assert.equal(disambiguated.task?.uid, 'r-work');

  const synced = await db.getSyncedReminders();
  assert.equal(synced.find(r => r.uid === 'r-work')?.isCompleted, true);
  assert.equal(synced.find(r => r.uid === 'r-personal')?.isCompleted, false);

  const pending = await db.getPendingReminders();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].uid, 'r-personal');
});

test('completeSyncedReminderByTitleDetailed completes unique partial match, deduplicates mirrored pending reminders, and handles pending-only reminders safely', async () => {
  // 1) Mirrored pending reminder added via addPendingReminder is treated as a single reminder, not ambiguous
  const added = await db.addPendingReminder({ title: 'Renew passport', listName: 'Errands' });
  const mirroredRes = await db.completeSyncedReminderByTitleDetailed('passport');
  assert.equal(mirroredRes.status, 'completed');
  assert.equal(mirroredRes.matchedBy, 'partial');
  assert.equal(mirroredRes.matchedTitle, 'Renew passport');
  assert.equal((await db.getSyncedReminders()).find(r => r.uid === added.uid)?.isCompleted, true);
  assert.equal((await db.getPendingReminders()).length, 0);

  // 2) Pending-only reminders still prefer exact match and refuse ambiguity
  await db.saveSyncedReminders([]);
  await db.saveAppSetting(
    'PENDING_REMINDERS',
    JSON.stringify([
      { id: 'p-1', uid: 'p-1', title: 'Walk dog', listName: 'Home', isCompleted: false },
      { id: 'p-2', uid: 'p-2', title: 'Walk dog in park', listName: 'Home', isCompleted: false },
    ])
  );

  const pendingAmbig = await db.completeSyncedReminderByTitleDetailed('Walk');
  assert.equal(pendingAmbig.status, 'ambiguous');
  assert.equal(pendingAmbig.matchCount, 2);
  assert.equal((await db.getPendingReminders()).length, 2);

  const pendingExact = await db.completeSyncedReminderByTitleDetailed('Walk dog');
  assert.equal(pendingExact.status, 'completed');
  assert.equal(pendingExact.matchedBy, 'exact');
  assert.equal(pendingExact.matchedTitle, 'Walk dog');
  const remainingPending = await db.getPendingReminders();
  assert.equal(remainingPending.length, 1);
  assert.equal(remainingPending[0].uid, 'p-2');
});
