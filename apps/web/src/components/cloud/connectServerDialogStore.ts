import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export type ConnectServerDialogView =
  | "choose"
  | "sign-in"
  | "account"
  | { readonly kind: "sign-in"; readonly serverUrl?: string }
  | { readonly kind: "account"; readonly serverUrl: string };

export const connectServerDialogAtom = Atom.make<ConnectServerDialogView | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("cloud:connect-server-dialog"),
);

export function openConnectServerDialog(view: ConnectServerDialogView): void {
  appAtomRegistry.set(connectServerDialogAtom, view);
}

export function closeConnectServerDialog(): void {
  appAtomRegistry.set(connectServerDialogAtom, null);
}
