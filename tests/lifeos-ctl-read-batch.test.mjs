import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const dbState = {
  appSettings: new Map(),
  selectCount: 0,
};
globalThis.__testLifeosCtlPgState = dbState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pg') {
      return { url: 'test-stub://pg', shortCircuit: true };
    }
    if (
      specifier === '../lib/gmail' ||
      specifier === '@/lib/gmail'
    ) {
      return { url: pathToFileURL(path.join(rootDir, 'lib/gmail.ts')).href, shortCircuit: true };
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
              const state = globalThis.__testLifeosCtlPgState;
              const trimmed = String(sql).trim().toUpperCase();
              if (trimmed.startsWith('SELECT VALUE FROM APP_SETTINGS')) {
                state.selectCount += 1;
                const key = params[0];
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
const cli = await import('../scripts/lifeos-ctl.ts');

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function encodeBase64Url(text) {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeGmailMessageResponse(id, { subject, from, bodyText, htmlText }) {
  const parts = [];
  if (bodyText !== undefined) {
    parts.push({
      mimeType: 'text/plain',
      body: { data: encodeBase64Url(bodyText) },
    });
  }
  if (htmlText !== undefined) {
    parts.push({
      mimeType: 'text/html',
      body: { data: encodeBase64Url(htmlText) },
    });
  }
  return {
    id,
    threadId: `thread-${id}`,
    snippet: bodyText?.slice(0, 60) || '',
    payload: {
      headers: [
        { name: 'Subject', value: subject },
        { name: 'From', value: from },
        { name: 'To', value: 'me@example.com' },
        { name: 'Date', value: 'Tue, 15 Dec 2026 09:00:00 +0800' },
      ],
      parts,
    },
  };
}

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
  dbState.selectCount = 0;
  globalThis.fetch = originalFetch;
}

test.beforeEach(() => {
  resetState();
});

test.afterEach(() => {
  resetState();
});

test('parseReadBatchArgs parses --account, deduplicates/caps ids, clamps --max-body-chars, and validates usage', () => {
  const parsed = cli.parseReadBatchArgs([
    '--ids',
    ' m1 , m2 , m1 , , m3 ',
    '--account',
    '  work@company.com  ',
    '--max-body-chars',
    '500',
  ]);
  assert.deepEqual(parsed, {
    ids: ['m1', 'm2', 'm3'],
    accountEmail: 'work@company.com',
    maxBodyChars: 500,
  });

  const whitespaceAccount = cli.parseReadBatchArgs([
    '--ids',
    'm1',
    '--account',
    '   ',
    '--max-body-chars',
    '50',
  ]);
  assert.equal(whitespaceAccount.accountEmail, undefined);
  assert.equal(whitespaceAccount.maxBodyChars, 200);

  const overCapIds = Array.from({ length: 35 }, (_, i) => `id-${i + 1}`).join(',');
  const capped = cli.parseReadBatchArgs(['--ids', overCapIds, '--max-body-chars', '99999']);
  assert.equal(capped.ids.length, 30);
  assert.equal(capped.maxBodyChars, 20000);

  assert.throws(
    () => cli.parseReadBatchArgs(['--ids', ' , ']),
    /Usage: gmail read-batch --ids <id1,id2,\.\.\.> \[--account <email>\] \[--max-body-chars 2500\]/
  );
});

test('readEmailBatch targets --account and loads connected accounts from DB only once across multiple chunks', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'batch-primary-refresh-1', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'work@company.com', refreshToken: 'batch-work-refresh-1', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  const tokenRefreshes = [];
  const messageAuthHeaders = [];

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token') || '';
      tokenRefreshes.push(rt);
      return new Response(
        JSON.stringify({ access_token: `access:${rt}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    const match = /\/users\/me\/messages\/([^?]+)\?format=full$/.exec(href);
    if (match) {
      const msgId = decodeURIComponent(match[1]);
      const auth = String(init?.headers?.Authorization || '');
      messageAuthHeaders.push({ msgId, auth });
      assert.equal(auth, 'Bearer access:batch-work-refresh-1');
      return new Response(
        JSON.stringify(
          makeGmailMessageResponse(msgId, {
            subject: `Subject ${msgId}`,
            from: 'Boss <boss@company.com>',
            bodyText: msgId === 'msg-1' ? 'A'.repeat(400) : `Body for ${msgId}`,
            htmlText: '<p>HTML body</p>',
          })
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  // 10 emails span 2 chunks (BATCH_SIZE = 8)
  const ids = Array.from({ length: 10 }, (_, i) => `msg-${i + 1}`);
  const result = await cli.readEmailBatch({
    ids,
    accountEmail: '  WORK@Company.com  ',
    maxBodyChars: 250,
  });

  assert.equal(dbState.selectCount, 1, 'Connected accounts must be queried from DB exactly once per batch');
  assert.deepEqual(tokenRefreshes, ['batch-work-refresh-1']);
  assert.equal(messageAuthHeaders.length, 10);
  assert.equal(result.requested, 10);
  assert.deepEqual(result.failed, []);
  assert.equal(result.emails.length, 10);

  for (const email of result.emails) {
    assert.equal(email.accountEmail, 'work@company.com');
    assert.equal('htmlBody' in email, false, 'CLI batch output should omit htmlBody');
  }
  assert.equal(result.emails[0].body, `${'A'.repeat(250)}\n...(truncated)`);
});

test('readEmailBatch without --account resolves mixed prefixed accounts and partial failures with a single DB query', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'mixed-primary-refresh-1', addedAt: '2026-12-10T00:00:00.000Z' },
      { email: 'work@company.com', refreshToken: 'mixed-work-refresh-1', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token') || '';
      return new Response(
        JSON.stringify({ access_token: `access:${rt}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    const match = /\/users\/me\/messages\/([^?]+)\?format=full$/.exec(href);
    if (match) {
      const msgId = decodeURIComponent(match[1]);
      const auth = String(init?.headers?.Authorization || '');
      if (msgId === 'missing-msg') {
        return new Response(JSON.stringify({ error: { code: 404, message: 'Not Found' } }), { status: 404 });
      }
      return new Response(
        JSON.stringify(
          makeGmailMessageResponse(msgId, {
            subject: `Subj ${msgId}`,
            from: 'Sender <sender@example.com>',
            bodyText: `Fetched via ${auth}`,
          })
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  const result = await cli.readEmailBatch({
    ids: [
      'primary@gmail.com:m1',
      'work@company.com:m2',
      'm3',
      'removed@company.com:m4',
      'work@company.com:missing-msg',
    ],
    maxBodyChars: 2500,
  });

  assert.equal(dbState.selectCount, 1, 'Connected accounts must be queried from DB exactly once');
  assert.equal(result.requested, 5);
  assert.deepEqual(
    result.emails.map(e => ({ id: e.id, accountEmail: e.accountEmail })),
    [
      { id: 'primary@gmail.com:m1', accountEmail: 'primary@gmail.com' },
      { id: 'work@company.com:m2', accountEmail: 'work@company.com' },
      { id: 'm3', accountEmail: 'primary@gmail.com' },
    ]
  );
  assert.equal(result.failed.length, 2);
  assert.deepEqual(result.failed[0], {
    id: 'removed@company.com:m4',
    error: 'Google account "removed@company.com" is not connected',
  });
  assert.equal(result.failed[1].id, 'work@company.com:missing-msg');
  assert.match(result.failed[1].error, /Gmail fetch error \(404\): Not Found/);
});

test('readEmailBatch fails fast when explicit --account is not connected or no accounts exist', async () => {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([
      { email: 'primary@gmail.com', refreshToken: 'failfast-primary-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
    ])
  );

  let fetchCalls = 0;
  globalThis.fetch = async url => {
    fetchCalls += 1;
    throw new Error(`Unexpected fetch to ${String(url)}`);
  };

  await assert.rejects(
    () =>
      cli.readEmailBatch({
        ids: ['m1', 'm2'],
        accountEmail: 'unknown@company.com',
        maxBodyChars: 2500,
      }),
    err => {
      assert.ok(err instanceof gmail.GmailAccountNotConnectedError);
      assert.equal(err.accountEmail, 'unknown@company.com');
      return true;
    }
  );
  assert.equal(dbState.selectCount, 1);
  assert.equal(fetchCalls, 0);

  dbState.appSettings.set('GOOGLE_ACCOUNTS', JSON.stringify([]));
  dbState.selectCount = 0;
  await assert.rejects(
    () =>
      cli.readEmailBatch({
        ids: ['m1'],
        maxBodyChars: 2500,
      }),
    /No Google accounts connected/
  );
  assert.equal(dbState.selectCount, 1);
  assert.equal(fetchCalls, 0);
});

test('fetchEmailDetail uses accountsOverride without querying the database', async () => {
  const preloadedAccounts = [
    { email: 'primary@gmail.com', refreshToken: 'override-primary-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
    { email: 'work@company.com', refreshToken: 'override-work-refresh', addedAt: '2026-12-10T00:00:00.000Z' },
  ];

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body || ''));
      const rt = body.get('refresh_token') || '';
      return new Response(
        JSON.stringify({ access_token: `access:${rt}`, expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (href.includes('/users/me/messages/msg-override?format=full')) {
      assert.equal(init?.headers?.Authorization, 'Bearer access:override-work-refresh');
      return new Response(
        JSON.stringify(
          makeGmailMessageResponse('msg-override', {
            subject: 'Override works',
            from: 'Alice <alice@company.com>',
            bodyText: 'Hello from work account',
          })
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  const detail = await gmail.fetchEmailDetail('msg-override', 'work@company.com', preloadedAccounts);
  assert.equal(detail.accountEmail, 'work@company.com');
  assert.equal(detail.subject, 'Override works');
  assert.equal(dbState.selectCount, 0, 'fetchEmailDetail with accountsOverride must not query the DB');

  await assert.rejects(
    () => gmail.fetchEmailDetail('msg-override', 'missing@company.com', preloadedAccounts),
    err => err instanceof gmail.GmailAccountNotConnectedError && err.accountEmail === 'missing@company.com'
  );
  assert.equal(dbState.selectCount, 0);
});
