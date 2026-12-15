/**
 * Life OS — Gmail API Service
 * Handles OAuth refresh token rotation and fetches priority unread threads
 */

import { EmailThread, DailyBriefing, ConnectedGmailAccount, ReminderTask } from './types';
import { getAppSetting, saveAppSetting } from './db';

const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const inFlightTokenRefreshes = new Map<string, Promise<string>>();
const GMAIL_API_TIMEOUT_MS = 10000;

function evictCachedToken(refreshToken?: string): void {
  if (!refreshToken) return;
  tokenCache.delete(refreshToken);
  inFlightTokenRefreshes.delete(refreshToken);
}

async function parseJsonObjectSafe(res: Response): Promise<Record<string, any> | null> {
  try {
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function buildGmailErrorMessage(prefix: string, res: Response, data: Record<string, any> | null): string {
  const apiError = data?.error && typeof data.error === 'object' ? data.error : null;
  const code = apiError?.code || res.status;
  const detail =
    apiError?.message ||
    (typeof data?.error === 'string' ? data.error : '') ||
    (!res.ok ? res.statusText || 'Request failed' : 'Invalid JSON response');
  return `${prefix} (${code}): ${detail}`;
}

function sanitizeMimeHeaderValue(value: string): string {
  return String(value ?? '').replace(/[\r\n\0]+/g, '').trim();
}

function getGoogleClientId(): string {
  return process.env.GOOGLE_CLIENT_ID || '';
}

function getGoogleClientSecret(): string {
  return process.env.GOOGLE_CLIENT_SECRET || '';
}

function getEnvRefreshToken(): string {
  return process.env.GOOGLE_REFRESH_TOKEN || '';
}

function parseStoredGoogleAccounts(raw: string | null): {
  isManagedInDb: boolean;
  accounts: ConnectedGmailAccount[];
  shouldPersistCleanup: boolean;
} {
  if (raw === null) {
    return { isManagedInDb: false, accounts: [], shouldPersistCleanup: false };
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { isManagedInDb: true, accounts: [], shouldPersistCleanup: false };
    }

    const seen = new Set<string>();
    const cleaned: ConnectedGmailAccount[] = [];
    let shouldPersistCleanup = false;

    for (const a of parsed) {
      if (!a || typeof a.email !== 'string' || typeof a.refreshToken !== 'string') {
        shouldPersistCleanup = true;
        continue;
      }
      const email = a.email.trim().toLowerCase();
      // Purge corrupt 'Primary' or non-email placeholder entries
      if (!email.includes('@') || !a.refreshToken) {
        shouldPersistCleanup = true;
        continue;
      }
      if (seen.has(email)) {
        shouldPersistCleanup = true;
        const idx = cleaned.findIndex(item => item.email.toLowerCase() === email);
        if (idx >= 0) cleaned[idx] = { ...a, email };
        continue;
      }
      seen.add(email);
      cleaned.push({ ...a, email });
    }

    return { isManagedInDb: true, accounts: cleaned, shouldPersistCleanup };
  } catch {
    return { isManagedInDb: true, accounts: [], shouldPersistCleanup: false };
  }
}

export async function fetchGoogleAccountEmail(accessToken: string): Promise<string> {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    });
    if (res.ok) {
      const info = await parseJsonObjectSafe(res);
      if (info?.email) return String(info.email).toLowerCase();
    }
  } catch {}

  try {
    const profileRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    });
    if (profileRes.ok) {
      const profile = await parseJsonObjectSafe(profileRes);
      if (profile?.emailAddress) return String(profile.emailAddress).toLowerCase();
    }
  } catch {}

  return 'Primary';
}

export async function getConnectedGoogleAccounts(): Promise<ConnectedGmailAccount[]> {
  const hasDb = Boolean(process.env.DATABASE_URL);
  const raw = await getAppSetting('GOOGLE_ACCOUNTS', { throwOnError: hasDb });
  const parsed = parseStoredGoogleAccounts(raw);
  const accounts = parsed.accounts;
  let shouldPersistCleanup = parsed.shouldPersistCleanup;

  // Backward-compatibility: only import legacy GOOGLE_REFRESH_TOKEN before GOOGLE_ACCOUNTS is managed in DB
  if (!parsed.isManagedInDb) {
    const legacyDbToken = await getAppSetting('GOOGLE_REFRESH_TOKEN', { throwOnError: hasDb });
    const legacyToken = legacyDbToken !== null ? legacyDbToken : getEnvRefreshToken();
    if (legacyToken && !accounts.some(a => a.refreshToken === legacyToken)) {
      try {
        const accessToken = await getFreshAccessToken(legacyToken);
        const resolvedEmail = (await fetchGoogleAccountEmail(accessToken)).trim().toLowerCase();
        if (resolvedEmail.includes('@') && !accounts.some(a => a.email.toLowerCase() === resolvedEmail)) {
          accounts.unshift({
            email: resolvedEmail,
            refreshToken: legacyToken,
            addedAt: new Date().toISOString(),
          });
          shouldPersistCleanup = true;
        }
      } catch {
        // Legacy token is expired/invalid; never re-inject as a fake 'Primary' account
      }
    }
  }

  if (shouldPersistCleanup) {
    await saveAppSetting('GOOGLE_ACCOUNTS', JSON.stringify(accounts), { throwOnError: false });
  }

  return accounts;
}

export async function saveConnectedGoogleAccount(email: string, refreshToken: string): Promise<ConnectedGmailAccount[]> {
  const normalizedEmail = email.trim().toLowerCase();
  const accounts = await getConnectedGoogleAccounts();
  const existingIdx = accounts.findIndex(a => a.email.toLowerCase() === normalizedEmail);
  const previousRefreshToken = existingIdx >= 0 ? accounts[existingIdx].refreshToken : undefined;
  const entry: ConnectedGmailAccount = {
    email: normalizedEmail,
    refreshToken,
    addedAt: new Date().toISOString(),
  };

  if (existingIdx >= 0) {
    accounts[existingIdx] = entry;
  } else {
    accounts.push(entry);
  }

  await saveAppSetting('GOOGLE_ACCOUNTS', JSON.stringify(accounts));
  evictCachedToken(previousRefreshToken);
  evictCachedToken(refreshToken);
  return accounts;
}

