import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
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
  cachedIn: Catalog | undefined;

  abandon() {
    this.detached = true;
    this.cachedIn?.reads.delete(this);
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

// A renderer's lock ends with its document. No other document can reuse its decrypted read.
interface Catalog {
  readonly lock: Semaphore.Semaphore;
  revision: symbol;
  reads: WeakMap<ConnectionDocument, { file: string; raw: string }>;
}

const catalogs = new WeakMap<Store, Catalog>();

function catalogFor(store: Store) {
  const existing = catalogs.get(store);
  if (existing) return existing;
  const catalog: Catalog = {
    lock: Semaphore.makeUnsafe(1),
    revision: Symbol(),
    reads: new WeakMap(),
  };
  catalogs.set(store, catalog);
  return catalog;
}

export const read = Effect.fn("desktop.connectionDocument.read")(function <R>(
  store: Store,
  document: ConnectionDocument | undefined,
  reconcile: (raw: string) => Effect.Effect<void, never, R>,
) {
  const catalog = catalogFor(store);
  return catalog.lock.withPermits(1)(
    Effect.gen(function* () {
      const file = document && store.fileRevision ? yield* store.fileRevision : undefined;
      if (document) {
        if (document.detached) return Option.none<string>();
        const cached = catalog.reads.get(document);
        if (cached && cached.file === file && document.revision === catalog.revision) {
          return Option.some(cached.raw);
        }
        catalog.reads.delete(document);
        document.revision = undefined;
      }
      const value = yield* store.get;
      if (Option.isSome(value)) yield* reconcile(value.value);
      if (document) {
        if (document.detached) return Option.none<string>();
        document.revision = catalog.revision;
        if (file !== undefined && Option.isSome(value)) {
          document.cachedIn = catalog;
          catalog.reads.set(document, { file, raw: value.value });
        }
      }
      return value;
    }),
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
    Effect.gen(function* () {
      if (document && expected !== catalog.revision) return false;
      const cached = document && catalog.reads.get(document);
      if (cached && store.fileRevision && cached.file !== (yield* store.fileRevision)) return false;
      if (document?.detached) return false;
      if (document) document.saving = true;
      // Reconciliation adopts the listener before a detached renderer releases its invitations.
      return yield* write.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) && exit.value) {
              catalog.revision = Symbol();
              catalog.reads = new WeakMap();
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
