import type { CloudMachineSettings } from "@t3tools/contracts/cloudMachines";
import { describe, expect, it } from "vite-plus/test";

import {
  cloudMachineSettingsDraft,
  cloudMachineSettingsRequest,
  cloudMachineSizeName,
  parseCloudMachineRepositoryPattern,
} from "./cloudMachineTeam.ts";

const SETTINGS: CloudMachineSettings = {
  image: { kind: "template", ref: "team/t3" },
  sizes: {
    small: { values: { cpus: 2 }, cpus: 2, memoryGb: 4, diskGb: null, usdPerHour: 0.1 },
  },
  ownSizes: false,
  repositories: ["github.com/example/*"],
  worktreesPerMachine: 2,
  limits: {
    runningPerUser: null,
    running: 20,
    monthlyUsd: 99.5,
    usdPerHour: null,
    monthlyAiTokens: null,
    monthlyAiTokensPerMachine: null,
  },
  idleMinutes: 45,
  keepDays: 7,
};

describe("the settings of a team's cloud machines", () => {
  it("sends back what it was given when nothing was changed", () => {
    const { request } = cloudMachineSettingsRequest(cloudMachineSettingsDraft(SETTINGS), SETTINGS);
    expect(request).toEqual({ ...SETTINGS, sizes: { small: { values: { cpus: 2 } } } });
  });

  it("reads repositories as people paste them, and numbers as they type them", () => {
    const draft = cloudMachineSettingsDraft(null);
    const { request } = cloudMachineSettingsRequest(
      {
        ...draft,
        image: " registry.example.com/t3:1 ",
        repositories: "https://github.com/example/app.git\n\nexample/app\nexample/*\n",
        limits: { ...draft.limits, monthlyUsd: "12,50", running: " 3 " },
      },
      null,
    );
    expect(request).toMatchObject({
      image: { kind: "oci", ref: "registry.example.com/t3:1" },
      repositories: ["github.com/example/app", "github.com/example/*"],
      limits: { monthlyUsd: 12.5, running: 3, usdPerHour: null },
      ownSizes: true,
    });
  });

  it("says what has to be looked at again", () => {
    const draft = cloudMachineSettingsDraft(null);
    const { wrong } = cloudMachineSettingsRequest(
      {
        ...draft,
        repositories: "example/app\nnot a repository",
        ownSizes: false,
        limits: { ...draft.limits, running: "2.5", monthlyUsd: "1,000", usdPerHour: "-1" },
        idleMinutes: "1",
        keepDays: "",
      },
      null,
    );
    expect(wrong).toEqual(
      new Set([
        "image",
        "repositories",
        "sizes",
        "running",
        "monthlyUsd",
        "usdPerHour",
        "idleMinutes",
        "keepDays",
      ]),
    );
  });

  it("takes all of an owner's repositories, and not everybody's", () => {
    expect(parseCloudMachineRepositoryPattern("https://github.com/Example/*")).toBe(
      "github.com/Example/*",
    );
    expect(parseCloudMachineRepositoryPattern("*")).toBeNull();
    expect(parseCloudMachineRepositoryPattern("github.com/*")).toBeNull();
    expect(parseCloudMachineRepositoryPattern("github.com/a*/b")).toBeNull();
  });

  it("makes a name for a size of what was typed", () => {
    expect(cloudMachineSizeName(" Extra large! ")).toBe("extra-large");
    expect(cloudMachineSizeName("…")).toBeNull();
  });
});
