import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const savedAccounts = [];
const appSettings = new Map();
let cronBriefingRuns = 0;

globalThis.__testSavedAccounts = savedAccounts;
globalThis.__testAppSettings = appSettings;
globalThis.__testCronBriefingRan = () => {
  cronBriefingRuns += 1;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/auth') {
      return { url: pathToFileURL(path.join(rootDir, 'lib/auth.ts')).href, shortCircuit: true };
    }
    if (specifier === '@/lib/db') {
      return { url: 'test-stub://db', shortCircuit: true };
    }
    if (specifier === '@/lib/gmail') {
      return { url: 'test-stub://gmail', shortCircuit: true };
    }
    if (specifier === '@/lib/caldav') {
      return { url: 'test-stub://caldav', shortCircuit: true };
    }
    if (specifier === '@/lib/gemini') {
      return { url: 'test-stub://gemini', shortCircuit: true };
    }
    if (specifier === '@/lib/types') {
      return { url: 'test-stub://types', shortCircuit: true };
    }
    if (specifier === 'next/server') {
      return {
        url: 'test-stub://next-server',
        shortCircuit: true,
      };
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
    if (url === 'test-stub://db') {
      return {
        format: 'module',
        source: `
          export async function getAppSetting(key) { return globalThis.__testAppSettings.get(key) ?? null; }
          export async function saveAppSetting(key, val) { globalThis.__testAppSettings.set(key, val); }
          export async function saveBriefingToDb() {}
          export async function logSyncAudit() {}
          export async function saveSyncedReminders() {}
          export async function getSyncedReminders() { return []; }
          export async function getPendingReminders() { return []; }
          export async function clearPendingReminders() {}
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source: `
          export const ReminderTask = undefined;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://gmail') {
      return {
        format: 'module',
        source: `
          export async function fetchGoogleAccountEmail() { return 'user@example.com'; }
          export async function saveConnectedGoogleAccount(email, refreshToken) {
            const entry = { email, refreshToken, addedAt: new Date().toISOString() };
            globalThis.__testSavedAccounts.push(entry);
            return [...globalThis.__testSavedAccounts];
          }
          export async function fetchRecentEmails() { return []; }
          export async function fetchRecentEmailsWithStatus() {
            return { threads: [], failedAccounts: [], totalAccounts: 0 };
          }
          export async function sendBriefingEmail() {}
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://caldav') {
      return {
        format: 'module',
        source: `
          export async function fetchLiveCalendarEventsWithStatus() {
            return { events: [], failedCalendars: [], totalCalendars: 0 };
          }
          export async function fetchLiveReminders() { return []; }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://gemini') {
      return {
        format: 'module',
        source: `
          export async function generateDailyBriefing() {
            globalThis.__testCronBriefingRan();
            return { id: 'briefing-1', headline: 'Test Headline', topPriorities: [] };
          }
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { NextRequest } = await import('next/server');
const auth = await import('../lib/auth.ts');
const { middleware } = await import('../middleware.ts');
const googleUrlRoute = await import('../app/api/auth/google/url/route.ts');
const googleCallbackRoute = await import('../app/api/auth/callback/google/route.ts');
const cronBriefingRoute = await import('../app/api/cron/briefing/route.ts');
const remindersSyncRoute = await import('../app/api/reminders/sync/route.ts');

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function resetEnv() {
  for (const key of [
    'NODE_ENV',
    'DASHBOARD_PASSWORD',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_REDIRECT_URI',
    'CRON_SECRET',
    'SYNC_SECRET',
  ]) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }
}

test.afterEach(() => {
  resetEnv();
  globalThis.fetch = originalFetch;
  savedAccounts.length = 0;
  appSettings.clear();
  cronBriefingRuns = 0;
});

test('OAuth state cookie creation and verification enforces signature, match, and expiry', async () => {
  const secret = 'test-signing-secret';
  const now = 1_700_000_000_000;
  const { state, cookieValue } = await auth.createOAuthStateCookie(secret, now, 600);

  assert.equal(await auth.verifyOAuthStateCookie(cookieValue, state, secret, now + 1000), true);
  assert.equal(await auth.verifyOAuthStateCookie(cookieValue, 'wrong-state', secret, now + 1000), false);
  assert.equal(await auth.verifyOAuthStateCookie(cookieValue, state, 'wrong-secret', now + 1000), false);
  assert.equal(await auth.verifyOAuthStateCookie(cookieValue, state, secret, now + 600_001), false);
  assert.equal(await auth.verifyOAuthStateCookie(undefined, state, secret, now), false);
  assert.equal(await auth.verifyOAuthStateCookie(cookieValue, null, secret, now), false);

  const [nonce, exp, sig] = cookieValue.split('.');
  const tamperedExp = `${nonce}.${Number(exp) + 999999}.${sig}`;
  assert.equal(await auth.verifyOAuthStateCookie(tamperedExp, state, secret, now), false);

  delete process.env.DASHBOARD_PASSWORD;
  delete process.env.GOOGLE_CLIENT_SECRET;
  assert.equal(auth.getOAuthStateSecret(), null);

  process.env.DASHBOARD_PASSWORD = '   ';
  process.env.GOOGLE_CLIENT_SECRET = '  ';
  assert.equal(auth.getOAuthStateSecret(), null);
});

test('middleware requires dashboard session for /api/auth/callback/google', async () => {
  process.env.NODE_ENV = 'production';
  process.env.DASHBOARD_PASSWORD = 'super-secret-password';

  const unauthReq = new NextRequest('https://app.example.com/api/auth/callback/google?code=abc&state=123');
  const unauthRes = await middleware(unauthReq);
  assert.equal(unauthRes.status, 401);

  const token = await auth.createSessionToken('super-secret-password');
  const authReq = new NextRequest('https://app.example.com/api/auth/callback/google?code=abc&state=123', {
    headers: { cookie: `${auth.COOKIE_NAME}=${token}` },
  });
  const authRes = await middleware(authReq);
  assert.equal(authRes.status, 200);
  assert.equal(authRes.headers.get('x-middleware-next'), '1');

  delete process.env.DASHBOARD_PASSWORD;
  const unconfiguredRes = await middleware(
    new NextRequest('https://app.example.com/api/auth/callback/google?code=abc')
  );
  assert.equal(unconfiguredRes.status, 503);
});

test('Google OAuth start/callback flow enforces HttpOnly signed state cookie and clears it', async () => {
  process.env.NODE_ENV = 'production';
  process.env.DASHBOARD_PASSWORD = 'dashboard-pass';
  process.env.GOOGLE_CLIENT_ID = 'google-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'google-client-secret';

  const urlRes = await googleUrlRoute.GET(
    new Request('https://app.example.com/api/auth/google/url', {
      headers: { host: 'app.example.com' },
    })
  );
  assert.equal(urlRes.status, 307);
  assert.equal(urlRes.headers.get('cache-control'), 'no-store');

  const location = new URL(urlRes.headers.get('location'));
  const state = location.searchParams.get('state');
  assert.ok(state && /^[0-9a-f]{64}$/.test(state));

  const setCookieHeader = urlRes.headers.get('set-cookie') || '';
  assert.match(setCookieHeader, new RegExp(`${auth.OAUTH_STATE_COOKIE_NAME}=`));
  assert.match(setCookieHeader, /HttpOnly/i);
  assert.match(setCookieHeader, /SameSite=lax/i);
  assert.match(setCookieHeader, /Secure/i);
  assert.match(setCookieHeader, /Path=\/api\/auth\/callback\/google/i);

  const cookiePair = setCookieHeader.split(';')[0];

  let tokenFetchCalls = 0;
  globalThis.fetch = async url => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      tokenFetchCalls += 1;
      return new Response(
        JSON.stringify({
          access_token: 'access-123',
          refresh_token: 'refresh-123',
          scope: 'https://www.googleapis.com/auth/gmail.modify',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Forged callback without state cookie must fail BEFORE touching Google token endpoint
  const forgedRes = await googleCallbackRoute.GET(
    new NextRequest(`https://app.example.com/api/auth/callback/google?code=auth-code&state=${state}`)
  );
  assert.equal(forgedRes.status, 307);
  assert.match(forgedRes.headers.get('location') || '', /auth=failed/);
  assert.match(forgedRes.headers.get('set-cookie') || '', /Max-Age=0/i);
  assert.equal(tokenFetchCalls, 0);
  assert.equal(savedAccounts.length, 0);

  // Forged callback with mismatched state param must fail BEFORE touching Google token endpoint
  const mismatchRes = await googleCallbackRoute.GET(
    new NextRequest('https://app.example.com/api/auth/callback/google?code=auth-code&state=deadbeef', {
      headers: { cookie: cookiePair },
    })
  );
  assert.equal(mismatchRes.status, 307);
  assert.match(mismatchRes.headers.get('location') || '', /auth=failed/);
  assert.equal(tokenFetchCalls, 0);

  // Valid callback with matching signed state cookie succeeds and clears state cookie
  const okRes = await googleCallbackRoute.GET(
    new NextRequest(`https://app.example.com/api/auth/callback/google?code=auth-code&state=${state}`, {
      headers: { host: 'app.example.com', cookie: cookiePair },
    })
  );
  assert.equal(okRes.status, 307);
  assert.match(okRes.headers.get('location') || '', /auth=gmail_success/);
  assert.match(okRes.headers.get('set-cookie') || '', /Max-Age=0/i);
  assert.equal(tokenFetchCalls, 1);
  assert.equal(savedAccounts.length, 1);
  assert.equal(savedAccounts[0].email, 'user@example.com');
});

test('/api/cron/briefing fails closed in production when cron secrets are unset unless POST has valid session', async () => {
  process.env.NODE_ENV = 'production';
  delete process.env.CRON_SECRET;
  delete process.env.SYNC_SECRET;
  process.env.DASHBOARD_PASSWORD = 'dashboard-pass';

  const validSession = await auth.createSessionToken('dashboard-pass');

  // GET without cron secret fails closed even with a session cookie (CSRF protection)
  const getWithCookie = await cronBriefingRoute.GET(
    new NextRequest('https://app.example.com/api/cron/briefing', {
      headers: { cookie: `${auth.COOKIE_NAME}=${validSession}` },
    })
  );
  assert.equal(getWithCookie.status, 401);
  assert.equal(cronBriefingRuns, 0);

  // POST without session cookie fails closed in production
  const postUnauth = await cronBriefingRoute.POST(
    new NextRequest('https://app.example.com/api/cron/briefing', { method: 'POST' })
  );
  assert.equal(postUnauth.status, 401);
  assert.equal(cronBriefingRuns, 0);

  // Whitespace-only CRON_SECRET must NOT bypass fail-closed auth
  process.env.CRON_SECRET = '   ';
  const getWhitespace = await cronBriefingRoute.GET(
    new NextRequest('https://app.example.com/api/cron/briefing', {
      headers: { authorization: 'Bearer    ' },
    })
  );
  assert.equal(getWhitespace.status, 401);
  delete process.env.CRON_SECRET;

  // POST with valid dashboard session succeeds
  const postWithSession = await cronBriefingRoute.POST(
    new NextRequest('https://app.example.com/api/cron/briefing', {
      method: 'POST',
      headers: { cookie: `${auth.COOKIE_NAME}=${validSession}` },
    })
  );
  assert.equal(postWithSession.status, 200);
  assert.equal(cronBriefingRuns, 1);

  // Production with ALL secrets unset (including DASHBOARD_PASSWORD) fails closed on GET & POST
  delete process.env.DASHBOARD_PASSWORD;
  const postNoConfigProd = await cronBriefingRoute.POST(
    new NextRequest('https://app.example.com/api/cron/briefing', { method: 'POST' })
  );
  assert.equal(postNoConfigProd.status, 401);

  // GET with configured CRON_SECRET accepts matching Bearer token and rejects wrong token
  process.env.CRON_SECRET = 'cron-secret-value';
  const getWrongSecret = await cronBriefingRoute.GET(
    new NextRequest('https://app.example.com/api/cron/briefing', {
      headers: { authorization: 'Bearer wrong' },
    })
  );
  assert.equal(getWrongSecret.status, 401);

  const getValidSecret = await cronBriefingRoute.GET(
    new NextRequest('https://app.example.com/api/cron/briefing', {
      headers: { authorization: 'Bearer cron-secret-value' },
    })
  );
  assert.equal(getValidSecret.status, 200);
  assert.equal(cronBriefingRuns, 2);
});

test('/api/reminders/sync allows valid dashboard sessions without SYNC_SECRET and validates secrets consistently', async () => {
  process.env.NODE_ENV = 'production';
  delete process.env.SYNC_SECRET;
  process.env.DASHBOARD_PASSWORD = 'dashboard-pass';

  const validSession = await auth.createSessionToken('dashboard-pass');

  // Unauthenticated GET & POST fail closed when SYNC_SECRET is unset
  const getUnauth = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync')
  );
  assert.equal(getUnauth.status, 401);

  const postUnauth = await remindersSyncRoute.POST(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reminders: [] }),
    })
  );
  assert.equal(postUnauth.status, 401);

  // Valid dashboard session works on GET & POST even when SYNC_SECRET is not configured
  const getWithSession = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      headers: { cookie: `${auth.COOKIE_NAME}=${validSession}` },
    })
  );
  assert.equal(getWithSession.status, 200);

  const postWithSession = await remindersSyncRoute.POST(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `${auth.COOKIE_NAME}=${validSession}`,
      },
      body: JSON.stringify({ reminders: [] }),
    })
  );
  assert.equal(postWithSession.status, 200);

  // Whitespace-only SYNC_SECRET must not match whitespace credentials
  process.env.SYNC_SECRET = '   ';
  const getWhitespaceBearer = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      headers: { authorization: 'Bearer    ' },
    })
  );
  assert.equal(getWhitespaceBearer.status, 401);

  const getWhitespaceHeader = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      headers: { 'x-sync-secret': '   ' },
    })
  );
  assert.equal(getWhitespaceHeader.status, 401);

  const getWhitespaceQuery = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync?secret=%20%20%20')
  );
  assert.equal(getWhitespaceQuery.status, 401);

  // Valid dashboard session still works with whitespace-only SYNC_SECRET
  const getSessionWithWhitespaceSecret = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      headers: { cookie: `${auth.COOKIE_NAME}=${validSession}` },
    })
  );
  assert.equal(getSessionWithWhitespaceSecret.status, 200);

  // Non-production with DASHBOARD_PASSWORD configured still requires auth
  process.env.NODE_ENV = 'development';
  delete process.env.SYNC_SECRET;
  const devUnauthWithDashPass = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync')
  );
  assert.equal(devUnauthWithDashPass.status, 401);

  // Non-production with NO auth config allows local development requests; production fails closed
  delete process.env.DASHBOARD_PASSWORD;
  const devNoAuthConfig = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync')
  );
  assert.equal(devNoAuthConfig.status, 200);

  process.env.NODE_ENV = 'production';
  const prodNoAuthConfig = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync')
  );
  assert.equal(prodNoAuthConfig.status, 401);

  // Configured SYNC_SECRET (trimmed) accepts Bearer, query, and x-sync-secret and rejects wrong values
  process.env.SYNC_SECRET = '  sync-secret-value  ';
  const getWrongSecret = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      headers: { authorization: 'Bearer wrong' },
    })
  );
  assert.equal(getWrongSecret.status, 401);

  const getBearerSecret = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      headers: { authorization: 'Bearer sync-secret-value' },
    })
  );
  assert.equal(getBearerSecret.status, 200);

  const getQuerySecret = await remindersSyncRoute.GET(
    new NextRequest('https://app.example.com/api/reminders/sync?secret=sync-secret-value')
  );
  assert.equal(getQuerySecret.status, 200);

  const postHeaderSecret = await remindersSyncRoute.POST(
    new NextRequest('https://app.example.com/api/reminders/sync', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sync-secret': 'sync-secret-value',
      },
      body: JSON.stringify({ reminders: [] }),
    })
  );
  assert.equal(postHeaderSecret.status, 200);
});
