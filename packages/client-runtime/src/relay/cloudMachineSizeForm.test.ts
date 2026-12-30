import type { CloudMachineSizeValues, CloudMachineSizing } from "@t3tools/contracts/cloudMachines";
import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { cloudMachineSizeValues, createCloudMachineSizeForm } from "./cloudMachineSizeForm.ts";
import {
  cloudMachineSizeInputHint,
  cloudMachineSizeInputLabel,
  cloudMachineTooDear,
} from "./cloudMachinesPresentation.ts";

/** Memory within a ratio of the processors, as some providers have it. */
function sizing({ cpus = "2", memoryGb = 4 }: CloudMachineSizeValues): CloudMachineSizing {
  const count = Number(cpus);
  const asked = Number(memoryGb);
  const value = Math.min(count * 8, Math.max(count * 2, asked));
  return {
    inputs: [
      {
        id: "cpus",
        label: "Cores",
        kind: "choice",
        options: ["2", "8"].map((it) => ({ value: it, label: it })),
        value: String(cpus),
      },
      {
        id: "memoryGb",
        label: "RAM",
        kind: "number",
        min: count * 2,
        max: count * 8,
        step: 2,
        unit: "GB",
        optional: false,
        value,
      },
    ],
    changed: value === asked ? [] : ["memoryGb"],
    size: { cpus: count, memoryGb: value, diskGb: null },
    estimatedUsdPerHour: count / 10,
    limitUsdPerHour: 0.5,
  };
}

/** Answers when the test says so, in any order. */
function serverOf() {
  const asked: {
    readonly values: CloudMachineSizeValues;
    readonly answer: () => void;
    readonly fail: () => void;
  }[] = [];
  const form = createCloudMachineSizeForm(
    (values) =>
      new Promise((resolve) => {
        asked.push({
          values,
          answer: () => resolve({ done: true, sizing: sizing(values) }),
          fail: () => resolve({ done: false, error: "away" }),
        });
      }),
  );
  // An answer has a few promises to go through.
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  const shown = () => cloudMachineSizeValues(form.getState().sizing?.inputs ?? []);
  return { asked, form, settle, shown };
}

describe("the size of a cloud machine", () => {
  it("asks again after each change, and takes what no longer fits from the server", async () => {
    const { asked, form, settle, shown } = serverOf();
    let heard = 0;
    expect(asked).toHaveLength(0);
    form.subscribe(() => {
      heard += 1;
    });
    form.subscribe(() => {});
    expect(asked).toHaveLength(1);
    expect(form.getState()).toMatchObject({ sizing: null, asking: true });
    asked[0]!.answer();
    await settle();
    expect([asked[0]!.values, shown(), form.getState().asking]).toEqual([
      {},
      { cpus: "2", memoryGb: 4 },
      false,
    ]);
    void form.set("cpus", "8");
    // The choice shows at once, and nothing can be started with it before the server has spoken.
    expect([shown(), form.getState().asking]).toEqual([{ cpus: "8", memoryGb: 4 }, true]);
    asked[1]!.answer();
    await settle();
    expect(shown()).toEqual({ cpus: "8", memoryGb: 16 });
    expect(form.getState().sizing?.changed).toEqual(["memoryGb"]);
    expect(heard).toBe(4);
  });

  it("believes the answer to the last change alone, whichever comes last", async () => {
    const { asked, form, settle, shown } = serverOf();
    void form.refresh();
    asked[0]!.answer();
    await settle();
    void form.set("memoryGb", 6);
    void form.set("cpus", "8");
    void form.set("memoryGb", 32);
    asked[3]!.answer();
    await settle();
    asked[1]!.answer();
    asked[2]!.fail();
    await settle();
    expect(asked[3]!.values).toEqual({ cpus: "8", memoryGb: 32 });
    expect([shown(), form.getState().asking, form.getState().error]).toEqual([
      { cpus: "8", memoryGb: 32 },
      false,
      null,
    ]);
  });

  it("keeps what the person chose when the server is away, and asks for it again", async () => {
    const { asked, form, settle, shown } = serverOf();
    void form.refresh();
    asked[0]!.fail();
    await settle();
    expect(form.getState()).toEqual({ sizing: null, asking: false, error: "away" });
    void form.refresh();
    asked[1]!.answer();
    await settle();
    void form.set("memoryGb", 10);
    asked[2]!.fail();
    await settle();
    expect([shown(), form.getState().error]).toEqual([{ cpus: "2", memoryGb: 10 }, "away"]);
    void form.refresh();
    expect(asked[3]!.values).toEqual({ cpus: "2", memoryGb: 10 });
  });

  it("has words of its own for what every provider has, and the provider's for the rest", () => {
    const [cpus, memory] = sizing({}).inputs;
    expect(cloudMachineSizeInputLabel(cpus!, mSource)).toBe("CPU");
    expect(cloudMachineSizeInputLabel(memory!, mSource)).toBe("Memory (GB)");
    expect(cloudMachineSizeInputLabel({ ...cpus!, id: "kind" }, mSource)).toBe("Cores");
    expect(cloudMachineSizeInputLabel({ ...cpus!, id: "toString" }, mSource)).toBe("Cores");
    expect(cloudMachineSizeInputHint(memory!, [], mSource)).toBe("4 to 16");
    expect(cloudMachineSizeInputHint(memory!, ["memoryGb"], mSource)).toBe(
      "Changed to the nearest that fits",
    );
    expect(cloudMachineTooDear(sizing({}), "en-US", mSource)).toBeNull();
    expect(cloudMachineTooDear(sizing({ cpus: "8" }), "en-US", mSource)).toContain("$0.50");
  });
});
