import type {
  CloudMachine,
  CloudMachineSizeInput,
  CloudMachineSizing,
} from "@t3tools/contracts/cloudMachines";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { type M, msg } from "gt-i18n";

const PAUSED_BECAUSE: Readonly<Record<string, string>> = {
  idle: msg("Paused, because nobody used it"),
  budget_reached: msg("Paused, because the money set aside for this month is used up"),
  longest_run: msg("Paused, because it ran for as long as an admin allows"),
  time_ran_out: msg("Paused by the cloud provider"),
  start_failed: msg("Paused, because it did not start properly"),
  unsaved_work: msg("Paused, and it may have unsaved work"),
  expired: msg("Paused for a long time. Delete it if nobody needs it"),
};
const WITHOUT_ITS_REPOSITORY: Readonly<Record<string, string>> = {
  waiting: msg("Fetching the repository…"),
  no_access: msg("Running, but it may not read the repository. An admin can allow it"),
  failed: msg("Running, but the repository could not be fetched. It keeps trying"),
};
const WAITS_BECAUSE: Readonly<Record<string, string>> = {
  provider_quota: msg("Waiting for room in the provider's plan"),
  provider_busy: msg("Waiting for the cloud provider"),
  provider_unavailable: msg("Waiting for the cloud provider"),
};
const FAILED_BECAUSE: Readonly<Record<string, string>> = {
  provider_quota: msg("Could not start: the provider's plan has no room for another machine"),
  provider_refused: msg("Could not start: the cloud provider refused it"),
  provider_unavailable: msg("Could not start: the cloud provider did not answer"),
  removed_at_provider: msg("Removed at the cloud provider"),
};

export function cloudMachineStatusText(
  machine: Pick<CloudMachine, "state" | "reason" | "busy" | "environmentId" | "checkout" | "setup">,
  m: M,
): string {
  const reason = machine.reason ?? "";
  switch (machine.state) {
    case "creating":
      return m(WAITS_BECAUSE[reason] ?? msg("Starting…"));
    case "running":
      if (machine.setup?.state === "asks") return m(msg("Waiting for your answer"));
      if (machine.environmentId === undefined) return m(msg("T3 Code is starting on it…"));
      if (machine.setup?.state === "approved" || machine.setup?.state === "running") {
        return m(msg("Running the repository's setup…"));
      }
      if (machine.busy) return m(msg("An agent is working"));
      return m(
        WITHOUT_ITS_REPOSITORY[machine.checkout ?? ""] ??
          msg({ context: "a machine is on" })`Running`,
      );
    case "pausing":
      return m(msg("Pausing…"));
    case "paused":
      return m(PAUSED_BECAUSE[reason] ?? msg({ context: "a machine is off" })`Paused`);
    case "resuming":
      return m(WAITS_BECAUSE[reason] ?? msg("Resuming…"));
    case "deleting":
      return m(msg("Deleting…"));
    case "failed":
      return m(FAILED_BECAUSE[reason] ?? msg("Could not start"));
    default:
      return machine.state;
  }
}

const SIZE_INPUTS = {
  size: msg({ context: "how large a machine is" })`Size`,
  cpus: msg({ context: "how many processors a machine has" })`CPU`,
  memoryGb: msg({ context: "of a computer" })`Memory`,
  diskGb: msg({ context: "of a computer" })`Disk`,
  arch: msg({ context: "the kind of processor of a computer" })`Processor`,
};

const isKnownInput = (id: string): id is keyof typeof SIZE_INPUTS => Object.hasOwn(SIZE_INPUTS, id);

/** The provider's word for an input that the apps have none for. */
export function cloudMachineSizeInputLabel(input: CloudMachineSizeInput, m: M): string {
  const text = isKnownInput(input.id) ? m(SIZE_INPUTS[input.id]) : input.label;
  return input.kind === "number" && input.unit !== undefined ? `${text} (${input.unit})` : text;
}

/** What to say under an input: what happened to it, or what it takes. */
export function cloudMachineSizeInputHint(
  input: CloudMachineSizeInput,
  changed: ReadonlyArray<string>,
  m: M,
): string | null {
  if (changed.includes(input.id)) return m(msg("Changed to the nearest that fits"));
  if (input.kind === "choice") return null;
  const { min, max } = input;
  return input.optional
    ? m(msg`${{ min }} to ${{ max }}, or empty for the provider's usual`)
    : m(msg`${{ min }} to ${{ max }}`);
}

/** Why an admin's limit stops a machine of this size, or null. */
export function cloudMachineTooDear(
  { estimatedUsdPerHour, limitUsdPerHour }: CloudMachineSizing,
  locale: string | undefined,
  m: M,
): string | null {
  if (limitUsdPerHour === null || estimatedUsdPerHour <= limitUsdPerHour) return null;
  const limit = formatUsd(limitUsdPerHour, locale);
  return m(msg`An admin allows up to ${{ limit }} an hour for one machine.`);
}

/** Whether a pattern of the admin's list stands for more than one repository. */
/** Takes what people paste: a web address, an SSH address or `owner/name`. */
export function parseCloudMachineRepository(value: string): string | null {
  const text = value
    .trim()
    .replace(/^(?:https?|ssh|git):\/\//u, "")
    .replace(/^[^@/]+@/u, "")
    .replace(/^([^/:]+):(?!\d+\/)/u, "$1/")
    .replace(/(?:\.git)?\/*$/u, "");
  const parts = text.split("/");
  const named = parts.length === 2 && !parts[0]!.includes(".") ? ["github.com", ...parts] : parts;
  const isName = (part: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(part);
  return named.length >= 3 && named[0]!.includes(".") && named.every(isName)
    ? [named[0]!.toLowerCase(), ...named.slice(1)].join("/")
    : null;
}
