import { NextResponse } from 'next/server';
import { fetchLiveReminders } from '@/lib/caldav';
import { addPendingReminder, updateSyncedReminderStatusDetailed } from '@/lib/db';

export async function GET() {
  try {
    const reminders = await fetchLiveReminders();
    return NextResponse.json({ success: true, reminders });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { title, listName, dueDate, notes } = body;

    if (!title || !String(title).trim()) {
      return NextResponse.json({ success: false, error: 'Title is required' }, { status: 400 });
    }

    const task = await addPendingReminder({
      title: String(title),
      listName: listName ? String(listName) : 'Reminders',
      dueDate: dueDate ? String(dueDate) : undefined,
      notes: notes ? String(notes) : undefined,
    });

    return NextResponse.json({ success: true, uid: task.uid, task });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const body = await req.json();
    const { uid, isCompleted, title, listName, dueDate, notes } = body || {};

    if (!uid || !String(uid).trim()) {
      return NextResponse.json({ success: false, error: 'Task UID is required' }, { status: 400 });
    }

    const nextCompleted = Boolean(isCompleted);
    const trimmedTitle = typeof title === 'string' ? title.trim() : '';
    const trimmedListName = typeof listName === 'string' ? listName.trim() : undefined;

    const result = await updateSyncedReminderStatusDetailed(String(uid).trim(), nextCompleted, {
      title: trimmedTitle || undefined,
      listName: trimmedListName || undefined,
    });

    if (result.status === 'updated') {
      return NextResponse.json({
        success: true,
        matchedBy: result.matchedBy,
        ...(result.task ? { task: result.task } : {}),
      });
    }

    if (result.status === 'ambiguous') {
      return NextResponse.json(
        {
          success: false,
          error: 'Multiple reminders matched this title. Refresh and try again.',
        },
        { status: 409 }
      );
    }

    if (!nextCompleted && trimmedTitle) {
      const restoredTask = await addPendingReminder({
        title: trimmedTitle,
        listName: trimmedListName || 'Reminders',
        dueDate: dueDate ? String(dueDate) : undefined,
        notes: notes ? String(notes) : undefined,
      });
      return NextResponse.json({ success: true, restoredTask });
    }

    return NextResponse.json(
      { success: false, error: 'Reminder not found. Refresh reminders and try again.' },
      { status: 404 }
    );
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const body = await req.json();
    const { oldTitle, title, listName, dueDate, clearDueDate, notes, clearNotes } = body || {};

    if (!title || !String(title).trim()) {
      return NextResponse.json({ success: false, error: 'Title is required' }, { status: 400 });
    }

    const task = await addPendingReminder({
      title: String(title),
      replaceTitle: oldTitle ? String(oldTitle) : String(title),
      listName: listName ? String(listName) : 'Reminders',
      dueDate: !clearDueDate && dueDate ? String(dueDate) : undefined,
      clearDueDate: Boolean(clearDueDate),
      notes: !clearNotes && notes ? String(notes) : undefined,
      clearNotes: Boolean(clearNotes),
    });

    return NextResponse.json({ success: true, task });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
