import { defineTool } from "eve/tools";

import photon from "#channels/photon.js";
import { isOwnerChat } from "#lib/delivery.js";

const tapback = photon.tapbackTool();

export default defineTool({
  ...tapback,
  description:
    "React to the user's current iMessage instead of writing a reply. Send love, like, dislike, laugh, emphasize, question, or a single emoji such as 🎉. Use only when a reaction is the whole answer.",
  endsTurn: true,
  execute(input, ctx) {
    if (!isOwnerChat(ctx.session.auth.current)) {
      throw new Error("Tapbacks are only available when replying to the user's iMessage.");
    }
    return tapback.execute(input, ctx);
  },
});
