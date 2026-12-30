import type { CloudMachine } from "@t3tools/contracts/cloudMachines";

import { isCloudMachinesRefusedError } from "./cloudMachinesError.ts";
import type { CloudMachineChange } from "./cloudMachines.ts";

/** What a person has to answer before a machine is paused or deleted. */
export type CloudMachineQuestion =
  | {
      readonly kind: "pause-busy" | "delete" | "delete-paused" | "delete-busy" | "delete-unchecked";
    }
  | { readonly kind: "delete-work"; readonly work: ReadonlyArray<string> };

type Attempt = (
  change: Pick<CloudMachineChange, "confirmed" | "version">,
) => Promise<{ readonly done: true } | { readonly done: false; readonly error: unknown }>;

interface CloudMachineDialog {
  readonly attempt: Attempt;
  /** Whether the person wants it all the same. */
  readonly ask: (question: CloudMachineQuestion) => Promise<boolean>;
}

/** `kept` is the person's own no. */
export type CloudMachineOutcome =
  | { readonly outcome: "done" | "kept" }
  | { readonly outcome: "failed"; readonly error: unknown };

const outcomeOf = (result: Awaited<ReturnType<Attempt>>): CloudMachineOutcome =>
  result.done ? { outcome: "done" } : { outcome: "failed", error: result.error };

export async function pauseCloudMachine({
  attempt,
  ask,
}: CloudMachineDialog): Promise<CloudMachineOutcome> {
  const result = await attempt({});
  if (result.done || !isCloudMachinesRefusedError(result.error) || result.error.code !== "busy") {
    return outcomeOf(result);
  }
  if (!(await ask({ kind: "pause-busy" }))) return { outcome: "kept" };
  return outcomeOf(await attempt({ confirmed: ["busy"] }));
}

/** Nothing is deleted with work on it unless the person was shown that work, or told nobody knows. */
export async function deleteCloudMachine(
  machine: Pick<CloudMachine, "state" | "unsaved" | "work" | "version">,
  { attempt, ask }: CloudMachineDialog,
): Promise<CloudMachineOutcome> {
  const aboutWork = (work: ReadonlyArray<string>): CloudMachineQuestion =>
    work.length > 0 ? { kind: "delete-work", work } : { kind: "delete-unchecked" };

  if (machine.state === "paused") {
    // Nothing can look at it now. What its pause found is the answer, for this version alone.
    const found: CloudMachineQuestion =
      machine.unsaved === 0 ? { kind: "delete-paused" } : aboutWork(machine.work);
    if (!(await ask(found))) return { outcome: "kept" };
    return outcomeOf(
      await attempt({ confirmed: ["busy", "unsaved_work"], version: machine.version }),
    );
  }
  if (!(await ask({ kind: "delete" }))) return { outcome: "kept" };
  const confirmed: Array<"busy" | "unsaved_work"> = [];
  for (;;) {
    const result = await attempt({ confirmed: [...confirmed] });
    if (result.done || !isCloudMachinesRefusedError(result.error)) return outcomeOf(result);
    const { code, work } = result.error;
    if ((code !== "unsaved_work" && code !== "busy") || confirmed.includes(code)) {
      return outcomeOf(result);
    }
    if (!(await ask(code === "busy" ? { kind: "delete-busy" } : aboutWork(work)))) {
      return { outcome: "kept" };
    }
    confirmed.push(code);
  }
}
