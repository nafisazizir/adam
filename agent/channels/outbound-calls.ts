import { defineChannel, POST } from "eve/channels";

import { env, handoffProgressPath, vapiHandoffEventsPath } from "#lib/env.js";
import {
  deliverHandoffEvent,
  parseElevenLabsHandoffProgress,
  parseVapiHandoffEvent,
  readHandoffCallback,
} from "#lib/handoff-events.js";
import { blobVoiceAgentStore } from "#lib/voice-agent-store.js";

export default defineChannel({
  routes: [
    POST(handoffProgressPath, async (request, args) => {
      const callback = await readHandoffCallback(request, env.CALLS_TOOL_SECRET);
      if (!callback.ok) return callback.response;
      const { handoffAgentId } = await blobVoiceAgentStore.read();
      return deliverHandoffEvent(handoffAgentId ? parseElevenLabsHandoffProgress(callback.body, handoffAgentId) : null, args);
    }),
    POST(vapiHandoffEventsPath, async (request, args) => {
      const callback = await readHandoffCallback(request, env.VAPI_API_KEY ? env.CALLS_TOOL_SECRET : undefined);
      if (!callback.ok) return callback.response;
      return deliverHandoffEvent(parseVapiHandoffEvent(callback.body), args);
    }),
  ],
});
