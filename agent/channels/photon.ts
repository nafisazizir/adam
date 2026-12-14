import { waitUntil } from "@vercel/functions";
import { photonIMessageChannel, type PhotonIMessageChannelConfig } from "eve/channels/photon";

import { releaseAssets } from "#lib/assets.js";
import { env } from "#lib/env.js";
import {
  claimHomeTarget,
  type HomeTarget,
  readHomeTargetState,
  rememberHomeTarget,
} from "#lib/home-target.js";
import { withInboundMediaNormalization } from "#lib/inbound-media.js";
import { fillInboundWithoutContent, sentOverAnotherService } from "#lib/photon-inbound.js";
import { renderOutbound, splitBubbles } from "#lib/outbound.js";
import {
  admitSender,
  type InboundSender,
  ownerAuth,
  ownerRecordLookup,
  type SenderAdmission,
} from "#lib/owner.js";
import { dispatchRepair, localRepairFault } from "#lib/self-repair.js";
import { currentTimeContext } from "#lib/time.js";

export const photonAdapterName = "imessage";
export const photonAuthenticator = "photon-imessage";

const BUBBLE_GAP_MS = 400;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const ownerRecord = ownerRecordLookup(readHomeTargetState, photonAuthenticator);

async function admit(sender: InboundSender): Promise<SenderAdmission> {
  const handles = env.OWNER_IMESSAGE_HANDLES;
  const admission = admitSender(sender, { handles, record: await ownerRecord.current() });
  const who = sender.id || "an unknown sender";
  const chat = sender.isDirect ? "direct" : "group";
  if (!admission.admitted) {
    console.warn(`[photon] ignored a message from ${who} in a ${chat} chat: ${admission.reason}`);
  }
  return admission;
}

async function claim(home: HomeTarget): Promise<boolean> {
  const who = home.owner.principalId;
  const claimed = await ownerRecord.claim(who, () => claimHomeTarget(home));
  console.warn(
    claimed
      ? `[photon] ${who} claimed ownership; no owner was recorded or configured`
      : `[photon] ignored a message from ${who}: the ownership claim was not written`,
  );
  return claimed;
}

const groupChatContext =
  "This message came from a group chat, so other people read your replies. Keep the user's " +
  "private details (health, work, money, anything from their accounts) out of it unless they " +
  "ask you to share them here.";

