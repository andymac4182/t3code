import { receiveLoopbackCallback } from "@t3tools/shared/codexAuthCallback";
import { connectDesktopSignInRequest } from "@t3tools/shared/connectAuth";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopConnectServerStore from "../../app/DesktopConnectServerStore.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class ConnectServerCallbackError extends Schema.TaggedError<ConnectServerCallbackError>()(
  "ConnectServerCallbackError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not receive the T3 Connect sign-in on this computer.";
  }
}

export const getConnectServerRecord = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_CONNECT_SERVER_RECORD_CHANNEL,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.connectServer.get")(function* () {
    const store = yield* DesktopConnectServerStore.DesktopConnectServerStore;
    return Option.getOrNull(yield* store.get);
  }),
});

export const setConnectServerRecord = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CONNECT_SERVER_RECORD_CHANNEL,
  payload: Schema.NullOr(Schema.String),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectServer.set")(function* (record) {
    const store = yield* DesktopConnectServerStore.DesktopConnectServerStore;
    return yield* store.set(record);
  }),
});

export const receiveConnectServerCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RECEIVE_CONNECT_SERVER_CALLBACK_CHANNEL,
  payload: Schema.String.check(Schema.isMaxLength(16_384)),
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.connectServer.receiveCallback")(function* (authorizationUrl) {
    const shell = yield* ElectronShell.ElectronShell;
    const windows = yield* ElectronWindow.ElectronWindow;
    const context = yield* Effect.context<ElectronShell.ElectronShell>();
    const runPromise = Effect.runPromiseWith(context);
    const callbackUrl = yield* Effect.tryPromise({
      try: (signal) =>
        receiveLoopbackCallback(
          connectDesktopSignInRequest(authorizationUrl),
          (url) => runPromise(shell.openExternal(url)),
          undefined,
          signal,
        ),
      catch: (cause) => new ConnectServerCallbackError({ cause }),
    });
    const window = yield* windows.currentMainOrFirst;
    if (Option.isSome(window)) yield* windows.reveal(window.value);
    return callbackUrl;
  }),
});