export async function removeConnectedGoogleAccount(email: string): Promise<ConnectedGmailAccount[]> {
  const normalizedEmail = email.trim().toLowerCase();
  const accounts = await getConnectedGoogleAccounts();
  const removedAccounts = accounts.filter(a => a.email.toLowerCase() === normalizedEmail);
  const filtered = accounts.filter(a => a.email.toLowerCase() !== normalizedEmail);
  await saveAppSetting('GOOGLE_ACCOUNTS', JSON.stringify(filtered));

  for (const removed of removedAccounts) {
    evictCachedToken(removed.refreshToken);
  }

  // Keep legacy GOOGLE_REFRESH_TOKEN aligned with remaining accounts (or clear if removed)
  const legacyDbToken = await getAppSetting('GOOGLE_REFRESH_TOKEN');
  if (legacyDbToken && !filtered.some(a => a.refreshToken === legacyDbToken)) {
    await saveAppSetting('GOOGLE_REFRESH_TOKEN', filtered[0]?.refreshToken || '');
    evictCachedToken(legacyDbToken);
  }

  const envToken = getEnvRefreshToken();
  if (envToken && !filtered.some(a => a.refreshToken === envToken)) {
    evictCachedToken(envToken);
  }

  return filtered;
}

export async function getFreshAccessToken(refreshTokenOverride?: string): Promise<string> {
  let activeRefreshToken = refreshTokenOverride;

  if (!activeRefreshToken) {
    const hasDb = Boolean(process.env.DATABASE_URL);
    const raw = await getAppSetting('GOOGLE_ACCOUNTS', { throwOnError: hasDb });
    const parsed = parseStoredGoogleAccounts(raw);
    if (parsed.accounts[0]?.refreshToken) {
      activeRefreshToken = parsed.accounts[0].refreshToken;
    } else if (!parsed.isManagedInDb) {
      const dbToken = await getAppSetting('GOOGLE_REFRESH_TOKEN', { throwOnError: hasDb });
      activeRefreshToken = dbToken !== null ? dbToken : getEnvRefreshToken();
    }
  }

  const clientId = getGoogleClientId();
  const clientSecret = getGoogleClientSecret();
  if (!activeRefreshToken || !clientId || !clientSecret) {
    throw new Error('Missing Google OAuth credentials in environment or database');
  }

  const cached = tokenCache.get(activeRefreshToken);
  if (cached && Date.now() < cached.expiresAt - 60000) {
    return cached.token;
  }

  const existingRefresh = inFlightTokenRefreshes.get(activeRefreshToken);
  if (existingRefresh) {
    return existingRefresh;
  }

  const refreshTokenKey = activeRefreshToken;
  let settled = false;
  let refreshPromise: Promise<string> | null = null;
  refreshPromise = (async () => {
    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshTokenKey,
          grant_type: 'refresh_token',
        }),
      });

      const data = await parseJsonObjectSafe(res);
      if (!res.ok || !data || data.error || !data.access_token) {
        const detail =
          data?.error_description ||
          (typeof data?.error === 'string' ? data.error : data?.error?.message) ||
          (!res.ok ? res.statusText || `HTTP ${res.status}` : 'Invalid token response');
        throw new Error(`Failed to refresh Google access token: ${detail}`);
      }

      if (refreshPromise && inFlightTokenRefreshes.get(refreshTokenKey) === refreshPromise) {
        tokenCache.set(refreshTokenKey, {
          token: data.access_token,
          expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
        });
      }

      return data.access_token;
    } finally {
      settled = true;
      if (refreshPromise && inFlightTokenRefreshes.get(refreshTokenKey) === refreshPromise) {
        inFlightTokenRefreshes.delete(refreshTokenKey);
      }
    }
  })();

  if (!settled) {
    inFlightTokenRefreshes.set(refreshTokenKey, refreshPromise);
  }

  return refreshPromise;
}

