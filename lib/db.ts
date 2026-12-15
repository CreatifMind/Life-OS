/**
 * Life OS — Database Service (Supabase PostgreSQL)
 * Handles historical briefing storage and sync audit logging
 */

import pg from 'pg';
import { DailyBriefing } from './types';

let pool: pg.Pool | null = null;
let poolConnectionString: string | undefined;

function getPool(): pg.Pool | null {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return null;
  if (!pool || poolConnectionString !== connectionString) {
    pool = new pg.Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
      max: process.env.NODE_ENV === 'production' ? 2 : 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    });
    poolConnectionString = connectionString;
  }
  return pool;
}

export async function saveBriefingToDb(briefing: DailyBriefing): Promise<void> {
  const p = getPool();
  if (!p) return;

  try {
    await p.query(
      `INSERT INTO daily_briefings (
        id, briefing_date, generated_at, headline, top_priorities,
        agenda_summary, email_highlights, warnings_or_overdue, suggested_preparation, full_markdown
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (id) DO UPDATE SET
        headline = EXCLUDED.headline,
        top_priorities = EXCLUDED.top_priorities,
        agenda_summary = EXCLUDED.agenda_summary,
        email_highlights = EXCLUDED.email_highlights,
        warnings_or_overdue = EXCLUDED.warnings_or_overdue,
        suggested_preparation = EXCLUDED.suggested_preparation;`,
      [
        briefing.id,
        briefing.briefingDate,
        briefing.generatedAt,
        briefing.headline,
        JSON.stringify(briefing.topPriorities),
        briefing.agendaSummary,
        briefing.emailHighlights,
        JSON.stringify(briefing.warningsOrOverdue),
        briefing.suggestedPreparation,
        briefing.fullMarkdown || '',
      ]
    );
  } catch (err: any) {
    console.error('Failed to save briefing to Supabase:', err.message);
  }
}

export async function getLatestBriefingFromDb(): Promise<DailyBriefing | null> {
  const p = getPool();
  if (!p) return null;

  try {
    const res = await p.query(
      `SELECT * FROM daily_briefings ORDER BY generated_at DESC LIMIT 1`
    );
    if (res.rows.length === 0) return null;

    const row = res.rows[0];
    return {
      id: row.id,
      briefingDate: row.briefing_date.toISOString().split('T')[0],
      generatedAt: row.generated_at.toISOString(),
      headline: row.headline,
      topPriorities: typeof row.top_priorities === 'string' ? JSON.parse(row.top_priorities) : row.top_priorities,
      agendaSummary: row.agenda_summary,
      emailHighlights: row.email_highlights,
      warningsOrOverdue: typeof row.warnings_or_overdue === 'string' ? JSON.parse(row.warnings_or_overdue) : row.warnings_or_overdue,
      suggestedPreparation: row.suggested_preparation,
      fullMarkdown: row.full_markdown,
      lastSyncTimestamp: row.generated_at.toISOString(),
    };
  } catch (err: any) {
    console.error('Failed to get latest briefing from Supabase:', err.message);
    return null;
  }
}

export async function logSyncHealth(service: string, status: 'SUCCESS' | 'ERROR', count = 0, message?: string) {
  const p = getPool();
  if (!p) return;

  try {
    await p.query(
      `INSERT INTO sync_audit_logs (service, status, records_count, message) VALUES ($1, $2, $3, $4)`,
      [service, status, count, message || null]
    );
  } catch (err: any) {
    console.error('Failed to log sync health to Supabase:', err.message);
  }
}

export async function logSyncAudit(service: string, success: boolean, details?: any) {
  return logSyncHealth(
    service,
    success ? 'SUCCESS' : 'ERROR',
    details?.eventsCount || 0,
    details ? JSON.stringify(details) : undefined
  );
}

export async function getAppSetting(
  key: string,
  options?: { throwOnError?: boolean }
): Promise<string | null> {
  const p = getPool();
  if (!p) {
    if (options?.throwOnError) {
      throw new Error('Database connection is not configured.');
    }
    return null;
  }
  try {
    const res = await p.query(`SELECT value FROM app_settings WHERE key = $1 LIMIT 1`, [key]);
    if (res.rows.length === 0) return null;
    return res.rows[0].value;
  } catch (err: any) {
    console.warn(`Could not read setting ${key} from Supabase:`, err.message);
    if (options?.throwOnError) {
      throw new Error(
        `Failed to read ${key} from database: ${err?.message || 'Unknown database error'}`
      );
    }
    return null;
  }
}

