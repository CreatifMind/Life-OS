'use client';

import React, { useState } from 'react';
import { Calendar as CalendarIcon, Clock, MapPin, CalendarDays, Layers, Plus, Repeat, AlertTriangle } from 'lucide-react';
import { CalendarEvent, SyncHealthStatus } from '@/lib/types';
import { getEventAllDayRange, parseYmdLocal } from '@/lib/client';

interface CalendarTimelineProps {
  events: CalendarEvent[];
  isLoading: boolean;
  onOpenNewEventModal?: () => void;
  onSelectEvent?: (event: CalendarEvent) => void;
  health?: SyncHealthStatus['appleCalendar'];
}

interface ExpandedTimelineItem {
  instanceId: string;
  originalEvent: CalendarEvent;
  instanceDate: Date;
  dateKey: string;
  isMultiDay: boolean;
  multiDayDayNumber?: number;
  totalDays?: number;
  dateRangeLabel?: string;
}

export function CalendarTimeline({ events, isLoading, onOpenNewEventModal, onSelectEvent, health }: CalendarTimelineProps) {
  const [showPast, setShowPast] = useState(false);
  const isError = health?.status === 'ERROR';
  const failedCalendars = health?.failedCalendars || [];
  const isPartialError = isError && Boolean(health?.partial) && failedCalendars.length > 0;

  const formatTime = (isoString: string) => {
    try {
      const d = new Date(isoString);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
    } catch {
      return '';
    }
  };

  const getCalendarColor = (calName: string) => {
    const lower = calName.toLowerCase();
    if (lower.includes('work')) return 'border-amber-500/40 bg-amber-500/10 text-amber-300';
    if (lower.includes('personal')) return 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300';
    if (lower.includes('howbout')) return 'border-purple-500/40 bg-purple-500/10 text-purple-300';
    return 'border-blue-500/40 bg-blue-500/10 text-blue-300';
  };

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

  // Helper to expand multi-day events across all relevant days
  const expandedItems: ExpandedTimelineItem[] = [];

  for (const event of events) {
    let startMidnight: Date;
    let endMidnight: Date;

    if (event.isAllDay) {
      const { startYmd, endYmd } = getEventAllDayRange(event);
      startMidnight = parseYmdLocal(startYmd);
      endMidnight = parseYmdLocal(endYmd);
    } else {
      const start = new Date(event.startTime);
      const end = new Date(event.endTime || event.startTime);
      startMidnight = new Date(start.getFullYear(), start.getMonth(), start.getDate());
      endMidnight = new Date(end.getFullYear(), end.getMonth(), end.getDate());
      if (endMidnight.getTime() < startMidnight.getTime()) {
        endMidnight = startMidnight;
      }
    }

    const diffDays = Math.max(
      1,
      Math.round((endMidnight.getTime() - startMidnight.getTime()) / (1000 * 60 * 60 * 24)) + 1
    );

    const isMultiDay = diffDays > 1;
    const dateRangeLabel = isMultiDay
      ? `${startMidnight.toLocaleDateString([], { day: 'numeric', month: 'short' })} – ${endMidnight.toLocaleDateString([], {
          day: 'numeric',
          month: 'short',
        })} (${diffDays} Days)`
      : undefined;

    // Generate entry for each day the event spans
    for (let dayOffset = 0; dayOffset < diffDays; dayOffset++) {
      const currentDay = new Date(
        startMidnight.getFullYear(),
        startMidnight.getMonth(),
        startMidnight.getDate() + dayOffset
      );
      const dateKey = currentDay.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });

      expandedItems.push({
        instanceId: `${event.id}-day-${dayOffset}`,
        originalEvent: event,
        instanceDate: currentDay,
        dateKey,
        isMultiDay,
        multiDayDayNumber: dayOffset + 1,
        totalDays: diffDays,
        dateRangeLabel,
      });
    }
  }

  // Filter into Upcoming (today onwards) vs Past
  const futureOrTodayItems = expandedItems.filter(item => item.instanceDate.getTime() >= startOfToday);
  const pastItems = expandedItems.filter(item => item.instanceDate.getTime() < startOfToday);
  const uniqueUpcomingCount = new Set(futureOrTodayItems.map(i => i.originalEvent.id)).size;
  const uniquePastCount = new Set(pastItems.map(i => i.originalEvent.id)).size;

  const displayList = showPast ? pastItems : futureOrTodayItems;

  // Group by dateKey
  const grouped = displayList.reduce((acc, item) => {
    if (!acc[item.dateKey]) {
      const targetTime = item.instanceDate.getTime();
      let label = item.dateKey;
      if (targetTime === startOfToday) label = 'Today';
      else if (targetTime === startOfToday + 24 * 60 * 60 * 1000) label = 'Tomorrow';

      acc[item.dateKey] = {
        label,
        dateStr: item.dateKey,
        items: [],
      };
    }
    acc[item.dateKey].items.push(item);
    return acc;
  }, {} as Record<string, { label: string; dateStr: string; items: ExpandedTimelineItem[] }>);

  return (
    <div className="rounded-2xl p-5 bg-[#111114] border border-zinc-800/70 flex flex-col h-full">
      {/* Header bar with Tab Toggle */}
      <div className="flex items-center justify-between mb-4 gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <CalendarIcon className="w-4 h-4 text-zinc-400 shrink-0" />
          <h3 className="text-sm font-medium text-white tracking-tight truncate">
            Schedule
          </h3>
        </div>

        <div className="flex items-center gap-1.5 text-xs shrink-0">
          <div className="flex items-center p-0.5 rounded-lg bg-zinc-950 border border-zinc-800/80 text-[11px]">
            <button
              onClick={() => setShowPast(false)}
              className={`px-2 py-0.5 rounded-md font-medium transition-all ${
                !showPast ? 'bg-white text-zinc-950' : 'text-zinc-500 hover:text-zinc-300'
              }`}
            >
              Upcoming ({uniqueUpcomingCount})
            </button>
            <button
              onClick={() => setShowPast(true)}
              className={`px-2 py-0.5 rounded-md font-medium transition-all ${
                showPast ? 'bg-white text-zinc-950' : 'text-zinc-500 hover:text-zinc-300'
              }`}
            >
              Past ({uniquePastCount})
            </button>
          </div>
          {onOpenNewEventModal && (
            <button
              onClick={onOpenNewEventModal}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800/80 transition-colors"
              title="Add event to Apple Calendar"
            >
              <Plus className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {isError && events.length > 0 && (
        <div
          className="mb-3 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-start gap-2"
          title={health?.message}
        >
          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
          <div className="min-w-0 text-[11px] text-amber-300 leading-snug">
            <p className="font-medium">
              {isPartialError
                ? `Couldn't refresh ${failedCalendars.map(c => c.name).join(', ')} — showing last synced events.`
                : 'Calendar sync failed — showing last synced schedule.'}
            </p>
            {health?.message && (
              <p className="text-amber-200/75 truncate mt-0.5">{health.message}</p>
            )}
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="space-y-3 py-4 animate-pulse">
          <div className="h-16 bg-zinc-950/60 rounded-xl" />
          <div className="h-16 bg-zinc-950/60 rounded-xl" />
        </div>
      ) : Object.keys(grouped).length === 0 ? (
        isError && events.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center py-8 px-3 text-center">
            <div className="w-10 h-10 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-2.5">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <p className="text-xs font-medium text-white">
              Calendar sync failed
            </p>
            <p className="text-[11px] text-zinc-400 max-w-[240px] mt-1 leading-relaxed">
              {health?.message || 'Unable to load events from Apple Calendar. Try syncing again.'}
            </p>
          </div>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center py-10 text-center">
            <div className="w-10 h-10 rounded-full bg-zinc-800/50 flex items-center justify-center text-zinc-500 mb-2.5">
              <CalendarDays className="w-5 h-5" />
            </div>
            <p className="text-xs font-medium text-zinc-300">
              {showPast ? 'No past events in view' : 'No upcoming events'}
            </p>
            <p className="text-[11px] text-zinc-500 max-w-[200px] mt-0.5">
              {showPast ? 'Past events older than 14 days are archived.' : 'Your schedule is clear.'}
            </p>
          </div>
        )
      ) : (
        <div className="space-y-4 flex-1 overflow-y-auto overflow-x-hidden touch-pan-y overscroll-x-none max-h-[420px] pr-1">
          {Object.entries(grouped).map(([dateKey, group]) => {
            const isTodayGroup = group.label === 'Today';
            const isTomorrowGroup = group.label === 'Tomorrow';

            return (
              <div key={dateKey} className="space-y-2">
                {/* Date Header Pill */}
                <div className="flex items-center gap-2 pt-1">
                  <div
                    className={`flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium ${
                      isTodayGroup
                        ? 'bg-white text-zinc-950'
                        : isTomorrowGroup
                        ? 'bg-zinc-800 text-zinc-200'
                        : 'text-zinc-500'
                    }`}
                  >
                    <span>{group.label}</span>
                    {group.label !== group.dateStr && (
                      <span className={isTodayGroup ? 'text-zinc-600 font-normal' : 'text-zinc-500 font-normal'}>· {group.dateStr}</span>
                    )}
                  </div>
                  <div className="flex-1 h-px bg-zinc-800/60" />
                </div>

                {/* Events list for this day (hairline rows) */}
                <div className="divide-y divide-zinc-800/70">
                  {group.items.map(item => {
                    const event = item.originalEvent;
                    return (
                      <div
                        key={item.instanceId}
                        onClick={() => onSelectEvent?.(event)}
                        className={`py-3 px-2 rounded-lg transition-colors hover:bg-zinc-800/30 ${
                          onSelectEvent ? 'cursor-pointer' : ''
                        } ${
                          isTodayGroup ? 'border-l-2 border-l-white/80 pl-3 rounded-l-none' : ''
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2 mb-1">
                          <div className="flex items-center gap-2 flex-wrap min-w-0">
                            <h4 className="text-sm font-medium text-white tracking-tight leading-snug break-words whitespace-normal">
                              {event.title}
                            </h4>
                            {item.isMultiDay && (
                              <span className="flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 border border-purple-500/30 uppercase tracking-wider">
                                <Layers className="w-2.5 h-2.5" />
                                Day {item.multiDayDayNumber}/{item.totalDays}
                              </span>
                            )}
                            {event.isRecurring && (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-zinc-900 text-zinc-400 border border-zinc-800 uppercase tracking-wider"
                                title="Recurring series (read-only in Life OS)"
                              >
                                <Repeat className="w-2.5 h-2.5" />
                                Recurring
                              </span>
                            )}
                          </div>
                          <span
                            className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border uppercase tracking-wider shrink-0 ${getCalendarColor(
                              event.calendarName
                            )}`}
                          >
                            {event.calendarName}
                          </span>
                        </div>

                        <div className="flex items-center gap-3 text-xs text-zinc-400 flex-wrap">
                          <div className="flex items-center gap-1 font-mono text-[11px]">
                            <Clock className="w-3 h-3 text-zinc-500" />
                            <span>
                              {event.isAllDay
                                ? item.dateRangeLabel || 'All Day'
                                : `${formatTime(event.startTime)} – ${formatTime(event.endTime)}`}
                            </span>
                          </div>

                          {event.location && (
                            <div className="flex items-start gap-1 text-[11px] text-zinc-400 min-w-0">
                              <MapPin className="w-3 h-3 text-zinc-500 shrink-0 mt-0.5" />
                              <span className="break-words whitespace-normal">{event.location}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
