import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/lib/gemini.ts') && specifier === './types') {
      return { url: 'test-stub://types', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source:
          'export const CalendarEvent = undefined; export const ReminderTask = undefined; export const EmailThread = undefined; export const DailyBriefing = undefined;',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

// Ensure generateDailyBriefing deterministically uses the backup fallback path without network calls
delete process.env.GEMINI_API_KEY;

const { generateDailyBriefing } = await import('../lib/gemini.ts');

function makeUpcomingEvent(title = 'Quarterly Review') {
  const start = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 60 * 60 * 1000);
  return {
    id: 'evt-1',
    title,
    calendarName: 'Work',
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    isAllDay: false,
  };
}

function makeReminder(id, title, isCompleted) {
  return {
    id,
    uid: id,
    title,
    listName: 'Reminders',
    isCompleted,
    priority: 0,
  };
}

function makeEmail(subject = 'Contract Signature Needed') {
  return {
    id: 'mail-1',
    threadId: 'thread-1',
    senderName: 'Alex',
    senderEmail: 'alex@example.com',
    subject,
    receivedAt: new Date().toISOString(),
    snippet: 'Please review and sign today.',
    isUnread: true,
    isImportant: true,
  };
}

test('backup daily briefing filters out completed reminders and uses the first open reminder', async () => {
  const reminders = [
    makeReminder('r-done', 'Already finished task', true),
    makeReminder('r-test', '[Life OS Test] placeholder', false),
    makeReminder('r-open', 'Submit quarterly report', false),
  ];

  const briefing = await generateDailyBriefing([], reminders, [makeEmail()], 'Asia/Kuala_Lumpur');

  assert.deepEqual(
    briefing.topPriorities.map(p => ({ rank: p.rank, title: p.title, source: p.source })),
    [
      { rank: 1, title: 'Submit quarterly report', source: 'REMINDER' },
      { rank: 2, title: 'Contract Signature Needed', source: 'GMAIL' },
    ]
  );
});

test('backup daily briefing omits reminders when all reminders are completed and ranks sequentially', async () => {
  const reminders = [
    makeReminder('r-done-1', 'Finished task 1', true),
    makeReminder('r-done-2', 'Finished task 2', true),
  ];

  const briefingWithEvent = await generateDailyBriefing(
    [makeUpcomingEvent('Board Call')],
    reminders,
    [makeEmail('Invoice Approval')],
    'Asia/Kuala_Lumpur'
  );

  assert.deepEqual(
    briefingWithEvent.topPriorities.map(p => ({ rank: p.rank, title: p.title, source: p.source })),
    [
      { rank: 1, title: 'Board Call', source: 'CALENDAR' },
      { rank: 2, title: 'Invoice Approval', source: 'GMAIL' },
    ]
  );

  const briefingEmailOnly = await generateDailyBriefing([], reminders, [makeEmail('Invoice Approval')], 'Asia/Kuala_Lumpur');

  assert.deepEqual(
    briefingEmailOnly.topPriorities.map(p => ({ rank: p.rank, title: p.title, source: p.source })),
    [{ rank: 1, title: 'Invoice Approval', source: 'GMAIL' }]
  );
});

test('backup daily briefing assigns sequential ranks across all three sources or empty inputs', async () => {
  const fullBriefing = await generateDailyBriefing(
    [makeUpcomingEvent('Design Sync')],
    [makeReminder('r-open', 'Call accountant', false)],
    [makeEmail('Flight Itinerary')],
    'Asia/Kuala_Lumpur'
  );

  assert.deepEqual(
    fullBriefing.topPriorities.map(p => ({ rank: p.rank, source: p.source })),
    [
      { rank: 1, source: 'CALENDAR' },
      { rank: 2, source: 'REMINDER' },
      { rank: 3, source: 'GMAIL' },
    ]
  );

  const emptyBriefing = await generateDailyBriefing(
    [],
    [makeReminder('r-done', 'Done item', true)],
    [],
    'Asia/Kuala_Lumpur'
  );

  assert.deepEqual(emptyBriefing.topPriorities, []);
});
