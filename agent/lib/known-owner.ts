import { photonAuthenticator } from "#channels/photon.js";
import { ownerCallerPrincipalId } from "#lib/calls.js";
import { env } from "#lib/env.js";
import { type HomeOwner, readHomeTargetState } from "#lib/home-target.js";
import { type KnownOwner, ownerRecordLookup } from "#lib/owner.js";

const ownerRecord = ownerRecordLookup(readHomeTargetState, photonAuthenticator);

// The same owner the chat channels admit, so a number that can no longer text can't call either.
export async function knownOwner(): Promise<KnownOwner> {
  return { handles: env.OWNER_IMESSAGE_HANDLES, record: await ownerRecord.current() };
}

export function admittedCallOwner(number: string | null, owner: KnownOwner): HomeOwner | null {
  const principalId = ownerCallerPrincipalId(number, owner);
  return principalId === null ? null : { issuer: photonAuthenticator, principalId };
}