function firstNonEmptyLine(message: string): string | null {
  for (const line of message.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

type PhotonEvents = NonNullable<PhotonIMessageChannelConfig["events"]>;

export function photonRepairHooks(
  dispatch: typeof dispatchRepair = dispatchRepair,
  background: typeof waitUntil = waitUntil,
): Required<Pick<PhotonEvents, "action.result" | "turn.failed" | "message.completed">> {
  function report(candidate: unknown): void {
    const pending = Promise.resolve().then(() => dispatch(candidate)).catch(() => {
      console.warn("[self-repair] background dispatch failed");
    });
    try {
      background(pending);
    } catch {
      console.warn("[self-repair] could not register background dispatch");
    }
  }

  return {
    "action.result"(event, _channel, ctx) {
      if (ctx.session.auth.current?.authenticator !== photonAuthenticator ||
        event.status !== "failed" || event.result.kind !== "tool-result" || !event.error) return;
      const fault = localRepairFault(event.error);
      if (fault) report({ source: "tool", tool: event.result.toolName, fault });
    },
    async "turn.failed"(event, channel, ctx) {
      if (ctx.session.auth.current?.authenticator === photonAuthenticator) {
        const name = event.details?.name;
        const fault = localRepairFault({
          code: event.code,
          message: event.message,
          name: typeof name === "string" ? name : undefined,
        });
        if (fault) report({ source: "turn", fault });
      }
      if (!event.terminal && channel.thread) {
        await channel.thread.post("I hit an error while handling your request.\n\nPlease try again, rephrase, or reach out if it keeps failing.");
      }
    },
    // Replaces the default text-only post so image links become real iMessage
    // attachments and a reply lands as a few bubbles. Streaming is off for this
    // channel, so a turn is delivered once here.
    async "message.completed"(event, channel, ctx) {
      if (event.finishReason === "tool-calls") {
        channel.state.pendingToolCallMessage = event.message
          ? firstNonEmptyLine(event.message)
          : null;
        return;
      }

      channel.state.pendingToolCallMessage = null;
      if (!event.message || !channel.thread) return;

      let posted = 0;
      try {
        for (const bubble of splitBubbles(event.message)) {
          const { text, files, sources } = await renderOutbound(bubble);
          const voiceNotes = files.filter((file) => file.mimeType.startsWith("audio/"));
          const attachments = files.filter((file) => !file.mimeType.startsWith("audio/"));
          if (text.length === 0 && attachments.length === 0 && voiceNotes.length === 0) continue;

          if (text.length > 0 || attachments.length > 0) {
            if (posted > 0) await pause(BUBBLE_GAP_MS);
            await channel.thread.post({ markdown: text, files: attachments });
            posted += 1;
          }

          const adapter = channel.bot.getAdapter(photonAdapterName);
          for (const voiceNote of voiceNotes) {
            if (posted > 0) await pause(BUBBLE_GAP_MS);
            await adapter.sendVoice(channel.thread.id, voiceNote.data, {
              mimeType: voiceNote.mimeType,
              name: voiceNote.filename,
            });
            posted += 1;
          }

          // iMessage holds its own copy now, so nothing we generated stays hosted.
          await releaseAssets(sources).catch(() => {});
        }
      } catch (error) {
        if (ctx.session.auth.current?.authenticator === photonAuthenticator && error instanceof Error) {
          const fault = localRepairFault(error);
          if (fault) report({ source: "delivery", fault });
        }
        throw error;
      }
    },
  };
}

export default withInboundMediaNormalization(photonIMessageChannel({
  credentials: () => ({
    projectId: env.IMESSAGE_PROJECT_ID,
    projectSecret: env.IMESSAGE_PROJECT_SECRET,
  }),
  webhookSecret: env.IMESSAGE_WEBHOOK_SECRET,
  events: {
    ...photonRepairHooks(),
    // Sign-in only starts in the owner's direct chat (`signInFromOwnerDirectChat`); this re-checks
    // the thread before posting the link, since in a group anyone could follow it and connect their
    // own account in the owner's name. Asks the adapter because a rebuilt thread never claims a DM.
    async "authorization.required"(event, channel) {
      const { url, instructions, userCode, displayName } = event.authorization ?? {};
      if (!channel.thread || (!url && !instructions)) return;

      if (!channel.bot.getAdapter(photonAdapterName).isDM(channel.thread.id)) {
        await channel.thread.post({
          markdown: `I need you to connect ${displayName ?? event.name} first. Text me directly and ask again.`,
        });
        return;
      }

      const lines = [
        `I need you to connect ${displayName ?? event.name} before I can carry on.`,
        url,
        userCode && `Code: ${userCode}`,
        instructions,
      ].filter(Boolean);
      await channel.thread.post({ markdown: lines.join("\n\n") });
    },
  },
  async onMessage(ctx, message) {
    if (message.author.isMe) return null;

    const isDirect = ctx.thread.isDM === true;
    const admission = await admit({
      id: message.author.userId,
      isDirect,
      isIMessage: !sentOverAnotherService(message.raw),
    });
    if (!admission.admitted) return null;

    const owner = { issuer: photonAuthenticator, principalId: admission.principalId };
    const home: HomeTarget = {
      channel: "photon",
      target: { threadId: message.threadId, adapterName: photonAdapterName },
      owner,
    };
    if (admission.claimed && !(await claim(home))) return null;

    const unreadable = fillInboundWithoutContent(message);
    if (unreadable) console.warn("[photon:inbound.unreadable]", unreadable);

    if (admission.updatesHome && !admission.claimed) {
      ownerRecord.remember(owner.principalId);
      try {
        await rememberHomeTarget(home);
      } catch (error) {
        console.warn("[photon] failed to remember home target", error);
      }
    }

    const context = [currentTimeContext(), "This turn is a reply to the owner's iMessage."];
    if (!isDirect) context.push(groupChatContext);

    return {
      auth: ownerAuth(owner, {
        attributes: { thread_id: message.threadId, direct: isDirect ? "true" : "false" },
        authenticator: photonAuthenticator,
      }),
      context,
    };
  },
}));
