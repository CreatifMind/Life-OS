import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const mockState = {
  events: [],
  reminders: [],
  remindersError: null,
  emails: [],
  rules: [],
  prompts: [],
  aiOutput: { reply: 'Done', actions: [] },
  addPendingReminderCalls: [],
  completeReminderCalls: [],
  completeReminderResult: null,
  updateEventCalls: [],
  deleteByUidCalls: [],
  deleteByTitleCalls: [],
  deleteByTitleResult: { deletedCount: 0 },
  deleteByUidResult: { deletedCount: 1 },
  updateEventError: null,
};

globalThis.__assistantChatMock = mockState;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
      return { url: 'test-stub://next-server', shortCircuit: true };
    }
    if (specifier === '@/lib/caldav') {
      return { url: 'test-stub://caldav', shortCircuit: true };
    }
    if (specifier === '@/lib/gmail') {
      return { url: 'test-stub://gmail', shortCircuit: true };
    }
    if (specifier === '@/lib/gemini') {
      return { url: 'test-stub://gemini', shortCircuit: true };
    }
    if (specifier === '@/lib/db') {
      return { url: 'test-stub://db', shortCircuit: true };
    }
    if (specifier === '@/lib/types') {
      return { url: 'test-stub://types', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test-stub://next-server') {
      const serverPath = JSON.stringify(path.join(rootDir, 'node_modules/next/server.js'));
      return {
        format: 'module',
        source: `
          import { createRequire } from 'node:module';
          const req = createRequire(${serverPath});
          const nextServer = req(${serverPath});
          export const NextRequest = nextServer.NextRequest;
          export const NextResponse = nextServer.NextResponse;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source: `
          export const AssistantActionReceipt = undefined;
          export const CalendarEvent = undefined;
          export const ReminderTask = undefined;
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://caldav') {
      return {
        format: 'module',
        source: `
          export async function fetchLiveCalendarEventsWithStatus() {
            const s = globalThis.__assistantChatMock;
            return { events: s.events, failedCalendars: [], totalCalendars: 2 };
          }
          export async function fetchLiveReminders() {
            const s = globalThis.__assistantChatMock;
            if (s.remindersError) throw s.remindersError;
            return s.reminders;
          }
          export async function createAppleCalendarEvent(input) {
            return { id: 'created-1', ...input, calendarName: input.calendarName || 'Personal', isAllDay: Boolean(input.isAllDay) };
          }
          export async function updateAppleCalendarEvent(input) {
            const s = globalThis.__assistantChatMock;
            s.updateEventCalls.push(input);
            if (s.updateEventError) throw s.updateEventError;
            return {
              event: {
                id: input.uid || 'updated-1',
                title: input.title,
                calendarName: input.calendarName || 'Personal',
                startTime: input.startTime,
                endTime: input.endTime,
                startDate: input.startDate,
                endDate: input.endDate,
                isAllDay: Boolean(input.isAllDay),
              },
              deletedOld: 1,
            };
          }
          export async function deleteAppleCalendarEventByUid(...args) {
            const s = globalThis.__assistantChatMock;
            s.deleteByUidCalls.push(args);
            return s.deleteByUidResult;
          }
          export async function deleteAppleCalendarEventByTitle(...args) {
            const s = globalThis.__assistantChatMock;
            s.deleteByTitleCalls.push(args);
            return s.deleteByTitleResult;
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://gmail') {
      return {
        format: 'module',
        source: `
          export async function fetchRecentEmails() {
            return globalThis.__assistantChatMock.emails;
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://gemini') {
      return {
        format: 'module',
        source: `
          export async function callGeminiJson(prompt) {
            globalThis.__assistantChatMock.prompts.push(prompt);
            return globalThis.__assistantChatMock.aiOutput;
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://db') {
      return {
        format: 'module',
        source: `
          export async function addPendingReminder(input) {
            const s = globalThis.__assistantChatMock;
            s.addPendingReminderCalls.push(input);
            return {
              id: 'pending-1',
              uid: 'pending-1',
              title: input.title,
              listName: input.listName || 'Reminders',
              isCompleted: false,
              priority: 0,
              dueDate: input.clearDueDate ? undefined : input.dueDate,
              clearDueDate: Boolean(input.clearDueDate) || undefined,
              notes: input.clearNotes ? undefined : input.notes,
              clearNotes: Boolean(input.clearNotes) || undefined,
              replaceTitle: input.replaceTitle,
            };
          }
          export async function completeSyncedReminderByTitleDetailed(title, options) {
            const s = globalThis.__assistantChatMock;
            s.completeReminderCalls.push({ title, options });
            if (s.completeReminderResult) {
              return typeof s.completeReminderResult === 'function'
                ? s.completeReminderResult(title, options)
                : s.completeReminderResult;
            }
            return { status: 'completed', matchedTitle: title, matchedBy: 'exact' };
          }
          export async function completeSyncedReminderByTitle(title, options) {
            const res = await completeSyncedReminderByTitleDetailed(title, options);
            return res.status === 'completed';
          }
          export async function getAssistantRules() {
            return globalThis.__assistantChatMock.rules;
          }
          export async function addAssistantRule(rule) {
            globalThis.__assistantChatMock.rules.push(rule);
            return globalThis.__assistantChatMock.rules;
          }
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const chatRoute = await import('../app/api/assistant/chat/route.ts');

function resetMockState() {
  mockState.events = [];
  mockState.reminders = [];
  mockState.remindersError = null;
  mockState.emails = [];
  mockState.rules = [];
  mockState.prompts = [];
  mockState.aiOutput = { reply: 'Done', actions: [] };
  mockState.addPendingReminderCalls = [];
  mockState.completeReminderCalls = [];
  mockState.completeReminderResult = null;
  mockState.updateEventCalls = [];
  mockState.deleteByUidCalls = [];
  mockState.deleteByTitleCalls = [];
  mockState.deleteByTitleResult = { deletedCount: 0 };
  mockState.deleteByUidResult = { deletedCount: 1 };
  mockState.updateEventError = null;
}

function makeChatRequest(message, extra = {}) {
  return new Request('https://app.example.com/api/assistant/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      message,
      timeZone: 'Asia/Kuala_Lumpur',
      utcOffset: '+08:00',
      ...extra,
    }),
  });
}

test.beforeEach(() => {
  resetMockState();
});

test('UPDATE_REMINDER preserves existing listName, dueDate, and notes when omitted or empty', async () => {
  mockState.reminders = [
    {
      id: 'rem-completed',
      uid: 'rem-completed',
      title: 'Submit Q4 report',
      listName: 'Archive',
      isCompleted: true,
      priority: 0,
      dueDate: '2026-11-01T00:00:00.000Z',
      notes: 'Old completed copy',
    },
    {
      id: 'rem-sub',
      uid: 'rem-sub',
      title: 'Submit Q4 report draft',
      listName: 'Personal',
      isCompleted: false,
      priority: 0,
      dueDate: '2026-12-12T00:00:00.000Z',
      notes: 'Draft note',
    },
    {
      id: 'rem-exact',
      uid: 'rem-exact',
      title: 'Submit Q4 report',
      listName: 'Work',
      isCompleted: false,
      priority: 0,
      dueDate: '2026-12-15T10:00:00.000Z',
      notes: 'Include APAC numbers',
    },
  ];

  mockState.aiOutput = {
    reply: 'Renamed your reminder.',
    actions: [
      {
        type: 'UPDATE_REMINDER',
        existingTitle: 'Submit Q4 report',
        newTitle: 'Submit Final Q4 Report',
        dueDate: '',
        clearDueDate: false,
        notes: 'empty',
      },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Rename Submit Q4 report to Submit Final Q4 Report'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.equal(body.mutatedReminders, true);
  assert.equal(mockState.addPendingReminderCalls.length, 1);

  assert.deepEqual(mockState.addPendingReminderCalls[0], {
    title: 'Submit Final Q4 Report',
    listName: 'Work',
    replaceTitle: 'Submit Q4 report',
    dueDate: '2026-12-15T10:00:00.000Z',
    clearDueDate: false,
    notes: 'Include APAC numbers',
    clearNotes: false,
  });
});

test('UPDATE_REMINDER clears dueDate when clearDueDate is true while preserving listName and notes', async () => {
  mockState.reminders = [
    {
      id: 'rem-1',
      uid: 'rem-1',
      title: 'Renew passport',
      listName: 'Errands',
      isCompleted: false,
      priority: 0,
      dueDate: '2026-12-20T09:00:00.000Z',
      notes: 'Bring 2 photos',
    },
  ];

  mockState.aiOutput = {
    reply: 'Cleared the due date.',
    actions: [
      {
        type: 'UPDATE_REMINDER',
        existingTitle: 'Renew passport',
        newTitle: 'Renew passport',
        clearDueDate: true,
      },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Clear the due date on Renew passport'));
  assert.equal(res.status, 200);
  assert.equal(mockState.addPendingReminderCalls.length, 1);

  assert.deepEqual(mockState.addPendingReminderCalls[0], {
    title: 'Renew passport',
    listName: 'Errands',
    replaceTitle: 'Renew passport',
    dueDate: undefined,
    clearDueDate: true,
    notes: 'Bring 2 photos',
    clearNotes: false,
  });
});

test('UPDATE_REMINDER updates provided fields and does not treat notes starting with "Empty" as empty', async () => {
  mockState.reminders = [
    {
      id: 'rem-2',
      uid: 'rem-2',
      title: 'Kitchen chores',
      listName: 'Home',
      isCompleted: false,
      priority: 0,
      dueDate: '2026-12-16T11:00:00.000Z',
      notes: 'Wipe counters',
    },
  ];

  mockState.aiOutput = {
    reply: 'Updated notes.',
    actions: [
      {
        type: 'UPDATE_REMINDER',
        existingTitle: 'Kitchen',
        notes: 'Empty the dishwasher before 8pm',
      },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Update Kitchen chores note to Empty the dishwasher before 8pm'));
  assert.equal(res.status, 200);
  assert.equal(mockState.addPendingReminderCalls.length, 1);

  assert.deepEqual(mockState.addPendingReminderCalls[0], {
    title: 'Kitchen chores',
    listName: 'Home',
    replaceTitle: 'Kitchen chores',
    dueDate: '2026-12-16T11:00:00.000Z',
    clearDueDate: false,
    notes: 'Empty the dishwasher before 8pm',
    clearNotes: false,
  });
});

test('DELETE_EVENT skips calendar event candidates whose date does not match explicit existingDate', async () => {
  mockState.events = [
    {
      id: 'evt-dec-15',
      title: 'Team Sync',
      calendarName: 'Work',
      startTime: '2026-12-15T02:00:00.000Z', // 10:00 AM MYT on 2026-12-15
      endTime: '2026-12-15T03:00:00.000Z',
      isAllDay: false,
    },
  ];

  mockState.aiOutput = {
    reply: 'Deleted Team Sync on Dec 11.',
    actions: [
      {
        type: 'DELETE_EVENT',
        existingTitle: 'Team Sync',
        existingDate: '2026-12-11',
      },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Delete Team Sync on Dec 11'));
  assert.equal(res.status, 200);
  const body = await res.json();

  // Must NOT delete the Dec 15 event by UID
  assert.equal(mockState.deleteByUidCalls.length, 0);
  // Must fall back to date-scoped title lookup with explicit existingDate
  assert.equal(mockState.deleteByTitleCalls.length, 1);
  assert.deepEqual(mockState.deleteByTitleCalls[0], ['Team Sync', 30, 120, '2026-12-11']);
  assert.equal(body.mutatedCalendar, false);
  assert.equal(body.actionResults[0].status, 'skipped');
});

test('MOVE_EVENT skips non-matching dates for both timed and all-day events, and matches exact date when present', async () => {
  mockState.events = [
    {
      id: 'evt-trip',
      title: 'Penang Trip',
      calendarName: 'Personal',
      startTime: '2026-12-18T00:00:00+08:00',
      endTime: '2026-12-20T00:00:00+08:00',
      startDate: '2026-12-18',
      endDate: '2026-12-19',
      isAllDay: true,
    },
    {
      id: 'evt-sync-15',
      title: 'Team Sync',
      calendarName: 'Work',
      startTime: '2026-12-15T02:00:00.000Z',
      endTime: '2026-12-15T03:00:00.000Z',
      isAllDay: false,
    },
  ];

  // 1) Mismatched date on all-day event (Dec 20 is outside inclusive Dec 18-19) -> must NOT match evt-trip
  mockState.updateEventError = new Error('Original event not found in Apple Calendar.');
  mockState.aiOutput = {
    reply: 'Moved Penang Trip.',
    actions: [
      {
        type: 'MOVE_EVENT',
        existingTitle: 'Penang Trip',
        existingDate: '2026-12-20',
        isAllDay: true,
        startDate: '2026-12-22',
        endDate: '2026-12-23',
      },
    ],
  };

  const missRes = await chatRoute.POST(makeChatRequest('Move Penang Trip on Dec 20 to Dec 22-23'));
  assert.equal(missRes.status, 200);
  const missBody = await missRes.json();
  assert.equal(mockState.updateEventCalls.length, 1);
  assert.equal(mockState.updateEventCalls[0].uid, undefined);
  assert.equal(mockState.updateEventCalls[0].oldDate, '2026-12-20');
  assert.equal(missBody.actionResults[0].status, 'error');

  // 2) Matching date on timed event (2026-12-15 MYT) -> matches evt-sync-15 by UID
  mockState.updateEventCalls = [];
  mockState.updateEventError = null;
  mockState.aiOutput = {
    reply: 'Moved Team Sync.',
    actions: [
      {
        type: 'MOVE_EVENT',
        existingTitle: 'Team Sync',
        existingDate: '2026-12-15',
        startTime: '2026-12-16T10:00:00+08:00',
        endTime: '2026-12-16T11:00:00+08:00',
      },
    ],
  };

  const hitRes = await chatRoute.POST(makeChatRequest('Move Team Sync on Dec 15 to Dec 16 at 10am'));
  assert.equal(hitRes.status, 200);
  const hitBody = await hitRes.json();
  assert.equal(mockState.updateEventCalls.length, 1);
  assert.equal(mockState.updateEventCalls[0].uid, 'evt-sync-15');
  assert.equal(mockState.updateEventCalls[0].oldTitle, 'Team Sync');
  assert.equal(hitBody.mutatedCalendar, true);
  assert.equal(hitBody.actionResults[0].status, 'success');
});

test('UPDATE_REMINDER does not hijack a wrong-date calendar event when existingDate mismatches', async () => {
  mockState.events = [
    {
      id: 'evt-dec-15',
      title: 'Dentist',
      calendarName: 'Personal',
      startTime: '2026-12-15T02:00:00.000Z',
      endTime: '2026-12-15T03:00:00.000Z',
      isAllDay: false,
    },
  ];
  mockState.reminders = [];

  mockState.aiOutput = {
    reply: 'Updated Dentist.',
    actions: [
      {
        type: 'UPDATE_REMINDER',
        existingTitle: 'Dentist',
        existingDate: '2026-12-11',
        newTitle: 'Dentist Checkup',
      },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Rename Dentist on Dec 11 to Dentist Checkup'));
  assert.equal(res.status, 200);

  // Must NOT touch the Dec 15 calendar event
  assert.equal(mockState.updateEventCalls.length, 0);
  assert.equal(mockState.addPendingReminderCalls.length, 1);
});

test('COMPLETE_REMINDER asks for clarification and does not mutate when multiple open reminders match', async () => {
  mockState.completeReminderResult = {
    status: 'ambiguous',
    matchCount: 2,
    matches: [
      { title: 'Submit Q4 report', listName: 'Work' },
      { title: 'Review Q4 report', listName: 'Work' },
    ],
  };

  mockState.aiOutput = {
    reply: 'Done! I marked your Q4 report reminder as completed.',
    actions: [
      {
        type: 'COMPLETE_REMINDER',
        existingTitle: 'Q4 report',
      },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Complete my Q4 report reminder'));
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.success, true);
  assert.equal(body.mutatedReminders, false);
  assert.equal(mockState.completeReminderCalls.length, 1);
  assert.deepEqual(mockState.completeReminderCalls[0], {
    title: 'Q4 report',
    options: { listName: undefined },
  });
  assert.equal(body.actionResults.length, 1);
  assert.equal(body.actionResults[0].status, 'skipped');
  assert.match(body.actionResults[0].label, /Multiple open reminders match "Q4 report"/);
  assert.doesNotMatch(body.reply, /Done! I marked/i);
  assert.match(body.reply, /Multiple open reminders match "Q4 report"/);
  assert.match(body.reply, /"Submit Q4 report"/);
  assert.match(body.reply, /"Review Q4 report"/);
  assert.match(body.reply, /Which one would you like me to complete\?/);
});

test('COMPLETE_REMINDER includes list names when ambiguous reminders share identical titles and passes listName on disambiguation', async () => {
  mockState.completeReminderResult = {
    status: 'ambiguous',
    matchCount: 2,
    matches: [
      { title: 'Call John', listName: 'Work' },
      { title: 'Call John', listName: 'Personal' },
    ],
  };

  mockState.aiOutput = {
    reply: 'Marked Call John done.',
    actions: [{ type: 'COMPLETE_REMINDER', existingTitle: 'Call John' }],
  };

  const ambigRes = await chatRoute.POST(makeChatRequest('Complete Call John'));
  assert.equal(ambigRes.status, 200);
  const ambigBody = await ambigRes.json();
  assert.equal(ambigBody.mutatedReminders, false);
  assert.match(ambigBody.reply, /"Call John" \(Work\)/);
  assert.match(ambigBody.reply, /"Call John" \(Personal\)/);

  // Follow-up with listName disambiguation succeeds
  mockState.completeReminderCalls = [];
  mockState.completeReminderResult = {
    status: 'completed',
    matchedTitle: 'Call John',
    matchedBy: 'exact',
  };
  mockState.aiOutput = {
    reply: 'Completed Call John in Work.',
    actions: [{ type: 'COMPLETE_REMINDER', existingTitle: 'Call John', listName: 'Work' }],
  };

  const okRes = await chatRoute.POST(makeChatRequest('The one in Work'));
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.mutatedReminders, true);
  assert.deepEqual(mockState.completeReminderCalls[0], {
    title: 'Call John',
    options: { listName: 'Work' },
  });
  assert.equal(okBody.actionResults[0].status, 'success');
  assert.equal(okBody.actionResults[0].label, 'Completed "Call John"');
});

test('COMPLETE_REMINDER appends clarification when paired with another succeeded action', async () => {
  mockState.completeReminderResult = {
    status: 'ambiguous',
    matchCount: 2,
    matches: [
      { title: 'Pay electricity bill', listName: 'Home' },
      { title: 'Pay water bill', listName: 'Home' },
    ],
  };

  mockState.aiOutput = {
    reply: 'Added Buy eggs and handled your bill reminder.',
    actions: [
      { type: 'ADD_REMINDER', title: 'Buy eggs', listName: 'Groceries' },
      { type: 'COMPLETE_REMINDER', existingTitle: 'Pay' },
    ],
  };

  const res = await chatRoute.POST(makeChatRequest('Add Buy eggs and complete Pay'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.createdReminders.length, 1);
  assert.equal(body.mutatedReminders, false);
  assert.match(body.reply, /Added Buy eggs/);
  assert.match(body.reply, /Multiple open reminders match "Pay"/);
  assert.match(body.reply, /"Pay electricity bill"/);
  assert.match(body.reply, /"Pay water bill"/);
});

test('passes a clear warning to the AI assistant when reminders fail to load instead of claiming there are none', async () => {
  mockState.remindersError = new Error('Supabase connection timed out');
  mockState.aiOutput = {
    reply: 'Your reminders are temporarily unavailable right now.',
    actions: [],
  };

  const res = await chatRoute.POST(makeChatRequest('What reminders do I have today?'));
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.success, true);
  assert.equal(body.remindersUnavailable, true);
  assert.equal(mockState.prompts.length, 1);

  const remindersSection = mockState.prompts[0]
    .split('=== APPLE REMINDERS ===')[1]
    .split('=== UNREAD GMAIL MESSAGES ===')[0];

  assert.doesNotMatch(remindersSection, /\(No reminders\)/);
  assert.match(remindersSection, /temporarily unavailable/i);
  assert.match(remindersSection, /do not state that there are no reminders|task list is empty/i);
});

test('reports (No reminders) when reminders load successfully and the list is genuinely empty', async () => {
  mockState.reminders = [];
  mockState.aiOutput = {
    reply: 'You have no open reminders.',
    actions: [],
  };

  const res = await chatRoute.POST(makeChatRequest('What reminders do I have today?'));
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.success, true);
  assert.equal(body.remindersUnavailable, undefined);
  assert.equal(mockState.prompts.length, 1);

  const remindersSection = mockState.prompts[0]
    .split('=== APPLE REMINDERS ===')[1]
    .split('=== UNREAD GMAIL MESSAGES ===')[0];

  assert.match(remindersSection, /\(No reminders\)/);
  assert.doesNotMatch(remindersSection, /temporarily unavailable/i);
});
