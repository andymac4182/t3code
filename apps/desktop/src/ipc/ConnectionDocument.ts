import * as Effect from "effect/Effect";

import type { DesktopIpcInvokeEvent } from "./DesktopIpc.ts";

type Renderer = Pick<Electron.WebContents, "id" | "on" | "removeListener" | "isDestroyed">;

const isRenderer = (sender: DesktopIpcInvokeEvent["sender"]): sender is Renderer =>
  "on" in sender && "removeListener" in sender && "isDestroyed" in sender;

class ConnectionDocument {
  readonly lifetime = new AbortController();
  detached = false;
  saving = 0;

  abandon() {
    this.detached = true;
    if (this.saving === 0) this.lifetime.abort();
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

// A detached renderer cannot tell whether a dispatched save reached disk. Give reconciliation
// the chance to adopt the listener before its document releases the remaining invitations.
export const save = Effect.fn("desktop.connectionDocument.save")(function* <E, R>(
  document: ConnectionDocument | undefined,
  write: Effect.Effect<boolean, E, R>,
) {
  if (!document) return yield* write;
  if (document.detached) return false;
  document.saving++;
  return yield* write.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        document.saving--;
        if (document.detached) document.abandon();
      }),
    ),
    Effect.uninterruptible,
  );
});
