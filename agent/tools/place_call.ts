import { defineTool } from "eve/tools";

import { blobClaimStore } from "#lib/claim-store.js";
import { knownOwner } from "#lib/known-owner.js";
import { outboundCallInput, placeHandoffCall } from "#lib/outbound-call.js";
import { configuredHandoffLine } from "#lib/voice-lines.js";

export default defineTool({
  description:
    "Place a call to a third party on the owner's behalf, navigate phone menus and wait on hold, " +
    "then attempt to transfer to the owner's phone when a live human answers. Only when explicitly " +
    "asked in the owner's direct iMessage chat. Returns after the provider accepts the call, not after the transfer.",
  availableInSubagents: false,
  inputSchema: outboundCallInput,
  execute(input, ctx) {
    return placeHandoffCall(input, ctx.session.auth.current, {
      owner: knownOwner,
      line: configuredHandoffLine,
      budget: blobClaimStore,
    });
  },
});
