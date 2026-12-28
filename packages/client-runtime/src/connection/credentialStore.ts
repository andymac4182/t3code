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

export const canRenew = (
  expected: Renewal,
  credential: ConnectionCredential | undefined,
  profile: ConnectionProfile | undefined,
) =>
  Equal.equals(expected.credential, credential) &&
  (expected.sealedMachineKey === undefined || matchesMachine(profile, expected.sealedMachineKey));

export class ConnectionCredentialStore extends Context.Service<
  ConnectionCredentialStore,
  {
    readonly get: (
      connectionId: string,
      sealedMachineKey?: string,
    ) => Effect.Effect<Option.Option<ConnectionCredential>, ConnectionAttemptError>;
    /** Check a renewal against the current registration inside the same write as the update. */
    readonly put: (
      connectionId: string,
      credential: ConnectionCredential,
      expected?: Renewal,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    readonly remove: (connectionId: string) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/credentialStore/ConnectionCredentialStore") {}

export const make = (service: ConnectionCredentialStore["Service"]) =>
  ConnectionCredentialStore.of(service);
