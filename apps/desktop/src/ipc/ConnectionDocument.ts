import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";

import type { DesktopConnectionCatalogStore } from "../app/DesktopConnectionCatalogStore.ts";
import type { DesktopIpcInvokeEvent } from "./DesktopIpc.ts";

type Renderer = Pick<Electron.WebContents, "id" | "on" | "removeListener" | "isDestroyed">;
type Store = DesktopConnectionCatalogStore["Service"];

const isRenderer = (sender: DesktopIpcInvokeEvent["sender"]): sender is Renderer =>
  "on" in sender && "removeListener" in sender && "isDestroyed" in sender;

class ConnectionDocument {
  readonly lifetime = new AbortController();
  detached = false;
  saving = false;
  revision: symbol | undefined;

  abandon() {
    this.detached = true;
    if (!this.saving) this.lifetime.abort();
  }
}

const documents = new WeakMap<Renderer, ConnectionDocument>();

export function forEvent(event: DesktopIpcInvokeEvent | undefined) {
  if (!event) return undefined;
  const renderer = event.sender;
  if (!isRenderer(renderer) || renderer.isDestroyed()) {
    const gone = new ConnectionDocument();
    gone.abandon();
    return gone;
  }
  const existing = documents.get(renderer);
  if (existing) return existing;

  const document = new ConnectionDocument();
  documents.set(renderer, document);
  const abandon = () => {
    documents.delete(renderer);
    renderer.removeListener("did-navigate", abandon);
    renderer.removeListener("render-process-gone", abandon);
    renderer.removeListener("destroyed", abandon);
    document.abandon();
  };
  // A canceled navigation or in-page history change leaves the initiating document alive.
  renderer.on("did-navigate", abandon);
  renderer.on("render-process-gone", abandon);
  renderer.on("destroyed", abandon);
  return document;
}

// A renderer's lock ends with its document. Serialize the disk operations here as well,
// remembering which revision each document saw without keeping a second copy of its secrets.
const catalogs = new WeakMap<Store, { lock: Semaphore.Semaphore; revision: symbol }>();

function catalogFor(store: Store) {
  const existing = catalogs.get(store);
  if (existing) return existing;
  const catalog = { lock: Semaphore.makeUnsafe(1), revision: Symbol() };
  catalogs.set(store, catalog);
  return catalog;
}

export const read = Effect.fn("desktop.connectionDocument.read")(function (
  store: Store,
  document: ConnectionDocument | undefined,
) {
  const catalog = catalogFor(store);
  return catalog.lock.withPermits(1)(
    store.get.pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (document) document.revision = catalog.revision;
        }),
      ),
    ),
  );
});

export const save = Effect.fn("desktop.connectionDocument.save")(function <E, R>(
  store: Store,
  document: ConnectionDocument | undefined,
  write: Effect.Effect<boolean, E, R>,
) {
  const catalog = catalogFor(store);
  const expected = document?.revision;
  return catalog.lock.withPermits(1)(
    Effect.suspend(() => {
      if (document && (document.detached || expected !== catalog.revision))
        return Effect.succeed(false);
      if (document) document.saving = true;
      // Reconciliation adopts the listener before a detached renderer releases its invitations.
      return write.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) && exit.value) {
              catalog.revision = Symbol();
              if (document) document.revision = catalog.revision;
            }
            if (document) {
              document.saving = false;
              if (document.detached) document.abandon();
            }
          }),
        ),
      );
    }).pipe(Effect.uninterruptible),
  );
});
