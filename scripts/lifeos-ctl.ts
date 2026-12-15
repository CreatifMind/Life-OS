import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function loadLocalEnv(): void {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(__dirname, "..");
  for (const filename of [".env.local", ".env"]) {
    const fullPath = path.join(rootDir, filename);
    if (!fs.existsSync(fullPath)) continue;
    const raw = fs.readFileSync(fullPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function printUsage(): void {
  console.error(
    [
      "Usage: node scripts/lifeos-ctl.mjs <command> [options]",
      "",
      "Read commands (safe / auto-run):",
      "  accounts",
      "  gmail search --query <q> [--limit 50] [--account <email>] [--include-body]",
      "  gmail read <id> [--account <email>]",
      "  gmail read-batch --ids <id1,id2,...> [--account <email>] [--max-body-chars 2500]",
      "  calendar list [--days 14] [--past 7]",
      "  reminders list",
      "  briefing latest",
      "  rules list",
      "",
      "Write commands (ONLY run after explicit user approval):",
      "  gmail reply --id <id> --body <text> [--account <email>]",
      "  gmail trash --id <id> [--account <email>]",
      "  calendar create --title <t> --start <iso> [--end <iso>] [--calendar <c>] [--location <l>] [--notes <n>] [--all-day]",
      "  reminders add --title <t> [--list <name>] [--due <iso>] [--notes <n>]",
      "  reminders complete --uid <uid>",
      "  rules add --rule <text>",
    ].join("\n")
  );
}

export interface ReadBatchOptions {
  ids: string[];
  accountEmail?: string;
  maxBodyChars: number;
}

export interface ReadBatchResult {
  emails: Array<Record<string, unknown>>;
  failed: Array<{ id: string; error: string }>;
  requested: number;
}

export function parseReadBatchArgs(args: string[]): ReadBatchOptions {
  const rawIds = getFlag(args, "--ids") ?? "";
  const ids = Array.from(
    new Set(
      rawIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ).slice(0, 30);
  if (ids.length === 0) {
    throw new Error(
      "Usage: gmail read-batch --ids <id1,id2,...> [--account <email>] [--max-body-chars 2500]"
    );
  }

  const accountEmail = getFlag(args, "--account")?.trim() || undefined;
  const maxCharsRaw = Number(getFlag(args, "--max-body-chars") ?? "2500");
  const maxBodyChars = Number.isFinite(maxCharsRaw)
    ? Math.max(200, Math.min(20000, Math.trunc(maxCharsRaw)))
    : 2500;

  return { ids, accountEmail, maxBodyChars };
}

export async function readEmailBatch(options: ReadBatchOptions): Promise<ReadBatchResult> {
  const {
    fetchEmailDetail,
    getConnectedGoogleAccounts,
    GmailAccountNotConnectedError,
  } = await import("../lib/gmail");

  const accounts = await getConnectedGoogleAccounts();
  if (accounts.length === 0) {
    throw new Error("No Google accounts connected");
  }

  const accountEmail = options.accountEmail?.trim() || undefined;
  if (accountEmail) {
    const normalizedAccount = accountEmail.toLowerCase();
    const matchedAccount = accounts.find(
      (a) => a.email.toLowerCase() === normalizedAccount
    );
    if (!matchedAccount) {
      throw new GmailAccountNotConnectedError(accountEmail);
    }
  }

  const { ids, maxBodyChars } = options;
  const emails: Array<Record<string, unknown>> = [];
  const failed: Array<{ id: string; error: string }> = [];
  const BATCH_SIZE = 8;

  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    const settled = await Promise.allSettled(
      chunk.map((id) => fetchEmailDetail(id, accountEmail, accounts))
    );
    settled.forEach((res, idx) => {
      const reqId = chunk[idx];
      if (res.status === "fulfilled") {
        const { htmlBody: _ignoredHtml, body, ...restDetail } = res.value;
        void _ignoredHtml;
        const trimmedBody =
          body.length > maxBodyChars
            ? `${body.slice(0, maxBodyChars)}\n...(truncated)`
            : body;
        emails.push({ ...restDetail, body: trimmedBody });
      } else {
        failed.push({
          id: reqId,
          error:
            res.reason instanceof Error
              ? res.reason.message
              : String(res.reason ?? "Failed to read message"),
        });
      }
    });
  }

  return { emails, failed, requested: ids.length };
}

export interface CompleteReminderResult {
  ok: true;
  uid: string;
}

export function parseCompleteReminderArgs(args: string[]): { uid: string } {
  const rawUid =
    getFlag(args, "--uid") ??
    (args[0] && !args[0].startsWith("--") ? args[0] : undefined);
  const uid = rawUid?.trim();
  if (!uid) {
    throw new Error("Usage: reminders complete --uid <uid>");
  }
  return { uid };
}

export async function completeReminder(
  uid: string
): Promise<CompleteReminderResult> {
  const trimmedUid = uid.trim();
  if (!trimmedUid) {
    throw new Error("Usage: reminders complete --uid <uid>");
  }
  const { markAppleReminderComplete } = await import("../lib/caldav");
  const updated = await markAppleReminderComplete(trimmedUid, true);
  if (!updated) {
    throw new Error(`Reminder not found for uid "${trimmedUid}"`);
  }
  return { ok: true, uid: trimmedUid };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [group, sub, ...rest] = args;

  if (!group || group === "--help" || group === "-h") {
    printUsage();
    process.exit(group ? 0 : 1);
  }

  const {
    fetchEmailDetail,
    getConnectedGoogleAccounts,
    replyToEmail,
    searchEmailsWithStatus,
    trashEmail,
  } = await import("../lib/gmail");
  const {
    createAppleCalendarEvent,
    fetchLiveCalendarEventsWithStatus,
    fetchLiveReminders,
  } = await import("../lib/caldav");
  const {
    addAssistantRule,
    addPendingReminder,
    getAssistantRules,
    getLatestBriefingFromDb,
    getPendingReminders,
  } = await import("../lib/db");

  if (group === "accounts") {
    const accounts = await getConnectedGoogleAccounts();
    printJson({
      accounts: accounts.map((a) => ({
        email: a.email,
        addedAt: a.addedAt,
      })),
    });
    process.exit(0);
  }

  if (group === "gmail") {
    if (sub === "search") {
      const query = getFlag(rest, "--query") ?? getFlag(rest, "-q") ?? "";
      const limitRaw = Number(getFlag(rest, "--limit") ?? "50");
      const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
      const accountEmail = getFlag(rest, "--account");
      const includeBody = hasFlag(rest, "--include-body");

      const result = await searchEmailsWithStatus({
        query,
        maxResults: limit,
        accountEmail,
        includeBody,
      });
      printJson(result);
      process.exit(0);
    }

    if (sub === "read") {
      const rawId = rest[0] && !rest[0].startsWith("--") ? rest[0] : getFlag(rest, "--id");
      if (!rawId) {
        throw new Error("Missing email id. Usage: gmail read <id> [--account <email>]");
      }
      const accountEmail = getFlag(rest, "--account");
      const detail = await fetchEmailDetail(rawId, accountEmail);
      // Omit heavy sanitized htmlBody in CLI output; keep full text + attachment metadata
      const { htmlBody: _ignoredHtml, ...cleanDetail } = detail;
      void _ignoredHtml;
      printJson(cleanDetail);
      process.exit(0);
    }

    if (sub === "read-batch") {
      const options = parseReadBatchArgs(rest);
      const result = await readEmailBatch(options);
      printJson(result);
      process.exit(0);
    }

    if (sub === "reply") {
      const id = getFlag(rest, "--id");
      const body = getFlag(rest, "--body");
      const accountEmail = getFlag(rest, "--account");
      if (!id || !body) {
        throw new Error("Usage: gmail reply --id <id> --body <text> [--account <email>]");
      }
      const detail = await fetchEmailDetail(id, accountEmail);
      await replyToEmail({
        threadId: detail.threadId,
        to: detail.senderEmail,
        subject: detail.subject,
        body,
        inReplyTo: detail.messageIdHeader,
        accountEmail: detail.accountEmail,
      });
      printJson({
        ok: true,
        repliedTo: detail.senderEmail,
        subject: detail.subject,
        accountEmail: detail.accountEmail,
      });
      process.exit(0);
    }

    if (sub === "trash") {
      const id = getFlag(rest, "--id") ?? (rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined);
      const accountEmail = getFlag(rest, "--account");
      if (!id) {
        throw new Error("Usage: gmail trash --id <id> [--account <email>]");
      }
      const ok = await trashEmail(id, accountEmail);
      printJson({ ok, id });
      process.exit(0);
    }
  }

  if (group === "calendar") {
    if (sub === "list") {
      const daysRaw = Number(getFlag(rest, "--days") ?? "14");
      const pastRaw = Number(getFlag(rest, "--past") ?? "7");
      const daysFuture = Number.isFinite(daysRaw) ? Math.max(1, Math.min(365, Math.trunc(daysRaw))) : 14;
      const daysPast = Number.isFinite(pastRaw) ? Math.max(0, Math.min(365, Math.trunc(pastRaw))) : 7;
      const result = await fetchLiveCalendarEventsWithStatus(daysPast, daysFuture);
      printJson(result);
      process.exit(0);
    }

    if (sub === "create") {
      const title = getFlag(rest, "--title");
      const startTime = getFlag(rest, "--start");
      if (!title || !startTime) {
        throw new Error("Usage: calendar create --title <t> --start <iso> [--end <iso>]");
      }
      const endTime =
        getFlag(rest, "--end") ??
        new Date(new Date(startTime).getTime() + 60 * 60 * 1000).toISOString();
      const created = await createAppleCalendarEvent({
        title,
        startTime,
        endTime,
        calendarName: getFlag(rest, "--calendar"),
        location: getFlag(rest, "--location"),
        description: getFlag(rest, "--notes"),
        isAllDay: hasFlag(rest, "--all-day"),
      });
      printJson({ ok: true, event: created });
      process.exit(0);
    }
  }

  if (group === "reminders") {
    if (sub === "list") {
      const [reminders, pending] = await Promise.all([
        fetchLiveReminders(),
        getPendingReminders({ throwOnError: true }),
      ]);
      printJson({ reminders, pending });
      process.exit(0);
    }

    if (sub === "add") {
      const title = getFlag(rest, "--title");
      if (!title) {
        throw new Error("Usage: reminders add --title <t> [--due <iso>] [--notes <n>]");
      }
      const created = await addPendingReminder({
        title,
        listName: getFlag(rest, "--list"),
        dueDate: getFlag(rest, "--due"),
        notes: getFlag(rest, "--notes"),
      });
      printJson({ ok: true, reminder: created });
      process.exit(0);
    }

    if (sub === "complete") {
      const { uid } = parseCompleteReminderArgs(rest);
      const result = await completeReminder(uid);
      printJson(result);
      process.exit(0);
    }
  }

  if (group === "briefing" && sub === "latest") {
    const briefing = await getLatestBriefingFromDb();
    printJson({ briefing });
    process.exit(0);
  }

  if (group === "rules") {
    if (sub === "list") {
      const rules = await getAssistantRules({ throwOnError: true });
      printJson({ rules });
      process.exit(0);
    }
    if (sub === "add") {
      const rule = getFlag(rest, "--rule");
      if (!rule) {
        throw new Error("Usage: rules add --rule <text>");
      }
      const rules = await addAssistantRule(rule);
      printJson({ ok: true, rules });
      process.exit(0);
    }
  }

  printUsage();
  process.exit(1);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  }
})();

if (isMain) {
  loadLocalEnv();
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exit(1);
  });
}
