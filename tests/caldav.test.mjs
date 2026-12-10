import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Stub ./db and ./types cleanly so lib/caldav.ts runs offline without pg or type-only import errors
const appSettings = new Map();
globalThis.__testAppSettings = appSettings;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/lib/caldav.ts')) {
      if (specifier === './types') {
        return { url: 'test-stub://types', shortCircuit: true };
      }
      if (specifier === './db') {
        return { url: 'test-stub://db', shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'test-stub://types') {
      return {
        format: 'module',
        source: 'export const CalendarEvent = undefined; export const ReminderTask = undefined;',
        shortCircuit: true,
      };
    }
    if (url === 'test-stub://db') {
      return {
        format: 'module',
        source: `
          export async function getAppSetting(key) { return globalThis.__testAppSettings.get(key) ?? null; }
          export async function saveAppSetting(key, val) { globalThis.__testAppSettings.set(key, val); }
          export async function getSyncedReminders() { return []; }
          export async function updateSyncedReminderStatus() {}
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const caldav = await import('../lib/caldav.ts');
const client = await import('../lib/client.ts');

function makeResponse(status, text, headers = {}) {
  const normalized = new Headers(headers);
  return {
    status,
    url: '',
    headers: normalized,
    async text() {
      return text;
    },
  };
}

function discoveryResponses(partition, calHref = '/123/calendars/personal/') {
  return {
    principal: makeResponse(
      200,
      `<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop><d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>`,
      { 'x-apple-user-partition': String(partition) }
    ),
    home: makeResponse(
      200,
      `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-home-set><d:href>/123/calendars/</d:href></c:calendar-home-set></d:prop></d:propstat></d:response></d:multistatus>`
    ),
    collections: makeResponse(
      200,
      `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
        <d:response>
          <d:href>${calHref}</d:href>
          <d:propstat><d:prop>
            <d:displayname>Personal</d:displayname>
            <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
          </d:prop></d:propstat>
        </d:response>
      </d:multistatus>`
    ),
  };
}

function makeReportXml(items) {
  return `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
${items
  .map(
    item => `  <d:response>
    <d:href>${item.href}</d:href>
    <d:propstat><d:prop><c:calendar-data>${item.ics}</c:calendar-data></d:prop></d:propstat>
  </d:response>`
  )
  .join('\n')}
</d:multistatus>`;
}

const originalFetch = globalThis.fetch;

test.afterEach(async () => {
  globalThis.fetch = originalFetch;
  appSettings.clear();
  await caldav.invalidateCollectionsCache();
});

test('stale-URL 401/404/410 triggers rediscovery and retry in findMatchingCalendarResources', async () => {
  for (const staleStatus of [401, 404, 410]) {
    await caldav.invalidateCollectionsCache();
    let activePartition = 10;
    const requests = [];

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = init.method || 'GET';
      requests.push({ url: u, method });

      if (method === 'PROPFIND') {
        const disc = discoveryResponses(activePartition);
        if (u === 'https://caldav.icloud.com/') return disc.principal;
        if (u.includes('/principal/')) return disc.home;
        if (u.includes('/calendars/')) return disc.collections;
      }

      if (method === 'REPORT') {
        if (u.includes('p10-caldav.icloud.com')) {
          activePartition = 22;
          return makeResponse(staleStatus, 'stale partition');
        }
        if (u.includes('p22-caldav.icloud.com')) {
          return makeResponse(
            200,
            makeReportXml([
              {
                href: '/123/calendars/personal/evt-1.ics',
                ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-1\r\nSUMMARY:Dentist\r\nDTSTART:20261212T020000Z\r\nDTEND:20261212T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
              },
            ])
          );
        }
      }

      if (method === 'DELETE') {
        assert.equal(u, 'https://p22-caldav.icloud.com/123/calendars/personal/evt-1.ics');
        return makeResponse(204, '');
      }

      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    // Prime cache with stale p10 URL
    await caldav.discoverCollections(true);
    const result = await caldav.deleteAppleCalendarEventByUid('evt-1', 'Dentist');

    assert.equal(result.deletedCount, 1, `Expected delete to succeed after HTTP ${staleStatus} rediscovery`);
    assert.equal(result.deletedCalendar, 'Personal');
    assert.equal(
      requests.filter(r => r.method === 'REPORT').length,
      2,
      `Expected 2 REPORT calls (stale + retry) for HTTP ${staleStatus}`
    );
  }
});

test('empty SUMMARY or non-VEVENT response blocks never match title queries', async () => {
  const deletedUrls = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(
        200,
        makeReportXml([
          { href: '/123/calendars/personal/', ics: '' },
          {
            href: '/123/calendars/personal/no-summary.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-no-summary\r\nDTSTART:20261212T020000Z\r\nDTEND:20261212T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/blank-summary.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-blank\r\nSUMMARY:   \r\nDTSTART:20261212T040000Z\r\nDTEND:20261212T050000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'DELETE') {
      deletedUrls.push(u);
      return makeResponse(204, '');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  const result = await caldav.deleteAppleCalendarEventByTitle('Team Sync');
  assert.equal(result.deletedCount, 0);
  assert.deepEqual(deletedUrls, []);
});

test('title matching rejects substring matches and refuses ambiguous multi-event deletes', async () => {
  const deletedUrls = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(
        200,
        makeReportXml([
          {
            href: '/123/calendars/personal/lunch.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Asia/Kuala_Lumpur\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:evt-lunch\r\nSUMMARY:Lunch\r\nDTSTART:20261211T040000Z\r\nDTEND:20261211T050000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/sync-1.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Asia/Kuala_Lumpur\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:evt-sync-1\r\nSUMMARY:Team Sync\r\nDTSTART:20261211T020000Z\r\nDTEND:20261211T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/sync-2.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-sync-2\r\nSUMMARY:Team Sync\r\nDTSTART:20261215T020000Z\r\nDTEND:20261215T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/trip.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-trip\r\nSUMMARY:Penang Trip\r\nDTSTART;VALUE=DATE:20261218\r\nDTEND;VALUE=DATE:20261220\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'DELETE') {
      deletedUrls.push(u);
      return makeResponse(204, '');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  // Substring queries must NOT match "Lunch" or "Team Sync"
  assert.deepEqual(await caldav.deleteAppleCalendarEventByTitle('Lunch with Bob'), { deletedCount: 0 });
  assert.deepEqual(await caldav.deleteAppleCalendarEventByTitle('Sync'), { deletedCount: 0 });
  assert.deepEqual(deletedUrls, []);

  // Ambiguous exact title without date must refuse delete
  const ambiguous = await caldav.deleteAppleCalendarEventByTitle('Team Sync');
  assert.equal(ambiguous.deletedCount, 0);
  assert.equal(ambiguous.ambiguousCount, 2);
  assert.deepEqual(deletedUrls, []);

  // Exclusive DTEND date (2026-12-20) must NOT match multi-day all-day event (Dec 18-19)
  assert.deepEqual(await caldav.deleteAppleCalendarEventByTitle('Penang Trip', 30, 120, '2026-12-20'), {
    deletedCount: 0,
  });
  assert.deepEqual(deletedUrls, []);

  // Date-scoped exact title deletes ONLY the matching single event (even with VTIMEZONE DTSTART present)
  const scoped = await caldav.deleteAppleCalendarEventByTitle('Team Sync', 30, 120, '2026-12-11');
  assert.equal(scoped.deletedCount, 1);
  assert.deepEqual(deletedUrls, ['https://p22-caldav.icloud.com/123/calendars/personal/sync-1.ics']);
});

test('updateAppleCalendarEvent aborts before PUT when original event is missing or ambiguous', async () => {
  const writes = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(
        200,
        makeReportXml([
          {
            href: '/123/calendars/personal/sync-1.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-sync-1\r\nSUMMARY:Team Sync\r\nDTSTART:20261211T020000Z\r\nDTEND:20261211T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/sync-2.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-sync-2\r\nSUMMARY:Team Sync\r\nDTSTART:20261215T020000Z\r\nDTEND:20261215T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'PUT' || method === 'DELETE') {
      writes.push({ method, url: u });
      return makeResponse(201, '');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  // Missing original -> must abort before PUT
  await assert.rejects(
    () =>
      caldav.updateAppleCalendarEvent({
        uid: 'non-existent-uid',
        oldTitle: 'Non Existent Event',
        title: 'Renamed Event',
        startTime: '2026-12-12T02:00:00.000Z',
        endTime: '2026-12-12T03:00:00.000Z',
      }),
    /Original event not found/
  );

  // Ambiguous original -> must abort before PUT
  await assert.rejects(
    () =>
      caldav.updateAppleCalendarEvent({
        oldTitle: 'Team Sync',
        title: 'Team Sync Updated',
        startTime: '2026-12-12T02:00:00.000Z',
        endTime: '2026-12-12T03:00:00.000Z',
      }),
    /Multiple matching events \(2\)/
  );

  assert.deepEqual(writes, [], 'No PUT or DELETE should happen when update aborts');
});

test('updateAppleCalendarEvent recovers from stale cache via rediscovery and replaces only original event', async () => {
  let activePartition = 10;
  const writes = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(activePartition);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      if (u.includes('p10-caldav.icloud.com')) {
        activePartition = 22;
        return makeResponse(410, 'gone');
      }
      return makeResponse(
        200,
        makeReportXml([
          {
            href: '/123/calendars/personal/evt-orig.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-orig\r\nSUMMARY:Team Sync\r\nDTSTART:20261211T020000Z\r\nDTEND:20261211T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'PUT') {
      writes.push({ method, url: u });
      return makeResponse(201, '');
    }
    if (method === 'DELETE') {
      writes.push({ method, url: u });
      return makeResponse(204, '');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  await caldav.discoverCollections(true);
  const res = await caldav.updateAppleCalendarEvent({
    uid: 'evt-orig',
    oldTitle: 'Team Sync',
    title: 'Team Sync (Moved)',
    startTime: '2026-12-12T02:00:00.000Z',
    endTime: '2026-12-12T03:00:00.000Z',
  });

  assert.equal(res.deletedOld, 1);
  assert.equal(res.event.title, 'Team Sync (Moved)');
  assert.equal(writes.length, 2);
  assert.equal(writes[0].method, 'PUT');
  assert.match(writes[0].url, /^https:\/\/p22-caldav\.icloud\.com\/123\/calendars\/personal\/lifeos-evt-/);
  assert.deepEqual(writes[1], {
    method: 'DELETE',
    url: 'https://p22-caldav.icloud.com/123/calendars/personal/evt-orig.ics',
  });
});

test('non-stale HTTP 500 lookup failure throws instead of silently returning not-found', async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(500, 'internal error');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  await assert.rejects(
    () => caldav.deleteAppleCalendarEventByUid('evt-1', 'Dentist'),
    /Apple Calendar lookup failed/
  );
});

test('date-scoped update replaces only the targeted instance and refuses recurring RRULE events', async () => {
  const writes = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(
        200,
        makeReportXml([
          {
            href: '/123/calendars/personal/sync-1.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-sync-1\r\nSUMMARY:Team Sync\r\nDTSTART:20261211T020000Z\r\nDTEND:20261211T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/sync-2.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-sync-2\r\nSUMMARY:Team Sync\r\nDTSTART:20261215T020000Z\r\nDTEND:20261215T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
          {
            href: '/123/calendars/personal/weekly.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-weekly\r\nSUMMARY:Weekly Standup\r\nDTSTART:20261211T010000Z\r\nDTEND:20261211T013000Z\r\nRRULE:FREQ=WEEKLY\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'PUT' || method === 'DELETE') {
      writes.push({ method, url: u });
      return makeResponse(201, '');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  // Recurring event must be rejected before PUT
  await assert.rejects(
    () =>
      caldav.updateAppleCalendarEvent({
        uid: 'evt-weekly',
        oldTitle: 'Weekly Standup',
        title: 'Weekly Standup Moved',
        startTime: '2026-12-12T01:00:00.000Z',
        endTime: '2026-12-12T01:30:00.000Z',
      }),
    /Recurring events cannot be modified/
  );
  assert.deepEqual(writes, []);

  // Date-scoped title update should replace ONLY sync-2.ics
  const updated = await caldav.updateAppleCalendarEvent({
    oldTitle: 'Team Sync',
    oldDate: '2026-12-15',
    title: 'Team Sync (Rescheduled)',
    startTime: '2026-12-16T02:00:00.000Z',
    endTime: '2026-12-16T03:00:00.000Z',
  });
  assert.equal(updated.deletedOld, 1);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].method, 'PUT');
  assert.deepEqual(writes[1], {
    method: 'DELETE',
    url: 'https://p22-caldav.icloud.com/123/calendars/personal/sync-2.ics',
  });
});

function multiCalendarDiscoveryResponses(partition) {
  return {
    principal: makeResponse(
      200,
      `<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop><d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>`,
      { 'x-apple-user-partition': String(partition) }
    ),
    home: makeResponse(
      200,
      `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-home-set><d:href>/123/calendars/</d:href></c:calendar-home-set></d:prop></d:propstat></d:response></d:multistatus>`
    ),
    collections: makeResponse(
      200,
      `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
        <d:response>
          <d:href>/123/calendars/personal/</d:href>
          <d:propstat><d:prop>
            <d:displayname>Personal</d:displayname>
            <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
          </d:prop></d:propstat>
        </d:response>
        <d:response>
          <d:href>/123/calendars/work/</d:href>
          <d:propstat><d:prop>
            <d:displayname>Work</d:displayname>
            <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
          </d:prop></d:propstat>
        </d:response>
      </d:multistatus>`
    ),
  };
}

test('fetchLiveCalendarEvents throws on non-2xx when all calendars fail instead of returning empty schedule', async () => {
  for (const status of [304, 500, 503]) {
    await caldav.invalidateCollectionsCache();

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = init.method || 'GET';
      if (method === 'PROPFIND') {
        const disc = multiCalendarDiscoveryResponses(22);
        if (u === 'https://caldav.icloud.com/') return disc.principal;
        if (u.includes('/principal/')) return disc.home;
        if (u.includes('/calendars/')) return disc.collections;
      }
      if (method === 'REPORT') {
        return makeResponse(status, 'error');
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const withStatus = await caldav.fetchLiveCalendarEventsWithStatus(14, 60);
    assert.equal(withStatus.events.length, 0);
    assert.equal(withStatus.totalCalendars, 2);
    assert.equal(withStatus.failedCalendars.length, 2);
    assert.equal(withStatus.failedCalendars[0].status, status);

    await assert.rejects(
      () => caldav.fetchLiveCalendarEvents(14, 60),
      new RegExp(`Apple Calendar sync failed.*HTTP ${status}`)
    );
  }
});

test('fetchLiveCalendarEventsWithStatus reports partial failures while returning events from healthy calendars', async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = multiCalendarDiscoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      if (u.includes('/personal/')) {
        return makeResponse(
          207,
          makeReportXml([
            {
              href: '/123/calendars/personal/dinner.ics',
              ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-dinner\r\nSUMMARY:Dinner\r\nDTSTART:20261212T110000Z\r\nDTEND:20261212T123000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
            },
          ])
        );
      }
      if (u.includes('/work/')) {
        return makeResponse(502, 'bad gateway');
      }
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  const result = await caldav.fetchLiveCalendarEventsWithStatus(14, 60);
  assert.equal(result.totalCalendars, 2);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].title, 'Dinner');
  assert.equal(result.failedCalendars.length, 1);
  assert.equal(result.failedCalendars[0].name, 'Work');
  assert.equal(result.failedCalendars[0].status, 502);

  // fetchLiveCalendarEvents should return partial events when not all calendars failed
  const events = await caldav.fetchLiveCalendarEvents(14, 60);
  assert.equal(events.length, 1);
  assert.equal(events[0].title, 'Dinner');
});

test('fetchLiveCalendarEventsWithStatus invalidates cache and retries on stale-URL 401/404/410', async () => {
  let activePartition = 10;
  let reportCount = 0;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(activePartition);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      reportCount += 1;
      if (u.includes('p10-caldav.icloud.com')) {
        activePartition = 22;
        return makeResponse(410, 'gone');
      }
      return makeResponse(
        207,
        makeReportXml([
          {
            href: '/123/calendars/personal/evt-fresh.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-fresh\r\nSUMMARY:Fresh Sync\r\nDTSTART:20261212T020000Z\r\nDTEND:20261212T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  await caldav.discoverCollections(true);
  const result = await caldav.fetchLiveCalendarEventsWithStatus(14, 60);
  assert.equal(reportCount, 2);
  assert.equal(result.failedCalendars.length, 0);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].title, 'Fresh Sync');
});

test('updateAppleCalendarEvent retries DELETE after PUT triggers partition rediscovery so no duplicate remains', async () => {
  let activePartition = 10;
  const writes = [];

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(activePartition);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(
        207,
        makeReportXml([
          {
            href: '/123/calendars/personal/evt-orig.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-orig\r\nSUMMARY:Board Review\r\nDTSTART:20261211T020000Z\r\nDTEND:20261211T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'PUT') {
      writes.push({ method, url: u });
      if (u.includes('p10-caldav.icloud.com')) {
        activePartition = 22;
        return makeResponse(410, 'stale partition on PUT');
      }
      return makeResponse(201, '');
    }
    if (method === 'DELETE') {
      writes.push({ method, url: u });
      if (u.includes('p10-caldav.icloud.com')) {
        return makeResponse(410, 'stale partition on DELETE');
      }
      return makeResponse(204, '');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  await caldav.discoverCollections(true);
  const res = await caldav.updateAppleCalendarEvent({
    uid: 'evt-orig',
    oldTitle: 'Board Review',
    title: 'Board Review (Moved)',
    startTime: '2026-12-12T02:00:00.000Z',
    endTime: '2026-12-12T03:00:00.000Z',
  });

  assert.equal(res.deletedOld, 1);
  assert.equal(writes.filter(w => w.method === 'DELETE').length, 2);
  assert.equal(
    writes[writes.length - 1].url,
    'https://p22-caldav.icloud.com/123/calendars/personal/evt-orig.ics'
  );
});

test('deleteAppleCalendarEventByUid throws on non-2xx DELETE failure instead of masking as not-found', async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (method === 'PROPFIND') {
      const disc = discoveryResponses(22);
      if (u === 'https://caldav.icloud.com/') return disc.principal;
      if (u.includes('/principal/')) return disc.home;
      if (u.includes('/calendars/')) return disc.collections;
    }
    if (method === 'REPORT') {
      return makeResponse(
        207,
        makeReportXml([
          {
            href: '/123/calendars/personal/evt-1.ics',
            ics: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:evt-1\r\nSUMMARY:Dentist\r\nDTSTART:20261212T020000Z\r\nDTEND:20261212T030000Z\r\nEND:VEVENT\r\nEND:VCALENDAR`,
          },
        ])
      );
    }
    if (method === 'DELETE') {
      return makeResponse(500, 'server error');
    }
    throw new Error(`Unexpected request: ${method} ${u}`);
  };

  await assert.rejects(
    () => caldav.deleteAppleCalendarEventByUid('evt-1', 'Dentist'),
    /Apple Calendar failed to delete event \(HTTP 500\)/
  );
});

