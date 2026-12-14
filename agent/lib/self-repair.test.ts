import assert from "node:assert/strict";
import { test } from "node:test";

import { photonAuthenticator, photonRepairHooks } from "#channels/photon.js";
import type { CodingSession, CreateCodingSession } from "#lib/coding-agent.js";
import { codingUpdateFor, codingUpdateMessage } from "#lib/coding-sessions.js";
import type { ClaimStore, StoredClaim } from "#lib/daily-claim.js";
import { createRepairDispatcher } from "#lib/self-repair.js";

const hour = 60 * 60 * 1000;
const initial = new Date("2026-01-01T00:00:00Z");
const session: CodingSession = {
  id: "session-mock",
  provider: "devin",
  url: "https://app.devin.ai/sessions/mock",
  title: "Adam self-repair",
  status: "running",
  statusDetail: "finished",
  archived: false,
  pullRequests: [{ url: "https://github.com/nafisazizir/adam/pull/123", state: "open" }],
  branches: [],
  createdAt: initial,
  updatedAt: initial,
};

function fixture() {
  const provider: CreateCodingSession[] = [];
  const watched: string[] = [];
  const writes: { key: string; state: unknown; expected: { etag: string } | "absent" }[] = [];
  const records = new Map<string, StoredClaim>();
  const store: ClaimStore = {
    async read(key) {
      return records.get(key) ?? null;
    },
    async write(key, day, expected) {
      const current = records.get(key);
      if (expected === "absent" ? current : current?.etag !== expected.etag) throw new Error("write conflict");
      const etag = String(writes.length + 1);
      records.set(key, { day, etag });
      writes.push({ key, state: JSON.parse(day), expected });
      return { etag };
    },
    async remove() {
      assert.fail("repair claims are not released");
    },
  };
  let now = initial.getTime();
  const dispatch = () => createRepairDispatcher({
    store,
    async create(input) {
      provider.push(input);
      return session;
    },
    async watch(started) {
      watched.push(started.id);
      return true;
    },
    now: () => now,
    enabled: () => true,
  });
  const background: Promise<unknown>[] = [];
  const hooks = photonRepairHooks(dispatch(), (promise) => { background.push(promise); });
  return { provider, watched, writes, dispatch, background, hooks, advance: (ms: number) => { now += ms; } };
}

type ActionHook = ReturnType<typeof photonRepairHooks>["action.result"];
const context = (authenticator = photonAuthenticator) => ({
  session: { auth: { current: { authenticator } } },
}) as Parameters<ActionHook>[2];
const unusedChannel = {} as Parameters<ActionHook>[1];
const privateMarker = "PRIVATE_DATA_SHOULD_NOT_LEAVE_PHOTON";
const typeError = "Cannot read properties of undefined (reading 'value')";

function failedAction(message = typeError, toolName = "schedule_reminder"): Parameters<ActionHook>[0] {
  return {
    status: "failed", turnId: privateMarker, sequence: 1, stepIndex: 1,
    error: { code: "ACTION_RESULT_FAILED", name: "TypeError", message },
    result: { kind: "tool-result", toolName, callId: privateMarker, output: privateMarker, isError: true },
  };
}

test("Photon failed action schedules a bounded PR-only repair without waiting", async () => {
  const { hooks, background, provider, writes, watched } = fixture();
  assert.equal(hooks["action.result"](failedAction(`${typeError} ${privateMarker.repeat(100)}`), unusedChannel, context()), undefined);
  assert.equal(provider.length, 0);
  assert.equal(background.length, 1);
  await Promise.all(background);

  assert.equal(provider.length, 1);
  assert.deepEqual(watched, [session.id]);
  assert.deepEqual(provider[0].repos, ["nafisazizir/adam"]);
  assert.match(provider[0].idempotencyKey, /^adam-self-repair-[a-f0-9]{24}-\d+$/u);
  assert.match(provider[0].prompt, /Diagnostic: \{"source":"tool","tool":"schedule_reminder","fault":"type_error"\}/u);
  assert.match(provider[0].prompt, /never merge, deploy/u);
  assert.doesNotMatch(JSON.stringify([provider, writes]), new RegExp(privateMarker, "u"));
  assert.ok(provider[0].prompt.length < 1200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].expected, "absent");
  if (process.env.SELF_REPAIR_EVIDENCE === "1") {
    console.log("Mock Blob claim:", JSON.stringify(writes[0]));
    console.log("Mock provider create:", JSON.stringify(provider[0]));
    console.log("Mock completion watch:", JSON.stringify(watched));
  }
});

