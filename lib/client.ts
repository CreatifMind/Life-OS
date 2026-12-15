import type { CalendarEvent, EmailThread, ReminderTask, SyncHealthStatus } from './types';

/**
 * Safely fetches JSON from an API route without letting Safari/WebKit throw
 * cryptic "The string did not match the expected pattern." errors on HTML/504 responses.
 */
export async function safeFetchJson<T = any>(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<T> {
  const signal =
    init?.signal ??
    (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(26000)
      : undefined);

  let res: Response;
  try {
    res = await fetch(input, { ...init, signal });
  } catch (err: any) {
    const name = err?.name || '';
    const msg = String(err?.message || '');
    if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg)) {
      throw new Error('Request timed out waiting for the server. Tap Retry to try again.');
    }
    throw new Error('Connection dropped before the server responded. Tap Retry to send again.');
  }

  if (
    res.status === 401 &&
    typeof window !== 'undefined' &&
    !window.location.pathname.startsWith('/login')
  ) {
    window.location.href = '/login';
    throw new Error('Session expired. Please sign in again.');
  }

  const text = await res.text();
  const contentType = res.headers.get('content-type') || '';
  const trimmed = text.trim();

  let parsed: any = null;
  if (
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    contentType.toLowerCase().includes('application/json')
  ) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (parsed === null) {
    if (res.status === 504) {
      throw new Error('Request timed out on server. Please try again.');
    }
    if (res.status >= 500) {
      throw new Error(`Server error (HTTP ${res.status}). Please try again.`);
    }
    throw new Error(`Unexpected response (HTTP ${res.status}).`);
  }

  if (!res.ok || parsed?.success === false) {
    throw new Error(parsed?.error || `Request failed (HTTP ${res.status})`);
  }

  return parsed as T;
}

export function formatUtcOffsetFromMinutes(offsetEastMinutes: number): string {
  const sign = offsetEastMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetEastMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

export function getClientTimeZoneInfo(): {
  timeZone: string;
  tzLabel: string;
  utcOffset: string;
} {
  let timeZone = 'Asia/Kuala_Lumpur';
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kuala_Lumpur';
  } catch {}

  const now = new Date();
  const utcOffset = formatUtcOffsetFromMinutes(-now.getTimezoneOffset());

  let tzLabel = utcOffset;
  if (timeZone === 'Asia/Kuala_Lumpur' || timeZone === 'Asia/Singapore') {
    tzLabel = 'MYT';
  } else {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        timeZoneName: 'short',
      }).formatToParts(now);
      tzLabel = parts.find(p => p.type === 'timeZoneName')?.value || utcOffset;
    } catch {
      tzLabel = utcOffset;
    }
  }

  return { timeZone, tzLabel, utcOffset };
}

