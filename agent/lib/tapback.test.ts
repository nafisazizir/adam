import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolContext } from "eve/tools";

import photon, { photonAuthenticator } from "#channels/photon.js";
import { ownerAuth } from "#lib/owner.js";
import tapback from "#tools/tapback.js";

// Keep Eve's actual tool and Photon adapter; fake the durable context and Spectrum message.
const eve = new URL("../../", import.meta.resolve("eve/channels/photon"));
const { ContextContainer, contextStorage } = await import(new URL("../context/container.js", eve).href);
const { ChannelKey } = await import(new URL("../runtime/sessions/runtime-context-keys.js", eve).href);
const { setChannelInstrumentationKind } = await import(new URL("../channel/compiled-channel.js", eve).href);
const { iMessageAdapter } = await import(
  new URL("../compiled/@photon-ai/chat-adapter-imessage/index.js", eve).href
);

const threadId = "imessage:iMessage;-;+61412345678";
const kind = "channel:photon";
setChannelInstrumentationKind(photon, kind);

const owner = { issuer: photonAuthenticator, principalId: "+61412345678" };

function turn(authenticator = photonAuthenticator) {
  const auth = ownerAuth(owner, { authenticator, attributes: { thread_id: threadId } });
  return { session: { auth: { current: auth } } } as ToolContext;
}

function inPhotonThread<T>(run: () => T): T {
  const context = new ContextContainer();
  context.set(ChannelKey, { kind, state: { thread: { id: threadId }, latestMessageId: "owner-message-42" } });
  return contextStorage.run(context, run);
}

test("sends standard and custom tapbacks to the inbound message and ends the turn", async (t) => {
  const reactions: { threadId: string; messageId: string; emoji: string }[] = [];
  t.mock.method(iMessageAdapter.prototype, "ensureApp", async () => {});
  const resolve = t.mock.method(iMessageAdapter.prototype, "resolveMessage", async (thread: string, messageId: string) => ({
    id: messageId,
    space: { id: "iMessage;-;+61412345678" },
    content: { type: "text", text: "thanks!" },
    timestamp: new Date(),
    react: async (emoji: string) => { reactions.push({ threadId: thread, messageId, emoji }); },
  }));

  assert.equal(await inPhotonThread(() => tapback.execute({ tapback: "like" }, turn())), "Sent a like tapback.");
  assert.equal(await inPhotonThread(() => tapback.execute({ tapback: "🎉" }, turn())), "Sent a 🎉 tapback.");
  assert.deepEqual(reactions, [
    { threadId, messageId: "owner-message-42", emoji: "👍" },
    { threadId, messageId: "owner-message-42", emoji: "🎉" },
  ]);
  assert.equal(tapback.endsTurn, true);
  t.diagnostic(`Mock Photon reactions: ${JSON.stringify(reactions)}; endsTurn=${tapback.endsTurn}`);

  await assert.rejects(
    async () => inPhotonThread(() => tapback.execute({ tapback: "hello" }, turn())),
    /Unknown tapback/u,
  );
  assert.equal(resolve.mock.callCount(), 2);
});

test("refuses a background turn in the same Photon thread without sending a tapback", async (t) => {
  const resolve = t.mock.method(iMessageAdapter.prototype, "resolveMessage", async () => {
    throw new Error("should not touch Photon");
  });
  await assert.rejects(
    async () => inPhotonThread(() => tapback.execute({ tapback: "like" }, turn("reminders"))),
    /only available when replying to the user's iMessage/u,
  );
  assert.equal(resolve.mock.callCount(), 0);
});
