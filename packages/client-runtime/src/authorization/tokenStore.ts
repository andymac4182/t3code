import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ConnectionAttemptError } from "../connection/model.ts";

export class RemoteDpopAccessToken extends Schema.Class<RemoteDpopAccessToken>(
  "@t3tools/client-runtime/authorization/RemoteDpopAccessToken",
)({
  environmentId: EnvironmentId,
  accountId: Schema.optionalKey(Schema.String),
  relayUrl: Schema.optionalKey(Schema.String),
  label: Schema.String,
  endpoint: RelayManagedEndpoint,
  accessToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  dpopThumbprint: Schema.String,
}) {}

export class RemoteDpopAccessTokenStore extends Context.Service<
  RemoteDpopAccessTokenStore,
  {
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<RemoteDpopAccessToken>, ConnectionAttemptError>;
    readonly put: (token: RemoteDpopAccessToken) => Effect.Effect<void, ConnectionAttemptError>;
    /** Only on a LAN cache miss. The save belongs to the relay state observed before exchange. */
    readonly prepareLanMint?: (environmentId: EnvironmentId) => Effect.Effect<
      {
        readonly current: Option.Option<RemoteDpopAccessToken>;
        readonly save: (
          token: RemoteDpopAccessToken,
        ) => Effect.Effect<boolean, ConnectionAttemptError>;
      },
      ConnectionAttemptError
    >;
    readonly remove: (environmentId: EnvironmentId) => Effect.Effect<void, ConnectionAttemptError>;
    /** Compare and mutate atomically across clients. On mismatch the next read sees the replacement. */
    readonly rejectIfCurrent?: (
      environmentId: EnvironmentId,
      rejectedAccessToken: string,
      action: "expire" | "remove",
    ) => Effect.Effect<boolean, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/authorization/tokenStore/RemoteDpopAccessTokenStore") {}

export const make = (service: RemoteDpopAccessTokenStore["Service"]) =>
  RemoteDpopAccessTokenStore.of(service);
