import {
  RelayApi,
  type RelaySealedPushAddressRequest,
  type RelaySealedPushAddressResponse,
} from "@t3tools/contracts/relay";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Schema from "effect/Schema";

const REQUEST_TIMEOUT = Duration.seconds(10);

/** The server that pushes to this app did not do what a phone asked about its address. */
export class SealedPushGatewayError extends Schema.TaggedError<SealedPushGatewayError>()(
  "SealedPushGatewayError",
  { operation: Schema.Literals(["create", "cancel"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `The push server could not ${this.operation} this phone's address.`;
  }
}

const failed = (operation: SealedPushGatewayError["operation"]) =>
  Effect.mapError((cause: unknown) => new SealedPushGatewayError({ operation, cause }));

/** `gateway` is the server that holds this app's push credentials. It needs no account. */
export const createSealedPushAddress = Effect.fn("clientRuntime.sealedPush.createAddress")(
  function* (
    gateway: string,
    phone: RelaySealedPushAddressRequest,
  ): Effect.fn.Return<
    RelaySealedPushAddressResponse,
    SealedPushGatewayError,
    HttpClient.HttpClient
  > {
    const client = yield* HttpApiClient.make(RelayApi, { baseUrl: gateway });
    return yield* client.sealedPush
      .createAddress({ payload: phone })
      .pipe(Effect.timeout(REQUEST_TIMEOUT), failed("create"));
  },
);

export const cancelSealedPushAddress = Effect.fn("clientRuntime.sealedPush.cancelAddress")(
  function* (
    gateway: string,
    address: string,
  ): Effect.fn.Return<void, SealedPushGatewayError, HttpClient.HttpClient> {
    const client = yield* HttpApiClient.make(RelayApi, { baseUrl: gateway });
    yield* client.sealedPush
      .cancelAddress({ payload: { address } })
      .pipe(Effect.timeout(REQUEST_TIMEOUT), failed("cancel"));
  },
);
