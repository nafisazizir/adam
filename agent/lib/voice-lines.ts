import { withOwnerMemory } from "#lib/calls.js";
import { elevenLabsHandoffVariables } from "#lib/elevenlabs-handoff.js";
import { env } from "#lib/env.js";
import { admittedCallOwner } from "#lib/known-owner.js";
import type { HandoffCall } from "#lib/outbound-call.js";
import type { KnownOwner } from "#lib/owner.js";
import { readOwnerMemoryFacts } from "#lib/owner-memory.js";
import { configuredOutboundLine } from "#lib/ring-owner.js";
import { placeVapiCall, placeVapiHandoffCall, vapiLine } from "#lib/vapi.js";
import { blobVoiceAgentStore } from "#lib/voice-agent-store.js";
import { type OutboundCall, type PlacedCall, placeElevenLabsHandoffCall, placeOutboundCall } from "#lib/voice.js";

export type VoiceProviderName = typeof env.VOICE_PROVIDER;

// One line out per voice vendor; whichever is picked, the call lands in the same thread.
export interface VoiceLine {
  readonly provider: VoiceProviderName;
  readonly place: (call: OutboundCall, owner: KnownOwner) => Promise<PlacedCall>;
}

export function configuredVapiLine() {
  return vapiLine({
    apiKey: env.VAPI_API_KEY,
    phoneNumberId: env.VAPI_PHONE_NUMBER_ID,
    toolSecret: env.CALLS_TOOL_SECRET,
    toolsUrl: env.vapiToolsUrl,
    eventsUrl: env.vapiEventsUrl,
    elevenLabsVoiceId: env.ELEVENLABS_VOICE_ID,
  });
}

export function configuredVoiceLine(provider: VoiceProviderName = env.VOICE_PROVIDER): VoiceLine | null {
  if (provider === "vapi") {
    const line = configuredVapiLine();
    return line && { provider, place: (call) => placeVapiCall(line, call) };
  }
  const line = configuredOutboundLine();
  return line && {
    provider,
    async place(call, owner) {
      const admitted = admittedCallOwner(call.toNumber, owner);
      const facts = admitted ? await readOwnerMemoryFacts(admitted) : [];
      return placeOutboundCall(line, { ...call, briefing: withOwnerMemory(call.briefing, facts) });
    },
  };
}

export function placeOnLine(line: VoiceLine, call: OutboundCall, owner: KnownOwner): Promise<PlacedCall> {
  return line.place(call, owner);
}

export async function configuredHandoffLine(provider: VoiceProviderName = env.VOICE_PROVIDER) {
  if (provider === "vapi") {
    const line = configuredVapiLine();
    return line && ((call: HandoffCall) => placeVapiHandoffCall({ ...line, eventsUrl: env.vapiHandoffEventsUrl }, call));
  }
  const line = configuredOutboundLine();
  if (!line) return null;
  const { handoffAgentId, agentId } = await blobVoiceAgentStore.read();
  return handoffAgentId && handoffAgentId !== agentId
    ? (call: HandoffCall) => placeElevenLabsHandoffCall(line, handoffAgentId, call.toNumber, elevenLabsHandoffVariables(call))
    : null;
}
