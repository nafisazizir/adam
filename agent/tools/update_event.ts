import { defineTool } from "eve/tools";
import { z } from "zod";

import { noteOwnCalendarEdit } from "#lib/calendar-watch.js";
import { ownerChatRefusal } from "#lib/delivery.js";
import { eventTimeInput, parseEventTime } from "#lib/event-input.js";
import { type EventChanges, google } from "#lib/google.js";
import { describeEvent } from "#lib/inbox-view.js";
import { ownerPrincipal } from "#lib/owner.js";

function hasChanges(changes: EventChanges): boolean {
  return (
    changes.title !== undefined ||
    changes.start !== undefined ||
    changes.end !== undefined ||
    changes.location !== undefined ||
    changes.description !== undefined ||
    Boolean(changes.addAttendees?.length) ||
    Boolean(changes.removeAttendees?.length)
  );
}

export default defineTool({
  description:
    "Change an event on one of the user's Google calendars: its title, time, location, description " +
    "or who is invited. Only when the user asked or gave the OK in chat. Find the event with " +
    "list_events first. Runs straight away with no confirmation prompt; attendees get Google's " +
    "update email.",
  inputSchema: z.object({
    account: z.string().min(1).describe("The account from list_events."),
    calendarId: z.string().min(1).default("primary").describe("The calendarId from list_events."),
    id: z.string().min(1).describe("The event id from list_events."),
    title: z.string().min(1).optional(),
    start: eventTimeInput
      .optional()
      .describe("A new start with the user's UTC offset, or a date for all day. Pass end too when it moves."),
    end: eventTimeInput.optional().describe("A new end with the user's UTC offset, or for all day the last day, inclusive."),
    location: z.string().optional(),
    description: z.string().optional(),
    addAttendees: z.array(z.string().email()).default([]).describe("Addresses to invite."),
    removeAttendees: z.array(z.string().email()).default([]).describe("Addresses to uninvite."),
  }),
  label: { start: () => "Change a calendar event" },
  async execute(request, ctx) {
    const auth = ctx.session.auth.current;
    const refusal = ownerChatRefusal("Changing a calendar event", auth);
    if (refusal) return { updated: false, reason: refusal };
    const owner = ownerPrincipal(auth);
    if (!owner) return { updated: false, reason: "this turn carries no user identity" };

    const changes: EventChanges = {
      title: request.title,
      start: request.start === undefined ? undefined : parseEventTime(request.start),
      end: request.end === undefined ? undefined : parseEventTime(request.end),
      location: request.location,
      description: request.description,
      addAttendees: request.addAttendees,
      removeAttendees: request.removeAttendees,
    };
    if (!hasChanges(changes)) return { updated: false, reason: "nothing to change was given" };

    const event = await google.updateEvent(
      owner,
      request.account,
      { calendarId: request.calendarId, id: request.id },
      changes,
    );
    await noteOwnCalendarEdit(event.account, event.id);
    return { updated: true, event: describeEvent(event) };
  },
});
