import type {
  AvailableCloudMachineOptions,
  CloudMachine,
  CloudMachineSize,
} from "@t3tools/contracts/cloudMachines";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { type M, msg } from "gt-i18n";

/** `owner/name`, which is what people call a repository. */
export const cloudMachineName = ({ repository }: Pick<CloudMachine, "repository">): string =>
  repository.replace(/^[^/]+\//u, "");

export type CloudMachineTone = "running" | "changing" | "paused" | "failed";

export function cloudMachineTone({ state }: Pick<CloudMachine, "state">): CloudMachineTone {
  switch (state) {
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "failed":
      return "failed";
    default:
      return "changing";
  }
}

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
  machine: Pick<CloudMachine, "state" | "reason" | "busy" | "environmentId" | "checkout">,
  m: M,
): string {
  const reason = machine.reason ?? "";
  switch (machine.state) {
    case "creating":
      return m(WAITS_BECAUSE[reason] ?? msg("Starting…"));
    case "running":
      if (machine.environmentId === undefined) return m(msg("T3 Code is starting on it…"));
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

/** Branch, size and cost so far, apart from the status. A machine that costs nothing says nothing. */
export function cloudMachineDetailText(
  machine: Pick<CloudMachine, "branch" | "size" | "estimatedCostUsd">,
  locale: string | undefined,
  m: M,
): string {
  const cost = formatUsd(machine.estimatedCostUsd, locale);
  return [
    ...(machine.branch === undefined ? [] : [machine.branch]),
    machine.size,
    ...(machine.estimatedCostUsd === 0 ? [] : [m(msg`about ${{ cost }} so far`)]),
  ].join(" · ");
}

/** What a size has, and what it costs when it costs something. */
export function cloudMachineSizeText(
  { cpus, memoryGb, diskGb, estimatedUsdPerHour }: Omit<CloudMachineSize, "name">,
  locale: string | undefined,
  m: M,
): string {
  const price = formatUsd(estimatedUsdPerHour, locale);
  return m(
    estimatedUsdPerHour === 0
      ? msg`${{ cpus }} CPU, ${{ memory: memoryGb }} GB memory, ${{ disk: diskGb }} GB disk`
      : msg`${{ cpus }} CPU, ${{ memory: memoryGb }} GB memory, ${{ disk: diskGb }} GB disk, about ${{ price }} an hour`,
  );
}

/** Whether a pattern of the admin's list stands for more than one repository. */
const isPattern = (repository: string) => repository.endsWith("/*");

/** The repositories to choose from, or null when the admin's list leaves the name to the person. */
export function cloudMachineRepositories(
  options: AvailableCloudMachineOptions,
): ReadonlyArray<string> | null {
  return options.repositories.some(isPattern) ? null : options.repositories;
}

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
