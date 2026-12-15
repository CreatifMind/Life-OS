import { NextResponse } from 'next/server';
import { fetchLiveCalendarEventsWithStatus, fetchLiveReminders } from '@/lib/caldav';
import { fetchRecentEmailsWithStatus, getConnectedGoogleAccounts, hasGmailSendScope } from '@/lib/gmail';

export const maxDuration = 30;

export async function GET() {
  try {
    const gmailSyncPromise = (async () => {
      const accounts = await getConnectedGoogleAccounts();
      const [emailsResult, sendScopeResult] = await Promise.allSettled([
        fetchRecentEmailsWithStatus(10, accounts),
        hasGmailSendScope(accounts),
      ]);
      return { accounts, emailsResult, sendScopeResult };
    })();

    const [eventsResult, remindersResult, gmailBundleResult] = await Promise.allSettled([
      fetchLiveCalendarEventsWithStatus(14, 60),
      fetchLiveReminders(),
      gmailSyncPromise,
    ]);

    const calendarPayload = eventsResult.status === 'fulfilled' ? eventsResult.value : null;
    const events = calendarPayload ? calendarPayload.events : [];
    const failedCalendars = calendarPayload ? calendarPayload.failedCalendars : [];
    const totalCalendars = calendarPayload ? calendarPayload.totalCalendars : 0;
    const allCalendarsFailed =
      eventsResult.status === 'rejected' ||
      (totalCalendars > 0 && failedCalendars.length >= totalCalendars);
    const hasCalendarFailures = eventsResult.status === 'rejected' || failedCalendars.length > 0;
    const isPartialCalendarFailure =
      eventsResult.status === 'fulfilled' && failedCalendars.length > 0 && !allCalendarsFailed;

    const reminders = remindersResult.status === 'fulfilled' ? remindersResult.value : [];
    const gmailBundle = gmailBundleResult.status === 'fulfilled' ? gmailBundleResult.value : null;
    const emailsResult = gmailBundle ? gmailBundle.emailsResult : null;
    const sendScopeResult = gmailBundle ? gmailBundle.sendScopeResult : null;
    const emailPayload = emailsResult?.status === 'fulfilled' ? emailsResult.value : null;
    const emails = emailPayload ? emailPayload.threads : [];
    const failedAccounts = emailPayload ? emailPayload.failedAccounts : [];
    const totalGmailAccounts = emailPayload
      ? emailPayload.totalAccounts
      : gmailBundle
      ? gmailBundle.accounts.length
      : 0;
    const gmailAccounts = gmailBundle ? gmailBundle.accounts.map(a => a.email) : undefined;
    const emailSendReady = sendScopeResult?.status === 'fulfilled' ? sendScopeResult.value : false;
    const allGmailAccountsFailed =
      gmailBundleResult.status === 'rejected' ||
      emailsResult?.status === 'rejected' ||
      (totalGmailAccounts > 0 && failedAccounts.length >= totalGmailAccounts);
    const hasGmailFailures =
      gmailBundleResult.status === 'rejected' ||
      emailsResult?.status === 'rejected' ||
      failedAccounts.length > 0;
    const isPartialGmailFailure =
      gmailBundleResult.status === 'fulfilled' &&
      emailsResult?.status === 'fulfilled' &&
      failedAccounts.length > 0 &&
      !allGmailAccountsFailed;

    const health = {
      appleCalendar: {
        status: hasCalendarFailures ? 'ERROR' : 'OK',
        message:
          eventsResult.status === 'rejected'
            ? eventsResult.reason?.message
            : failedCalendars.length > 0
            ? allCalendarsFailed
              ? `All ${totalCalendars} calendars failed to sync: ${failedCalendars.map(f => `${f.name}: ${f.error}`).join('; ')}`
              : `${failedCalendars.length} of ${totalCalendars} calendars failed to sync: ${failedCalendars.map(f => `${f.name}: ${f.error}`).join('; ')}`
            : undefined,
        failedCalendars: failedCalendars.length > 0 ? failedCalendars : undefined,
        partial: isPartialCalendarFailure ? true : undefined,
      },
      appleReminders: {
        status: remindersResult.status === 'fulfilled' ? 'OK' : 'ERROR',
        message:
          remindersResult.status === 'rejected'
            ? remindersResult.reason?.message || 'Failed to sync reminders.'
            : undefined,
      },
      gmail: {
        status: hasGmailFailures ? 'ERROR' : 'OK',
        message:
          gmailBundleResult.status === 'rejected'
            ? gmailBundleResult.reason?.message
            : emailsResult?.status === 'rejected'
            ? emailsResult.reason?.message
            : failedAccounts.length > 0
            ? allGmailAccountsFailed
              ? `All ${totalGmailAccounts} Gmail account${totalGmailAccounts === 1 ? '' : 's'} failed to sync: ${failedAccounts.map(f => `${f.email}: ${f.error}`).join('; ')}`
              : `${failedAccounts.length} of ${totalGmailAccounts} Gmail accounts failed to sync: ${failedAccounts.map(f => `${f.email}: ${f.error}`).join('; ')}`
            : undefined,
        accounts: gmailAccounts,
        emailSendReady,
        failedAccounts: failedAccounts.length > 0 ? failedAccounts : undefined,
        partial: isPartialGmailFailure ? true : undefined,
      },
      lastSync: new Date().toISOString(),
    };

    return NextResponse.json({
      success: true,
      data: {
        events,
        reminders,
        emails,
        health,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
