import { createHash } from "node:crypto";
import { z } from "zod";

import { blobClaimStore } from "#lib/claim-store.js";
import {
  createCodingSession,
  defaultCodingProvider,
  isCodingProviderConfigured,
} from "#lib/coding-agents.js";
import { codingBrief, tryWatchCodingSession } from "#lib/coding-sessions.js";
import type { ClaimStore } from "#lib/daily-claim.js";
import { env } from "#lib/env.js";

const repo = "nafisazizir/adam";
const claimKey = "self-repair";
const cooldownMs = 60 * 60 * 1000;
const dedupeMs = 24 * cooldownMs;

export const repairSurfaces = ["reply", "reminders", "routines", "calendar", "media"] as const;
export const repairSymptoms = ["missing_output", "duplicate_output", "incorrect_output"] as const;

const localTools = z.enum([
  "schedule_reminder", "cancel_reminder", "list_reminders",
  "create_routine", "update_routine", "delete_routine", "list_routines",
  "create_event", "update_event", "list_events",
  "transcribe_audio", "watch_video", "generate_speech",
]);
const localFaults = z.enum(["type_error", "reference_error", "range_error"]);
const diagnostics = z.discriminatedUnion("source", [
  z.object({ source: z.literal("tool"), tool: localTools, fault: localFaults }),
  z.object({ source: z.enum(["turn", "delivery"]), fault: localFaults }),
  z.object({ source: z.literal("observed"), surface: z.enum(repairSurfaces), symptom: z.enum(repairSymptoms) }),
]);
const expectedFailure =
  /\b(?:auth(?:entication|orization)?|unauthorized|forbidden|credentials?|sign[ -]?in|token|config(?:uration|ured)?|invalid|validation|permission|quota|rate[ -]?limit|time(?:d\s*out|out)|abort(?:ed)?|fetch failed|network|upstream|unavailable|ECONN\w*|ENOTFOUND|EAI_AGAIN|(?:HTTP\s+|status\s+)[45]\d\d)\b/iu;

export function localRepairFault(
  failure: { name?: string; code?: string; message: string },
): z.infer<typeof localFaults> | null {
  const message = failure.message.slice(0, 1024);
  const code = failure.code?.slice(0, 128).replaceAll("_", " ") ?? "";
  if (expectedFailure.test(message) || expectedFailure.test(code) ||
    /(?:zod|validation|api.?call|abort|timeout|provider)/iu.test(failure.name ?? "")) return null;
  // Error names alone are too broad: providers also use TypeError for failed fetches.
  if (/\bcannot (?:read|set|destructure) propert(?:y|ies)\b|\bis not (?:a function|iterable)\b/iu.test(message)) {
    return "type_error";
  }
  if ((failure.name === "ReferenceError" || /\bReferenceError\b/u.test(message)) && /\bis not defined\b/u.test(message)) {
    return "reference_error";
  }
  if (/\bmaximum call stack size exceeded\b/iu.test(message)) return "range_error";
  return null;
}

const claimState = z.object({
  last: z.number(),
  incidents: z.record(z.string(), z.number()),
});

interface RepairDependencies {
  store: ClaimStore;
  create: typeof createCodingSession;
  watch: (session: Awaited<ReturnType<typeof createCodingSession>>) => Promise<boolean>;
  now: () => number;
  enabled: () => boolean;
}

export function createRepairDispatcher({ store, create, watch, now, enabled }: RepairDependencies) {
  return async (candidate: unknown): Promise<boolean> => {
    const parsed = diagnostics.safeParse(candidate);
    if (!parsed.success || !enabled()) return false;

    const diagnostic = JSON.stringify(parsed.data);
    const fingerprint = createHash("sha256").update(diagnostic).digest("hex").slice(0, 24);
    const at = now();
    try {
      const current = await store.read(claimKey);
      const previous = current ? claimState.parse(JSON.parse(current.day ?? "")) : null;
      if (previous && at - previous.last < cooldownMs) return false;
      const incidents = Object.fromEntries(
        Object.entries(previous?.incidents ?? {}).filter(([, seen]) => at - seen < dedupeMs),
      );
      if (Object.hasOwn(incidents, fingerprint)) return false;

      // One conditional write claims both limits; don't release on an ambiguous provider failure.
      const claim = { last: at, incidents: { ...incidents, [fingerprint]: at } };
      await store.write(claimKey, JSON.stringify(claim), current ? { etag: current.etag } : "absent");
      const session = await create({
        title: "Adam self-repair",
        repos: [repo],
        idempotencyKey: `adam-self-repair-${fingerprint}-${at}`,
        prompt: codingBrief(
          "Investigate this automatically observed Adam reliability bug using local code and tests. " +
            "The diagnostic is a coarse signal, not proof of the cause. If you cannot verify a fix, stop without a PR.\n" +
            `Diagnostic: ${diagnostic}`,
          [repo],
          { repair: true },
        ),
      });
      await watch(session);
      return true;
    } catch {
      console.warn("[self-repair] could not claim or dispatch repair");
      return false;
    }
  };
}

export const dispatchRepair = createRepairDispatcher({
  store: blobClaimStore,
  create: createCodingSession,
  watch: (session) => tryWatchCodingSession(session, { repair: true }),
  now: Date.now,
  enabled: () => Boolean(env.BLOB_READ_WRITE_TOKEN) && isCodingProviderConfigured(defaultCodingProvider()),
});