export function getLocalYmd(date: Date = new Date()): string {
  if (isNaN(date.getTime())) return '';
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function toLocalDateInput(iso?: string): string {
  if (!iso) return '';
  return getLocalYmd(new Date(iso));
}

export function toLocalTimeInput(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function toLocalIsoWithOffset(dateYmd: string, timeHm: string): string {
  const [y, m, d] = dateYmd.split('-').map(Number);
  const [hh, mm] = (timeHm || '09:00').split(':').map(Number);
  const local = new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0);
  const offset = formatUtcOffsetFromMinutes(-local.getTimezoneOffset());
  const ly = local.getFullYear();
  const lm = String(local.getMonth() + 1).padStart(2, '0');
  const ld = String(local.getDate()).padStart(2, '0');
  const lhh = String(local.getHours()).padStart(2, '0');
  const lmm = String(local.getMinutes()).padStart(2, '0');
  return `${ly}-${lm}-${ld}T${lhh}:${lmm}:00${offset}`;
}

export function parseYmdLocal(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

/**
 * Returns inclusive { startYmd, endYmd } for any all-day event without timezone shift.
 */
export function getEventAllDayRange(event: CalendarEvent): { startYmd: string; endYmd: string } {
  if (event.startDate) {
    const startYmd = event.startDate;
    const endYmd = event.endDate && event.endDate >= startYmd ? event.endDate : startYmd;
    return { startYmd, endYmd };
  }

  const start = new Date(event.startTime);
  const end = new Date(event.endTime || event.startTime);
  const startMidnight = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  let endMidnight = new Date(end.getFullYear(), end.getMonth(), end.getDate());

  if (event.isAllDay && end.getTime() > start.getTime()) {
    endMidnight = new Date(endMidnight.getTime() - 24 * 60 * 60 * 1000);
  }
  if (endMidnight.getTime() < startMidnight.getTime()) {
    endMidnight = startMidnight;
  }

  return {
    startYmd: getLocalYmd(startMidnight),
    endYmd: getLocalYmd(endMidnight),
  };
}

/**
 * Shared upcoming event ID set so Schedule card count and mobile Schedule tab count stay identical.
 */
export function getUpcomingEventIds(events: CalendarEvent[]): Set<string> {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const ids = new Set<string>();

  for (const event of events) {
    if (event.isAllDay) {
      const { endYmd } = getEventAllDayRange(event);
      if (parseYmdLocal(endYmd).getTime() >= startOfToday) {
        ids.add(event.id);
      }
      continue;
    }

    const start = new Date(event.startTime);
    const end = new Date(event.endTime || event.startTime);
    const startMidnight = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime();
    const endMidnight = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime();
    if (Math.max(startMidnight, endMidnight) >= startOfToday) {
      ids.add(event.id);
    }
  }

  return ids;
}

/**
 * Preserves previously loaded schedule events when CalDAV sync fails completely or partially,
 * instead of clearing the Schedule UI with an empty array.
 */
export function mergeCalendarEventsOnSync(
  previousEvents: CalendarEvent[],
  incomingEvents: CalendarEvent[],
  calendarHealth?: SyncHealthStatus['appleCalendar']
): CalendarEvent[] {
  if (!calendarHealth || calendarHealth.status !== 'ERROR') {
    return incomingEvents;
  }

  const failedCalendars = calendarHealth.failedCalendars || [];
  if (calendarHealth.partial && failedCalendars.length > 0) {
    const failedNames = new Set(failedCalendars.map(c => c.name.trim().toLowerCase()));
    const incomingIds = new Set(incomingEvents.map(e => e.id));
    const preserved = previousEvents.filter(
      e =>
        failedNames.has((e.calendarName || '').trim().toLowerCase()) &&
        !incomingIds.has(e.id)
    );
    return [...incomingEvents, ...preserved].sort(
      (a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
    );
  }

  return previousEvents.length > 0 ? previousEvents : incomingEvents;
}

/**
 * Preserves previously loaded reminders when reminders sync fails,
 * instead of clearing the Reminders UI with an empty array.
 */
export function mergeRemindersOnSync(
  previousReminders: ReminderTask[],
  incomingReminders: ReminderTask[],
  remindersHealth?: SyncHealthStatus['appleReminders']
): ReminderTask[] {
  if (!remindersHealth || remindersHealth.status !== 'ERROR') {
    return incomingReminders;
  }

  return previousReminders.length > 0 ? previousReminders : incomingReminders;
}

function sortEmailsByReceivedDesc(emails: EmailThread[]): EmailThread[] {
  return [...emails].sort((a, b) => {
    const timeA = new Date(a.receivedAt).getTime();
    const timeB = new Date(b.receivedAt).getTime();
    return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA);
  });
}

function getEmailAccountKey(email: EmailThread): string {
  if (email.accountEmail) {
    return email.accountEmail.trim().toLowerCase();
  }
  const idx = email.id.indexOf(':');
  if (idx > 0 && email.id.slice(0, idx).includes('@')) {
    return email.id.slice(0, idx).trim().toLowerCase();
  }
  return '';
}

/**
 * Preserves previously loaded emails when Gmail sync fails completely or partially,
 * instead of clearing the Inbox UI with an empty array.
 */
export function mergeEmailsOnSync(
  previousEmails: EmailThread[],
  incomingEmails: EmailThread[],
  gmailHealth?: SyncHealthStatus['gmail']
): EmailThread[] {
  if (!gmailHealth) {
    return incomingEmails;
  }

  const failedAccounts = gmailHealth.failedAccounts || [];
  const hasError = gmailHealth.status === 'ERROR' || failedAccounts.length > 0;
  if (!hasError) {
    return incomingEmails;
  }

  // If Gmail explicitly reports zero connected accounts (e.g. user disconnected last account),
  // do not preserve stale emails from disconnected accounts.
  if (Array.isArray(gmailHealth.accounts) && gmailHealth.accounts.length === 0) {
    return incomingEmails;
  }

  const connectedAccountSet = Array.isArray(gmailHealth.accounts)
    ? new Set(gmailHealth.accounts.map(a => a.trim().toLowerCase()))
    : null;

  const isFromStillConnectedAccount = (email: EmailThread): boolean => {
    if (!connectedAccountSet) return true;
    const acc = getEmailAccountKey(email);
    return acc ? connectedAccountSet.has(acc) : true;
  };

  const isPartial =
    Boolean(gmailHealth.partial) ||
    (failedAccounts.length > 0 &&
      ((connectedAccountSet !== null && failedAccounts.length < connectedAccountSet.size) ||
        incomingEmails.length > 0));

  if (isPartial && failedAccounts.length > 0) {
    const failedEmailSet = new Set(failedAccounts.map(a => a.email.trim().toLowerCase()));
    const incomingIds = new Set(incomingEmails.map(e => e.id));
    const preserved = previousEmails.filter(e => {
      const acc = getEmailAccountKey(e);
      return (
        acc !== '' &&
        failedEmailSet.has(acc) &&
        isFromStillConnectedAccount(e) &&
        !incomingIds.has(e.id)
      );
    });
    return sortEmailsByReceivedDesc([...incomingEmails, ...preserved]);
  }

  const preserved = previousEmails.filter(isFromStillConnectedAccount);
  return preserved.length > 0 ? preserved : incomingEmails;
}

/**
 * Computes the header status indicator state and tooltip, including partial calendar/Gmail failures.
 */
export function getHeaderSyncStatus(health?: SyncHealthStatus): {
  hasError: boolean;
  statusTooltip: string;
} {
  if (!health) {
    return { hasError: false, statusTooltip: 'All integrations connected' };
  }

  const failedCalendars = health.appleCalendar.failedCalendars || [];
  const calendarFailed = health.appleCalendar.status === 'ERROR' || failedCalendars.length > 0;
  const remindersFailed = health.appleReminders.status === 'ERROR';
  const failedGmailAccounts = health.gmail.failedAccounts || [];
  const gmailFailed = health.gmail.status === 'ERROR' || failedGmailAccounts.length > 0;

  if (!calendarFailed && !remindersFailed && !gmailFailed) {
    return { hasError: false, statusTooltip: 'All integrations connected' };
  }

  const calendarMessage = calendarFailed
    ? health.appleCalendar.message ||
      (failedCalendars.length > 0
        ? failedCalendars.map(c => `${c.name}: ${c.error}`).join('; ')
        : 'Error')
    : null;

  const gmailMessage = gmailFailed
    ? health.gmail.message ||
      (failedGmailAccounts.length > 0
        ? failedGmailAccounts.map(f => `${f.email}: ${f.error}`).join('; ')
        : 'Error')
    : null;

  const statusTooltip = [
    calendarMessage ? `Calendar: ${calendarMessage}` : null,
    remindersFailed ? `Reminders: ${health.appleReminders.message || 'Error'}` : null,
    gmailMessage ? `Gmail: ${gmailMessage}` : null,
  ]
    .filter(Boolean)
    .join(' • ');

  return { hasError: true, statusTooltip };
}

/**
 * Builds the POST payload for /api/briefing/generate while avoiding sending an empty
 * events, reminders, or emails list when the corresponding sync failed.
 */
export function buildBriefingPayload(
  data: { events: CalendarEvent[]; reminders: ReminderTask[]; emails: EmailThread[] },
  timeZone: string,
  remindersHealth?: SyncHealthStatus['appleReminders'],
  calendarHealth?: SyncHealthStatus['appleCalendar'],
  gmailHealth?: SyncHealthStatus['gmail']
): {
  timeZone: string;
  events?: CalendarEvent[];
  reminders?: ReminderTask[];
  emails?: EmailThread[];
  remindersSyncFailed?: boolean;
  calendarSyncFailed?: boolean;
  failedCalendars?: Array<{ name: string; error: string; status?: number }>;
  gmailSyncFailed?: boolean;
  failedGmailAccounts?: Array<{ email: string; error: string }>;
} {
  const remindersFailed = remindersHealth?.status === 'ERROR';
  const calendarFailed = calendarHealth?.status === 'ERROR';
  const failedCalendars =
    calendarFailed && calendarHealth?.failedCalendars && calendarHealth.failedCalendars.length > 0
      ? calendarHealth.failedCalendars
      : undefined;

  const failedGmailAccounts =
    gmailHealth?.failedAccounts && gmailHealth.failedAccounts.length > 0
      ? gmailHealth.failedAccounts
      : undefined;
  const gmailFailed = gmailHealth?.status === 'ERROR' || Boolean(failedGmailAccounts);
  const gmailPartial =
    Boolean(gmailHealth?.partial) ||
    (Boolean(failedGmailAccounts) &&
      (gmailHealth?.status !== 'ERROR' ||
        (Array.isArray(gmailHealth?.accounts) &&
          failedGmailAccounts!.length < gmailHealth!.accounts.length)));

  const payload: {
    timeZone: string;
    events?: CalendarEvent[];
    reminders?: ReminderTask[];
    emails?: EmailThread[];
    remindersSyncFailed?: boolean;
    calendarSyncFailed?: boolean;
    failedCalendars?: Array<{ name: string; error: string; status?: number }>;
    gmailSyncFailed?: boolean;
    failedGmailAccounts?: Array<{ email: string; error: string }>;
  } = {
    timeZone,
  };

  if (!calendarFailed || calendarHealth?.partial || data.events.length > 0) {
    payload.events = data.events;
  } else {
    payload.calendarSyncFailed = true;
  }
  if (failedCalendars) {
    payload.failedCalendars = failedCalendars;
  }

  if (!remindersFailed || data.reminders.length > 0) {
    payload.reminders = data.reminders;
  } else {
    payload.remindersSyncFailed = true;
  }

  if (!gmailFailed || gmailPartial || data.emails.length > 0) {
    payload.emails = data.emails;
  }
  if (gmailFailed && !gmailPartial) {
    payload.gmailSyncFailed = true;
  }
  if (failedGmailAccounts) {
    payload.failedGmailAccounts = failedGmailAccounts;
  }

  return payload;
}
