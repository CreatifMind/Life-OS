const COOKIE_NAME = 'lifeos_session';
const SESSION_PAYLOAD = 'lifeos-authenticated-v1';
const OAUTH_STATE_COOKIE_NAME = 'lifeos_google_oauth_state';
const OAUTH_STATE_PAYLOAD_PREFIX = 'lifeos-google-oauth-state-v1';
const OAUTH_STATE_TTL_SECONDS = 600; // 10 minutes

async function getHmacKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function createSessionToken(secret: string): Promise<string> {
  const key = await getHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(SESSION_PAYLOAD));
  return toHex(sig);
}

export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
  const expectedSig = await crypto.subtle.sign('HMAC', key, enc.encode(b));
  return crypto.subtle.verify('HMAC', key, expectedSig, enc.encode(a));
}

export async function verifySessionToken(token: string | undefined, secret: string): Promise<boolean> {
  if (!token || !secret) return false;
  try {
    const expected = await createSessionToken(secret);
    return await timingSafeStringEqual(token, expected);
  } catch {
    return false;
  }
}

async function signOAuthState(nonce: string, expiresAt: string, secret: string): Promise<string> {
  const key = await getHmacKey(secret);
  const payload = `${OAUTH_STATE_PAYLOAD_PREFIX}:${nonce}:${expiresAt}`;
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return toHex(sig);
}

export function getOAuthStateSecret(): string | null {
  const dashPass = process.env.DASHBOARD_PASSWORD?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (!dashPass && !clientSecret) return null;
  return `d:${dashPass ? `${dashPass.length}:${dashPass}` : '0:'}|g:${clientSecret ? `${clientSecret.length}:${clientSecret}` : '0:'}`;
}

export async function createOAuthStateCookie(
  secret: string,
  now = Date.now(),
  ttlSeconds = OAUTH_STATE_TTL_SECONDS
): Promise<{ state: string; cookieValue: string }> {
  if (!secret) {
    throw new Error('OAuth state signing secret is required');
  }
  const state = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = String(now + ttlSeconds * 1000);
  const signature = await signOAuthState(state, expiresAt, secret);
  return {
    state,
    cookieValue: `${state}.${expiresAt}.${signature}`,
  };
}

export async function verifyOAuthStateCookie(
  cookieValue: string | undefined,
  queryState: string | null | undefined,
  secret: string | null | undefined,
  now = Date.now()
): Promise<boolean> {
  if (!cookieValue || !queryState || !secret) return false;

  const parts = cookieValue.split('.');
  if (parts.length !== 3) return false;

  const [nonce, expiresAtStr, signature] = parts;
  if (!/^[0-9a-f]{64}$/.test(nonce)) return false;
  if (!/^\d+$/.test(expiresAtStr)) return false;
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;

  const expiresAt = Number(expiresAtStr);
  if (!Number.isSafeInteger(expiresAt) || now > expiresAt) return false;

  try {
    const expectedSig = await signOAuthState(nonce, expiresAtStr, secret);
    const sigMatches = await timingSafeStringEqual(signature, expectedSig);
    const stateMatches = await timingSafeStringEqual(queryState, nonce);
    return sigMatches && stateMatches;
  } catch {
    return false;
  }
}

export { COOKIE_NAME, OAUTH_STATE_COOKIE_NAME, OAUTH_STATE_TTL_SECONDS };
