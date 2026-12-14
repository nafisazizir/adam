import { defineTool } from "eve/tools";
import { z } from "zod";

import { ownerChatRefusal } from "#lib/delivery.js";
import { eventTimeInput, parseEventTime } from "#lib/event-input.js";
import { google } from "#lib/google.js";
import { describeEvent } from "#lib/inbox-view.js";
import { ownerPrincipal } from "#lib/owner.js";

export default defineTool({
  description:
    "Add an event to the main calendar of one of the user's Google accounts. Only when the user " +
    "asked or gave the OK in chat. Runs straight away with no confirmation prompt; attendees get " +
    "Google's invitation email, so only invite who they named.",
  inputSchema: z.object({
    account: z.string().min(1).describe("The account whose calendar it goes on, by name (e.g. work) or address."),
    title: z.string().min(1),
    start: eventTimeInput.describe(
      "A time with the user's UTC offset, e.g. 2026-10-28T10:00:00+10:00, or a date like 2026-10-28 for all day.",
    ),
    end: eventTimeInput.describe("A time with the user's UTC offset, or for all day the last day, inclusive."),
    location: z.string().optional(),
    description: z.string().optional(),
    attendees: z.array(z.string().email()).default([]).describe("Addresses to invite."),
    meet: z.boolean().default(false).describe("Add a Google Meet link."),
  }),
  label: { start: () => "Add to the calendar" },
  async execute(details, ctx) {
    const auth = ctx.session.auth.current;
    const refusal = ownerChatRefusal("Adding to the calendar", auth);
    if (refusal) return { created: false, reason: refusal };
    const owner = ownerPrincipal(auth);
    if (!owner) return { created: false, reason: "this turn carries no user identity" };

    const event = await google.createEvent(owner, details.account, {
      title: details.title,
      start: parseEventTime(details.start),
      end: parseEventTime(details.end),
      location: details.location ?? "",
      description: details.description ?? "",
      attendees: details.attendees,
      meet: details.meet,
    });
    return { created: true, event: describeEvent(event) };
  },
});