export async function saveAppSetting(
  key: string,
  value: string,
  options?: { throwOnError?: boolean }
): Promise<void> {
  const shouldThrow = options?.throwOnError ?? true;
  const p = getPool();
  if (!p) {
    if (shouldThrow) {
      throw new Error('Database connection is not configured.');
    }
    return;
  }
  try {
    await p.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, value]
    );
  } catch (err: any) {
    console.error(`Could not save setting ${key} to Supabase:`, err.message);
    if (shouldThrow) {
      throw new Error(
        `Failed to save ${key} to database: ${err?.message || 'Unknown database error'}`
      );
    }
  }
}

export async function saveSyncedReminders(reminders: any[]): Promise<void> {
  await saveAppSetting('SYNCED_REMINDERS', JSON.stringify(reminders));
}

export async function getSyncedReminders(options?: { throwOnError?: boolean }): Promise<any[]> {
  const raw = await getAppSetting('SYNCED_REMINDERS', options);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Synced reminders data is not an array.');
    }
    return parsed;
  } catch (err: any) {
    if (options?.throwOnError) {
      throw new Error(
        `Failed to parse synced reminders: ${err?.message || 'Invalid JSON'}`
      );
    }
    return [];
  }
}

function normalizeReminderTitle(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function titlesMatchLoose(candidate: string, needle: string): boolean {
  if (!candidate || !needle) return false;
  return candidate === needle || candidate.includes(needle) || needle.includes(candidate);
}

async function removeMatchingPendingReminders(criteria: {
  uids?: Iterable<string>;
  exactTitles?: Iterable<string>;
  listName?: string;
}): Promise<number> {
  const pending = await getPendingReminders({ throwOnError: true });
  if (pending.length === 0) return 0;

  const uidSet = new Set<string>();
  if (criteria.uids) {
    for (const u of criteria.uids) {
      if (u) uidSet.add(String(u));
    }
  }

  const exactTitleSet = new Set<string>();
  if (criteria.exactTitles) {
    for (const t of criteria.exactTitles) {
      const norm = normalizeReminderTitle(t);
      if (norm) exactTitleSet.add(norm);
    }
  }

  const targetList = normalizeReminderTitle(criteria.listName);

  const remaining = pending.filter(p => {
    const pUid = p?.uid ? String(p.uid) : '';
    const pId = p?.id ? String(p.id) : '';
    if ((pUid && uidSet.has(pUid)) || (pId && uidSet.has(pId))) {
      return false;
    }

    const pTitle = normalizeReminderTitle(p?.title);
    const pReplaceTitle = normalizeReminderTitle(p?.replaceTitle);
    const pList = normalizeReminderTitle(p?.listName);
    const listMatches = !targetList || !pList || pList === targetList;
    if (
      listMatches &&
      ((pTitle && exactTitleSet.has(pTitle)) ||
        (pReplaceTitle && exactTitleSet.has(pReplaceTitle)))
    ) {
      return false;
    }

    return true;
  });

  const removedCount = pending.length - remaining.length;
  if (removedCount > 0) {
    await saveAppSetting('PENDING_REMINDERS', JSON.stringify(remaining));
  }
  return removedCount;
}

export type ReminderStatusUpdateResult =
  | { status: 'updated'; task?: any; matchedBy: 'uid' | 'title' | 'pending' }
  | { status: 'ambiguous'; matchCount: number }
  | { status: 'not_found' };

export async function updateSyncedReminderStatusDetailed(
  uid: string,
  isCompleted: boolean,
  options?: { title?: string; listName?: string }
): Promise<ReminderStatusUpdateResult> {
  const existing = await getSyncedReminders({ throwOnError: true });
  let matchedIndices = existing
    .map((r, index) => ({ r, index }))
    .filter(({ r }) => r.uid === uid || r.id === uid)
    .map(({ index }) => index);
  let matchedBy: 'uid' | 'title' = 'uid';

  if (matchedIndices.length === 0 && options?.title) {
    const normalizedTitle = normalizeReminderTitle(options.title);
    if (normalizedTitle) {
      let candidates = existing
        .map((r, index) => ({ r, index }))
        .filter(({ r }) => normalizeReminderTitle(r.title) === normalizedTitle);

      if (candidates.length > 1 && options.listName) {
        const normalizedList = normalizeReminderTitle(options.listName);
        if (normalizedList) {
          const listMatches = candidates.filter(
            ({ r }) => normalizeReminderTitle(r.listName) === normalizedList
          );
          if (listMatches.length > 0) {
            candidates = listMatches;
          }
        }
      }

      if (candidates.length > 1) {
        const stateMatches = candidates.filter(
          ({ r }) => Boolean(r.isCompleted) !== isCompleted
        );
        if (stateMatches.length > 0) {
          candidates = stateMatches;
        }
      }

      if (candidates.length === 1) {
        matchedIndices = [candidates[0].index];
        matchedBy = 'title';
      } else if (candidates.length > 1) {
        return { status: 'ambiguous', matchCount: candidates.length };
      }
    }
  }

  if (matchedIndices.length > 0) {
    const matchedIndexSet = new Set(matchedIndices);
    const wasCompletedByIndex = new Map<number, boolean>();
    const nowIso = new Date().toISOString();
    const updated = existing.map((r, index) => {
      if (!matchedIndexSet.has(index)) return r;
      wasCompletedByIndex.set(index, Boolean(r.isCompleted));
      return { ...r, isCompleted, completedAt: isCompleted ? nowIso : undefined };
    });
    await saveSyncedReminders(updated);

    if (isCompleted) {
      const matchedUids = new Set<string>([uid]);
      const matchedTitles = new Set<string>();
      for (const idx of matchedIndices) {
        const item = existing[idx];
        if (item?.uid) matchedUids.add(String(item.uid));
        if (item?.id) matchedUids.add(String(item.id));
        if (item?.title) matchedTitles.add(String(item.title));
        if (item?.replaceTitle) matchedTitles.add(String(item.replaceTitle));
      }
      if (options?.title) matchedTitles.add(String(options.title));
      await removeMatchingPendingReminders({
        uids: matchedUids,
        exactTitles: matchedTitles,
      });
    } else {
      const toRequeue = matchedIndices
        .filter(idx => wasCompletedByIndex.get(idx) === true)
        .map(idx => updated[idx])
        .filter(item => {
          const itemUid = String(item?.uid || item?.id || '');
          return itemUid.startsWith('lifeos-');
        });
      if (toRequeue.length > 0) {
        const pending = await getPendingReminders({ throwOnError: true });
        let changed = false;
        for (const item of toRequeue) {
          const itemUid = String(item.uid || item.id || '');
          const itemTitle = normalizeReminderTitle(item.title);
          const alreadyQueued = pending.some(p => {
            const pUid = String(p?.uid || p?.id || '');
            return (itemUid && pUid === itemUid) || (itemTitle && normalizeReminderTitle(p?.title) === itemTitle);
          });
          if (!alreadyQueued) {
            pending.push(item);
            changed = true;
          }
        }
        if (changed) {
          await saveAppSetting('PENDING_REMINDERS', JSON.stringify(pending));
        }
      }
    }

    return { status: 'updated', task: updated[matchedIndices[0]], matchedBy };
  }

  if (isCompleted) {
    const removedPending = await removeMatchingPendingReminders({
      uids: [uid],
      exactTitles: options?.title ? [options.title] : [],
    });
    if (removedPending > 0) {
      return { status: 'updated', matchedBy: 'pending' };
    }
  }

  return { status: 'not_found' };
}

export async function updateSyncedReminderStatus(
  uid: string,
  isCompleted: boolean,
  options?: { title?: string; listName?: string }
): Promise<boolean> {
  const result = await updateSyncedReminderStatusDetailed(uid, isCompleted, options);
  return result.status === 'updated';
}

export type ReminderCompleteMatch = {
  title: string;
  listName?: string;
  dueDate?: string;
};

export type ReminderCompleteByTitleResult =
  | { status: 'completed'; task?: any; matchedTitle: string; matchedBy: 'exact' | 'partial' }
  | { status: 'ambiguous'; matchCount: number; matches: ReminderCompleteMatch[] }
  | { status: 'not_found' };

export async function completeSyncedReminderByTitleDetailed(
  matchTitle: string,
  options?: { listName?: string }
): Promise<ReminderCompleteByTitleResult> {
  const needle = normalizeReminderTitle(matchTitle);
  if (!needle) return { status: 'not_found' };

  const [existing, pending] = await Promise.all([
    getSyncedReminders({ throwOnError: true }),
    getPendingReminders({ throwOnError: true }),
  ]);

  type Candidate = {
    source: 'synced' | 'pending';
    index: number;
    item: any;
    normalizedTitle: string;
    normalizedList: string;
  };

  const openSynced: Candidate[] = [];
  const syncedOpenUids = new Set<string>();
  const syncedOpenTitleLists = new Set<string>();
  const syncedOpenUntaggedTitles = new Set<string>();

  for (let index = 0; index < existing.length; index++) {
    const item = existing[index];
    if (!item || item.isCompleted) continue;
    const normalizedTitle = normalizeReminderTitle(item.title);
    if (!normalizedTitle) continue;
    const normalizedList = normalizeReminderTitle(item.listName);

    openSynced.push({ source: 'synced', index, item, normalizedTitle, normalizedList });
    if (item.uid) syncedOpenUids.add(String(item.uid));
    if (item.id) syncedOpenUids.add(String(item.id));
    syncedOpenTitleLists.add(`${normalizedTitle}\0${normalizedList}`);
    if (!normalizedList) syncedOpenUntaggedTitles.add(normalizedTitle);
  }

  const openPendingOnly: Candidate[] = [];
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index];
    if (!item || item.isCompleted) continue;
    const normalizedTitle = normalizeReminderTitle(item.title);
    if (!normalizedTitle) continue;
    const normalizedList = normalizeReminderTitle(item.listName);

    const pUid = item.uid ? String(item.uid) : '';
    const pId = item.id ? String(item.id) : '';
    if (
      (pUid && syncedOpenUids.has(pUid)) ||
      (pId && syncedOpenUids.has(pId)) ||
      syncedOpenTitleLists.has(`${normalizedTitle}\0${normalizedList}`) ||
      (!normalizedList && openSynced.some(c => c.normalizedTitle === normalizedTitle)) ||
      syncedOpenUntaggedTitles.has(normalizedTitle)
    ) {
      continue;
    }

    openPendingOnly.push({ source: 'pending', index, item, normalizedTitle, normalizedList });
  }

  const candidates = [...openSynced, ...openPendingOnly];
  const requestedList = normalizeReminderTitle(options?.listName);

  const narrowByList = (list: Candidate[]): Candidate[] => {
    if (!requestedList || list.length <= 1) return list;
    const inList = list.filter(c => c.normalizedList === requestedList);
    return inList.length > 0 ? inList : list;
  };

  let matchedBy: 'exact' | 'partial' = 'exact';
  let matches = narrowByList(candidates.filter(c => c.normalizedTitle === needle));

  if (matches.length === 0) {
    matchedBy = 'partial';
    matches = narrowByList(
      candidates.filter(c => titlesMatchLoose(c.normalizedTitle, needle))
    );
  }

  if (matches.length === 0) {
    return { status: 'not_found' };
  }

  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      matchCount: matches.length,
      matches: matches.map(m => ({
        title: String(m.item.title || '').trim(),
        listName: m.item.listName ? String(m.item.listName).trim() : undefined,
        dueDate: m.item.dueDate ? String(m.item.dueDate) : undefined,
      })),
    };
  }

  const winner = matches[0];
  const matchedTitle = String(winner.item.title || '').trim();

  if (winner.source === 'synced') {
    const nowIso = new Date().toISOString();
    const updated = existing.map((r, index) =>
      index === winner.index ? { ...r, isCompleted: true, completedAt: nowIso } : r
    );
    await saveSyncedReminders(updated);

    const matchedUids = new Set<string>();
    const matchedTitles = new Set<string>();
    if (winner.item.uid) matchedUids.add(String(winner.item.uid));
    if (winner.item.id) matchedUids.add(String(winner.item.id));
    if (winner.item.title) matchedTitles.add(String(winner.item.title));
    if (winner.item.replaceTitle) matchedTitles.add(String(winner.item.replaceTitle));

    await removeMatchingPendingReminders({
      uids: matchedUids,
      exactTitles: matchedTitles,
      listName: winner.item.listName ? String(winner.item.listName) : undefined,
    });

    return {
      status: 'completed',
      task: updated[winner.index],
      matchedTitle,
      matchedBy,
    };
  }

  const remainingPending = pending.filter((_, index) => index !== winner.index);
  await saveAppSetting('PENDING_REMINDERS', JSON.stringify(remainingPending));

  return {
    status: 'completed',
    task: winner.item,
    matchedTitle,
    matchedBy,
  };
}

