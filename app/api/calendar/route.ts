import { NextResponse } from 'next/server';
import {
  createAppleCalendarEvent,
  deleteAppleCalendarEventByUid,
  updateAppleCalendarEvent,
} from '@/lib/caldav';

export const maxDuration = 30;

const ISO_OFFSET_PATTERN = /^(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function getFallbackTimezoneOffset(): string {
  const configured = process.env.TIMEZONE_OFFSET?.trim();
  if (configured && ISO_OFFSET_PATTERN.test(configured)) {
    return configured;
  }
  return '+08:00';
}

function isValidYmd(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    !Number.isNaN(dt.getTime()) &&
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

function parseDateInput(value: unknown): Date | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

type ValidatedEventDates =
  | {
      ok: true;
      startTime: string;
      endTime: string;
      startDate?: string;
      endDate?: string;
    }
  | {
      ok: false;
      error: string;
    };

function parseAndValidateEventDates(input: {
  startTime?: unknown;
  endTime?: unknown;
  startDate?: unknown;
  endDate?: unknown;
}): ValidatedEventDates {
  const hasStartTime = input.startTime !== undefined && input.startTime !== null && String(input.startTime).trim() !== '';
  const hasEndTime = input.endTime !== undefined && input.endTime !== null && String(input.endTime).trim() !== '';
  const hasStartDate = input.startDate !== undefined && input.startDate !== null && String(input.startDate).trim() !== '';
  const hasEndDate = input.endDate !== undefined && input.endDate !== null && String(input.endDate).trim() !== '';

  let normalizedStartDate: string | undefined;
  if (hasStartDate) {
    if (typeof input.startDate !== 'string' || !isValidYmd(input.startDate.trim())) {
      return { ok: false, error: 'Invalid startDate; expected a valid YYYY-MM-DD date' };
    }
    normalizedStartDate = input.startDate.trim();
  }

  let normalizedEndDate: string | undefined;
  if (hasEndDate) {
    if (typeof input.endDate !== 'string' || !isValidYmd(input.endDate.trim())) {
      return { ok: false, error: 'Invalid endDate; expected a valid YYYY-MM-DD date' };
    }
    normalizedEndDate = input.endDate.trim();
  }

  if (normalizedStartDate && normalizedEndDate && normalizedEndDate < normalizedStartDate) {
    return { ok: false, error: 'endDate cannot be before startDate' };
  }

  let startDateObj: Date | null;
  if (hasStartTime) {
    startDateObj = parseDateInput(input.startTime);
    if (!startDateObj) {
      return { ok: false, error: 'Invalid startTime' };
    }
  } else if (normalizedStartDate) {
    const offset = getFallbackTimezoneOffset();
    startDateObj = new Date(`${normalizedStartDate}T00:00:00${offset}`);
    if (Number.isNaN(startDateObj.getTime())) {
      return { ok: false, error: 'Invalid startDate' };
    }
  } else {
    return { ok: false, error: 'Start time or start date is required' };
  }

  let endDateObj: Date | null;
  if (hasEndTime) {
    endDateObj = parseDateInput(input.endTime);
    if (!endDateObj) {
      return { ok: false, error: 'Invalid endTime' };
    }
  } else {
    endDateObj = new Date(startDateObj.getTime() + 60 * 60 * 1000);
    if (Number.isNaN(endDateObj.getTime())) {
      return { ok: false, error: 'Invalid endTime' };
    }
  }

  if (endDateObj.getTime() < startDateObj.getTime()) {
    return { ok: false, error: 'End time cannot be before start time' };
  }

  return {
    ok: true,
    startTime: startDateObj.toISOString(),
    endTime: endDateObj.toISOString(),
    startDate: normalizedStartDate,
    endDate: normalizedEndDate,
  };
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { title, startTime, endTime, startDate, endDate, isAllDay, location, description, calendarName } = body || {};

    if (!title || !String(title).trim()) {
      return NextResponse.json({ success: false, error: 'Event title is required' }, { status: 400 });
    }
    if (!startTime && !startDate) {
      return NextResponse.json({ success: false, error: 'Start time or start date is required' }, { status: 400 });
    }

    const validatedDates = parseAndValidateEventDates({ startTime, endTime, startDate, endDate });
    if (!validatedDates.ok) {
      return NextResponse.json({ success: false, error: validatedDates.error }, { status: 400 });
    }

    const event = await createAppleCalendarEvent({
      title: String(title),
      startTime: validatedDates.startTime,
      endTime: validatedDates.endTime,
      startDate: validatedDates.startDate,
      endDate: validatedDates.endDate,
      isAllDay: Boolean(isAllDay),
      location: location ? String(location) : undefined,
      description: description ? String(description) : undefined,
      calendarName: calendarName ? String(calendarName) : undefined,
    });

    return NextResponse.json({ success: true, event });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json();
    const {
      id,
      oldTitle,
      oldDate,
      isRecurring,
      title,
      startTime,
      endTime,
      startDate,
      endDate,
      isAllDay,
      location,
      description,
      calendarName,
    } = body || {};

    if (isRecurring) {
      return NextResponse.json(
        { success: false, error: 'Recurring events are read-only in Life OS. Edit the series in Apple Calendar.' },
        { status: 400 }
      );
    }
    if (!id && !oldTitle) {
      return NextResponse.json({ success: false, error: 'Missing event id' }, { status: 400 });
    }
    if (!title || !String(title).trim() || (!startTime && !startDate)) {
      return NextResponse.json({ success: false, error: 'Title and start date/time are required' }, { status: 400 });
    }

    const validatedDates = parseAndValidateEventDates({ startTime, endTime, startDate, endDate });
    if (!validatedDates.ok) {
      return NextResponse.json({ success: false, error: validatedDates.error }, { status: 400 });
    }

    const { event, deletedOld } = await updateAppleCalendarEvent({
      uid: id ? String(id) : undefined,
      oldTitle: oldTitle ? String(oldTitle) : undefined,
      oldDate: oldDate ? String(oldDate) : undefined,
      title: String(title),
      startTime: validatedDates.startTime,
      endTime: validatedDates.endTime,
      startDate: validatedDates.startDate,
      endDate: validatedDates.endDate,
      isAllDay: Boolean(isAllDay),
      location: location ? String(location) : undefined,
      description: description ? String(description) : undefined,
      calendarName: calendarName ? String(calendarName) : undefined,
    });

    return NextResponse.json({ success: true, event, deletedOld });
  } catch (err: any) {
    const msg = err?.message || '';
    const status = /recurring/i.test(msg)
      ? 400
      : /not found/i.test(msg)
      ? 404
      : /multiple matching/i.test(msg)
      ? 409
      : 500;
    return NextResponse.json({ success: false, error: err.message }, { status });
  }
}

export async function DELETE(req: Request) {
  try {
    const body = await req.json();
    const { id, title, targetDate, startDate, startTime, isRecurring } = body || {};

    if (isRecurring) {
      return NextResponse.json(
        { success: false, error: 'Recurring events cannot be deleted from Life OS. Delete the series in Apple Calendar.' },
        { status: 400 }
      );
    }
    if (!id && !title) {
      return NextResponse.json({ success: false, error: 'Missing event id or title' }, { status: 400 });
    }

    const resolvedDate = targetDate || startDate || startTime;
    const result = await deleteAppleCalendarEventByUid(
      String(id || ''),
      title ? String(title) : undefined,
      30,
      120,
      resolvedDate ? String(resolvedDate) : undefined
    );
    if (result.skippedRecurring) {
      return NextResponse.json(
        { success: false, error: 'Recurring events cannot be deleted from Life OS. Delete the series in Apple Calendar.' },
        { status: 400 }
      );
    }
    if (result.ambiguousCount && result.ambiguousCount > 1) {
      return NextResponse.json(
        {
          success: false,
          error: `Multiple matching events (${result.ambiguousCount}) found in Apple Calendar. Refusing ambiguous delete.`,
        },
        { status: 409 }
      );
    }
    if (result.deletedCount === 0) {
      return NextResponse.json({ success: false, error: 'Event not found in Apple Calendar' }, { status: 404 });
    }

    return NextResponse.json({ success: true, deletedCount: result.deletedCount });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
