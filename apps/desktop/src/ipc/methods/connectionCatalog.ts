import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as SealedMachines from "../../sealed/SealedMachines.ts";
import * as IpcChannels from "../channels.ts";
import * as ConnectionDocument from "../ConnectionDocument.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SshOnboardingClaims from "../SshOnboardingClaims.ts";

const reconcileMachines = Effect.fn("desktop.ipc.connectionCatalog.reconcileMachines")(function* (
  catalog: string,
  initial = false,
  owner?: AbortSignal,
) {
  const machines = yield* SealedMachines.SealedMachines;
  yield* DesktopConnectionCatalogStore.decodeRuntimeConnectionCatalogDocumentJson(catalog).pipe(
    Effect.flatMap((document) => machines.reconcile(document, initial, owner)),
    Effect.ignore,
  );
});

export const getConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.connectionCatalog.get")(function* (_, event) {
    const document = ConnectionDocument.forEvent(event);
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    const catalog = Option.getOrNull(yield* ConnectionDocument.read(store, document));
    if (catalog !== null) yield* reconcileMachines(catalog, true);
    return catalog;
  }),
});

export const setConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Union([
    Schema.String,
    Schema.Struct({ catalog: Schema.String, sshTunnelClaim: Schema.String }),
  ]),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionCatalog.set")(function* (input, event) {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    const catalog = typeof input === "string" ? input : input.catalog;
    const document = ConnectionDocument.forEvent(event);
    const save = ConnectionDocument.save(
      store,
      document,
      store
        .set(catalog)
        .pipe(
          Effect.tap((stored) =>
            stored ? reconcileMachines(catalog, false, document?.lifetime.signal) : Effect.void,
          ),
        ),
    );
    if (typeof input === "string") return yield* save;
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    return renderer === undefined
      ? false
      : yield* SshOnboardingClaims.save(renderer, input.sshTunnelClaim, save);
  }),
});
