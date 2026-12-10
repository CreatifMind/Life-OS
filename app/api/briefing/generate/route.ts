import { NextResponse } from 'next/server';
import { fetchLiveCalendarEventsWithStatus, fetchLiveReminders, FailedCalendar } from '@/lib/caldav';
import { fetchRecentEmails } from '@/lib/gmail';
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
  const clientFailedCalendars: FailedCalendar[] = Array.isArray(body?.failedCalendars)
    ? body.failedCalendars.filter(
        (f: any): f is FailedCalendar =>
          Boolean(f && typeof f.name === 'string' && typeof f.error === 'string')
      )
    : [];

  let events: CalendarEvent[] = hasClientEvents ? body.events : [];
  let reminders: ReminderTask[] = hasClientReminders ? body.reminders : [];
  let emails: EmailThread[] = hasClientEmails ? body.emails : [];
  let remindersUnavailable = clientRemindersSyncFailed && !hasClientReminders;
  let failedCalendars: FailedCalendar[] = clientFailedCalendars;
  let calendarUnavailable = clientCalendarSyncFailed && !hasClientEvents;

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

  if (!hasClientEmails) {
    fetches.push(
      fetchRecentEmails(10)
        .then(val => {
          emails = val;
        })
        .catch(() => {
          emails = [];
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
  });
  await saveBriefingToDb(briefing);

  return NextResponse.json({
    success: true,
    briefing,
    ...(failedCalendars.length > 0 ? { failedCalendars } : {}),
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
