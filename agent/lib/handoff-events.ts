import { createHash } from "node:crypto";

import type { RouteHandlerArgs } from "eve/channels";
import { z } from "zod";

import { blobClaimStore } from "#lib/claim-store.js";
import { claimOnce, type ClaimStore, releaseDay } from "#lib/daily-claim.js";
import { homeDelivery } from "#lib/delivery.js";
import { ownerAuth } from "#lib/owner.js";
import { parseJson } from "#lib/qstash.js";
import { untrusted } from "#lib/untrusted.js";
import { callerNumberOf, hasCallsSecret } from "#lib/voice.js";

const id = z.string().min(1).max(200);
const nullableString = z.string().nullish();
const updateTag = "outbound_call_update";

export interface HandoffEvent {
  readonly provider: "elevenlabs" | "vapi";
  readonly id: string;
  readonly stage: "transferring" | "voicemail" | "failed" | "ended";
  readonly number?: string | null;
  readonly summary?: string | null;
  readonly hasFinalRecap?: true;
}

const elevenProgress = z.object({ agent_id: id, conversation_id: id, called_number: nullableString });

export function parseElevenLabsHandoffProgress(body: unknown, handoffAgentId: string) {
  const parsed = elevenProgress.safeParse(body);
  if (!parsed.success || parsed.data.agent_id !== handoffAgentId) return null;
  return {
    provider: "elevenlabs",
    id: parsed.data.conversation_id,
    number: parsed.data.called_number,
    stage: "transferring",
  } satisfies HandoffEvent;
}

export function isElevenLabsHandoffEvent(body: unknown, handoffAgentId: string): boolean {
  const envelope = z.object({ data: z.object({ agent_id: id }) }).safeParse(body);
  return envelope.success && envelope.data.data.agent_id === handoffAgentId;
}

const elevenEvent = z.object({
  type: z.enum(["post_call_transcription", "call_initiation_failure"]),
  data: z.object({
    conversation_id: id,
    metadata: z.object({
      phone_call: z.object({ external_number: nullableString }).nullish(),
      body: z.object({ To: nullableString, to_number: nullableString }).nullish(),
    }).nullish(),
    analysis: z.object({ transcript_summary: nullableString }).nullish(),
    transcript: z.array(z.object({
      tool_calls: z.array(z.object({ tool_name: z.string() })).nullish(),
    })).nullish(),
    failure_reason: nullableString,
  }),
});

export function parseElevenLabsHandoffEnd(body: unknown): HandoffEvent | null {
  const parsed = elevenEvent.safeParse(body);
  if (!parsed.success) return null;
  const { type, data } = parsed.data;
  const failed = type === "call_initiation_failure";
  const voicemail = data.transcript?.some((turn) => turn.tool_calls?.some((tool) => tool.tool_name === "voicemail_detection"));
  return {
    provider: "elevenlabs",
    id: data.conversation_id,
    stage: failed ? "failed" : voicemail ? "voicemail" : "ended",
    number: data.metadata?.phone_call?.external_number ?? data.metadata?.body?.To ?? data.metadata?.body?.to_number,
    summary: failed
      ? data.failure_reason === "busy" ? "The line was busy." : data.failure_reason === "no-answer" ? "No one answered." : null
      : data.analysis?.transcript_summary,
  };
}

const vapiCustomer = z.object({ number: nullableString }).nullish();

const vapiEvent = z.object({
  message: z.object({
    type: z.enum(["status-update", "end-of-call-report"]),
    call: z.object({
      id,
      type: z.literal("outboundPhoneCall"),
      customer: vapiCustomer,
      endedReason: nullableString,
    }),
    customer: vapiCustomer,
    status: nullableString,
    endedReason: nullableString,
    analysis: z.object({ summary: nullableString }).nullish(),
  }),
});

const vapiFailureSummaries = new Map([
  ["customer-busy", "The line was busy."],
  ["customer-did-not-answer", "No one answered."],
  ["call.forwarding.operator-busy", "Your line was busy during the transfer."],
  ["call.forwarding.no-answer", "You didn't answer the transfer."],
]);

export function parseVapiHandoffEvent(body: unknown): HandoffEvent | null {
  const parsed = vapiEvent.safeParse(body);
  if (!parsed.success) return null;
  const { call, type, status, endedReason, analysis, customer } = parsed.data.message;
  const base = { provider: "vapi", id: call.id, number: call.customer?.number ?? customer?.number } as const;
  if (type === "status-update" && status === "forwarding") return { ...base, stage: "transferring" };

  const reason = endedReason ?? call.endedReason ?? "";
  const voicemail = reason === "voicemail";
  const failureSummary = vapiFailureSummaries.get(reason);
  const failed = failureSummary !== undefined || /error|failed|never-connected/u.test(reason);
  if (type !== "end-of-call-report" && !(status === "ended" && (voicemail || failed))) return null;
  const recap = type === "end-of-call-report" ? analysis?.summary?.trim() : undefined;
  return {
    ...base,
    stage: voicemail ? "voicemail" : failed ? "failed" : "ended",
    summary: [failureSummary, recap].filter(Boolean).join(" ") || null,
    ...(recap && { hasFinalRecap: true }),
  };
}

export async function readHandoffCallback(request: Request, secret: string | undefined) {
  if (!secret) return { ok: false, response: Response.json({ error: "not_configured" }, { status: 503 }) } as const;
  if (!hasCallsSecret(request, secret)) {
    return { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) } as const;
  }
  return { ok: true, body: parseJson(await request.text()) } as const;
}

export function handoffUpdateMessage(event: HandoffEvent) {
  const number = callerNumberOf(event.number ?? null);
  const summary = event.summary?.trim().slice(0, 450);
  return [
    `<${updateTag} stage="${event.stage}"${number ? ` number="${number}"` : ""}>`,
    ...(summary ? [untrusted("outbound_call_summary", {}, [summary], [updateTag])] : []),
    `</${updateTag}>`,
  ].join("\n");
}

export async function claimHandoffEvent(store: ClaimStore, event: HandoffEvent) {
  const key = (phase: string) => {
    const hash = createHash("sha256").update(JSON.stringify([event.provider, event.id, phase])).digest("hex");
    return `handoff-${hash}`;
  };
  if (event.stage === "transferring") return claimOnce(store, key("transfer"));
  if (event.hasFinalRecap) return claimOnce(store, key("recap"));
  if (event.provider === "vapi" && (await store.read(key("recap")))?.day === "once") return null;
  return claimOnce(store, key("terminal"));
}

export async function deliverHandoffEvent(event: HandoffEvent | null, { to }: Pick<RouteHandlerArgs, "to">) {
  if (!event) return Response.json({ ok: true, ignored: true });
  const home = await homeDelivery();
  if (!home) return Response.json({ ok: true, ignored: true });
  const claim = await claimHandoffEvent(blobClaimStore, event);
  if (!claim) return Response.json({ ok: true, ignored: true });
  try {
    await home.channel.deliver({
      to,
      target: home.target,
      auth: ownerAuth(home.owner, { authenticator: "outbound-calls", attributes: {} }),
      message: handoffUpdateMessage(event),
      turnPolicy: "queue",
    });
    return Response.json({ ok: true });
  } catch {
    await releaseDay(blobClaimStore, claim);
    return Response.json({ ok: false, error: "delivery_failed" }, { status: 500 });
  }
}