export async function hasGmailSendScope(accountsOverride?: ConnectedGmailAccount[]): Promise<boolean> {
  try {
    const accounts = accountsOverride ?? (await getConnectedGoogleAccounts());
    const checkToken = async (token: string) => {
      const res = await fetch(
        `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (!res.ok) return false;
      const info = await parseJsonObjectSafe(res);
      return Boolean(info && String(info.scope || '').includes('gmail.send'));
    };

    if (accounts.length === 0) {
      return false;
    }

    const checks = await Promise.allSettled(
      accounts.map(async acc => {
        const tok = await getFreshAccessToken(acc.refreshToken);
        return checkToken(tok);
      })
    );

    const results = checks.map(c => (c.status === 'fulfilled' ? c.value : false));
    return results.some(Boolean);
  } catch {
    return false;
  }
}

export class GmailAccountNotConnectedError extends Error {
  readonly accountEmail: string;

  constructor(accountEmail: string) {
    super(`Google account "${accountEmail}" is not connected`);
    this.name = 'GmailAccountNotConnectedError';
    this.accountEmail = accountEmail;
  }
}

export function stripAccountPrefix(id: string): { cleanId: string; inferredAccount?: string } {
  const idx = id.indexOf(':');
  if (idx > 0 && id.slice(0, idx).includes('@')) {
    return { cleanId: id.slice(idx + 1), inferredAccount: id.slice(0, idx).trim() };
  }
  return { cleanId: id };
}

async function getAccessTokenForAccount(
  accountEmail?: string,
  accountsOverride?: ConnectedGmailAccount[]
): Promise<{ accessToken: string; email: string }> {
  const accounts = accountsOverride ?? (await getConnectedGoogleAccounts());
  if (accounts.length === 0) {
    throw new Error('No Google accounts connected');
  }
  const requestedEmail = accountEmail?.trim();
  const normalizedRequested = requestedEmail?.toLowerCase();
  const target = normalizedRequested
    ? accounts.find(a => a.email.toLowerCase() === normalizedRequested)
    : accounts[0];
  if (!target) {
    throw new GmailAccountNotConnectedError(requestedEmail!);
  }
  const accessToken = await getFreshAccessToken(target.refreshToken);
  return { accessToken, email: target.email };
}

function decodeBase64Url(data?: string): string {
  if (!data) return '';
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractBodyFromPayload(payload: any): string {
  if (!payload) return '';

  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data).trim();
  }

  if (Array.isArray(payload.parts)) {
    // Prefer text/plain first
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data).trim();
      }
      if (part.parts) {
        const nested = extractBodyFromPayload(part);
        if (nested) return nested;
      }
    }
    // Fallback to text/html
    for (const part of payload.parts) {
      if (part.mimeType === 'text/html' && part.body?.data) {
        return htmlToPlainText(decodeBase64Url(part.body.data));
      }
    }
  }

  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return htmlToPlainText(decodeBase64Url(payload.body.data));
  }

  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).trim();
  }

  return '';
}

function extractHtmlFromPayload(payload: any): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/html' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
      if (part.parts) {
        const nested = extractHtmlFromPayload(part);
        if (nested) return nested;
      }
    }
  }
  return '';
}

export interface EmailAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
  contentId?: string;
}

function extractAttachmentsFromPayload(payload: any, acc: EmailAttachment[] = []): EmailAttachment[] {
  if (!payload) return acc;
  if (payload.body?.attachmentId) {
    const partHeaders = payload.headers || [];
    const cidHeader = partHeaders.find((h: any) => h.name.toLowerCase() === 'content-id')?.value || '';
    const contentId = cidHeader.replace(/^<|>$/g, '').trim() || undefined;
    acc.push({
      attachmentId: payload.body.attachmentId,
      filename: payload.filename || (contentId ? `${contentId}.bin` : 'attachment'),
      mimeType: payload.mimeType || 'application/octet-stream',
      size: payload.body.size || 0,
      contentId,
    });
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      extractAttachmentsFromPayload(part, acc);
    }
  }
  return acc;
}

const SAFE_INLINE_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);
const MAX_INLINE_CID_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_CID_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_INLINE_CID_COUNT = 10;

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getKnownAppHosts(): Set<string> {
  const hosts = new Set<string>(['life-os-xi-drab.vercel.app']);
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.VERCEL_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      hosts.add(new URL(normalized).hostname.toLowerCase());
    } catch {
      // Ignore malformed env values
    }
  }
  return hosts;
}

function decodeHtmlEntitiesForUrlCheck(value: string): string {
  return value
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&sol;/gi, '/')
    .replace(/&colon;/gi, ':')
    .replace(/&amp;/gi, '&');
}

function unescapeCssUrl(value: string): string {
  return value
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/\\(.)/g, '$1');
}

function isBlockedEmailUrl(rawUrl: string, allowCssEscapes = false): boolean {
  let candidate = decodeHtmlEntitiesForUrlCheck(rawUrl);
  if (allowCssEscapes) {
    candidate = unescapeCssUrl(candidate);
  }
  candidate = candidate.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!candidate) return false;

  if (/^(?:javascript|vbscript):/i.test(candidate)) {
    return true;
  }

  try {
    const base = 'https://same-origin.invalid';
    const parsed = new URL(candidate, base);
    if (parsed.protocol === 'javascript:' || parsed.protocol === 'vbscript:') {
      return true;
    }
    const isApiPath = /^\/api(?:\/|$)/i.test(parsed.pathname);
    if (!isApiPath) return false;

    if (parsed.origin === base) return true;
    return getKnownAppHosts().has(parsed.hostname.toLowerCase());
  } catch {
    return /^(\/|\\)*api(\/|\\|$|\?|#)/i.test(candidate);
  }
}

function normalizeBase64UrlToStandard(data: string): string {
  return data.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
}

function estimateBase64ByteLength(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function extractInlineCidDataFromPayload(
  payload: any,
  acc: Map<string, { dataUri: string; bytes: number }> = new Map()
): Map<string, { dataUri: string; bytes: number }> {
  if (!payload) return acc;
  if (!payload.body?.attachmentId && typeof payload.body?.data === 'string' && payload.body.data.length > 0) {
    const partHeaders = payload.headers || [];
    const cidHeader = partHeaders.find((h: any) => h.name.toLowerCase() === 'content-id')?.value || '';
    const contentId = cidHeader.replace(/^<|>$/g, '').trim();
    const normalizedMime = String(payload.mimeType || '').split(';')[0].trim().toLowerCase();
    if (contentId && SAFE_INLINE_IMAGE_MIME_TYPES.has(normalizedMime)) {
      const normalized = normalizeBase64UrlToStandard(payload.body.data);
      const bytes = estimateBase64ByteLength(normalized);
      if (bytes > 0 && bytes <= MAX_INLINE_CID_BYTES) {
        acc.set(contentId, {
          dataUri: `data:${normalizedMime};base64,${normalized}`,
          bytes,
        });
      }
    }
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      extractInlineCidDataFromPayload(part, acc);
    }
  }
  return acc;
}

async function resolveInlineCidDataUris(
  cleanMessageId: string,
  accessToken: string,
  payload: any,
  rawHtml: string,
  attachments: EmailAttachment[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!rawHtml) return result;

  let totalBytes = 0;

  // 1. Collect any inline image parts whose data is already embedded in the message payload
  const embeddedParts = extractInlineCidDataFromPayload(payload);
  for (const [contentId, entry] of embeddedParts.entries()) {
    const escapedCid = contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`cid:${escapedCid}`, 'i').test(rawHtml)) continue;
    if (totalBytes + entry.bytes > MAX_INLINE_CID_TOTAL_BYTES) continue;
    result.set(contentId, entry.dataUri);
    totalBytes += entry.bytes;
  }

  // 2. Fetch referenced inline cid: image attachments and inline them as data: URIs
  const candidates = attachments
    .filter(att => {
      if (!att.contentId || result.has(att.contentId)) return false;
      const normalizedMime = att.mimeType.split(';')[0].trim().toLowerCase();
      if (!SAFE_INLINE_IMAGE_MIME_TYPES.has(normalizedMime)) return false;
      if (att.size > MAX_INLINE_CID_BYTES) return false;
      const escapedCid = att.contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`cid:${escapedCid}`, 'i').test(rawHtml);
    })
    .slice(0, MAX_INLINE_CID_COUNT);

  if (candidates.length === 0) return result;

  const fetched = await Promise.allSettled(
    candidates.map(async att => {
      const normalizedMime = att.mimeType.split(';')[0].trim().toLowerCase();
      const res = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanMessageId)}/attachments/${encodeURIComponent(att.attachmentId)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(8000),
        }
      );
      if (!res.ok) return null;
      const data = await parseJsonObjectSafe(res);
      if (!data || data.error || !data.data) return null;
      const normalized = normalizeBase64UrlToStandard(String(data.data));
      const bytes = estimateBase64ByteLength(normalized);
      if (bytes <= 0 || bytes > MAX_INLINE_CID_BYTES) return null;
      return {
        contentId: att.contentId!,
        dataUri: `data:${normalizedMime};base64,${normalized}`,
        bytes,
      };
    })
  );

  for (const item of fetched) {
    if (item.status === 'fulfilled' && item.value) {
      if (totalBytes + item.value.bytes > MAX_INLINE_CID_TOTAL_BYTES) continue;
      result.set(item.value.contentId, item.value.dataUri);
      totalBytes += item.value.bytes;
    }
  }

  return result;
}

export function sanitizeEmailHtml(
  html: string,
  inlineCidDataUris: Map<string, string> = new Map()
): string {
  let clean = html
    // Strip executable scripts, base URL overrides, and meta directives (e.g. meta refresh)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*>/gi, '')
    .replace(/<base\b[^>]*\/?>/gi, '')
    .replace(/<\/base\s*>/gi, '')
    .replace(/<meta\b[^>]*\/?>/gi, '')
    // Strip inline event handlers (quoted and unquoted)
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, '')
    // Remove <link> tags targeting blocked/same-origin /api/ URLs
    .replace(/<link\b[^>]*>/gi, tag => {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(tag);
      const hrefVal = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '') : '';
      return isBlockedEmailUrl(hrefVal) ? '' : tag;
    })
    // Neutralize javascript:/vbscript: and same-origin /api/ URLs in URL-bearing attributes
    .replace(
      /\b(href|src|action|formaction|poster|data|background|xlink:href|cite|longdesc)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
      (match, attr: string, dq?: string, sq?: string, uq?: string) => {
        const val = dq ?? sq ?? uq ?? '';
        if (!isBlockedEmailUrl(val)) return match;
        const lowerAttr = attr.toLowerCase();
        if (lowerAttr === 'href' || lowerAttr === 'action' || lowerAttr === 'formaction') {
          return `${attr}="#"`;
        }
        return '';
      }
    )
    // Filter blocked/same-origin /api/ URLs out of srcset attributes
    .replace(
      /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
      (match, dq?: string, sq?: string, uq?: string) => {
        const raw = dq ?? sq ?? uq ?? '';
        const kept = raw
          .split(',')
          .map(entry => entry.trim())
          .filter(entry => {
            if (!entry) return false;
            const urlPart = entry.split(/\s+/)[0] || '';
            return !isBlockedEmailUrl(urlPart);
          });
        if (kept.length === 0) return '';
        return `srcset="${kept.join(', ')}"`;
      }
    )
    // Neutralize blocked/same-origin /api/ URLs in CSS url(...) and @import rules
    .replace(
      /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)/gi,
      (match, dq?: string, sq?: string, uq?: string) => {
        const val = dq ?? sq ?? uq ?? '';
        return isBlockedEmailUrl(val, true) ? 'url("about:invalid")' : match;
      }
    )
    .replace(
      /@import\s+(?:"([^"]*)"|'([^']*)')[^;]*;?/gi,
      (match, dq?: string, sq?: string) => {
        const val = dq ?? sq ?? '';
        return isBlockedEmailUrl(val, true) ? '' : match;
      }
    )
    .replace(
      /\btarget\s*=\s*(?:"_(?:self|parent|top)"|'_(?:self|parent|top)'|_(?:self|parent|top)\b)/gi,
      'target="_blank" rel="noopener noreferrer"'
    );

  // Rewrite inline cid: image references to inlined data: URIs so iframe needs no allow-same-origin
  for (const [contentId, dataUri] of inlineCidDataUris.entries()) {
    const escapedCid = contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    clean = clean.replace(new RegExp(`cid:${escapedCid}`, 'gi'), () => dataUri);
  }

  const headInject = `<meta name="viewport" content="width=device-width, initial-scale=1.0" /><base target="_blank" /><style>html,body{margin:0;padding:16px;max-width:100%!important;overflow-x:hidden!important;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.5;color:#18181b;background:#ffffff;word-wrap:break-word;overflow-wrap:break-word;box-sizing:border-box;}*,*::before,*::after{box-sizing:border-box!important;}table,tbody,tr,td,div,section,center{max-width:100%!important;}table{width:auto!important;}img{max-width:100%!important;height:auto!important;}a{color:#2563eb;}</style>`;
  if (/<head[^>]*>/i.test(clean)) {
    return clean.replace(/<head([^>]*)>/i, `<head$1>${headInject}`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8" />${headInject}</head><body>${clean}</body></html>`;
}

export interface EmailDetail {
  id: string;
  threadId: string;
  accountEmail: string;
  subject: string;
  senderName: string;
  senderEmail: string;
  to: string;
  date: string;
  messageIdHeader?: string;
  body: string;
  htmlBody?: string;
  attachments: EmailAttachment[];
  snippet: string;
}

export async function fetchEmailDetail(
  rawId: string,
  accountEmail?: string,
  accountsOverride?: ConnectedGmailAccount[]
): Promise<EmailDetail> {
  const { cleanId, inferredAccount } = stripAccountPrefix(rawId);
  const { accessToken, email } = await getAccessTokenForAccount(
    accountEmail?.trim() || inferredAccount,
    accountsOverride
  );

  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanId)}?format=full`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
  });

  const msg = await parseJsonObjectSafe(res);
  if (!res.ok || !msg || msg.error) {
    throw new Error(buildGmailErrorMessage('Gmail fetch error', res, msg));
  }

  const headers = msg.payload?.headers || [];
  const getHeader = (name: string) =>
    headers.find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

  const from = getHeader('From') || 'Unknown';
  let senderName = from;
  let senderEmail = from;
  const emailMatch = /<([^>]+)>/.exec(from);
  if (emailMatch) {
    senderEmail = emailMatch[1];
    senderName = from.replace(emailMatch[0], '').trim().replace(/^"|"$/g, '');
  }

  const body = extractBodyFromPayload(msg.payload) || msg.snippet || '(Empty message)';
  const allAttachments = extractAttachmentsFromPayload(msg.payload);
  const rawHtml = extractHtmlFromPayload(msg.payload);
  const inlineCidDataUris = rawHtml
    ? await resolveInlineCidDataUris(cleanId, accessToken, msg.payload, rawHtml, allAttachments)
    : new Map<string, string>();
  const htmlBody = rawHtml ? sanitizeEmailHtml(rawHtml, inlineCidDataUris) : undefined;
  const visibleAttachments = allAttachments.filter(
    a => a.filename && (!a.contentId || !inlineCidDataUris.has(a.contentId))
  );

  return {
    id: rawId,
    threadId: msg.threadId || cleanId,
    accountEmail: email,
    subject: getHeader('Subject') || '(No Subject)',
    senderName: senderName || senderEmail,
    senderEmail,
    to: getHeader('To'),
    date: getHeader('Date') || new Date().toISOString(),
    messageIdHeader: getHeader('Message-ID') || undefined,
    body,
    htmlBody,
    attachments: visibleAttachments,
    snippet: msg.snippet || '',
  };
}

export async function fetchEmailAttachment(
  rawMessageId: string,
  attachmentId: string,
  accountEmail?: string
): Promise<Buffer> {
  const { cleanId, inferredAccount } = stripAccountPrefix(rawMessageId);
  const { accessToken } = await getAccessTokenForAccount(accountEmail?.trim() || inferredAccount);

  const res = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    }
  );

  const data = await parseJsonObjectSafe(res);
  if (!res.ok || !data || data.error) {
    throw new Error(buildGmailErrorMessage('Gmail attachment error', res, data));
  }
  if (!data.data) {
    throw new Error('Gmail attachment error: Empty attachment');
  }

  const normalized = String(data.data).replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

export async function modifyEmailLabels(
  rawId: string,
  accountEmail: string | undefined,
  removeLabelIds: string[]
): Promise<boolean> {
  const { cleanId, inferredAccount } = stripAccountPrefix(rawId);
  const { accessToken } = await getAccessTokenForAccount(accountEmail?.trim() || inferredAccount);

  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanId)}/modify`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    body: JSON.stringify({ removeLabelIds }),
  });

  const data = await parseJsonObjectSafe(res);
  if (!res.ok || !data || data.error) {
    throw new Error(buildGmailErrorMessage('Gmail modify error', res, data));
  }
  return true;
}

export async function trashEmail(rawId: string, accountEmail?: string): Promise<boolean> {
  const { cleanId, inferredAccount } = stripAccountPrefix(rawId);
  const { accessToken } = await getAccessTokenForAccount(accountEmail?.trim() || inferredAccount);

  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanId)}/trash`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
  });

  const data = await parseJsonObjectSafe(res);
  if (!res.ok || !data || data.error) {
    throw new Error(buildGmailErrorMessage('Gmail trash error', res, data));
  }
  return true;
}

export async function untrashEmail(rawId: string, accountEmail?: string): Promise<boolean> {
  const { cleanId, inferredAccount } = stripAccountPrefix(rawId);
  const { accessToken } = await getAccessTokenForAccount(accountEmail?.trim() || inferredAccount);

  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanId)}/untrash`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
  });

  const data = await parseJsonObjectSafe(res);
  if (!res.ok || !data || data.error) {
    throw new Error(buildGmailErrorMessage('Gmail untrash error', res, data));
  }

  // Ensure the restored message returns to Inbox (Gmail's untrash removes TRASH but may not re-apply INBOX)
  const labelIds: string[] = Array.isArray(data.labelIds) ? data.labelIds : [];
  if (!labelIds.includes('INBOX')) {
    const restoreRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(cleanId)}/modify`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
        body: JSON.stringify({ addLabelIds: ['INBOX'] }),
      }
    );
    const restoreData = await parseJsonObjectSafe(restoreRes);
    if (!restoreRes.ok || !restoreData || restoreData.error) {
      throw new Error(buildGmailErrorMessage('Gmail restore-to-inbox error', restoreRes, restoreData));
    }
  }

  return true;
}

export async function replyToEmail(params: {
  threadId: string;
  to: string;
  subject: string;
  body: string;
  inReplyTo?: string;
  accountEmail?: string;
}): Promise<boolean> {
  const safeTo = sanitizeMimeHeaderValue(params.to);
  if (!safeTo) {
    throw new Error('Invalid recipient email address');
  }
  const safeSubject = sanitizeMimeHeaderValue(params.subject) || '(No Subject)';
  const safeInReplyTo = params.inReplyTo ? sanitizeMimeHeaderValue(params.inReplyTo) : '';

  const { cleanId: cleanThreadId, inferredAccount } = stripAccountPrefix(params.threadId);
  const { accessToken } = await getAccessTokenForAccount(params.accountEmail?.trim() || inferredAccount);
  const replySubject = /^re:/i.test(safeSubject) ? safeSubject : `Re: ${safeSubject}`;

  const lines = [
    `To: ${safeTo}`,
    `Subject: =?utf-8?B?${Buffer.from(replySubject).toString('base64')}?=`,
    ...(safeInReplyTo ? [`In-Reply-To: ${safeInReplyTo}`, `References: ${safeInReplyTo}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    params.body,
  ];

  const encodedMessage = Buffer.from(lines.join('\r\n'))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
    body: JSON.stringify({
      raw: encodedMessage,
      threadId: cleanThreadId,
    }),
  });

  const data = await parseJsonObjectSafe(res);
  if (!res.ok || !data || data.error) {
    throw new Error(buildGmailErrorMessage('Gmail reply error', res, data));
  }
  return true;
}

