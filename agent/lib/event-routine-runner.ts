import { createHash } from "node:crypto";

import type { SessionAuthContext } from "eve/context";

import { calendarChangeEntry, type CalendarChange } from "#lib/calendar-changes.js";
import type { EmailSummary } from "#lib/google.js";
import type { HomeOwner } from "#lib/home-target.js";
import { describeEmailSummary } from "#lib/inbox-view.js";
import type { DocumentStore } from "#lib/json-document.js";
import { maxEmailsPerTrigger } from "#lib/new-mail.js";
import { hasRoutineRunSlot, remainingRoutineRuns, takeRoutineRunSlot } from "#lib/routine-runner.js";
import { blobRoutineStore } from "#lib/routine-store.js";
import { matchesMailSender, type RoutineTrigger } from "#lib/routine-trigger.js";
import {
  listRoutines,
  routineAuth,
  routinesMessage,
  routineTags,
  type Routine,
  type RoutinesDocument,
  type RoutineTurnEntry,
} from "#lib/routines.js";
import { sharedCache, type SharedCache } from "#lib/shared-cache.js";
import { currentTimeContext, formatUserDateTime, userTimeZone } from "#lib/time.js";
import { localDateOf } from "#lib/zoned-time.js";

export interface EventRoutineHome {
  readonly owner: HomeOwner;
  deliver(message: string, auth: SessionAuthContext, idempotencyKey?: string): Promise<void>;
}

interface EventRoutineDeps {
  readonly store: DocumentStore<RoutinesDocument>;
  readonly cache: SharedCache;
  readonly timeZone: string;
  timeContext(now: Date): string;
  formatDateTime(date: Date): string;
}

function keyFor(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function eventRunKey(source: readonly string[], eventIds: string[]): string {
  return keyFor([source, eventIds.sort()]);
}

export function eventRoutineRunner(deps: EventRoutineDeps) {
  async function active(now: Date, kind: RoutineTrigger["event"]) {
    const day = localDateOf(now, deps.timeZone);
    return (await listRoutines(deps.store)).filter(
      (routine) =>
        !routine.paused && Date.parse(routine.startsAt) <= now.getTime() && (!routine.endsOn || day <= routine.endsOn) &&
        "event" in routine.schedule && routine.schedule.event === kind,
    );
  }

  async function dispatch<Event>(
    home: EventRoutineHome,
    now: Date,
    source: readonly string[],
    matches: readonly { routine: Routine; events: readonly Event[] }[],
    eventKey: (event: Event) => string,
    describe: (event: Event) => string,
  ): Promise<void> {
    const day = localDateOf(now, deps.timeZone);
    const at = now.toISOString();
    const entries: RoutineTurnEntry[] = [];
    const keys: string[] = [];
    for (const { routine, events } of matches) {
      if (!events.length) continue;
      const runKey = eventRunKey(source, events.map(eventKey));
      if (!(await takeRoutineRunSlot(deps.cache, routine.id, runKey, day))) continue;
      entries.push({ routine, at, eventContext: events.map(describe).join("\n\n") });
      keys.push(`${routine.id}:${runKey}`);
    }
    if (!entries.length) return;
    await home.deliver(
      routinesMessage(deps.timeContext(now), entries, deps.formatDateTime),
      routineAuth(home.owner, at),
      `event-routines-${keyFor(keys.sort())}`,
    );
    console.log(`[routines] delivered ${entries.map(({ routine }) => routine.id).join(", ")} from ${source[0]}`);
  }

  return {
    mail(home: EventRoutineHome, now: Date, mailbox: string) {
      const source = ["mail", mailbox];
      const day = localDateOf(now, deps.timeZone);
      let activeMail: Promise<Routine[]> | undefined;
      const routines = () => (activeMail ??= active(now, "mail"));
      const matches = (routine: Routine, email: EmailSummary) =>
        "event" in routine.schedule && routine.schedule.event === "mail" &&
        matchesMailSender(routine.schedule.senders, email.from);
      async function grouped(arrivals: readonly EmailSummary[]) {
        const newest = [...arrivals].sort(
          (a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0) || a.id.localeCompare(b.id),
        );
        return (await routines()).map((routine) => ({
          routine,
          events: newest.filter((email) => matches(routine, email)).slice(0, maxEmailsPerTrigger),
        }));
      }
      return {
        async select(arrivals: readonly EmailSummary[]) {
          const matches = (await grouped(arrivals)).filter(({ events }) => events.length);
          if (!matches.length) return [];
          let remaining = await remainingRoutineRuns(deps.cache, day);
          const selected = new Map<string, EmailSummary>();
          for (const { routine, events } of matches) {
            const runKey = eventRunKey(source, events.map((email) => email.id));
            if (!(await hasRoutineRunSlot(deps.cache, routine.id, runKey))) {
              if (remaining <= 0) continue;
              remaining -= 1;
            }
            for (const email of events) selected.set(email.id, email);
          }
          return [...selected.values()];
        },
        async deliver(arrivals: readonly EmailSummary[]) {
          if (!arrivals.length) return;
          await dispatch(
            home, now, source,
            await grouped(arrivals),
            (email) => email.id,
            (email) => describeEmailSummary(email, [...routineTags, "new_email", "calendar_change"]).content,
          );
        },
      };
    },
    async calendar(
      home: EventRoutineHome,
      now: Date,
      account: string,
      calendarId: string,
      changes: readonly CalendarChange[],
    ) {
      await dispatch(
        home, now, ["calendar", account, calendarId],
        (await active(now, "calendar")).map((routine) => ({ routine, events: changes })),
        ({ event, kind, updated }) => keyFor([event.id, kind, updated]),
        (change) => calendarChangeEntry(change, now.getTime(), [...routineTags, "new_email"]),
      );
    },
  };
}

export type EventRoutineRunner = ReturnType<typeof eventRoutineRunner>;

export const eventRoutines = eventRoutineRunner({
  store: blobRoutineStore,
  cache: sharedCache,
  timeZone: userTimeZone,
  timeContext: currentTimeContext,
  formatDateTime: formatUserDateTime,
});
