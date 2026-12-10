import { NextResponse } from 'next/server';
import { fetchLiveCalendarEvents, fetchLiveReminders } from '@/lib/caldav';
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

  let events: CalendarEvent[] = hasClientEvents ? body.events : [];
  let reminders: ReminderTask[] = hasClientReminders ? body.reminders : [];
  let emails: EmailThread[] = hasClientEmails ? body.emails : [];
  let remindersUnavailable = clientRemindersSyncFailed && !hasClientReminders;

  const fetches: Array<Promise<void>> = [];

  if (!hasClientEvents) {
    fetches.push(
      fetchLiveCalendarEvents(14, 60)
        .then(val => {
          events = val;
        })
        .catch(() => {
          events = [];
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
  });
  await saveBriefingToDb(briefing);

  return NextResponse.json({
    success: true,
    briefing,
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
