import { createHash } from "node:crypto";

import type { SessionAuthContext } from "eve/context";
import { defineMemory } from "eve/memory";
import { fileMemory } from "eve/memory/file";

import { isOwnerChat } from "#lib/delivery.js";
import { env } from "#lib/env.js";
import type { HomeOwner } from "#lib/home-target.js";
import { guardedMemory } from "#lib/memory.js";
import { ownerAuth, ownerMemoryNamespace, ownerMemoryScope } from "#lib/owner.js";

// Background turns (workout debriefs, coding updates) carry text the owner did not write.
function canWriteMemory(auth: SessionAuthContext | null): boolean {
  return auth?.principalType === "local-dev" || isOwnerChat(auth);
}

const provider = guardedMemory(fileMemory(), { label: "owner-memory", canWrite: canWriteMemory });
const callMemoryTimeoutMs = 1_500;

export function ownerMemory() {
  return defineMemory({
    description:
      "Durable facts about the owner that matter in any future session: injuries and health limits, training and food preferences, routines, the people in their life, and standing instructions for how Adam behaves.",
    provider,
    scope: ownerMemoryScope,
    namespace: (ctx) => ownerMemoryNamespace(ctx, env.deployment),
  });
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function lengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint32(bytes.length), bytes]);
}

function digest(prefix: string, ...parts: Buffer[]): string {
  return prefix + createHash("sha256").update(Buffer.concat(parts)).digest("base64url");
}

// Eve exposes provider recall but not createMemoryLock. Match its v1 composite key for owner tuples.
function ownerMemoryKey(namespace: string, scope: readonly string[]): string {
  const namespaceKey = digest("memns1_", Buffer.from("namespace-v1\0"), lengthPrefixed(namespace));
  const scopeKey = digest("memscope1_", Buffer.from("scope-tuple-v1\0"), uint32(scope.length), ...scope.map(lengthPrefixed));
  return digest("memscope1_", Buffer.from("eve-memory-composite-v1\0"), lengthPrefixed(namespaceKey), lengthPrefixed(scopeKey));
}

export async function readOwnerMemoryFacts(owner: HomeOwner, signal?: AbortSignal): Promise<string[]> {
  const slot = "owner";
  const namespace = ownerMemoryNamespace({ appRoot: process.cwd(), node: "__root__", slot }, env.deployment);
  if (!namespace) return [];

  const current = ownerAuth(owner, { authenticator: "calls", attributes: {} });
  const session = { id: "call-start", auth: { current, initiator: current }, turn: { id: "call-start", sequence: 0 } };
  const scope = ownerMemoryScope({ session });
  if (!Array.isArray(scope)) return [];

  const deadline = new AbortController();
  const abortSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
      deadline.abort();
    }, callMemoryTimeoutMs);
  });
  try {
    const recalled = await Promise.race([
      timeout,
      provider.recall["turn.started"]({
        session,
        turn: { ...session.turn, input: [] },
        operationId: "call-start",
        abortSignal,
        messages: [],
        memory: { slot, scope: { namespace, value: scope, key: ownerMemoryKey(namespace, scope) } },
        async getSandbox() { throw new Error("No sandbox at call start"); },
      }),
    ]);
    return recalled?.messages.flatMap(({ content }) =>
      Array.from(content.matchAll(/^\d+: (.+)$/gmu), ([, fact]) => fact!),
    ) ?? [];
  } finally {
    clearTimeout(timer);
  }
}
