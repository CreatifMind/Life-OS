import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const dbState = {
  appSettings: new Map(),
  selectCounts: new Map(),
  failSelect: null,
};
const caldavStubState = {
  events: [{ id: 'evt-1', title: 'Standup', startTime: '2026-12-13T09:00:00Z' }],
  reminders: [{ id: 'rem-1', uid: 'rem-1', title: 'Pay bill', isCompleted: false }],
};

globalThis.__testSyncEdgePgState = dbState;
globalThis.__testSyncEdgeCaldavState = caldavStubState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pg') {
      return { url: 'test-stub://pg', shortCircuit: true };
    }
    if (specifier === 'next/server') {
      return { url: 'test-stub://next-server', shortCircuit: true };
    }
    if (specifier === '@/lib/caldav') {
      return { url: 'test-stub://caldav', shortCircuit: true };
    }
    if (specifier === '@/lib/db' || (specifier === './db' && context.parentURL?.includes('/lib/'))) {
      return { url: pathToFileURL(path.join(rootDir, 'lib/db.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/gmail') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/gmail.ts')).href, shortCircuit: true };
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
    if (url === 'test-stub://caldav') {
      return {
        format: 'module',
        source: `
          export async function fetchLiveCalendarEventsWithStatus() {
            const state = globalThis.__testSyncEdgeCaldavState;
            return { events: state.events, failedCalendars: [], totalCalendars: 1 };
          }
          export async function fetchLiveReminders() {
            const state = globalThis.__testSyncEdgeCaldavState;
            return state.reminders;
          }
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
    if (url === 'test-stub://pg') {
      return {
        format: 'module',
        source: `
          class FakePool {
            async query(sql, params = []) {
              const state = globalThis.__testSyncEdgePgState;
              const trimmed = String(sql).trim().toUpperCase();
              if (trimmed.startsWith('SELECT VALUE FROM APP_SETTINGS')) {
                const key = params[0];
                state.selectCounts.set(key, (state.selectCounts.get(key) || 0) + 1);
                if (state.failSelect) throw state.failSelect;
                if (!state.appSettings.has(key)) return { rows: [] };
                return { rows: [{ value: state.appSettings.get(key) }] };
              }
              if (trimmed.startsWith('INSERT INTO APP_SETTINGS')) {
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

const gmail = await import('../lib/gmail.ts');
const syncRoute = await import('../app/api/sync/route.ts');

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function resetState() {
  for (const key of [
    'DATABASE_URL',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REFRESH_TOKEN',
  ]) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/lifeos_test';
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  dbState.appSettings.clear();
  dbState.selectCounts.clear();
  dbState.failSelect = null;
  globalThis.fetch = originalFetch;
}

test.beforeEach(() => {
  resetState();
});

test.afterEach(() => {
  resetState();
});

test('/api/sync reads GOOGLE_ACCOUNTS once and coalesces concurrent OAuth refreshes per account', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'a@example.com', refreshToken: 'sync-refresh-a', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'b@example.com', refreshToken: 'sync-refresh-b', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  const tokenCalls = new Map();
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token') || '';
      tokenCalls.set(rt, (tokenCalls.get(rt) || 0) + 1);
      // Small delay so concurrent callers overlap before cache fills
      await new Promise(resolve => setTimeout(resolve, 15));
      return new Response(
        JSON.stringify({ access_token: `access:${rt}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (href.startsWith('https://www.googleapis.com/oauth2/v1/tokeninfo')) {
      return new Response(
        JSON.stringify({ scope: 'https://www.googleapis.com/auth/gmail.send' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (href.includes('/users/me/messages?maxResults=')) {
      return new Response(JSON.stringify({ messages: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  const res = await syncRoute.GET();
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.success, true);
  assert.deepEqual(payload.data.health.gmail.accounts, ['a@example.com', 'b@example.com']);
  assert.equal(payload.data.health.gmail.emailSendReady, true);
  assert.equal(payload.data.health.gmail.status, 'OK');

  assert.equal(
    dbState.selectCounts.get('GOOGLE_ACCOUNTS'),
    1,
    'GOOGLE_ACCOUNTS should be queried only once per /api/sync call'
  );
  assert.equal(tokenCalls.get('sync-refresh-a'), 1, 'Account A should refresh OAuth token only once');
  assert.equal(tokenCalls.get('sync-refresh-b'), 1, 'Account B should refresh OAuth token only once');
});

test('getFreshAccessToken coalesces concurrent refreshes, retries after failure, and honors mid-flight eviction', async () => {
  let tokenCallCount = 0;
  let shouldFail = true;

  globalThis.fetch = async url => {
    const href = String(url);
    if (href !== 'https://oauth2.googleapis.com/token') {
      throw new Error(`Unexpected URL: ${href}`);
    }
    tokenCallCount += 1;
    await new Promise(resolve => setTimeout(resolve, 15));
    if (shouldFail) {
      return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 });
    }
    return new Response(
      JSON.stringify({ access_token: `tok-coalesce-${tokenCallCount}`, expires_in: 3600 }),
      { status: 200 }
    );
  };

  // Two concurrent failing refreshes coalesce into one network call and both reject
  const [f1, f2] = await Promise.allSettled([
    gmail.getFreshAccessToken('coalesce-rt-1'),
    gmail.getFreshAccessToken('coalesce-rt-1'),
  ]);
  assert.equal(f1.status, 'rejected');
  assert.equal(f2.status, 'rejected');
  assert.equal(tokenCallCount, 1);

  // Subsequent concurrent calls retry cleanly and coalesce into one successful call
  shouldFail = false;
  const [ok1, ok2] = await Promise.all([
    gmail.getFreshAccessToken('coalesce-rt-1'),
    gmail.getFreshAccessToken('coalesce-rt-1'),
  ]);
  assert.equal(ok1, 'tok-coalesce-2');
  assert.equal(ok2, 'tok-coalesce-2');
  assert.equal(tokenCallCount, 2);

  // Mid-flight eviction via removeConnectedGoogleAccount prevents stale token repopulation
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'evict@example.com', refreshToken: 'evict-midflight-rt', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );
  let releaseFirstRefresh;
  const firstRefreshGate = new Promise(resolve => {
    releaseFirstRefresh = resolve;
  });
  let evictCalls = 0;
  globalThis.fetch = async url => {
    assert.equal(String(url), 'https://oauth2.googleapis.com/token');
    evictCalls += 1;
    if (evictCalls === 1) {
      await firstRefreshGate;
    }
    return new Response(
      JSON.stringify({ access_token: `evict-access-${evictCalls}`, expires_in: 3600 }),
      { status: 200 }
    );
  };

  const inFlightPromise = gmail.getFreshAccessToken('evict-midflight-rt');
  await gmail.removeConnectedGoogleAccount('evict@example.com');
  releaseFirstRefresh();
  const firstToken = await inFlightPromise;
  assert.equal(firstToken, 'evict-access-1');

  // Because it was evicted mid-flight, tokenCache must NOT have stored evict-access-1
  const nextToken = await gmail.getFreshAccessToken('evict-midflight-rt');
  assert.equal(nextToken, 'evict-access-2');
  assert.equal(evictCalls, 2);
});

test('fetchRecentEmailsWithStatus guards malformed Date headers without dropping messages', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'dates@example.com', refreshToken: 'date-guard-rt', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  const internalMs = Date.parse('2026-12-12T10:15:00.000Z');
  globalThis.fetch = async url => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-dates', expires_in: 3600 }), { status: 200 });
    }
    if (href.includes('/users/me/messages?maxResults=')) {
      return new Response(
        JSON.stringify({
          messages: [
            { id: 'm-valid', threadId: 't-valid' },
            { id: 'm-bad-date-with-internal', threadId: 't-internal' },
            { id: 'm-bad-date-no-internal', threadId: 't-fallback' },
          ],
        }),
        { status: 200 }
      );
    }
    if (href.includes('/messages/m-valid?')) {
      return new Response(
        JSON.stringify({
          id: 'm-valid',
          threadId: 't-valid',
          labelIds: ['UNREAD'],
          snippet: 'Valid date',
          payload: {
            headers: [
              { name: 'Subject', value: 'Valid Date Mail' },
              { name: 'From', value: 'Alice <alice@example.com>' },
              { name: 'Date', value: 'Thu, 10 Dec 2026 08:30:00 +0800' },
            ],
          },
        }),
        { status: 200 }
      );
    }
    if (href.includes('/messages/m-bad-date-with-internal?')) {
      return new Response(
        JSON.stringify({
          id: 'm-bad-date-with-internal',
          threadId: 't-internal',
          internalDate: String(internalMs),
          labelIds: ['UNREAD'],
          snippet: 'Bad header, good internalDate',
          payload: {
            headers: [
              { name: 'Subject', value: 'Malformed Date Mail' },
              { name: 'From', value: 'Bob <bob@example.com>' },
              { name: 'Date', value: 'Not a real RFC2822 date 99/99/9999' },
            ],
          },
        }),
        { status: 200 }
      );
    }
    if (href.includes('/messages/m-bad-date-no-internal?')) {
      return new Response(
        JSON.stringify({
          id: 'm-bad-date-no-internal',
          threadId: 't-fallback',
          internalDate: 'not-a-number',
          labelIds: ['UNREAD'],
          snippet: 'Both dates broken',
          payload: {
            headers: [
              { name: 'Subject', value: 'No Valid Date Mail' },
              { name: 'From', value: 'Carol <carol@example.com>' },
              { name: 'Date', value: 'Invalid Date' },
            ],
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const result = await gmail.fetchRecentEmailsWithStatus(10);
  assert.equal(result.failedAccounts.length, 0);
  assert.equal(result.threads.length, 3, 'All 3 emails must be returned even with malformed Date headers');

  const bySubject = new Map(result.threads.map(t => [t.subject, t]));
  assert.equal(bySubject.get('Valid Date Mail')?.receivedAt, '2026-12-10T00:30:00.000Z');
  assert.equal(bySubject.get('Malformed Date Mail')?.receivedAt, '2026-12-12T10:15:00.000Z');
  assert.ok(!Number.isNaN(Date.parse(bySubject.get('No Valid Date Mail')?.receivedAt || '')));
});

test('initialized GOOGLE_ACCOUNTS (even malformed) or cleared DB GOOGLE_REFRESH_TOKEN skips env fallback', async () => {
  process.env.GOOGLE_REFRESH_TOKEN = 'env-should-not-resurrect';
  let tokenFetchCalled = false;
  globalThis.fetch = async () => {
    tokenFetchCalled = true;
    throw new Error('Should not call Google OAuth for env fallback');
  };

  // Case 1: GOOGLE_ACCOUNTS row exists in DB but is malformed/non-array
  dbState.appSettings.set('GOOGLE_ACCOUNTS', '{}');
  assert.deepEqual(await gmail.getConnectedGoogleAccounts(), []);
  await assert.rejects(() => gmail.getFreshAccessToken(), /Missing Google OAuth credentials/);
  assert.equal(tokenFetchCalled, false);

  // Case 2: GOOGLE_ACCOUNTS row exists as empty string
  dbState.appSettings.set('GOOGLE_ACCOUNTS', '');
  assert.deepEqual(await gmail.getConnectedGoogleAccounts(), []);
  await assert.rejects(() => gmail.getFreshAccessToken(), /Missing Google OAuth credentials/);
  assert.equal(tokenFetchCalled, false);

  // Case 3: GOOGLE_ACCOUNTS absent, but DB GOOGLE_REFRESH_TOKEN explicitly cleared to ''
  dbState.appSettings.clear();
  dbState.appSettings.set('GOOGLE_REFRESH_TOKEN', '');
  assert.deepEqual(await gmail.getConnectedGoogleAccounts(), []);
  await assert.rejects(() => gmail.getFreshAccessToken(), /Missing Google OAuth credentials/);
  assert.equal(tokenFetchCalled, false);
});

test('/api/sync surfaces DB failure in gmail health without breaking calendar or reminders', async () => {
  dbState.failSelect = new Error('connection reset by peer');

  const res = await syncRoute.GET();
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.success, true);
  assert.equal(payload.data.events.length, 1);
  assert.equal(payload.data.reminders.length, 1);
  assert.equal(payload.data.health.gmail.status, 'ERROR');
  assert.match(payload.data.health.gmail.message, /Failed to read GOOGLE_ACCOUNTS from database/);
  assert.equal(payload.data.health.gmail.emailSendReady, false);
});
