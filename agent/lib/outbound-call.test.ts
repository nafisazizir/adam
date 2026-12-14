import assert from "node:assert/strict";
import { test } from "node:test";

import type { ClaimStore, StoredClaim } from "#lib/daily-claim.js";
import { elevenLabsHandoffAgent, elevenLabsHandoffVariables } from "#lib/elevenlabs-handoff.js";
import { type HandoffCall, outboundCallInput, placeHandoffCall } from "#lib/outbound-call.js";
import { ownerAuth } from "#lib/owner.js";
import { placeVapiHandoffCall } from "#lib/vapi.js";
import { placeElevenLabsHandoffCall } from "#lib/voice.js";

const input = { number: "+12025550121", purpose: "Reach service about a reservation", details: "Ask for the reservations desk." };
const ownerNumber = "+12025550122";
const handoff = { toNumber: input.number, ownerNumber, purpose: input.purpose, details: input.details };
const owner = { issuer: "photon-imessage", principalId: ownerNumber };
const auth = (authenticator = "photon-imessage", direct = "true") =>
  ownerAuth(owner, { authenticator, attributes: { thread_id: "test-thread", direct } });

test("handoff calls require the owner's direct chat and resolve a fixed owner destination", async () => {
  let slot: StoredClaim | null = null;
  const budget: ClaimStore = {
    read: async () => slot,
    async write(_job, day) {
      return (slot = { day, etag: "first" });
    },
    async remove() {},
  };
  const dialed: HandoffCall[] = [];
  const deps = {
    owner: async () => ({ handles: ["owner@example.test", ownerNumber], record: { kind: "absent" as const } }),
    line: async () => async (call: HandoffCall) => {
      dialed.push(call);
      return { conversationId: "test-call" };
    },
    budget,
  };
  for (const caller of [null, auth("photon-imessage", "false"), auth("reminders"), auth("calls"), auth("outbound-calls")]) {
    assert.equal((await placeHandoffCall(input, caller, deps)).placed, false);
  }
  assert.equal((await placeHandoffCall({ ...input, number: ownerNumber }, auth(), deps)).placed, false);
  assert.equal(outboundCallInput.safeParse({ ...input, number: "2025550121" }).success, false);
  assert.equal(slot, null);

  assert.deepEqual(await placeHandoffCall(input, auth(), deps), { placed: true, conversationId: "test-call" });
  assert.equal((await placeHandoffCall(input, auth(), deps)).placed, false);
  assert.deepEqual(dialed, [handoff]);
});

test("ElevenLabs dials the third party with the isolated agent while keeping IVR and transfer tools separate", async () => {
  const requests: { path: string; body: unknown }[] = [];
  const fetchImpl: typeof fetch = async (target, init) => {
    const path = new URL(String(target)).pathname;
    if (path === "/v1/convai/phone-numbers") {
      return Response.json([{ phone_number: "+12025550123", phone_number_id: "from-line", assigned_agent: { agent_id: "inbound" } }]);
    }
    requests.push({ path, body: JSON.parse(String(init?.body)) });
    return Response.json({ success: true, conversation_id: "conv-1" });
  };
  const variables = elevenLabsHandoffVariables(handoff);
  assert.equal(variables.handoff_number, ownerNumber);
  assert.doesNotMatch(variables.handoff_briefing, new RegExp(ownerNumber.slice(1), "u"));
  assert.match(variables.handoff_briefing, /reservations desk/u);
  const result = await placeElevenLabsHandoffCall(
    { apiKey: "test", fromNumber: "+12025550123" }, "outbound", input.number, variables, fetchImpl,
  );
  assert.deepEqual(result, { conversationId: "conv-1" });
  assert.deepEqual(requests, [{
    path: "/v1/convai/twilio/outbound-call",
    body: {
      agent_id: "outbound", agent_phone_number_id: "from-line", to_number: input.number,
      conversation_initiation_client_data: { dynamic_variables: variables },
      telephony_call_config: { ringing_timeout_secs: 30 },
    },
  }]);

  const agent = elevenLabsHandoffAgent({ progressUrl: "https://adam.test/progress", secretId: "secret-id", webhookId: "hook-id" });
  const { first_message, prompt } = agent.conversation_config.agent;
  assert.equal(first_message, "");
  assert.deepEqual(Object.keys(prompt.built_in_tools).sort(), [
    "end_call", "play_keypad_touch_tone", "skip_turn", "transfer_to_number", "voicemail_detection",
  ]);
  assert.equal(prompt.built_in_tools.transfer_to_number.params.transfers[0]?.transfer_destination.phone_number, "{{handoff_number}}");
  assert.deepEqual(prompt.tools.map((tool) => tool.name), ["report_live_human"]);
  assert.doesNotMatch(JSON.stringify(agent), /ask_adam/u);
});

test("Vapi sends an inline listen-first assistant with DTMF and one transfer destination", async () => {
  const line = {
    apiKey: "test", phoneNumberId: "line-id", toolSecret: "callback-secret",
    toolsUrl: "https://adam.test/unused", eventsUrl: "https://adam.test/vapi-events",
  };
  const fetchImpl: typeof fetch = async (target, init) => {
    assert.equal(String(target), "https://api.vapi.ai/call");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.customer, { number: input.number });
    assert.equal(body.phoneNumberId, "line-id");
    assert.equal(body.assistant.firstMessageMode, "assistant-waits-for-user");
    assert.deepEqual(body.assistant.model.tools.map(({ type }: { type: string }) => type), ["dtmf", "voicemail", "endCall", "transferCall"]);
    assert.deepEqual(body.assistant.model.tools[3].destinations.map(({ number }: { number: string }) => number), [ownerNumber]);
    assert.match(body.assistant.model.tools[3].destinations[0].message, /Nafis's automated assistant/u);
    assert.deepEqual(body.assistant.server, { url: line.eventsUrl, headers: { "x-calls-secret": line.toolSecret } });
    assert.doesNotMatch(String(init?.body), /ask_adam/u);
    return Response.json({ id: "call-1" });
  };
  assert.deepEqual(await placeVapiHandoffCall(line, handoff, fetchImpl), { conversationId: "call-1" });
});