function parseEmailReceivedAt(dateHeader?: string, internalDate?: string | number): string {
  if (typeof dateHeader === 'string' && dateHeader.trim()) {
    const parsedHeader = new Date(dateHeader);
    if (!Number.isNaN(parsedHeader.getTime())) {
      return parsedHeader.toISOString();
    }
  }

  if (internalDate !== undefined && internalDate !== null && String(internalDate).trim() !== '') {
    const ms = Number(internalDate);
    if (Number.isFinite(ms) && ms > 0) {
      const parsedInternal = new Date(ms);
      if (!Number.isNaN(parsedInternal.getTime())) {
        return parsedInternal.toISOString();
      }
    }
  }

  return new Date().toISOString();
}

function decodeEmailEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function parseSenderHeader(from: string): { senderName: string; senderEmail: string } {
  let senderName = from;
  let senderEmail = from;
  const emailMatch = /<([^>]+)>/.exec(from);
  if (emailMatch) {
    senderEmail = emailMatch[1];
    senderName = from.replace(emailMatch[0], '').trim().replace(/^"|"$/g, '');
  }
  return { senderName: senderName || senderEmail, senderEmail };
}

function parseGmailMessageRecord(
  accountEmail: string,
  msg: Record<string, any>,
  fallbackThreadId?: string,
  includeBody = false
): SearchedEmailItem {
  const headers = msg.payload?.headers || [];
  const subject =
    headers.find((h: any) => String(h?.name || '').toLowerCase() === 'subject')?.value || '(No Subject)';
  const from =
    headers.find((h: any) => String(h?.name || '').toLowerCase() === 'from')?.value || 'Unknown';
  const dateHeader =
    headers.find((h: any) => String(h?.name || '').toLowerCase() === 'date')?.value;

  const { senderName, senderEmail } = parseSenderHeader(from);
  const labelIds = Array.isArray(msg.labelIds) ? msg.labelIds : [];

  const item: SearchedEmailItem = {
    id: `${accountEmail}:${msg.id}`,
    threadId: msg.threadId || fallbackThreadId || msg.id,
    accountEmail,
    senderName,
    senderEmail,
    subject: decodeEmailEntities(subject),
    receivedAt: parseEmailReceivedAt(dateHeader, msg.internalDate),
    snippet: decodeEmailEntities(msg.snippet || ''),
    isUnread: labelIds.includes('UNREAD'),
    isImportant: labelIds.includes('IMPORTANT'),
  };

  if (includeBody) {
    const rawBody = extractBodyFromPayload(msg.payload) || item.snippet;
    item.bodyText = rawBody.length > 4000 ? `${rawBody.slice(0, 4000)}\n...(truncated)` : rawBody;
  }

  return item;
}

