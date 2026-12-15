import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const dbState = {
  appSettings: new Map(),
  failSelect: null,
  failWrite: null,
};
globalThis.__testGmailPgState = dbState;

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
    if (specifier === '@/lib/gmail') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/gmail.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/types' || specifier === './types') {
      return { url: 'test-stub://types', shortCircuit: true };
    }
    if (specifier === '@/lib/gemini') {
      return { url: 'test-stub://gemini', shortCircuit: true };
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
    if (url === 'test-stub://gemini') {
      return {
        format: 'module',
        source: `export async function callGemini() { return ''; }`,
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
            constructor(config) {
              this.config = config;
            }
            async query(sql, params = []) {
              const state = globalThis.__testGmailPgState;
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
const gmail = await import('../lib/gmail.ts');
const gmailAccountsRoute = await import('../app/api/gmail/accounts/route.ts');
const gmailMessageRoute = await import('../app/api/gmail/message/route.ts');
const gmailAttachmentRoute = await import('../app/api/gmail/attachment/route.ts');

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
  dbState.failSelect = null;
  dbState.failWrite = null;
  globalThis.fetch = originalFetch;
}

function installGoogleFetchMock(tokenToEmail) {
  const tokenCalls = new Map();
  let tokenCounter = 0;

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const refreshToken = body.get('refresh_token') || '';
      tokenCalls.set(refreshToken, (tokenCalls.get(refreshToken) || 0) + 1);
      if (!(refreshToken in tokenToEmail)) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      tokenCounter += 1;
      return new Response(
        JSON.stringify({
          access_token: `access:${refreshToken}:${tokenCounter}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (href === 'https://www.googleapis.com/oauth2/v2/userinfo') {
      const authHeader = String(init?.headers?.Authorization || '');
      const accessToken = authHeader.replace(/^Bearer\s+/i, '');
      const refreshToken = accessToken.split(':')[1] || '';
      const email = tokenToEmail[refreshToken];
      if (!email) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      return new Response(JSON.stringify({ email }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (href.startsWith('https://www.googleapis.com/oauth2/v1/tokeninfo')) {
      return new Response(
        JSON.stringify({ scope: 'https://www.googleapis.com/auth/gmail.send' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  return { tokenCalls };
}

test.beforeEach(() => {
  resetState();
});

test.afterEach(() => {
  resetState();
});

test('disconnecting the primary env-backed Gmail account sticks and evicts its cached access token', async () => {
  process.env.GOOGLE_REFRESH_TOKEN = 'env-primary-refresh';
  const { tokenCalls } = installGoogleFetchMock({
    'env-primary-refresh': 'primary@gmail.com',
    'work-refresh': 'work@company.com',
  });

  // Initial load before GOOGLE_ACCOUNTS exists in DB promotes env token once and persists it
  const initialAccounts = await gmail.getConnectedGoogleAccounts();
  assert.deepEqual(
    initialAccounts.map(a => a.email),
    ['primary@gmail.com']
  );
  assert.ok(dbState.appSettings.has('GOOGLE_ACCOUNTS'));

  // Connect a second account
  await gmail.saveConnectedGoogleAccount('work@company.com', 'work-refresh');

  // Prime in-memory tokenCache for primary and verify second call hits cache
  const cachedToken1 = await gmail.getFreshAccessToken('env-primary-refresh');
  const cachedToken2 = await gmail.getFreshAccessToken('env-primary-refresh');
  assert.equal(cachedToken1, cachedToken2);
  const callsBeforeDisconnect = tokenCalls.get('env-primary-refresh') || 0;
  assert.equal(callsBeforeDisconnect, 1);

  // Disconnect primary via DELETE /api/gmail/accounts
  const deleteRes = await gmailAccountsRoute.DELETE(
    new NextRequest('https://app.example.com/api/gmail/accounts', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'primary@gmail.com' }),
    })
  );
  assert.equal(deleteRes.status, 200);
  const deletePayload = await deleteRes.json();
  assert.deepEqual(
    deletePayload.accounts.map(a => a.email),
    ['work@company.com']
  );

  // Subsequent GET /api/gmail/accounts and getConnectedGoogleAccounts must NOT resurrect primary
  const getRes = await gmailAccountsRoute.GET();
  assert.equal(getRes.status, 200);
  const getPayload = await getRes.json();
  assert.deepEqual(
    getPayload.accounts.map(a => a.email),
    ['work@company.com']
  );
  assert.equal(
    tokenCalls.get('env-primary-refresh'),
    callsBeforeDisconnect,
    'Env refresh token must not be re-queried after primary is disconnected'
  );

  // In-memory tokenCache must have evicted the removed account's token
  const afterEvictionToken = await gmail.getFreshAccessToken('env-primary-refresh');
  assert.notEqual(afterEvictionToken, cachedToken1);
  assert.equal(tokenCalls.get('env-primary-refresh'), callsBeforeDisconnect + 1);
});

test('disconnecting the last/only primary Gmail account stays empty and never falls back to env token', async () => {
  process.env.GOOGLE_REFRESH_TOKEN = 'env-only-refresh';
  dbState.appSettings.set('GOOGLE_REFRESH_TOKEN', 'env-only-refresh');
  const { tokenCalls } = installGoogleFetchMock({
    'env-only-refresh': 'solo@gmail.com',
  });

  // Initial promotion populates GOOGLE_ACCOUNTS
  const before = await gmail.getConnectedGoogleAccounts();
  assert.deepEqual(
    before.map(a => a.email),
    ['solo@gmail.com']
  );
  const callsBefore = tokenCalls.get('env-only-refresh') || 0;

  // Disconnect the only account
  const remaining = await gmail.removeConnectedGoogleAccount('solo@gmail.com');
  assert.deepEqual(remaining, []);
  assert.equal(dbState.appSettings.get('GOOGLE_ACCOUNTS'), '[]');
  assert.equal(dbState.appSettings.get('GOOGLE_REFRESH_TOKEN'), '');

  // Subsequent reads stay empty
  const after = await gmail.getConnectedGoogleAccounts();
  assert.deepEqual(after, []);
  assert.equal(tokenCalls.get('env-only-refresh'), callsBefore);

  // Fallback callers must not silently resurrect the env refresh token
  await assert.rejects(
    () => gmail.getFreshAccessToken(),
    /Missing Google OAuth credentials/
  );
  assert.equal(await gmail.hasGmailSendScope(), false);
  await assert.rejects(
    () =>
      gmail.sendBriefingEmail(
        {
          id: 'b1',
          briefingDate: '2026-12-10',
          generatedAt: '2026-12-10T00:00:00.000Z',
          headline: 'Test',
          topPriorities: [],
          agendaSummary: '',
          emailHighlights: '',
          warningsOrOverdue: [],
          suggestedPreparation: '',
        },
        'solo@gmail.com'
      ),
    /No Google accounts connected/
  );
  assert.equal(tokenCalls.get('env-only-refresh'), callsBefore);

  // Explicitly reconnecting via OAuth still works
  const reconnected = await gmail.saveConnectedGoogleAccount('solo@gmail.com', 'new-solo-refresh');
  assert.deepEqual(
    reconnected.map(a => ({ email: a.email, refreshToken: a.refreshToken })),
    [{ email: 'solo@gmail.com', refreshToken: 'new-solo-refresh' }]
  );
});

test('disconnecting primary also clears stale legacy GOOGLE_REFRESH_TOKEN in DB and cache', async () => {
  process.env.GOOGLE_REFRESH_TOKEN = 'env-stale-primary';
  dbState.appSettings.set('GOOGLE_REFRESH_TOKEN', 'db-stale-primary');
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'current-primary', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'work@company.com', refreshToken: 'work-token', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );
  const { tokenCalls } = installGoogleFetchMock({
    'env-stale-primary': 'primary@gmail.com',
    'db-stale-primary': 'primary@gmail.com',
    'current-primary': 'primary@gmail.com',
    'work-token': 'work@company.com',
  });

  // Warm cache for current, DB legacy, and env tokens
  await gmail.getFreshAccessToken('current-primary');
  await gmail.getFreshAccessToken('db-stale-primary');
  await gmail.getFreshAccessToken('env-stale-primary');
  await gmail.getFreshAccessToken('work-token');

  await gmail.removeConnectedGoogleAccount('primary@gmail.com');

  assert.equal(dbState.appSettings.get('GOOGLE_REFRESH_TOKEN'), 'work-token');
  const remaining = await gmail.getConnectedGoogleAccounts();
  assert.deepEqual(
    remaining.map(a => a.email),
    ['work@company.com']
  );

  // Remaining account stays cached; removed/stale tokens were evicted
  await gmail.getFreshAccessToken('work-token');
  assert.equal(tokenCalls.get('work-token'), 1);

  await gmail.getFreshAccessToken('current-primary');
  assert.equal(tokenCalls.get('current-primary'), 2);

  await gmail.getFreshAccessToken('db-stale-primary');
  assert.equal(tokenCalls.get('db-stale-primary'), 2);

  await gmail.getFreshAccessToken('env-stale-primary');
  assert.equal(tokenCalls.get('env-stale-primary'), 2);
});

test('transient DB read failure does not silently fall back to env token or overwrite GOOGLE_ACCOUNTS', async () => {
  process.env.GOOGLE_REFRESH_TOKEN = 'env-primary-refresh';
  installGoogleFetchMock({
    'env-primary-refresh': 'primary@gmail.com',
  });
  dbState.failSelect = new Error('temporary database timeout');

  await assert.rejects(
    () => gmail.getConnectedGoogleAccounts(),
    /Failed to read GOOGLE_ACCOUNTS from database/
  );
  assert.equal(dbState.appSettings.has('GOOGLE_ACCOUNTS'), false);
});

test('Gmail actions fail with account-not-connected error instead of falling back to primary account', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'primary-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  let fetchCalls = 0;
  globalThis.fetch = async url => {
    fetchCalls += 1;
    throw new Error(`Unexpected upstream fetch to ${String(url)}`);
  };

  const assertNotConnected = async (fn, expectedEmail) => {
    await assert.rejects(fn, err => {
      assert.ok(err instanceof gmail.GmailAccountNotConnectedError);
      assert.equal(err.accountEmail, expectedEmail);
      assert.equal(err.message, `Google account "${expectedEmail}" is not connected`);
      return true;
    });
  };

  // Explicit missing accountEmail
  await assertNotConnected(() => gmail.fetchEmailDetail('msg-1', 'work@company.com'), 'work@company.com');
  await assertNotConnected(() => gmail.fetchEmailAttachment('msg-1', 'att-1', 'work@company.com'), 'work@company.com');
  await assertNotConnected(() => gmail.modifyEmailLabels('msg-1', 'work@company.com', ['UNREAD']), 'work@company.com');
  await assertNotConnected(() => gmail.trashEmail('msg-1', 'work@company.com'), 'work@company.com');
  await assertNotConnected(() => gmail.untrashEmail('msg-1', 'work@company.com'), 'work@company.com');
  await assertNotConnected(
    () =>
      gmail.replyToEmail({
        threadId: 'thread-1',
        to: 'bob@example.com',
        subject: 'Status',
        body: 'Update',
        accountEmail: 'work@company.com',
      }),
    'work@company.com'
  );
  await assertNotConnected(
    () => gmail.searchEmailsWithStatus({ query: 'invoice', accountEmail: ' work@company.com ' }),
    'work@company.com'
  );

  // Inferred missing account from prefixed IDs (including when explicit accountEmail is whitespace)
  await assertNotConnected(() => gmail.fetchEmailDetail('work@company.com:msg-1'), 'work@company.com');
  await assertNotConnected(() => gmail.fetchEmailDetail('work@company.com:msg-1', '   '), 'work@company.com');
  await assertNotConnected(() => gmail.fetchEmailAttachment('work@company.com:msg-1', 'att-1'), 'work@company.com');
  await assertNotConnected(() => gmail.modifyEmailLabels('work@company.com:msg-1', undefined, ['UNREAD']), 'work@company.com');
  await assertNotConnected(() => gmail.trashEmail('work@company.com:msg-1'), 'work@company.com');
  await assertNotConnected(() => gmail.untrashEmail('work@company.com:msg-1'), 'work@company.com');
  await assertNotConnected(
    () =>
      gmail.replyToEmail({
        threadId: 'work@company.com:thread-1',
        to: 'bob@example.com',
        subject: 'Status',
        body: 'Update',
      }),
    'work@company.com'
  );

  assert.equal(fetchCalls, 0, 'Must never refresh primary token or call Gmail API when target account is missing');
});

test('Gmail actions still match requested accounts case-insensitively and default to primary only when no account is requested', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'primary-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'work@company.com', refreshToken: 'work-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  const usedRefreshTokens = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token') || '';
      usedRefreshTokens.push(rt);
      return new Response(JSON.stringify({ access_token: `access:${rt}`, expires_in: 3600 }), { status: 200 });
    }
    if (href.includes('/messages/msg-work/trash')) {
      assert.equal(init?.headers?.Authorization, 'Bearer access:work-refresh');
      return new Response(JSON.stringify({ id: 'msg-work' }), { status: 200 });
    }
    if (href.includes('/messages/msg-primary/trash')) {
      assert.equal(init?.headers?.Authorization, 'Bearer access:primary-refresh');
      return new Response(JSON.stringify({ id: 'msg-primary' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  assert.equal(await gmail.trashEmail('msg-work', '  WORK@Company.com  '), true);
  assert.equal(await gmail.trashEmail('msg-primary'), true);
  assert.deepEqual(usedRefreshTokens, ['work-refresh', 'primary-refresh']);
});

test('Gmail message and attachment API routes return 404 when requested or inferred account is not connected', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'primary-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  let fetchCalls = 0;
  globalThis.fetch = async url => {
    fetchCalls += 1;
    throw new Error(`Unexpected upstream fetch to ${String(url)}`);
  };

  // GET /api/gmail/message with explicit missing account
  const getMsgRes = await gmailMessageRoute.GET(
    new NextRequest('https://app.example.com/api/gmail/message?id=msg-1&account=removed@company.com')
  );
  assert.equal(getMsgRes.status, 404);
  assert.deepEqual(await getMsgRes.json(), {
    success: false,
    error: 'Google account "removed@company.com" is not connected',
  });

  // POST /api/gmail/message reply with omitted accountEmail but prefixed id
  const replyRes = await gmailMessageRoute.POST(
    new NextRequest('https://app.example.com/api/gmail/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'reply',
        id: 'removed@company.com:msg-1',
        threadId: 'thread-1',
        to: 'alice@example.com',
        subject: 'Hello',
        replyBody: 'Replying now',
      }),
    })
  );
  assert.equal(replyRes.status, 404);
  assert.deepEqual(await replyRes.json(), {
    success: false,
    error: 'Google account "removed@company.com" is not connected',
  });

  // POST /api/gmail/message trash with explicit missing account
  const trashRes = await gmailMessageRoute.POST(
    new NextRequest('https://app.example.com/api/gmail/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'trash',
        id: 'msg-1',
        accountEmail: 'removed@company.com',
      }),
    })
  );
  assert.equal(trashRes.status, 404);
  assert.deepEqual(await trashRes.json(), {
    success: false,
    error: 'Google account "removed@company.com" is not connected',
  });

  // GET /api/gmail/attachment with prefixed messageId for missing account
  const attRes = await gmailAttachmentRoute.GET(
    new NextRequest('https://app.example.com/api/gmail/attachment?messageId=removed@company.com:msg-1&attachmentId=att-1')
  );
  assert.equal(attRes.status, 404);
  assert.deepEqual(await attRes.json(), {
    error: 'Google account "removed@company.com" is not connected',
  });

  assert.equal(fetchCalls, 0);
});
