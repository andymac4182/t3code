import { useAtomValue } from "@effect/atom-react";
import { createCloudMachineKeeper } from "@t3tools/client-runtime/relay";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useParams } from "@tanstack/react-router";
import { useEffect } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { cloudMachines } from "../state/cloudMachines";
import { relayEnvironmentDiscovery } from "../state/relay";

const USES = ["pointerdown", "keydown", "wheel"] as const;

const keep = createCloudMachineKeeper({
  now: () => performance.now(),
  extend: async (target) => {
    await runAtomCommand(appAtomRegistry, cloudMachines.extend, target, { reportFailure: false });
  },
});

/** Keeps the cloud machine of the open thread running while someone uses this window. */
export function CloudMachineKeepAwake() {
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const target = useAtomValue(relayEnvironmentDiscovery.stateValueAtom, ({ cloudMachines }) =>
    environmentId === undefined ? undefined : cloudMachines.get(environmentId),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window input listeners while a cloud machine's thread is open
  useEffect(() => {
    if (target === undefined) return;
    const used = () => keep(target);
    for (const use of USES) window.addEventListener(use, used, { passive: true });
    return () => {
      for (const use of USES) window.removeEventListener(use, used);
    };
  }, [target]);
  return null;
}
