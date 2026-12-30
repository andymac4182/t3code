import type { CloudMachine } from "@t3tools/contracts/cloudMachines";
import { type M, msg } from "gt-i18n";

import { isCloudMachinesRefusedError } from "./cloudMachinesError.ts";
import type { CloudMachineChange } from "./cloudMachines.ts";

/** What a person has to answer before a machine is paused or deleted. */
export type CloudMachineQuestion =
  | {
      readonly kind: "pause-busy" | "delete" | "delete-paused" | "delete-busy" | "delete-unchecked";
    }
  | { readonly kind: "delete-work"; readonly work: ReadonlyArray<string> };

/** `lost` is for a list under the detail, in the machine's own words. */
export function cloudMachineQuestionText(
  question: CloudMachineQuestion,
  name: string,
  m: M,
): { readonly title: string; readonly detail: string; readonly lost: ReadonlyArray<string> } {
  switch (question.kind) {
    case "pause-busy":
      return {
        title: m(msg`Pause ${{ name }} while an agent is working?`),
        detail: m(msg("The agent stops where it is.")),
        lost: [],
      };
    case "delete":
      return {
        title: m(msg`Delete ${{ name }}?`),
        detail: m(
          msg(
            "Its T3 Code conversations are deleted with it. It is checked for unsaved work first.",
          ),
        ),
        lost: [],
      };
    case "delete-paused":
      return {
        title: m(msg`Delete ${{ name }}?`),
        detail: m(
          msg(
            "Nothing on it was unsaved when it was paused. If its branch has been deleted from the repository since, this machine has the only copy. Its T3 Code conversations are deleted with it.",
          ),
        ),
        lost: [],
      };
    case "delete-busy":
      return {
        title: m(msg`Delete ${{ name }} while an agent is working?`),
        detail: m(msg("The agent stops, and the machine is checked for unsaved work first.")),
        lost: [],
      };
    case "delete-unchecked":
      return {
        title: m(msg`Delete ${{ name }} and whatever is on it?`),
        detail: m(msg("It could not be checked for unsaved work, and nobody can bring that back.")),
        lost: [],
      };
    case "delete-work":
      return {
        title: m(msg`Delete ${{ name }} and the work on it?`),
        detail: m(msg("This work is saved nowhere else, and nobody can bring it back:")),
        lost: question.work,
      };
  }
}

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
