import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionAuthContext } from "eve/context";

import { afterCallAuth } from "#lib/calls.js";
import { type CalendarEvent, google } from "#lib/google.js";
import { ownerAuth } from "#lib/owner.js";
import createEvent from "#tools/create_event.js";
import updateEvent from "#tools/update_event.js";

const owner = { issuer: "photon-imessage", principalId: "+61412345678" };

const ownerChat = ownerAuth(owner, {
  authenticator: "photon-imessage",
  attributes: { thread_id: "iMessage;-;+61412345678", direct: "true" },
});

const backgroundTurns: SessionAuthContext[] = [
  ownerAuth(owner, { authenticator: "calendar", attributes: {} }),
  ownerAuth(owner, { authenticator: "mail", attributes: {} }),
  ownerAuth(owner, { authenticator: "briefing", attributes: {} }),
  afterCallAuth(owner, { conversationId: "conv_1" }),
];

type Executable = { execute: (input: never, ctx: never) => Promise<unknown> };

function turn(auth: SessionAuthContext) {
  return {
    session: { id: "wrun_test", auth: { current: auth, initiator: auth } },
    ask() {
      throw new Error("calendar tools must not ask for confirmation");
    },
  } as never;
}

const sampleEvent: CalendarEvent = {
  account: "work",
  calendar: "work",
  calendarId: "primary",
  id: "evt_1",
  title: "Dentist",
  start: { allDay: false, at: new Date("2026-12-15T00:00:00Z") },
  end: { allDay: false, at: new Date("2026-12-15T01:00:00Z") },
  location: "CBD",
  description: "",
  organizer: "me@work.example",
  attendees: [],
  myResponse: "accepted",
  link: "https://calendar.google.com/event?eid=evt_1",
  meetLink: null,
};

test("create_event creates directly in owner chat without a confirmation prompt", async (t) => {
  const created = t.mock.method(google, "createEvent", async () => sampleEvent);

  const result = (await (createEvent as unknown as Executable).execute(
    {
      account: "work",
      title: "Dentist",
      start: "2026-12-15T10:00:00+10:00",
      end: "2026-12-15T11:00:00+10:00",
      location: "CBD",
      attendees: [],
      meet: false,
    } as never,
    turn(ownerChat),
  )) as { created: boolean; event?: { id: string } };

  assert.equal(result.created, true);
  assert.equal(result.event?.id, "evt_1");
  assert.equal(created.mock.callCount(), 1);
  assert.deepEqual(created.mock.calls[0]?.arguments[0], owner);
  assert.equal(created.mock.calls[0]?.arguments[1], "work");
});

test("update_event updates directly in owner chat without a confirmation prompt", async (t) => {
  const updated = t.mock.method(google, "updateEvent", async () => ({ ...sampleEvent, title: "Dentist (moved)" }));

  const result = (await (updateEvent as unknown as Executable).execute(
    {
      account: "work",
      calendarId: "primary",
      id: "evt_1",
      title: "Dentist (moved)",
      addAttendees: [],
      removeAttendees: [],
    } as never,
    turn(ownerChat),
  )) as { updated: boolean; event?: { id: string } };

  assert.equal(result.updated, true);
  assert.equal(result.event?.id, "evt_1");
  assert.equal(updated.mock.callCount(), 1);
});

test("update_event refuses when no changes are given", async (t) => {
  const updated = t.mock.method(google, "updateEvent", async () => sampleEvent);

  const result = (await (updateEvent as unknown as Executable).execute(
    {
      account: "work",
      calendarId: "primary",
      id: "evt_1",
      addAttendees: [],
      removeAttendees: [],
    } as never,
    turn(ownerChat),
  )) as { updated: boolean; reason?: string };

  assert.equal(result.updated, false);
  assert.equal(result.reason, "nothing to change was given");
  assert.equal(updated.mock.callCount(), 0);
});

test("create_event and update_event refuse background turns and phone calls", async (t) => {
  const created = t.mock.method(google, "createEvent", async () => sampleEvent);
  const updated = t.mock.method(google, "updateEvent", async () => sampleEvent);

  for (const auth of backgroundTurns) {
    const createResult = (await (createEvent as unknown as Executable).execute(
      {
        account: "work",
        title: "Dentist",
        start: "2026-12-15T10:00:00+10:00",
        end: "2026-12-15T11:00:00+10:00",
        attendees: [],
        meet: false,
      } as never,
      turn(auth),
    )) as { created: boolean; reason?: string };
    assert.equal(createResult.created, false);
    assert.match(createResult.reason ?? "", /needs the user's go-ahead in chat/u);

    const updateResult = (await (updateEvent as unknown as Executable).execute(
      {
        account: "work",
        calendarId: "primary",
        id: "evt_1",
        title: "New",
        addAttendees: [],
        removeAttendees: [],
      } as never,
      turn(auth),
    )) as { updated: boolean; reason?: string };
    assert.equal(updateResult.updated, false);
    assert.match(updateResult.reason ?? "", /needs the user's go-ahead in chat/u);
  }

  assert.equal(created.mock.callCount(), 0);
  assert.equal(updated.mock.callCount(), 0);
});
