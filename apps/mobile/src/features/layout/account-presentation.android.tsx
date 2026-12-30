import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useNavigation } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { AccountView } from "../cloud/AccountView";
import { hasCloudPublicConfig } from "../cloud/publicConfig";

const ownServerFirstAtom = Atom.make(false).pipe(Atom.keepAlive);

/** Opens sign-in, or the account profile when signed in. Android shows it as a route. */
export function openAccount() {
  appAtomRegistry.set(ownServerFirstAtom, false);
  rootNavigationRef.navigate("SettingsAuth");
}

/** Opens sign-in at the user's own T3 Connect server. */
export function openOwnServerSignIn() {
  appAtomRegistry.set(ownServerFirstAtom, true);
  rootNavigationRef.navigate("SettingsAuth");
}

export const accountSheetPresentedAtom = Atom.make(false);

export function AccountSheetHost() {
  return null;
}

export function AccountRouteScreen() {
  const navigation = useNavigation();
  const ownServerFirst = useAtomValue(ownServerFirstAtom);
  return hasCloudPublicConfig() ? (
    <AccountView ownServerFirst={ownServerFirst} onClose={() => navigation.goBack()} />
  ) : null;
}
