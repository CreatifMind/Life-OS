import { NextRequest, NextResponse } from 'next/server';
import { saveSyncedReminders, getSyncedReminders, getPendingReminders, clearPendingReminders } from '@/lib/db';
import { ReminderTask } from '@/lib/types';
import { COOKIE_NAME, timingSafeStringEqual, verifySessionToken } from '@/lib/auth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const maxDuration = 30;

async function hasValidSyncSecret(req: NextRequest): Promise<boolean> {
  const syncSecret = process.env.SYNC_SECRET?.trim();
  if (!syncSecret) return false;

  const authHeader = req.headers.get('authorization') || '';
  const querySecret = req.nextUrl.searchParams.get('secret') || '';
  const headerSecret = req.headers.get('x-sync-secret') || '';

  return (
    (Boolean(authHeader) && (await timingSafeStringEqual(authHeader, `Bearer ${syncSecret}`))) ||
    (Boolean(querySecret) && (await timingSafeStringEqual(querySecret, syncSecret))) ||
    (Boolean(headerSecret) && (await timingSafeStringEqual(headerSecret, syncSecret)))
  );
}

async function hasValidDashboardSession(req: NextRequest): Promise<boolean> {
  const dashPass = process.env.DASHBOARD_PASSWORD;
  if (!dashPass?.trim()) return false;
  return verifySessionToken(req.cookies.get(COOKIE_NAME)?.value, dashPass);
}

async function isAuthorizedSyncRequest(req: NextRequest): Promise<boolean> {
  if (await hasValidSyncSecret(req)) return true;
  if (await hasValidDashboardSession(req)) return true;

  const hasAnyAuthConfig = Boolean(
    process.env.SYNC_SECRET?.trim() || process.env.DASHBOARD_PASSWORD?.trim()
  );
  return !hasAnyAuthConfig && process.env.NODE_ENV !== 'production';
}

function generateTaskUid(title: string, listName: string): string {
  const clean = `${listName}-${title}`.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-');
  return `task-${clean}`;
}

function isClaimFlag(value: string | null): boolean {
  return value === '1' || value === 'true';
}

