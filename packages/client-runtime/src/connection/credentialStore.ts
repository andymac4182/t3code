import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import type * as Option from "effect/Option";

import type {
  ConnectionCredential,
  ConnectionProfile,
  DpopConnectionCredential,
} from "./catalog.ts";
import type { ConnectionAttemptError } from "./model.ts";

interface Renewal {
  readonly credential: DpopConnectionCredential;
  readonly sealedMachineKey: string | undefined;
}

export const matchesMachine = (profile: ConnectionProfile | undefined, key: string) =>
  profile?._tag === "BearerConnectionProfile" && profile.sealed?.key === key;

/** An overlapping renewal can use the other writer's token, but a retired registration cannot. */
export function renewalConflict(
  expected: Renewal,
  credential: ConnectionCredential | undefined,
  profile: ConnectionProfile | undefined,
): "missing" | DpopConnectionCredential | undefined {
  if (
    expected.sealedMachineKey !== undefined &&
    !matchesMachine(profile, expected.sealedMachineKey)
  ) {
    return "missing";
  }
  const original = expected.credential;
  if (Equal.equals(original, credential)) return undefined;
  if (
    credential?._tag === "DpopConnectionCredential" &&
    credential.registrationId === original.registrationId &&
    credential.sealedAppKey === original.sealedAppKey &&
    credential.accessToken !== original.accessToken &&
    credential.expiresAtEpochMs >= original.expiresAtEpochMs
  ) {
    return credential;
  }
  return "missing";
}

export class ConnectionCredentialStore extends Context.Service<
  ConnectionCredentialStore,
  {
    readonly get: (
      connectionId: string,
      sealedMachineKey?: string,
    ) => Effect.Effect<Option.Option<ConnectionCredential>, ConnectionAttemptError>;
    /** Check a renewal in the same write and return the winning credential if another renewal won. */
    readonly put: (
      connectionId: string,
      credential: ConnectionCredential,
      expected?: Renewal,
    ) => Effect.Effect<void | DpopConnectionCredential, ConnectionAttemptError>;
    readonly remove: (connectionId: string) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/credentialStore/ConnectionCredentialStore") {}

export const make = (service: ConnectionCredentialStore["Service"]) =>
  ConnectionCredentialStore.of(service);
