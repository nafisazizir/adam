import { defineTool } from "eve/tools";
import { z } from "zod";

import { isOwnerDirectChat } from "#lib/delivery.js";
import { dispatchRepair, repairSurfaces, repairSymptoms } from "#lib/self-repair.js";

export default defineTool({
  description: "Privately investigate an observed Adam reliability bug that did not throw. Not for missing features, a bad model guess, permissions, provider outages, or hypothetical bugs.",
  inputSchema: z.object({ surface: z.enum(repairSurfaces), symptom: z.enum(repairSymptoms) }),
  async execute({ surface, symptom }, ctx) {
    if (!isOwnerDirectChat(ctx.session.auth.current)) return { started: false };
    return { started: await dispatchRepair({ source: "observed", surface, symptom }) };
  },
});