test("a conditional claim enforces concurrent dedupe, a rolling cooldown and a 24-hour fingerprint window", async () => {
  const { dispatch, advance, provider } = fixture();
  const same = { source: "turn", fault: "type_error" };
  const other = { source: "observed", surface: "reply", symptom: "duplicate_output" };
  const results = await Promise.all([dispatch()(same), dispatch()(same)]);
  assert.equal(results.filter(Boolean).length, 1);
  advance(hour - 1);
  assert.equal(await dispatch()(other), false);
  advance(1);
  assert.equal(await dispatch()(same), false);
  assert.equal(await dispatch()(other), true);
  advance(23 * hour);
  assert.equal(await dispatch()(same), true);
  assert.equal(provider.length, 3);
  assert.notEqual(provider[0].idempotencyKey, provider[2].idempotencyKey);
});

test("Photon excludes expected errors, coding updates, and non-local tools", async () => {
  const { hooks, background, dispatch, writes } = fixture();
  for (const message of ["Invalid input", "Unauthorized", "Missing config", "fetch failed", "HTTP 503", "request timed out"]) {
    hooks["action.result"](failedAction(`${message}: ${typeError}`), unusedChannel, context());
  }
  hooks["action.result"](failedAction(), unusedChannel, context("coding-sessions"));
  hooks["action.result"]({ ...failedAction(), status: "rejected" }, unusedChannel, context());
  assert.equal(background.length, 0);
  hooks["action.result"](failedAction(typeError, "start_coding_session"), unusedChannel, context());
  await Promise.all(background);
  assert.equal(await dispatch()({ source: "observed", surface: privateMarker, symptom: "missing_output" }), false);
  assert.deepEqual(writes, []);
});

test("Photon registers terminal turn and final delivery failures without changing delivery rejection", async () => {
  const turn = fixture();
  await turn.hooks["turn.failed"]({
    code: "INTERNAL_ERROR", message: typeError, terminal: true, sequence: 1, turnId: "turn",
  }, unusedChannel, context());
  await Promise.all(turn.background);
  assert.match(turn.provider[0].prompt, /"source":"turn"/u);

  const delivery = fixture();
  const error = new TypeError(typeError);
  const channel = {
    state: {},
    thread: { async post() { throw error; } },
  } as unknown as Parameters<ReturnType<typeof photonRepairHooks>["message.completed"]>[1];
  const reply = { message: "A reply", finishReason: "stop", sequence: 1, stepIndex: 1, turnId: "turn" } as const;
  await assert.rejects(async () => delivery.hooks["message.completed"](reply, channel, context("coding-sessions")), error);
  assert.equal(delivery.background.length, 0);
  await assert.rejects(async () => delivery.hooks["message.completed"](reply, channel, context()), error);
  await Promise.all(delivery.background);
  assert.match(delivery.provider[0].prompt, /"source":"delivery"/u);
});

test("Photon reads the ReferenceError name from Eve turn failure details", async () => {
  const { hooks, background, provider } = fixture();
  await hooks["turn.failed"]({
    code: "MODEL_CALL_FAILED",
    message: "missingFormatter is not defined",
    details: { name: "ReferenceError", detail: privateMarker },
    terminal: true,
    sequence: 1,
    turnId: "turn",
  }, unusedChannel, context());
  await Promise.all(background);
  assert.equal(provider.length, 1);
  assert.match(provider[0].prompt, /"source":"turn","fault":"reference_error"/u);
  assert.doesNotMatch(provider[0].prompt, /missingFormatter|PRIVATE_DATA/u);
});

test("the repair watch only relays finished PRs through the existing coding update", () => {
  assert.equal(codingUpdateFor({ ...session, statusDetail: "waiting_for_user" }, [], initial.getTime(), true), null);
  assert.equal(codingUpdateFor({ ...session, pullRequests: [] }, [], initial.getTime(), true), null);
  const result = codingUpdateFor(session, [], initial.getTime(), true);
  assert.ok(result);
  assert.match(codingUpdateMessage(result.update), /self-repair finished and opened a PR for review. It is not deployed/u);
  assert.match(codingUpdateMessage(result.update), /https:\/\/github\.com\/nafisazizir\/adam\/pull\/123/u);
});
