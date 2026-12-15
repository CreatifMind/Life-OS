import { NextResponse } from 'next/server';
import { fetchLiveCalendarEventsWithStatus, fetchLiveReminders, type FailedCalendar } from '@/lib/caldav';
import { fetchRecentEmailsWithStatus, type FailedGmailAccount } from '@/lib/gmail';
import { generateDailyBriefing } from '@/lib/gemini';
import { saveBriefingToDb, getLatestBriefingFromDb } from '@/lib/db';
import { CalendarEvent, EmailThread, ReminderTask } from '@/lib/types';

export const maxDuration = 30;

async function generateAndPersistBriefing(body?: any) {
  const timeZone = typeof body?.timeZone === 'string' ? body.timeZone : undefined;
  const hasClientEvents = Array.isArray(body?.events);
  const hasClientReminders = Array.isArray(body?.reminders);
  const hasClientEmails = Array.isArray(body?.emails);
  const clientRemindersSyncFailed = Boolean(body?.remindersSyncFailed);
  const clientCalendarSyncFailed = Boolean(body?.calendarSyncFailed);
  const clientGmailSyncFailed = Boolean(body?.gmailSyncFailed);
  const clientFailedCalendars: FailedCalendar[] = Array.isArray(body?.failedCalendars)
    ? body.failedCalendars.filter(
        (f: any): f is FailedCalendar =>
          Boolean(f && typeof f.name === 'string' && typeof f.error === 'string')
      )
    : [];
  const clientFailedGmailAccounts: FailedGmailAccount[] = Array.isArray(body?.failedGmailAccounts)
    ? body.failedGmailAccounts.filter(
        (f: unknown): f is FailedGmailAccount =>
          Boolean(
            f &&
              typeof f === 'object' &&
              typeof (f as Record<string, unknown>).email === 'string' &&
              typeof (f as Record<string, unknown>).error === 'string'
          )
      )
    : [];

  let events: CalendarEvent[] = hasClientEvents ? body.events : [];
  let reminders: ReminderTask[] = hasClientReminders ? body.reminders : [];
  let emails: EmailThread[] = hasClientEmails ? body.emails : [];
  let remindersUnavailable = clientRemindersSyncFailed && !hasClientReminders;
  let failedCalendars: FailedCalendar[] = clientFailedCalendars;
  let calendarUnavailable = clientCalendarSyncFailed && !hasClientEvents;
  let failedGmailAccounts: FailedGmailAccount[] = clientFailedGmailAccounts;
  let gmailUnavailable = clientGmailSyncFailed;

  const fetches: Array<Promise<void>> = [];

  if (!hasClientEvents && !clientCalendarSyncFailed) {
    fetches.push(
      fetchLiveCalendarEventsWithStatus(14, 60)
        .then(result => {
          events = result.events;
          failedCalendars = result.failedCalendars;
          if (result.failedCalendars.length > 0) {
            const allFailed =
              result.totalCalendars > 0 && result.failedCalendars.length >= result.totalCalendars;
            calendarUnavailable = allFailed;
            console.warn(
              `[Briefing] Calendar sync ${allFailed ? 'failed' : 'partially failed'} (${result.failedCalendars.length}/${result.totalCalendars}): ${result.failedCalendars.map(f => `${f.name}: ${f.error}`).join('; ')}`
            );
          }
        })
        .catch(err => {
          console.warn('[Briefing] Calendar sync failed:', err?.message || err);
          events = [];
          calendarUnavailable = true;
        })
    );
  }

  if (!hasClientReminders && !clientRemindersSyncFailed) {
    fetches.push(
      fetchLiveReminders()
        .then(val => {
          reminders = val;
        })
        .catch(() => {
          reminders = [];
          remindersUnavailable = true;
        })
    );
  }

  if (!hasClientEmails && !clientGmailSyncFailed) {
    fetches.push(
      fetchRecentEmailsWithStatus(10)
        .then(result => {
          emails = result.threads;
          failedGmailAccounts = result.failedAccounts;
          if (result.failedAccounts.length > 0) {
            const allFailed =
              result.totalAccounts > 0 && result.failedAccounts.length >= result.totalAccounts;
            gmailUnavailable = allFailed;
            console.warn(
              `[Briefing] Gmail sync ${allFailed ? 'failed' : 'partially failed'} (${result.failedAccounts.length}/${result.totalAccounts}): ${result.failedAccounts.map(f => `${f.email}: ${f.error}`).join('; ')}`
            );
          }
        })
        .catch(err => {
          console.warn('[Briefing] Gmail sync failed:', err?.message || err);
          emails = [];
          gmailUnavailable = true;
        })
    );
  }

  if (fetches.length > 0) {
    await Promise.all(fetches);
  }

  const briefing = await generateDailyBriefing(events, reminders, emails, timeZone, {
    remindersUnavailable,
    calendarUnavailable,
    failedCalendars: failedCalendars.map(f => f.name),
    gmailUnavailable,
    failedGmailAccounts: failedGmailAccounts.map(f => f.email),
  });
  await saveBriefingToDb(briefing);

  return NextResponse.json({
    success: true,
    briefing,
    ...(failedCalendars.length > 0 ? { failedCalendars } : {}),
    ...(failedGmailAccounts.length > 0 ? { failedGmailAccounts } : {}),
  });
}

export async function GET() {
  try {
    const cached = await getLatestBriefingFromDb();
    if (cached) {
      return NextResponse.json({ success: true, briefing: cached });
    }
    return await generateAndPersistBriefing();
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    let body: any = null;
    try {
      body = await req.json();
    } catch {
      body = null;
    }
    return await generateAndPersistBriefing(body);
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