function normalizeReminderTitle(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

async function claimPendingRemindersResponse(format: string | null): Promise<NextResponse> {
  const pending = await getPendingReminders({ throwOnError: true });
  if (pending.length > 0) {
    await clearPendingReminders(pending.map(p => p.uid || p.id).filter(Boolean));
  }
  if (format === 'lines') {
    const lines = pending
      .map(p => String(p.title || '').trim())
      .filter(Boolean)
      .join('\n');
    return new NextResponse(lines, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return NextResponse.json({
    success: true,
    claimedCount: pending.length,
    pendingReminders: pending,
  });
}

export async function GET(req: NextRequest) {
  try {
    if (!(await isAuthorizedSyncRequest(req))) {
      return NextResponse.json({ success: false, error: 'Unauthorized sync request' }, { status: 401 });
    }

    if (isClaimFlag(req.nextUrl.searchParams.get('claim'))) {
      return NextResponse.json(
        { success: false, error: 'Claiming pending reminders requires POST' },
        { status: 405, headers: { Allow: 'POST' } }
      );
    }

    const format = req.nextUrl.searchParams.get('format');

    if (format === 'lines') {
      const pending = await getPendingReminders();
      const lines = pending
        .map(p => String(p.title || '').trim())
        .filter(Boolean)
        .join('\n');
      return new NextResponse(lines, {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    const [reminders, pendingReminders] = await Promise.all([
      getSyncedReminders(),
      getPendingReminders(),
    ]);
    const openTasks = reminders.filter(r => !r.isCompleted);
    const completedTasks = reminders.filter(r => r.isCompleted);

    return NextResponse.json({
      success: true,
      syncSnapshotAt: new Date().toISOString(),
      count: reminders.length,
      openCount: openTasks.length,
      completedCount: completedTasks.length,
      reminders,
      completedTitles: completedTasks.map(t => t.title),
      pendingReminders,
      instructions: {
        method: 'POST',
        endpoint: '/api/reminders/sync',
        description: 'Send uncompleted reminders from Apple Shortcuts to display in Life OS',
        examplePayload: [
          {
            title: 'apple music',
            dueDate: '2026-11-18T20:00:00',
            listName: 'Reminders',
            priority: 0,
          },
        ],
      },
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!(await isAuthorizedSyncRequest(req))) {
      return NextResponse.json({ success: false, error: 'Unauthorized sync request' }, { status: 401 });
    }

    const format = req.nextUrl.searchParams.get('format');
    if (isClaimFlag(req.nextUrl.searchParams.get('claim'))) {
      return await claimPendingRemindersResponse(format);
    }

    const contentType = req.headers.get('content-type') || '';
    let rawItems: any[] = [];
    let createdPendingUids: string[] = [];
    let syncSnapshotAt: string | undefined;
    let completedTitlesProcessed = new Set<string>();

    if (contentType.includes('application/json')) {
      const body = await req.json();
      if (Array.isArray(body)) {
        rawItems = body;
      } else if (body && typeof body === 'object') {
        const arrayEntry = Object.entries(body).find(
          ([k, v]) =>
            k !== 'createdPendingUids' &&
            k !== 'completedTitlesProcessed' &&
            Array.isArray(v)
        );
        if (
          !arrayEntry &&
          (body.action === 'claim' || body.action === 'claimPending' || body.claim === true)
        ) {
          const requestedFormat = typeof body.format === 'string' ? body.format : format;
          return await claimPendingRemindersResponse(requestedFormat);
        }
        if (Array.isArray(body.createdPendingUids)) {
          createdPendingUids = body.createdPendingUids.filter((u: any) => typeof u === 'string');
        }
        if (typeof body.syncSnapshotAt === 'string') {
          syncSnapshotAt = body.syncSnapshotAt;
        }
        if (Array.isArray(body.completedTitlesProcessed)) {
          completedTitlesProcessed = new Set(
            body.completedTitlesProcessed
              .filter((t: any) => typeof t === 'string')
              .map((t: string) => t.trim().toLowerCase())
          );
        }
        // Find reminders array property (excluding metadata arrays)
        if (arrayEntry && Array.isArray(arrayEntry[1])) {
          rawItems = arrayEntry[1];
        } else {
          rawItems = [body];
        }
      }
    } else {
      // Plain text fallback (JSON string or one task per line)
      const text = await req.text();
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          rawItems = parsed;
        } else if (typeof parsed === 'object') {
          const arr = Object.values(parsed).find(v => Array.isArray(v));
          rawItems = Array.isArray(arr) ? arr : [parsed];
        }
      } catch {
        const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
        rawItems = lines.map(line => {
          const parts = line.split('|').map(p => p.trim());
          return {
            title: parts[0],
            dueDate: parts[1] || undefined,
            listName: parts[2] || 'Reminders',
          };
        });
      }
    }

    if (!Array.isArray(rawItems)) {
      return NextResponse.json({ success: false, error: 'Expected an array of reminders' }, { status: 400 });
    }

    // Sanitize and normalize items into ReminderTask structure
    let sanitized: ReminderTask[] = rawItems
      .filter(item => {
        if (!item) return false;
        const title = typeof item === 'string'
          ? item
          : item.title || item.Title || item.name || item.Name || item.summary || item.Summary;
        if (!title || typeof title !== 'string') return false;
        const lower = title.toLowerCase();
        return (
          !lower.includes('where are my reminders') &&
          !lower.includes('upgraded these reminders')
        );
      })
      .map(item => {
        const isString = typeof item === 'string';
        const title = isString
          ? item.trim()
          : (item.title || item.Title || item.name || item.Name || item.summary || item.Summary || '').trim();
        const listName = isString
          ? 'Reminders'
          : (item.listName || item.list || item.List || item['List Name'] || 'Reminders').trim();
        const rawDue = isString
          ? undefined
          : (item.dueDate || item.due_date || item['Due Date'] || item.Due || item.due || item.deadline);

        let dueDate: string | undefined;
        if (rawDue) {
          try {
            const d = new Date(rawDue);
            if (!isNaN(d.getTime())) {
              dueDate = d.toISOString();
            }
          } catch {
            // Keep undefined
          }
        }

        const rawPrio = isString ? 0 : (item.priority ?? item.Priority ?? 0);
        let priority: 0 | 1 | 5 | 9 = 0;
        if (rawPrio === 1 || rawPrio === '1' || rawPrio === 'high' || rawPrio === 'HIGH') priority = 1;
        else if (rawPrio === 5 || rawPrio === '5') priority = 5;
        else if (rawPrio === 9 || rawPrio === '9') priority = 9;

        const uid = (!isString && (item.id || item.uid || item.UID)) || generateTaskUid(title, listName);

        return {
          id: uid,
          uid,
          title,
          listName,
          isCompleted: Boolean(!isString && (item.isCompleted || item.completed || item['Is Completed'] || item.Completed)),
          priority,
          dueDate,
          notes: !isString ? (item.notes || item.Notes || item.description || item.Description || undefined) : undefined,
        };
      });

    if (createdPendingUids.length > 0) {
      await clearPendingReminders(createdPendingUids);
    }

    // Preserve any still-pending Life OS reminders/edits not yet pushed to Apple Reminders
    const remainingPending = await getPendingReminders({ throwOnError: true });
    for (const p of remainingPending) {
      const titleKey = normalizeReminderTitle(p?.title);
      if (!titleKey) continue;

      const replaceKey = normalizeReminderTitle(p?.replaceTitle);
      const matchKeys = new Set<string>([titleKey]);
      if (replaceKey) matchKeys.add(replaceKey);
      const pendingUid = String(p?.uid || p?.id || '').trim();

      let replaced = false;
      const nextSanitized: ReminderTask[] = [];
      for (const item of sanitized) {
        const itemTitleKey = normalizeReminderTitle(item.title);
        const matchesOpen =
          !item.isCompleted &&
          (matchKeys.has(itemTitleKey) ||
            (pendingUid !== '' && (item.uid === pendingUid || item.id === pendingUid)));

        if (matchesOpen) {
          if (!replaced) {
            nextSanitized.push(p);
            replaced = true;
          }
        } else {
          nextSanitized.push(item);
        }
      }

      if (!replaced) {
        nextSanitized.unshift(p);
      }
      sanitized = nextSanitized;
    }

    // Preserve any in-flight mobile check-offs made after syncSnapshotAt (between Step 1 GET and Step 5 POST)
    const currentSynced = await getSyncedReminders({ throwOnError: true });
    const snapshotMs = syncSnapshotAt ? new Date(syncSnapshotAt).getTime() : Date.now() - 15000;
    const recentCompletions = new Map<string, string>();
    for (const existing of currentSynced) {
      if (existing.isCompleted && existing.completedAt) {
        const compMs = new Date(existing.completedAt).getTime();
        const key = String(existing.title || '').trim().toLowerCase();
        if (!isNaN(compMs) && compMs > snapshotMs && key && !completedTitlesProcessed.has(key)) {
          recentCompletions.set(key, existing.completedAt);
        }
      }
    }

    const merged = sanitized.map(item => {
      const key = item.title.trim().toLowerCase();
      const compAt = recentCompletions.get(key);
      if (compAt) {
        return { ...item, isCompleted: true, completedAt: compAt };
      }
      return item;
    });

    // Save to Supabase
    await saveSyncedReminders(merged);

    return NextResponse.json({
      success: true,
      message: `Successfully synced ${merged.length} reminder(s) from Apple Shortcuts`,
      count: merged.length,
      syncedReminders: merged,
    });
  } catch (err: any) {
    console.error('Failed to sync reminders via webhook:', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