test('buildBriefingPayload propagates total and partial calendar sync failures instead of empty schedule', () => {
  const totalFailPayload = client.buildBriefingPayload(
    { events: [], reminders: [], emails: [] },
    'Asia/Kuala_Lumpur',
    { status: 'OK' },
    {
      status: 'ERROR',
      message: 'All 2 calendars failed',
      failedCalendars: [
        { name: 'Work', error: 'HTTP 500', status: 500 },
        { name: 'Personal', error: 'HTTP 500', status: 500 },
      ],
    }
  );
  assert.equal(totalFailPayload.events, undefined);
  assert.equal(totalFailPayload.calendarSyncFailed, true);
  assert.equal(totalFailPayload.failedCalendars?.length, 2);

  const partialFailPayload = client.buildBriefingPayload(
    {
      events: [
        {
          id: 'evt-1',
          title: 'Dinner',
          calendarName: 'Personal',
          startTime: '2026-12-12T11:00:00.000Z',
          endTime: '2026-12-12T12:30:00.000Z',
          isAllDay: false,
        },
      ],
      reminders: [],
      emails: [],
    },
    'Asia/Kuala_Lumpur',
    { status: 'OK' },
    {
      status: 'ERROR',
      partial: true,
      message: '1 of 2 calendars failed',
      failedCalendars: [{ name: 'Work', error: 'HTTP 502', status: 502 }],
    }
  );
  assert.equal(partialFailPayload.events?.length, 1);
  assert.equal(partialFailPayload.calendarSyncFailed, undefined);
  assert.deepEqual(partialFailPayload.failedCalendars, [{ name: 'Work', error: 'HTTP 502', status: 502 }]);
});