async function fetchEmailsForAccount(account: ConnectedGmailAccount, maxResults: number): Promise<EmailThread[]> {
  const accessToken = await getFreshAccessToken(account.refreshToken);

  const query = encodeURIComponent('in:inbox category:primary is:unread -subject:"Life OS •" -subject:"Executive Daily Briefing"');
  const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}&q=${query}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
  });

  const listData = await parseJsonObjectSafe(listRes);
  if (!listRes.ok || !listData || listData.error) {
    throw new Error(buildGmailErrorMessage(`Gmail API error (${account.email})`, listRes, listData));
  }
  const messages = listData.messages || [];

  const results = await Promise.allSettled(
    messages.map(async (item: any): Promise<EmailThread | null> => {
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(8000),
        }
      );

      if (!msgRes.ok) return null;

      const msg = await parseJsonObjectSafe(msgRes);
      if (!msg || msg.error) return null;
      return parseGmailMessageRecord(account.email, msg, item.threadId, false);
    })
  );

  const threads: EmailThread[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) {
      threads.push(r.value);
    }
  }
  return threads;
}

export interface FailedGmailAccount {
  email: string;
  error: string;
}

export interface FetchEmailsWithStatusResult {
  threads: EmailThread[];
  failedAccounts: FailedGmailAccount[];
  totalAccounts: number;
}

