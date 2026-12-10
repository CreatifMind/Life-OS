import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const caldavCalls = {
  create: [],
  update: [],
  delete: [],
};
globalThis.__testCalendarApiCaldav = caldavCalls;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'next/server') {
      return { url: 'test-stub://next-server', shortCircuit: true };
    }
    if (specifier === '@/lib/caldav') {
      return { url: 'test-stub://caldav', shortCircuit: true };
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
    if (url === 'test-stub://caldav') {
      return {
        format: 'module',
        source: `
          export async function createAppleCalendarEvent(input) {
            globalThis.__testCalendarApiCaldav.create.push(input);
            return { id: 'evt-created', ...input };
          }
          export async function updateAppleCalendarEvent(input) {
            globalThis.__testCalendarApiCaldav.update.push(input);
            return { event: { id: input.uid || 'evt-updated', ...input }, deletedOld: true };
          }
          export async function deleteAppleCalendarEventByUid(...args) {
            globalThis.__testCalendarApiCaldav.delete.push(args);
            return { deletedCount: 1 };
          }
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const calendarRoute = await import('../app/api/calendar/route.ts');

const originalTimezoneOffset = process.env.TIMEZONE_OFFSET;

function makeJsonRequest(method, body) {
  return new Request('http://localhost:3000/api/calendar', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function resetState() {
  caldavCalls.create.length = 0;
  caldavCalls.update.length = 0;
  caldavCalls.delete.length = 0;
  if (originalTimezoneOffset === undefined) {
    delete process.env.TIMEZONE_OFFSET;
  } else {
    process.env.TIMEZONE_OFFSET = originalTimezoneOffset;
  }
}

test.beforeEach(resetState);
test.afterEach(resetState);

test('POST /api/calendar returns 400 on invalid dates or inverted ranges instead of 500 RangeError', async () => {
  const invalidPayloads = [
    { title: 'Bad startTime', startTime: 'not-a-date' },
    { title: 'Whitespace startTime', startTime: '   ' },
    { title: 'Bad endTime', startTime: '2026-12-11T09:00:00Z', endTime: 'not-a-date' },
    { title: 'Non-string startTime', startTime: { bad: true } },
    { title: 'Out-of-range timestamp', startTime: 1e20 },
    { title: 'Bad startDate format', startDate: 'invalid-date' },
    { title: 'Non-existent calendar startDate', startDate: '2026-02-31' },
    { title: 'Bad endDate', startDate: '2026-12-11', endDate: '2026-13-01' },
    { title: 'Inverted startTime/endTime', startTime: '2026-12-11T11:00:00Z', endTime: '2026-12-11T10:00:00Z' },
    { title: 'Inverted startDate/endDate', startDate: '2026-12-12', endDate: '2026-12-11', isAllDay: true },
  ];

  for (const payload of invalidPayloads) {
    const res = await calendarRoute.POST(makeJsonRequest('POST', payload));
    const json = await res.json();
    assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}, got ${res.status}: ${JSON.stringify(json)}`);
    assert.equal(json.success, false);
    assert.ok(typeof json.error === 'string' && json.error.length > 0);
  }

  assert.equal(caldavCalls.create.length, 0, 'createAppleCalendarEvent must not be called for invalid dates');
});

test('POST /api/calendar reads fallback offset from TIMEZONE_OFFSET and defaults to +08:00', async () => {
  process.env.TIMEZONE_OFFSET = '-05:00';
  let res = await calendarRoute.POST(
    makeJsonRequest('POST', {
      title: 'NYC All-Day',
      startDate: '2026-12-11',
      endDate: '2026-12-11',
      isAllDay: true,
    })
  );
  let json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.success, true);
  assert.equal(caldavCalls.create[0].startTime, '2026-12-11T05:00:00.000Z');
  assert.equal(caldavCalls.create[0].endTime, '2026-12-11T06:00:00.000Z');

  delete process.env.TIMEZONE_OFFSET;
  res = await calendarRoute.POST(
    makeJsonRequest('POST', {
      title: 'Default MYT Fallback',
      startDate: '2026-12-11',
      isAllDay: true,
    })
  );
  json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(caldavCalls.create[1].startTime, '2026-12-10T16:00:00.000Z');
  assert.equal(caldavCalls.create[1].endTime, '2026-12-10T17:00:00.000Z');

  process.env.TIMEZONE_OFFSET = 'not-an-offset';
  res = await calendarRoute.POST(
    makeJsonRequest('POST', {
      title: 'Malformed Env Fallback',
      startDate: '2026-12-11',
      isAllDay: true,
    })
  );
  assert.equal(res.status, 200);
  assert.equal(caldavCalls.create[2].startTime, '2026-12-10T16:00:00.000Z');
});

test('PATCH /api/calendar returns 400 on invalid or inverted dates and respects TIMEZONE_OFFSET', async () => {
  const invalidPayloads = [
    { id: 'evt-1', title: 'Bad startTime', startTime: 'not-a-date' },
    { id: 'evt-1', title: 'Bad endTime', startTime: '2026-12-11T09:00:00Z', endTime: 'nope' },
    { id: 'evt-1', title: 'Bad startDate', startDate: '2026-02-30' },
    { id: 'evt-1', title: 'Inverted times', startTime: '2026-12-11T15:00:00Z', endTime: '2026-12-11T14:00:00Z' },
    { id: 'evt-1', title: 'Inverted dates', startDate: '2026-12-15', endDate: '2026-12-14', isAllDay: true },
  ];

  for (const payload of invalidPayloads) {
    const res = await calendarRoute.PATCH(makeJsonRequest('PATCH', payload));
    const json = await res.json();
    assert.equal(res.status, 400, `Expected 400 for PATCH ${JSON.stringify(payload)}, got ${res.status}`);
    assert.equal(json.success, false);
  }
  assert.equal(caldavCalls.update.length, 0, 'updateAppleCalendarEvent must not be called for invalid dates');

  process.env.TIMEZONE_OFFSET = '+02:00';
  const validRes = await calendarRoute.PATCH(
    makeJsonRequest('PATCH', {
      id: 'evt-1',
      title: 'Updated Event',
      startDate: '2026-12-11',
      isAllDay: true,
    })
  );
  const validJson = await validRes.json();
  assert.equal(validRes.status, 200);
  assert.equal(validJson.success, true);
  assert.equal(caldavCalls.update.length, 1);
  assert.equal(caldavCalls.update[0].startTime, '2026-12-10T22:00:00.000Z');
  assert.equal(caldavCalls.update[0].endTime, '2026-12-10T23:00:00.000Z');
});
