import { defineTool } from "eve/tools";
import { z } from "zod";

import { ownerChatRefusal } from "#lib/delivery.js";
import { armRoutineRun, blobRoutineStore } from "#lib/routine-store.js";
import { addRoutine, removeRoutine, routineDateSchema, routineScheduleSchema, routineView } from "#lib/routines.js";
import { formatUserDateTime, userTimeZone } from "#lib/time.js";

export default defineTool({
  description:
    "Set up a routine: a standing instruction you carry out on a recurring schedule or when matching mail " +
    "or calendar changes arrive. Only when the user asks for a standing instruction; a one-time nudge " +
    "is schedule_reminder. Only the user, chatting, can set one up.",
  inputSchema: z.object({
    name: z.string().min(1).max(60).describe("A short label the user would recognise, e.g. 'health checkpoint'."),
    instruction: z
      .string()
      .min(1)
      .max(2000)
      .describe(
        "What to do each run, written to your future self: the task, what is worth texting about, and when to stay silent.",
      ),
    schedule: routineScheduleSchema.describe(
      "When it runs, in the user's time zone. 'every other Sunday at 6pm' is { every: 'weeks', interval: 2, " +
        "weekdays: ['sun'], time: '18:00' }; 'weekdays at 8' is { every: 'weeks', interval: 1, weekdays: " +
        "['mon','tue','wed','thu','fri'], time: '08:00' }; 'the 1st of every month at 9' is { every: 'months', " +
        "interval: 1, day: 1, time: '09:00' }; 'every 6 hours' is { every: 'hours', interval: 6 }, the most often one can run. " +
        "For new mail from listed addresses use { event: 'mail', senders: ['sender@example.com'] }; " +
        "for calendar changes use { event: 'calendar' }.",
    ),
    startsOn: routineDateSchema
      .optional()
      .describe(
        "Local date YYYY-MM-DD it can start running. For a recurring schedule it also anchors its interval. Omit to start now.",
      ),
    endsOn: routineDateSchema.optional().describe("Last local date YYYY-MM-DD it may run, when the user gave an end."),
  }),
  async execute(input, ctx) {
    const refusal = ownerChatRefusal("Setting up a routine", ctx.session.auth.current);
    if (refusal) throw new Error(refusal);

    const routine = await addRoutine(blobRoutineStore, input, { now: new Date(), timeZone: userTimeZone });
    try {
      if (routine.nextRunAt) await armRoutineRun(routine.nextRunAt);
    } catch (error) {
      await removeRoutine(blobRoutineStore, routine.id);
      throw error;
    }
    return routineView(routine, formatUserDateTime);
  },
});
