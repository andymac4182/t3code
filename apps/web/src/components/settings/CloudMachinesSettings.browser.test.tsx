import { RegistryContext } from "@effect/atom-react";
import { removeManagedRelaySession, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import type { AvailableCloudMachineOptions } from "@t3tools/contracts/cloudMachines";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { cloudMachines } from "../../state/cloudMachines";
import { CloudMachinesSettings } from "./CloudMachinesSettings";

it("keeps one search destination for each section when servers offer different access", async () => {
  const admin = "https://admin.example.test";
  const work = "https://work.example.test";
  const both = "https://both.example.test";
  const available: AvailableCloudMachineOptions = {
    available: true,
    pauseKeeps: null,
    sizes: [],
    ownSizes: false,
    repositories: [],
    idleMinutes: 10,
    keepDays: 1,
  };
  const registry = AtomRegistry.make({
    initialValues: [
      [cloudMachines.optionsAtom(admin), AsyncResult.success({ available: false, isAdmin: true })],
      [cloudMachines.optionsAtom(work), AsyncResult.success(available)],
      [cloudMachines.optionsAtom(both), AsyncResult.success({ ...available, isAdmin: true })],
      [cloudMachines.teamAtom(admin), AsyncResult.initial()],
      [cloudMachines.teamAtom(both), AsyncResult.initial()],
      [cloudMachines.machinesAtom(work), AsyncResult.initial()],
      [cloudMachines.machinesAtom(both), AsyncResult.initial()],
    ],
  });
  try {
    for (const relayUrl of [admin, work, both]) {
      setManagedRelaySession(registry, {
        accountId: relayUrl,
        relayUrl,
        readClerkToken: async () => null,
      });
    }
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <CloudMachinesSettings />
      </RegistryContext.Provider>,
    );
    const expectTarget = (id: string, url: string) => {
      const sections = screen.container.querySelectorAll(`section#${id}`);
      expect(sections).toHaveLength(1);
      expect(sections[0]?.textContent).toContain(new URL(url).host);
    };
    expectTarget("cloud-machines", work);
    expectTarget("cloud-machines-team", admin);
    await act(() => removeManagedRelaySession(registry, work));
    expectTarget("cloud-machines", both);
    expectTarget("cloud-machines-team", admin);
    await act(() => removeManagedRelaySession(registry, admin));
    expectTarget("cloud-machines", both);
    expectTarget("cloud-machines-team", both);
  } finally {
    registry.dispose();
  }
});
