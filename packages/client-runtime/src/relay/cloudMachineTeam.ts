import type {
  CloudMachineLimits,
  CloudMachineSettings,
  CloudMachineSettingsRequest,
  CloudMachineSizeValues,
} from "@t3tools/contracts/cloudMachines";

import { parseCloudMachineRepository } from "./cloudMachinesPresentation.ts";

/** Names of companies and products, which no language changes. */
const CLOUD_PROVIDERS: Readonly<Record<string, string>> = {
  docker: "Docker",
  vercel: "Vercel Sandbox",
  e2b: "E2B",
  daytona: "Daytona",
  fly: "Fly",
};

export const cloudProviderName = (driver: string): string => CLOUD_PROVIDERS[driver] ?? driver;

/** What an admin edits, as typed. An empty limit is none. */
export interface CloudMachineSettingsDraft {
  readonly image: string;
  /** One to a line. */
  readonly repositories: string;
  readonly ownSizes: boolean;
  readonly sizes: Readonly<Record<string, { readonly values: CloudMachineSizeValues }>>;
  readonly limits: Readonly<Record<keyof CloudMachineLimits, string>>;
  readonly idleMinutes: string;
  readonly keepDays: string;
}

export const cloudMachineSettingsDraft = (
  settings: CloudMachineSettings | null,
): CloudMachineSettingsDraft => {
  const typed = (limit: keyof CloudMachineLimits) => String(settings?.limits[limit] ?? "");
  return {
    image: settings?.image.ref ?? "",
    repositories: settings?.repositories.join("\n") ?? "",
    ownSizes: settings?.ownSizes ?? true,
    sizes: settings?.sizes ?? {},
    limits: {
      runningPerUser: typed("runningPerUser"),
      running: typed("running"),
      monthlyUsd: typed("monthlyUsd"),
      usdPerHour: typed("usdPerHour"),
      monthlyAiTokens: typed("monthlyAiTokens"),
      monthlyAiTokensPerMachine: typed("monthlyAiTokensPerMachine"),
    },
    idleMinutes: String(settings?.idleMinutes ?? 30),
    keepDays: String(settings?.keepDays ?? 7),
  };
};

export type CloudMachineSettingsField =
  | "image"
  | "repositories"
  | "sizes"
  | "idleMinutes"
  | "keepDays"
  | keyof CloudMachineLimits;

/** A repository, or all of an owner's as `github.com/owner/*`. */
export function parseCloudMachineRepositoryPattern(value: string): string | null {
  const text = value.trim();
  if (!text.endsWith("/*")) return parseCloudMachineRepository(text);
  // Any name does in place of the star.
  const owner = parseCloudMachineRepository(`${text.slice(0, -1)}x`);
  return owner === null ? null : `${owner.slice(0, -1)}*`;
}

const WHOLE_LIMITS: ReadonlySet<keyof CloudMachineLimits> = new Set([
  "runningPerUser",
  "running",
  "monthlyAiTokens",
  "monthlyAiTokensPerMachine",
] as const);

/** What to send, or what the person has to look at again. */
export function cloudMachineSettingsRequest(
  draft: CloudMachineSettingsDraft,
  settings: CloudMachineSettings | null,
):
  | { readonly request: CloudMachineSettingsRequest; readonly wrong: null }
  | { readonly request: null; readonly wrong: ReadonlySet<CloudMachineSettingsField> } {
  const wrong = new Set<CloudMachineSettingsField>();
  const number = (field: CloudMachineSettingsField, text: string, isWhole: boolean) => {
    // People type both 1,5 and 1.5. A thousands separator would be a guess, so it is refused.
    const typed = text.trim().replace(/^(\d+),(\d{1,2})$/u, "$1.$2");
    const value = Number(typed);
    if (/^\d+(?:\.\d+)?$/u.test(typed) && (!isWhole || Number.isSafeInteger(value))) return value;
    wrong.add(field);
    return 0;
  };
  const limit = (field: keyof CloudMachineLimits) =>
    draft.limits[field].trim() === ""
      ? null
      : number(field, draft.limits[field], WHOLE_LIMITS.has(field));
  const between = (field: "idleMinutes" | "keepDays", min: number, max: number) => {
    const value = number(field, draft[field], true);
    if (value < min || value > max) wrong.add(field);
    return value;
  };
  const lines = draft.repositories.split("\n").filter((line) => line.trim() !== "");
  const repositories = lines.map(parseCloudMachineRepositoryPattern);
  if (repositories.includes(null)) wrong.add("repositories");
  const image = draft.image.trim();
  if (image === "") wrong.add("image");
  if (!draft.ownSizes && Object.keys(draft.sizes).length === 0) wrong.add("sizes");
  const request: CloudMachineSettingsRequest = {
    image: { kind: settings?.image.kind ?? "oci", ref: image },
    sizes: Object.fromEntries(
      Object.entries(draft.sizes).map(([name, { values }]) => [name, { values }]),
    ),
    ownSizes: draft.ownSizes,
    repositories: [...new Set(repositories.filter((it) => it !== null))],
    worktreesPerMachine: settings?.worktreesPerMachine ?? 1,
    limits: {
      runningPerUser: limit("runningPerUser"),
      running: limit("running"),
      monthlyUsd: limit("monthlyUsd"),
      usdPerHour: limit("usdPerHour"),
      monthlyAiTokens: limit("monthlyAiTokens"),
      monthlyAiTokensPerMachine: limit("monthlyAiTokensPerMachine"),
    },
    idleMinutes: between("idleMinutes", 5, 1440),
    keepDays: between("keepDays", 1, 365),
  };
  return wrong.size > 0 ? { request: null, wrong } : { request, wrong: null };
}

/** From what someone typed, or null when nothing of it is left. */
export const cloudMachineSizeName = (text: string): string | null =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 32) || null;
