import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.includes('/lib/gemini.ts') && specifier === './types') {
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
  assert.equal(emptyBriefing.emailHighlights, 'All priority inboxes are currently clear.');
  assert.deepEqual(emptyBriefing.warningsOrOverdue, []);
});

test('backup daily briefing flags Gmail total and partial outages instead of reporting clear inbox', async () => {
  const totalOutage = await generateDailyBriefing([], [], [], 'Asia/Kuala_Lumpur', {
    gmailUnavailable: true,
    failedGmailAccounts: ['work@example.com'],
  });
  assert.doesNotMatch(totalOutage.emailHighlights, /clear|inbox zero/i);
  assert.match(totalOutage.emailHighlights, /Gmail sync failed.*work@example\.com/i);
  assert.ok(
    totalOutage.warningsOrOverdue.some(w => /Gmail sync failed.*work@example\.com/i.test(w)),
    'warningsOrOverdue should flag Gmail sync failure'
  );

  const partialOutageEmpty = await generateDailyBriefing([], [], [], 'Asia/Kuala_Lumpur', {
    gmailUnavailable: false,
    failedGmailAccounts: ['work@example.com'],
  });
  assert.doesNotMatch(partialOutageEmpty.emailHighlights, /clear|inbox zero/i);
  assert.match(partialOutageEmpty.emailHighlights, /Gmail sync incomplete.*work@example\.com/i);
  assert.ok(
    partialOutageEmpty.warningsOrOverdue.some(w => /Gmail partial sync failure.*work@example\.com/i.test(w)),
    'warningsOrOverdue should flag partial Gmail sync failure'
  );

  const cachedDuringOutage = await generateDailyBriefing([], [], [makeEmail('Client Proposal')], 'Asia/Kuala_Lumpur', {
    gmailUnavailable: true,
  });
  assert.match(cachedDuringOutage.emailHighlights, /1 unread thread\(s\) shown.*Gmail sync issue/i);
  assert.ok(
    cachedDuringOutage.warningsOrOverdue.some(w => /Gmail sync failed/i.test(w)),
    'warningsOrOverdue should flag Gmail outage even when cached emails are shown'
  );
});

test('Gemini briefing prompt warns on Gmail total and partial sync outages instead of claiming no unread emails', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const origFetch = globalThis.fetch;
  const capturedPrompts = [];

  try {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    const { generateDailyBriefing: generateWithKey } = await import('../lib/gemini.ts?prompt-check=1');

    globalThis.fetch = async (_url, init) => {
      const parsedBody = JSON.parse(String(init?.body || '{}'));
      const promptText = parsedBody?.contents?.[0]?.parts?.[0]?.text || '';
      capturedPrompts.push(promptText);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      headline: 'Gmail sync issue requires attention.',
                      topPriorities: [],
                      agendaSummary: '• Open day',
                      emailHighlights: '• Gmail sync failed — reconnect account',
                      warningsOrOverdue: ['Gmail sync failed'],
                      suggestedPreparation: 'Reconnect Gmail to check unread messages.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    await generateWithKey([], [], [], 'Asia/Kuala_Lumpur', {
      gmailUnavailable: true,
      failedGmailAccounts: ['work@example.com'],
    });
    assert.match(capturedPrompts[0], /Gmail temporarily unavailable due to a sync failure \(work@example\.com\)/);
    assert.doesNotMatch(capturedPrompts[0], /\(No unread priority emails\)/);

    await generateWithKey([], [], [], 'Asia/Kuala_Lumpur', {
      gmailUnavailable: false,
      failedGmailAccounts: ['work@example.com'],
    });
    assert.match(capturedPrompts[1], /Partial Gmail sync warning: failed to refresh work@example\.com/);
    assert.doesNotMatch(capturedPrompts[1], /\(No unread priority emails\)/);

    await generateWithKey([], [], [makeEmail('Invoice')], 'Asia/Kuala_Lumpur', {
      gmailUnavailable: true,
      failedGmailAccounts: ['work@example.com'],
    });
    assert.match(capturedPrompts[2], /Gmail sync failure warning: failed to refresh Gmail \(work@example\.com\)/);
    assert.match(capturedPrompts[2], /previously synced and may be outdated/);
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevKey;
    }
  }
});
