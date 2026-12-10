import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const dbState = {
  appSettings: new Map(),
};
globalThis.__testGmailHardeningPgState = dbState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'pg') {
      return { url: 'test-stub://pg', shortCircuit: true };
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
              const state = globalThis.__testGmailHardeningPgState;
              const trimmed = String(sql).trim().toUpperCase();
              if (trimmed.startsWith('SELECT VALUE FROM APP_SETTINGS')) {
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

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function decodeBase64Url(input) {
  const normalized = String(input).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function seedConnectedAccount(email = 'chris@example.com', refreshToken = `refresh-${Math.random()}`) {
  dbState.appSettings.set(
    'GOOGLE_ACCOUNTS',
    JSON.stringify([{ email, refreshToken, addedAt: '2026-12-10T00:00:00.000Z' }])
  );
  return { email, refreshToken };
}

function makeSampleBriefing() {
  return {
    id: 'b-1',
    briefingDate: '2026-12-11',
    generatedAt: '2026-12-11T00:00:00.000Z',
    headline: 'Focus on shipping',
    topPriorities: [{ rank: 1, title: 'Ship patch', reason: 'Critical', source: 'email' }],
    agendaSummary: '10:00 Standup',
    emailHighlights: 'Inbox clear',
    warningsOrOverdue: [],
    suggestedPreparation: 'Review PR',
  };
}

function resetState() {
  for (const key of ['DATABASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']) {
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
  globalThis.fetch = originalFetch;
}

test.beforeEach(() => {
  resetState();
});

test.afterEach(() => {
  resetState();
});

test('fetchEmailDetail sets AbortSignal timeout and handles non-2xx HTML and malformed JSON cleanly', async () => {
  seedConnectedAccount('chris@example.com', 'refresh-detail-1');
  const seenSignals = [];

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    seenSignals.push({ href, signal: init?.signal });
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-detail-1', expires_in: 3600 }), { status: 200 });
    }
    if (href.includes('/messages/msg-502?format=full')) {
      return new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' });
    }
    if (href.includes('/messages/msg-badjson?format=full')) {
      return new Response('not valid json', { status: 200 });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  await assert.rejects(
    () => gmail.fetchEmailDetail('chris@example.com:msg-502'),
    /Gmail fetch error \(502\): Bad Gateway/
  );
  await assert.rejects(
    () => gmail.fetchEmailDetail('chris@example.com:msg-badjson'),
    /Gmail fetch error \(200\): Invalid JSON response/
  );

  const detailCalls = seenSignals.filter(c => c.href.includes('/messages/'));
  assert.equal(detailCalls.length, 2);
  for (const call of detailCalls) {
    assert.ok(call.signal instanceof AbortSignal, 'fetchEmailDetail must pass an AbortSignal');
  }
});

test('fetchEmailAttachment sets AbortSignal timeout and rejects non-2xx HTML cleanly', async () => {
  seedConnectedAccount('chris@example.com', 'refresh-att-1');
  let capturedSignal = null;

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-att-1', expires_in: 3600 }), { status: 200 });
    }
    if (href.includes('/attachments/att-1')) {
      capturedSignal = init?.signal ?? null;
      return new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  await assert.rejects(
    () => gmail.fetchEmailAttachment('chris@example.com:msg-1', 'att-1'),
    /Gmail attachment error \(503\): Service Unavailable/
  );
  assert.ok(capturedSignal instanceof AbortSignal, 'fetchEmailAttachment must pass an AbortSignal');
});

test('replyToEmail strips CR/LF from headers, sets AbortSignal, and validates HTTP status and JSON', async () => {
  seedConnectedAccount('chris@example.com', 'refresh-reply-1');
  let sentBody = null;
  let capturedSignal = null;
  let mode = 'ok';

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-reply-1', expires_in: 3600 }), { status: 200 });
    }
    if (href === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
      capturedSignal = init?.signal ?? null;
      sentBody = JSON.parse(String(init?.body || '{}'));
      if (mode === 'ok') {
        return new Response(JSON.stringify({ id: 'sent-1', threadId: 't-1' }), { status: 200 });
      }
      if (mode === 'html500') {
        return new Response('<html>Internal Error</html>', { status: 500, statusText: 'Internal Server Error' });
      }
      return new Response('corrupted', { status: 200 });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  await gmail.replyToEmail({
    threadId: 't-1',
    to: 'alice@example.com\r\nBcc: attacker@evil.com',
    subject: 'Hello\r\nX-Injected: yes',
    inReplyTo: '<orig-1@example.com>\r\nX-Evil: 1',
    body: 'Line 1\nLine 2',
  });

  assert.ok(capturedSignal instanceof AbortSignal, 'replyToEmail must pass an AbortSignal');
  const rawMime = decodeBase64Url(sentBody.raw);
  const [headerBlock, ...bodyParts] = rawMime.split('\r\n\r\n');
  const headerLines = headerBlock.split('\r\n');

  assert.equal(
    headerLines.some(line => /^bcc:/i.test(line) || /^x-injected:/i.test(line) || /^x-evil:/i.test(line)),
    false,
    `Injected headers must not appear on their own lines:\n${headerBlock}`
  );
  assert.equal(headerLines[0], 'To: alice@example.comBcc: attacker@evil.com');
  assert.ok(headerLines.includes('In-Reply-To: <orig-1@example.com>X-Evil: 1'));
  assert.ok(headerLines.includes('References: <orig-1@example.com>X-Evil: 1'));

  const subjectHeader = headerLines.find(line => line.startsWith('Subject: '));
  assert.ok(subjectHeader);
  const encodedSubject = subjectHeader.replace(/^Subject: =\?utf-8\?B\?/, '').replace(/\?=$/, '');
  assert.equal(Buffer.from(encodedSubject, 'base64').toString('utf8'), 'Re: HelloX-Injected: yes');
  assert.equal(bodyParts.join('\r\n\r\n'), 'Line 1\nLine 2');

  mode = 'html500';
  await assert.rejects(
    () =>
      gmail.replyToEmail({
        threadId: 't-1',
        to: 'alice@example.com',
        subject: 'Hi',
        body: 'Test',
      }),
    /Gmail reply error \(500\): Internal Server Error/
  );

  mode = 'badjson';
  await assert.rejects(
    () =>
      gmail.replyToEmail({
        threadId: 't-1',
        to: 'alice@example.com',
        subject: 'Hi',
        body: 'Test',
      }),
    /Gmail reply error \(200\): Invalid JSON response/
  );

  await assert.rejects(
    () =>
      gmail.replyToEmail({
        threadId: 't-1',
        to: '\r\n   \r\n',
        subject: 'Hi',
        body: 'Test',
      }),
    /Invalid recipient email address/
  );
});

test('sendBriefingEmail strips CR/LF from recipient header, sets AbortSignal, and validates HTTP status and JSON', async () => {
  seedConnectedAccount('chris@example.com', 'refresh-briefing-1');
  let sentBody = null;
  let capturedSignal = null;
  let mode = 'ok';

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-briefing-1', expires_in: 3600 }), { status: 200 });
    }
    if (href === 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send') {
      capturedSignal = init?.signal ?? null;
      sentBody = JSON.parse(String(init?.body || '{}'));
      if (mode === 'ok') {
        return new Response(JSON.stringify({ id: 'briefing-sent-1' }), { status: 200 });
      }
      return new Response('<html>Gateway Timeout</html>', { status: 504, statusText: 'Gateway Timeout' });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  await gmail.sendBriefingEmail(makeSampleBriefing(), 'chris@example.com\r\nBcc: spy@evil.com');

  assert.ok(capturedSignal instanceof AbortSignal, 'sendBriefingEmail must pass an AbortSignal');
  const rawMime = decodeBase64Url(sentBody.raw);
  const [headerBlock] = rawMime.split('\r\n\r\n');
  const headerLines = headerBlock.split('\r\n');
  assert.equal(
    headerLines.some(line => /^bcc:/i.test(line)),
    false,
    `Injected Bcc header must not appear on its own line:\n${headerBlock}`
  );
  assert.equal(headerLines[0], 'To: chris@example.comBcc: spy@evil.com');

  mode = 'timeout504';
  await assert.rejects(
    () => gmail.sendBriefingEmail(makeSampleBriefing(), 'chris@example.com'),
    /Gmail send error \(504\): Gateway Timeout/
  );
});

test('getFreshAccessToken, fetchGoogleAccountEmail, and fetchRecentEmailsWithStatus guard non-2xx and invalid JSON', async () => {
  const seenSignals = [];

  globalThis.fetch = async (url, init) => {
    const href = String(url);
    seenSignals.push({ href, signal: init?.signal });
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response('<html>Bad Gateway</html>', { status: 502, statusText: 'Bad Gateway' });
    }
    if (href === 'https://www.googleapis.com/oauth2/v2/userinfo') {
      return new Response('not json', { status: 200 });
    }
    if (href === 'https://gmail.googleapis.com/gmail/v1/users/me/profile') {
      return new Response(JSON.stringify({ emailAddress: 'Fallback@Example.com' }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  await assert.rejects(
    () => gmail.getFreshAccessToken('refresh-bad-token-endpoint'),
    /Failed to refresh Google access token: Bad Gateway/
  );

  const resolved = await gmail.fetchGoogleAccountEmail('some-access-token');
  assert.equal(resolved, 'fallback@example.com');
  for (const call of seenSignals) {
    assert.ok(call.signal instanceof AbortSignal, `Expected AbortSignal for ${call.href}`);
  }

  seedConnectedAccount('chris@example.com', 'refresh-list-502');
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    assert.ok(init?.signal instanceof AbortSignal, `Expected AbortSignal for ${href}`);
    if (href === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'tok-list-502', expires_in: 3600 }), { status: 200 });
    }
    if (href.includes('/users/me/messages?maxResults=')) {
      return new Response('<html>Upstream Error</html>', { status: 502, statusText: 'Bad Gateway' });
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const result = await gmail.fetchRecentEmailsWithStatus(5);
  assert.equal(result.threads.length, 0);
  assert.equal(result.failedAccounts.length, 1);
  assert.match(result.failedAccounts[0].error, /Gmail API error \(chris@example\.com\) \(502\): Bad Gateway/);
});
