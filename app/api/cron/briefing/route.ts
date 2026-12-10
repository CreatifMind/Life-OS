import { NextRequest, NextResponse } from 'next/server';
import { fetchLiveCalendarEventsWithStatus, fetchLiveReminders } from '@/lib/caldav';
import { fetchRecentEmails, sendBriefingEmail } from '@/lib/gmail';
import { generateDailyBriefing } from '@/lib/gemini';
import { saveBriefingToDb, logSyncAudit } from '@/lib/db';
import { COOKIE_NAME, verifySessionToken } from '@/lib/auth';

export const maxDuration = 30; // Max execution timeout for Vercel Hobby serverless

function timingSafeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function hasValidCronSecret(req: NextRequest): boolean {
  const secrets = [process.env.CRON_SECRET, process.env.SYNC_SECRET].filter(
    (s): s is string => Boolean(s)
  );
  if (secrets.length === 0) return false;

  const authHeader = req.headers.get('authorization') || '';
  const querySecret = req.nextUrl.searchParams.get('secret') || '';
  const headerSecret = req.headers.get('x-cron-secret') || req.headers.get('x-sync-secret') || '';

  return secrets.some(
    secret =>
      timingSafeStringEqual(authHeader, `Bearer ${secret}`) ||
      timingSafeStringEqual(querySecret, secret) ||
      timingSafeStringEqual(headerSecret, secret)
  );
}

async function hasValidDashboardSession(req: NextRequest): Promise<boolean> {
  const dashPass = process.env.DASHBOARD_PASSWORD;
  if (!dashPass) return false;
  return verifySessionToken(req.cookies.get(COOKIE_NAME)?.value, dashPass);
}

async function runCronBriefing(): Promise<NextResponse> {
  try {
    console.log('[CRON] Starting automated 8:00 AM MYT Daily Briefing generation...');

    // 2. Fetch ground-truth data from Apple CalDAV and Gmail
    const [eventsResult, remindersResult, emailsResult] = await Promise.allSettled([
      fetchLiveCalendarEventsWithStatus(14, 60),
      fetchLiveReminders(),
      fetchRecentEmails(10),
    ]);

    const calendarPayload = eventsResult.status === 'fulfilled' ? eventsResult.value : null;
    const events = calendarPayload ? calendarPayload.events : [];
    const failedCalendars = calendarPayload ? calendarPayload.failedCalendars : [];
    const totalCalendars = calendarPayload ? calendarPayload.totalCalendars : 0;
    const calendarUnavailable =
      eventsResult.status === 'rejected' ||
      (totalCalendars > 0 && failedCalendars.length >= totalCalendars);

    if (eventsResult.status === 'rejected') {
      console.warn('[CRON] Calendar sync failed:', eventsResult.reason?.message || eventsResult.reason);
    } else if (failedCalendars.length > 0) {
      console.warn(
        `[CRON] Calendar sync ${calendarUnavailable ? 'failed' : 'partially failed'} (${failedCalendars.length}/${totalCalendars}): ${failedCalendars.map(f => `${f.name}: ${f.error}`).join('; ')}`
      );
    }

    const remindersUnavailable = remindersResult.status === 'rejected';
    const reminders = remindersResult.status === 'fulfilled' ? remindersResult.value : [];
    const emails = emailsResult.status === 'fulfilled' ? emailsResult.value : [];

    // 3. Synthesize executive briefing with Gemini AI
    const briefing = await generateDailyBriefing(events, reminders, emails, undefined, {
      remindersUnavailable,
      calendarUnavailable,
      failedCalendars: failedCalendars.map(f => f.name),
    });

    // 4. Persist to Supabase PostgreSQL
    await saveBriefingToDb(briefing);

    // 5. Dispatch automated 8:00 AM executive email briefing to user
    const recipient = process.env.USER_EMAIL || process.env.APPLE_ID || 'chriswonglihong@gmail.com';
    let emailDispatched = false;
    let emailError: string | undefined;

    try {
      const openReminders = reminders.filter(r => !r.isCompleted);
      await sendBriefingEmail(briefing, recipient, openReminders);
      emailDispatched = true;
      console.log(`[CRON] 8:00 AM briefing email successfully dispatched to ${recipient}`);
    } catch (err: any) {
      emailError = err.message;
      console.warn('[CRON] Could not dispatch email (requires gmail.send permission):', err.message);
    }

    // 6. Audit log
    await logSyncAudit('CRON_DAILY_BRIEFING', true, {
      briefingId: briefing.id,
      eventsCount: events.length,
      failedCalendars: failedCalendars.length > 0 ? failedCalendars : undefined,
      calendarUnavailable: calendarUnavailable || undefined,
      remindersCount: reminders.length,
      emailsCount: emails.length,
      emailDispatched,
      emailError,
    });

    console.log('[CRON] 8:00 AM MYT Daily Briefing successfully generated and persisted.');

    return NextResponse.json({
      success: true,
      message: '8:00 AM MYT Briefing generated successfully',
      briefingId: briefing.id,
      headline: briefing.headline,
      topPriorities: briefing.topPriorities,
      emailDispatched,
      emailError,
      ...(failedCalendars.length > 0 ? { failedCalendars } : {}),
    });
  } catch (err: any) {
    console.error('[CRON ERROR]', err);
    await logSyncAudit('CRON_DAILY_BRIEFING', false, { error: err.message });
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  // GET triggers (e.g. Vercel Cron) must present a non-cookie secret; never trust session cookies on GET.
  if (!hasValidCronSecret(req)) {
    return NextResponse.json({ error: 'Unauthorized cron invocation' }, { status: 401 });
  }
  return runCronBriefing();
}

export async function POST(req: NextRequest) {
  const hasAnyAuthConfig = Boolean(
    process.env.CRON_SECRET || process.env.SYNC_SECRET || process.env.DASHBOARD_PASSWORD
  );
  const authorized =
    hasValidCronSecret(req) ||
    (await hasValidDashboardSession(req)) ||
    (!hasAnyAuthConfig && process.env.NODE_ENV !== 'production');

  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized cron invocation' }, { status: 401 });
  }
  return runCronBriefing();
}