export async function completeSyncedReminderByTitle(
  matchTitle: string,
  options?: { listName?: string }
): Promise<boolean> {
  const result = await completeSyncedReminderByTitleDetailed(matchTitle, options);
  return result.status === 'completed';
}

export async function getPendingReminders(options?: { throwOnError?: boolean }): Promise<any[]> {
  const raw = await getAppSetting('PENDING_REMINDERS', options);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Pending reminders data is not an array.');
    }
    return parsed;
  } catch (err: any) {
    if (options?.throwOnError) {
      throw new Error(
        `Failed to parse pending reminders: ${err?.message || 'Invalid JSON'}`
      );
    }
    return [];
  }
}

export async function addPendingReminder(input: {
  title: string;
  listName?: string;
  dueDate?: string;
  clearDueDate?: boolean;
  notes?: string;
  clearNotes?: boolean;
  replaceTitle?: string;
}): Promise<any> {
  const cleanTitle = input.title.trim();
  const listName = (input.listName || 'Reminders').trim();
  const uid = `lifeos-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const matchKey = (input.replaceTitle || cleanTitle).trim().toLowerCase();

  const pending = await getPendingReminders({ throwOnError: true });
  const existingPending = pending.find(
    p => String(p.title || '').trim().toLowerCase() === matchKey
  );
  const effectiveReplaceTitle =
    existingPending?.replaceTitle?.trim() || input.replaceTitle?.trim() || undefined;

  const newTask = {
    id: uid,
    uid,
    title: cleanTitle,
    listName,
    isCompleted: false,
    priority: 0 as const,
    dueDate: input.clearDueDate ? undefined : input.dueDate || undefined,
    clearDueDate: Boolean(input.clearDueDate) || undefined,
    notes: input.clearNotes ? undefined : input.notes?.trim() || undefined,
    clearNotes: Boolean(input.clearNotes) || undefined,
    replaceTitle: effectiveReplaceTitle,
    updatedAt: new Date().toISOString(),
  };

  const filteredPending = pending.filter(
    p => String(p.title || '').trim().toLowerCase() !== matchKey
  );
  filteredPending.push(newTask);
  await saveAppSetting('PENDING_REMINDERS', JSON.stringify(filteredPending));

  const synced = await getSyncedReminders({ throwOnError: true });
  const filteredSynced = synced.filter(
    r => r.isCompleted || String(r.title || '').trim().toLowerCase() !== matchKey
  );
  filteredSynced.unshift(newTask);
  await saveSyncedReminders(filteredSynced);

  return newTask;
}

export async function clearPendingReminders(uidsToRemove: string[]): Promise<void> {
  if (!uidsToRemove || uidsToRemove.length === 0) return;
  const removeSet = new Set(uidsToRemove);
  const pending = await getPendingReminders({ throwOnError: true });
  const remaining = pending.filter(p => !removeSet.has(p.uid) && !removeSet.has(p.id));
  await saveAppSetting('PENDING_REMINDERS', JSON.stringify(remaining));
}

const DEFAULT_ASSISTANT_RULES = [
  'All meetings should be scheduled under the Work calendar by default.',
];

export async function getAssistantRules(options?: { throwOnError?: boolean }): Promise<string[]> {
  const raw = await getAppSetting('ASSISTANT_RULES', options);
  if (!raw) return [...DEFAULT_ASSISTANT_RULES];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((r: any) => typeof r === 'string' && r.trim().length > 0);
    }
  } catch {}
  return [...DEFAULT_ASSISTANT_RULES];
}

export async function addAssistantRule(rule: string): Promise<string[]> {
  const clean = rule.trim();
  if (!clean) return getAssistantRules();
  const rules = await getAssistantRules({ throwOnError: true });
  if (!rules.some(r => r.toLowerCase() === clean.toLowerCase())) {
    rules.push(clean);
    await saveAppSetting('ASSISTANT_RULES', JSON.stringify(rules));
  }
  return rules;
}