export async function fetchRecentEmailsWithStatus(
  maxResults = 10,
  accountsOverride?: ConnectedGmailAccount[]
): Promise<FetchEmailsWithStatusResult> {
  const accounts = accountsOverride ?? (await getConnectedGoogleAccounts());
  if (accounts.length === 0) {
    throw new Error('No Google accounts connected');
  }

  const perAccountLimit = maxResults;
  const results = await Promise.allSettled(
    accounts.map(acc => fetchEmailsForAccount(acc, perAccountLimit))
  );

  const allThreads: EmailThread[] = [];
  const failedAccounts: FailedGmailAccount[] = [];

  results.forEach((res, idx) => {
    const acc = accounts[idx];
    if (res.status === 'fulfilled') {
      allThreads.push(...res.value);
    } else {
      failedAccounts.push({
        email: acc.email,
        error: res.reason?.message || 'Failed to fetch account',
      });
    }
  });

  const threads = allThreads
    .sort((a, b) => {
      const timeA = new Date(a.receivedAt).getTime();
      const timeB = new Date(b.receivedAt).getTime();
      return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
    })
    .slice(0, Math.max(maxResults, 15));

  return { threads, failedAccounts, totalAccounts: accounts.length };
}

export interface SearchEmailsOptions {
  query: string;
  maxResults?: number;
  accountEmail?: string;
  includeBody?: boolean;
}

