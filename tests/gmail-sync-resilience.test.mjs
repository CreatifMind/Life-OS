import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const state = {
  appSettings: new Map(),
  failSelect: null,
  briefingCalls: [],
  gmailFetchBehavior: null,
};

globalThis.__testGmailResilienceState = state;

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
      return { url: 'test-stub://db', shortCircuit: true };
    }
    if (specifier === '@/lib/gmail') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/gmail.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/gemini') {
      return { url: 'test-stub://gemini-spy', shortCircuit: true };
    }
    if (specifier === '@/lib/auth') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/auth.ts')).href, shortCircuit: true };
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
          export const FailedCalendar = undefined;
          export async function fetchLiveCalendarEventsWithStatus() {
            return { events: [], failedCalendars: [], totalCalendars: 1 };
          }
          export async function fetchLiveReminders() {
            return [];
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://db') {
      return {
        format: 'module',
        source: `
          export async function getAppSetting(key, opts = {}) {
            const s = globalThis.__testGmailResilienceState;
            if (s.failSelect) {
              if (opts.throwOnError) throw new Error('Failed to read ' + key + ' from database: ' + s.failSelect.message);
              return null;
            }
            return s.appSettings.has(key) ? s.appSettings.get(key) : null;
          }
          export async function saveAppSetting(key, val) {
            globalThis.__testGmailResilienceState.appSettings.set(key, val);
          }
          export async function saveBriefingToDb() {}
          export async function getLatestBriefingFromDb() { return null; }
          export async function logSyncAudit() {}
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://gemini-spy') {
      return {
        format: 'module',
        source: `
          export async function generateDailyBriefing(events, reminders, emails, timeZone, options) {
            globalThis.__testGmailResilienceState.briefingCalls.push({
              events,
              reminders,
              emails,
              timeZone,
              options,
            });
            return {
              id: 'briefing-test',
              briefingDate: '2026-12-15',
              generatedAt: '2026-12-15T00:00:00.000Z',
              headline: 'Test Headline',
              topPriorities: [],
              agendaSummary: 'Clear',
              emailHighlights: 'Checked',
              warningsOrOverdue: [],
              suggestedPreparation: 'Proceed',
              fullMarkdown: '',
              lastSyncTimestamp: '2026-12-15T00:00:00.000Z',
            };
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source: `
          export const CalendarEvent = undefined;
          export const DailyBriefing = undefined;
          export const ReminderTask = undefined;
          export const EmailThread = undefined;
          export const ConnectedGmailAccount = undefined;
          export const SyncHealthStatus = undefined;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://pg') {
      return {
        format: 'module',
        source: `
          export class Pool {}
          export default { Pool };
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { NextRequest } = await import('next/server');
const client = await import('../lib/client.ts');
const syncRoute = await import('../app/api/sync/route.ts');
const briefingRoute = await import('../app/api/briefing/generate/route.ts');
const cronBriefingRoute = await import('../app/api/cron/briefing/route.ts');

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function makeEmail(id, accountEmail, receivedAt, subject = `Subject ${id}`) {
  return {
    id: `${accountEmail}:${id}`,
    threadId: `t-${id}`,
    accountEmail,
    senderName: 'Sender',
    senderEmail: 'sender@example.com',
    subject,
    receivedAt,
    snippet: 'Hello',
    isUnread: true,
    isImportant: false,
  };
}

function resetAll() {
  for (const key of [
    'DATABASE_URL',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REFRESH_TOKEN',
    'CRON_SECRET',
    'GEMINI_API_KEY',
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
  process.env.CRON_SECRET = 'test-cron-secret';
  state.appSettings.clear();
  state.failSelect = null;
  state.briefingCalls.length = 0;
  globalThis.fetch = originalFetch;
}

test.beforeEach(() => resetAll());
test.afterEach(() => resetAll());

test('mergeEmailsOnSync preserves emails on total and partial Gmail failures without leaking disconnected accounts', () => {
  const workOld = makeEmail('w1', 'work@example.com', '2026-12-15T08:00:00.000Z', 'Work Old');
  const personalOld = makeEmail('p1', 'personal@example.com', '2026-12-15T07:00:00.000Z', 'Personal Old');
  const personalNew = makeEmail('p2', 'personal@example.com', '2026-12-15T09:00:00.000Z', 'Personal New');
  const previous = [workOld, personalOld];

  // 1. Total Gmail failure preserves all previously loaded emails from connected accounts
  const afterTotalFail = client.mergeEmailsOnSync(previous, [], {
    status: 'ERROR',
    accounts: ['work@example.com', 'personal@example.com'],
    failedAccounts: [
      { email: 'work@example.com', error: 'HTTP 503' },
      { email: 'personal@example.com', error: 'HTTP 503' },
    ],
  });
  assert.deepEqual(
    afterTotalFail.map(e => e.id),
    [workOld.id, personalOld.id]
  );

  // 2. Partial Gmail failure keeps failed account emails and updates healthy account emails
  const afterPartialFail = client.mergeEmailsOnSync(previous, [personalNew], {
    status: 'ERROR',
    partial: true,
    accounts: ['work@example.com', 'personal@example.com'],
    failedAccounts: [{ email: 'work@example.com', error: 'invalid_grant' }],
  });
  assert.deepEqual(
    afterPartialFail.map(e => e.id),
    [personalNew.id, workOld.id]
  );

  // 3. Partial Gmail failure where healthy account has 0 unread still keeps failed account emails
  const afterPartialHealthyZero = client.mergeEmailsOnSync(previous, [], {
    status: 'ERROR',
    partial: true,
    accounts: ['work@example.com', 'personal@example.com'],
    failedAccounts: [{ email: 'work@example.com', error: 'timeout' }],
  });
  assert.deepEqual(
    afterPartialHealthyZero.map(e => e.id),
    [workOld.id]
  );

  // 4. DB failure (accounts unknown/undefined) preserves previously loaded emails
  const afterDbFail = client.mergeEmailsOnSync(previous, [], {
    status: 'ERROR',
    message: 'Failed to read GOOGLE_ACCOUNTS from database',
  });
  assert.deepEqual(
    afterDbFail.map(e => e.id),
    [workOld.id, personalOld.id]
  );

  // 5. Explicit 0 connected accounts (user disconnected last account) does NOT keep stale emails
  const afterDisconnectAll = client.mergeEmailsOnSync(previous, [], {
    status: 'ERROR',
    message: 'No Google accounts connected',
    accounts: [],
  });
  assert.deepEqual(afterDisconnectAll, []);

  // 6. Healthy sync returning empty array genuinely clears to Inbox Zero
  const afterHealthyZero = client.mergeEmailsOnSync(previous, [], {
    status: 'OK',
    accounts: ['work@example.com', 'personal@example.com'],
  });
  assert.deepEqual(afterHealthyZero, []);
});

test('getHeaderSyncStatus warns on partial and total Gmail failures', () => {
  const healthy = client.getHeaderSyncStatus({
    appleCalendar: { status: 'OK' },
    appleReminders: { status: 'OK' },
    gmail: { status: 'OK', accounts: ['a@example.com', 'b@example.com'] },
    aiEngine: { status: 'OK' },
  });
  assert.equal(healthy.hasError, false);
  assert.equal(healthy.statusTooltip, 'All integrations connected');

  // Partial Gmail failure with status: 'ERROR' and partial: true
  const partialError = client.getHeaderSyncStatus({
    appleCalendar: { status: 'OK' },
    appleReminders: { status: 'OK' },
    gmail: {
      status: 'ERROR',
      partial: true,
      message: '1 of 2 Gmail accounts failed to sync: b@example.com: invalid_grant',
      failedAccounts: [{ email: 'b@example.com', error: 'invalid_grant' }],
    },
    aiEngine: { status: 'OK' },
  });
  assert.equal(partialError.hasError, true);
  assert.match(partialError.statusTooltip, /Gmail: 1 of 2 Gmail accounts failed to sync: b@example\.com: invalid_grant/);

  // Defensive: even if status were 'OK', failedAccounts triggers warning tooltip
  const partialDefensive = client.getHeaderSyncStatus({
    appleCalendar: { status: 'OK' },
    appleReminders: { status: 'OK' },
    gmail: {
      status: 'OK',
      failedAccounts: [{ email: 'b@example.com', error: 'HTTP 502' }],
    },
    aiEngine: { status: 'OK' },
  });
  assert.equal(partialDefensive.hasError, true);
  assert.match(partialDefensive.statusTooltip, /Gmail: b@example\.com: HTTP 502/);
});

test('buildBriefingPayload propagates total and partial Gmail sync failures instead of empty inbox', () => {
  const cachedEmail = makeEmail('w1', 'work@example.com', '2026-12-15T08:00:00.000Z');

  // Total failure with no cached emails -> omit emails and mark gmailSyncFailed
  const totalEmpty = client.buildBriefingPayload(
    { events: [], reminders: [], emails: [] },
    'Asia/Kuala_Lumpur',
    { status: 'OK' },
    { status: 'OK' },
    {
      status: 'ERROR',
      message: 'All 1 Gmail account failed to sync',
      accounts: ['work@example.com'],
      failedAccounts: [{ email: 'work@example.com', error: 'HTTP 503' }],
    }
  );
  assert.equal(totalEmpty.emails, undefined);
  assert.equal(totalEmpty.gmailSyncFailed, true);
  assert.deepEqual(totalEmpty.failedGmailAccounts, [{ email: 'work@example.com', error: 'HTTP 503' }]);

  // Total failure with preserved cached emails -> include preserved emails AND mark gmailSyncFailed
  const totalPreserved = client.buildBriefingPayload(
    { events: [], reminders: [], emails: [cachedEmail] },
    'Asia/Kuala_Lumpur',
    { status: 'OK' },
    { status: 'OK' },
    {
      status: 'ERROR',
      message: 'Failed to read GOOGLE_ACCOUNTS from database',
    }
  );
  assert.equal(totalPreserved.emails?.length, 1);
  assert.equal(totalPreserved.gmailSyncFailed, true);

  // Partial failure -> include synced/preserved emails and failedGmailAccounts without total gmailSyncFailed
  const partial = client.buildBriefingPayload(
    { events: [], reminders: [], emails: [] },
    'Asia/Kuala_Lumpur',
    { status: 'OK' },
    { status: 'OK' },
    {
      status: 'ERROR',
      partial: true,
      accounts: ['work@example.com', 'personal@example.com'],
      failedAccounts: [{ email: 'work@example.com', error: 'invalid_grant' }],
    }
  );
  assert.deepEqual(partial.emails, []);
  assert.equal(partial.gmailSyncFailed, undefined);
  assert.deepEqual(partial.failedGmailAccounts, [{ email: 'work@example.com', error: 'invalid_grant' }]);
});

test('/api/sync reports status ERROR and partial=true on partial Gmail failure while returning healthy account emails', async () => {
  state.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'ok@example.com', refreshToken: 'rt-ok-partial', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'bad@example.com', refreshToken: 'rt-bad-partial', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token');
      if (rt === 'rt-bad-partial') {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token revoked' }), {
          status: 400,
        });
      }
      return new Response(JSON.stringify({ access_token: 'access-ok-partial', expires_in: 3600 }), { status: 200 });
    }
    if (href.startsWith('https://www.googleapis.com/oauth2/v1/tokeninfo')) {
      return new Response(JSON.stringify({ scope: 'https://www.googleapis.com/auth/gmail.send' }), { status: 200 });
    }
    if (href.includes('/users/me/messages?maxResults=')) {
      return new Response(JSON.stringify({ messages: [{ id: 'm1', threadId: 't1' }] }), { status: 200 });
    }
    if (href.includes('/users/me/messages/m1?')) {
      return new Response(
        JSON.stringify({
          id: 'm1',
          threadId: 't1',
          labelIds: ['UNREAD'],
          snippet: 'Quarterly update',
          payload: {
            headers: [
              { name: 'Subject', value: 'Q4 Update' },
              { name: 'From', value: 'Boss <boss@example.com>' },
              { name: 'Date', value: 'Tue, 15 Dec 2026 08:00:00 +0800' },
            ],
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  const res = await syncRoute.GET();
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.data.emails.length, 1);
  assert.equal(json.data.emails[0].accountEmail, 'ok@example.com');
  assert.equal(json.data.health.gmail.status, 'ERROR');
  assert.equal(json.data.health.gmail.partial, true);
  assert.match(json.data.health.gmail.message, /1 of 2 Gmail accounts failed to sync: bad@example\.com/);
  assert.equal(json.data.health.gmail.failedAccounts.length, 1);
  assert.equal(json.data.health.gmail.failedAccounts[0].email, 'bad@example.com');
});

test('/api/briefing/generate forwards client and server Gmail outage status to generateDailyBriefing', async () => {
  // 1. Client reports total Gmail failure without emails -> must NOT refetch Gmail
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error('Should not refetch Gmail when client already flagged gmailSyncFailed');
  };

  const clientFailReq = new Request('http://localhost/api/briefing/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      timeZone: 'Asia/Kuala_Lumpur',
      events: [],
      reminders: [],
      gmailSyncFailed: true,
      failedGmailAccounts: [{ email: 'work@example.com', error: 'HTTP 503' }],
    }),
  });
  const res1 = await briefingRoute.POST(clientFailReq);
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(fetchCalled, false);
  assert.equal(body1.failedGmailAccounts?.length, 1);
  assert.equal(state.briefingCalls.length, 1);
  assert.equal(state.briefingCalls[0].options.gmailUnavailable, true);
  assert.deepEqual(state.briefingCalls[0].options.failedGmailAccounts, ['work@example.com']);

  // 2. Server-side fetch with partial Gmail failure -> forwards failedGmailAccounts without gmailUnavailable
  state.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'ok2@example.com', refreshToken: 'rt-ok-briefing', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'bad2@example.com', refreshToken: 'rt-bad-briefing', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token');
      if (rt === 'rt-bad-briefing') {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      return new Response(JSON.stringify({ access_token: 'access-ok-briefing', expires_in: 3600 }), { status: 200 });
    }
    if (href.includes('/users/me/messages?maxResults=')) {
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const serverPartialReq = new Request('http://localhost/api/briefing/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      timeZone: 'Asia/Kuala_Lumpur',
      events: [],
      reminders: [],
    }),
  });
  const res2 = await briefingRoute.POST(serverPartialReq);
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.failedGmailAccounts?.length, 1);
  assert.equal(state.briefingCalls.length, 2);
  assert.equal(state.briefingCalls[1].options.gmailUnavailable, false);
  assert.deepEqual(state.briefingCalls[1].options.failedGmailAccounts, ['bad2@example.com']);
});

test('/api/cron/briefing passes Gmail total outage status to generateDailyBriefing', async () => {
  state.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'cron@example.com', refreshToken: 'rt-cron-fail', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  globalThis.fetch = async url => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const req = new NextRequest('http://localhost/api/cron/briefing', {
    method: 'GET',
    headers: { authorization: 'Bearer test-cron-secret' },
  });
  const res = await cronBriefingRoute.GET(req);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.failedGmailAccounts?.length, 1);
  assert.equal(body.failedGmailAccounts[0].email, 'cron@example.com');
  assert.equal(state.briefingCalls.length, 1);
  assert.equal(state.briefingCalls[0].options.gmailUnavailable, true);
  assert.deepEqual(state.briefingCalls[0].options.failedGmailAccounts, ['cron@example.com']);
});