export interface SearchedEmailItem extends EmailThread {
  bodyText?: string;
}

export interface SearchEmailsWithStatusResult {
  emails: SearchedEmailItem[];
  failedAccounts: FailedGmailAccount[];
  totalAccounts: number;
  query: string;
}

async function searchAccountMessages(
  account: ConnectedGmailAccount,
  query: string,
  maxResults: number,
  includeBody: boolean
): Promise<SearchedEmailItem[]> {
  const accessToken = await getFreshAccessToken(account.refreshToken);
  const stubs: Array<{ id: string; threadId?: string }> = [];
  let pageToken: string | undefined;

  while (stubs.length < maxResults) {
    const remaining = maxResults - stubs.length;
    const pageLimit = Math.min(100, remaining);
    const params = new URLSearchParams({ maxResults: String(pageLimit) });
    if (query) params.set('q', query);
    if (pageToken) params.set('pageToken', pageToken);

    const listRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
      }
    );
    const listData = await parseJsonObjectSafe(listRes);
    if (!listRes.ok || !listData || listData.error) {
      throw new Error(buildGmailErrorMessage(`Gmail search error (${account.email})`, listRes, listData));
    }

    const batch: Array<{ id: string; threadId?: string }> = Array.isArray(listData.messages)
      ? listData.messages
      : [];
    for (const stub of batch) {
      if (stub?.id) {
        stubs.push({ id: stub.id, threadId: stub.threadId });
        if (stubs.length >= maxResults) break;
      }
    }

    if (!listData.nextPageToken || batch.length === 0) break;
    pageToken = String(listData.nextPageToken);
  }

  const formatQuery = includeBody
    ? 'format=full'
    : 'format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date';

  const items: SearchedEmailItem[] = [];
  const BATCH_SIZE = 10;
  for (let i = 0; i < stubs.length; i += BATCH_SIZE) {
    const chunk = stubs.slice(i, i + BATCH_SIZE);
    const settled = await Promise.allSettled(
      chunk.map(async (stub): Promise<SearchedEmailItem | null> => {
        const msgRes = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(stub.id)}?${formatQuery}`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
          }
        );
        if (!msgRes.ok) return null;
        const msg = await parseJsonObjectSafe(msgRes);
        if (!msg || msg.error) return null;
        return parseGmailMessageRecord(account.email, msg, stub.threadId, includeBody);
      })
    );
    for (const r of settled) {
      if (r.status === 'fulfilled' && r.value) {
        items.push(r.value);
      }
    }
  }

  return items;
}

export async function searchEmailsWithStatus(
  options: SearchEmailsOptions
): Promise<SearchEmailsWithStatusResult> {
  const allAccounts = await getConnectedGoogleAccounts();
  if (allAccounts.length === 0) {
    throw new Error('No Google accounts connected');
  }

  const requestedEmail = options.accountEmail?.trim();
  const filterEmail = requestedEmail?.toLowerCase();
  const targetAccounts = filterEmail
    ? allAccounts.filter(a => a.email.toLowerCase() === filterEmail)
    : allAccounts;

  if (targetAccounts.length === 0) {
    throw new GmailAccountNotConnectedError(requestedEmail || options.accountEmail || '');
  }

  const query = (options.query ?? '').trim();
  const perAccountMax = Math.max(1, Math.min(200, Math.trunc(options.maxResults ?? 50)));
  const includeBody = Boolean(options.includeBody);

  const settled = await Promise.allSettled(
    targetAccounts.map(acc => searchAccountMessages(acc, query, perAccountMax, includeBody))
  );

  const emails: SearchedEmailItem[] = [];
  const failedAccounts: FailedGmailAccount[] = [];

  settled.forEach((res, idx) => {
    const acc = targetAccounts[idx];
    if (res.status === 'fulfilled') {
      emails.push(...res.value);
    } else {
      failedAccounts.push({
        email: acc.email,
        error: res.reason?.message || 'Failed to search account',
      });
    }
  });

  emails.sort((a, b) => {
    const timeA = new Date(a.receivedAt).getTime();
    const timeB = new Date(b.receivedAt).getTime();
    return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
  });

  return {
    emails,
    failedAccounts,
    totalAccounts: targetAccounts.length,
    query,
  };
}

export async function fetchRecentEmails(maxResults = 10): Promise<EmailThread[]> {
  try {
    const { threads, failedAccounts, totalAccounts } = await fetchRecentEmailsWithStatus(maxResults);
    if (threads.length === 0 && failedAccounts.length === totalAccounts) {
      throw new Error(failedAccounts.map(f => `${f.email}: ${f.error}`).join('; '));
    }
    return threads;
  } catch (err: any) {
    console.error('Error fetching emails from Gmail:', err.message);
    throw err;
  }
}

function toBulletLines(text: string): string[] {
  if (!text) return [];
  const byNewline = text
    .split('\n')
    .map(l => l.replace(/^[\s•\-*]+/, '').trim())
    .filter(Boolean);
  if (byNewline.length > 1) return byNewline;
  return text
    .split(/(?<=[.!?])\s+/)
    .map(l => l.replace(/^[\s•\-*]+/, '').trim())
    .filter(Boolean);
}

export function buildBriefingEmailHtml(
  briefing: DailyBriefing,
  openReminders: ReminderTask[] = []
): { subject: string; htmlBody: string } {
  const formattedDate = new Date(briefing.generatedAt).toLocaleDateString('en-MY', {
    timeZone: 'Asia/Kuala_Lumpur',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });

  const subject = `Life OS • ${formattedDate}`;
  const scheduleBullets = toBulletLines(briefing.agendaSummary);
  const focusText = briefing.suggestedPreparation || briefing.headline;

  const taskBullets = openReminders.slice(0, 8).map(t => {
    let dueLabel = '';
    if (t.dueDate) {
      const dueStr = new Date(t.dueDate).toLocaleDateString('en-MY', {
        timeZone: 'Asia/Kuala_Lumpur',
        day: 'numeric',
        month: 'short',
      });
      dueLabel = ` <span style="color: #71717a;">(${escapeHtml(dueStr)})</span>`;
    }
    return `${escapeHtml(t.title)}${dueLabel}`;
  });

  const htmlBody = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin: 0; padding: 0; background-color: #09090b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f4f4f5;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #09090b; padding: 24px 12px;">
    <tr>
      <td align="center">
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width: 560px; background-color: #18181b; border: 1px solid #27272a; border-radius: 14px; overflow: hidden;">
          <tr>
            <td style="padding: 18px 24px; border-bottom: 1px solid #27272a;">
              <table width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <span style="font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: #818cf8; text-transform: uppercase;">LIFE OS • ${escapeHtml(formattedDate)}</span>
                  </td>
                  <td align="right">
                    <a href="https://life-os-xi-drab.vercel.app" style="display: inline-block; padding: 6px 12px; background-color: #4f46e5; color: #ffffff; text-decoration: none; font-size: 11px; font-weight: 600; border-radius: 6px;">Open →</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td style="padding: 20px 24px;">
              <!-- Focus -->
              <div style="margin-bottom: 18px; padding: 10px 14px; background-color: rgba(79, 70, 229, 0.12); border-left: 3px solid #818cf8; border-radius: 6px;">
                <span style="font-size: 10px; font-weight: 700; color: #818cf8; text-transform: uppercase; letter-spacing: 0.06em;">Focus</span>
                <p style="margin: 4px 0 0 0; font-size: 13px; color: #f4f4f5; font-weight: 500;">${escapeHtml(focusText)}</p>
              </div>

              <!-- Priorities -->
              <span style="font-size: 10px; font-weight: 700; color: #a1a1aa; text-transform: uppercase; letter-spacing: 0.06em;">Priorities</span>
              <ul style="margin: 6px 0 18px 0; padding-left: 18px; font-size: 13px; line-height: 1.6; color: #e4e4e7;">
                ${briefing.topPriorities.map(p => `<li style="margin-bottom: 4px;"><strong style="color: #ffffff;">${escapeHtml(p.title)}</strong> <span style="color: #a1a1aa;">— ${escapeHtml(p.reason)}</span></li>`).join('')}
              </ul>

              <!-- Important Tasks -->
              <span style="font-size: 10px; font-weight: 700; color: #a1a1aa; text-transform: uppercase; letter-spacing: 0.06em;">Important Tasks</span>
              <ul style="margin: 6px 0 18px 0; padding-left: 18px; font-size: 13px; line-height: 1.6; color: #e4e4e7;">
                ${taskBullets.length > 0 ? taskBullets.map(t => `<li style="margin-bottom: 3px;">${t}</li>`).join('') : '<li style="color: #71717a;">No open tasks</li>'}
              </ul>

              <!-- Schedule -->
              <span style="font-size: 10px; font-weight: 700; color: #a1a1aa; text-transform: uppercase; letter-spacing: 0.06em;">Schedule</span>
              <ul style="margin: 6px 0 0 0; padding-left: 18px; font-size: 13px; line-height: 1.6; color: #e4e4e7;">
                ${scheduleBullets.length > 0 ? scheduleBullets.map(s => `<li style="margin-bottom: 3px;">${escapeHtml(s)}</li>`).join('') : '<li style="color: #71717a;">No scheduled events</li>'}
              </ul>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();

  return { subject, htmlBody };
}

export async function sendBriefingEmail(
  briefing: DailyBriefing,
  recipientEmail: string,
  openReminders: ReminderTask[] = []
): Promise<boolean> {
  const accounts = await getConnectedGoogleAccounts();
  if (accounts.length === 0) {
    throw new Error('No Google accounts connected');
  }
  const safeRecipient = sanitizeMimeHeaderValue(recipientEmail);
  if (!safeRecipient) {
    throw new Error('Invalid recipient email address');
  }
  const normalizedRecipient = safeRecipient.toLowerCase();
  const orderedAccounts = [
    ...accounts.filter(a => a.email.toLowerCase() === normalizedRecipient),
    ...accounts.filter(a => a.email.toLowerCase() !== normalizedRecipient),
  ];

  const { subject, htmlBody } = buildBriefingEmailHtml(briefing, openReminders);
  const safeSubject = sanitizeMimeHeaderValue(subject);

  const rawMessage = [
    `To: ${safeRecipient}`,
    `Subject: =?utf-8?B?${Buffer.from(safeSubject).toString('base64')}?=`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
    '',
    htmlBody,
  ].join('\r\n');

  const encodedMessage = Buffer.from(rawMessage)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const candidates = orderedAccounts.map(a => a.refreshToken);

  let lastError: Error | null = null;
  for (const refreshToken of candidates) {
    try {
      const accessToken = await getFreshAccessToken(refreshToken);
      const sendRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(GMAIL_API_TIMEOUT_MS),
        body: JSON.stringify({ raw: encodedMessage }),
      });

      const sendData = await parseJsonObjectSafe(sendRes);
      if (!sendRes.ok || !sendData || sendData.error) {
        throw new Error(buildGmailErrorMessage('Gmail send error', sendRes, sendData));
      }

      return true;
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError || new Error('Failed to send briefing email from all connected Google accounts');
}
