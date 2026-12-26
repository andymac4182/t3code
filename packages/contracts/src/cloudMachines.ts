import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Cloud machines that a T3 Connect server starts for its people. T3's own server has none: an app
 * asks for `/v1/machine-options` first, and a server without them answers 404.
 */

/** Open on purpose: a server may gain states and reasons before the apps know them. */
const CLOUD_MACHINE_STATES = [
  "creating",
  "running",
  "pausing",
  "paused",
  "resuming",
  "deleting",
  "deleted",
  "failed",
] as const;
export type CloudMachineState = (typeof CLOUD_MACHINE_STATES)[number];

const CloudMachineHardware = {
  cpus: Schema.Number,
  memoryGb: Schema.Number,
  /** Null for as much as the provider gives. */
  diskGb: Schema.NullOr(Schema.Number),
};

/** What a repository wants to run before anyone works on a new machine. */
export const CloudMachineSetup = Schema.Struct({
  /** `asks`, `approved`, `running`, `done`, `failed`, `skipped` or `unsupported`. */
  state: Schema.String,
  command: Schema.String,
  /** Null when it was cut off. */
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
export type CloudMachineSetup = typeof CloudMachineSetup.Type;

export const CloudMachine = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Grows with every change, so a change can name what the person was looking at. */
  version: Schema.Number,
  state: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  /** With a name when it is one that an admin named. */
  size: Schema.Struct({ name: Schema.optionalKey(Schema.String), ...CloudMachineHardware }),
  /** As `github.com/owner/name`. */
  repository: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  /** `waiting`, `ready`, `no_access` or `failed`: whether the repository is on the machine. */
  checkout: Schema.optionalKey(Schema.String),
  /** It waits for the person's answer while it `asks`. */
  setup: Schema.optionalKey(CloudMachineSetup),
  /** The environment to open. Absent until T3 Code on the machine has joined the account. */
  environmentId: Schema.optionalKey(EnvironmentId),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  pausedAt: Schema.optionalKey(Schema.String),
  /** An agent works on it. */
  busy: Schema.Boolean,
  /** Files and commits that are nowhere else. Null when nobody could tell. */
  unsaved: Schema.NullOr(Schema.Number),
  /** The same in words, one line for each repository. */
  work: Schema.Array(Schema.String),
  estimatedCostUsd: Schema.Number,
});
export type CloudMachine = typeof CloudMachine.Type;

export const CloudMachineSize = Schema.Struct({
  name: TrimmedNonEmptyString,
  ...CloudMachineHardware,
  estimatedUsdPerHour: Schema.Number,
});
export type CloudMachineSize = typeof CloudMachineSize.Type;

const CloudMachineSizeInputAbout = {
  /** Apps have words of their own for `size`, `cpus`, `memoryGb`, `diskGb` and `arch`. */
  id: TrimmedNonEmptyString,
  /** For any other, as the server has it. */
  label: Schema.String,
};

/**
 * How the cloud provider lets one say how large a machine is. Each provider has rules of its own,
 * so an app shows what it gets, and asks again after each change.
 */
export const CloudMachineSizeInput = Schema.Union([
  Schema.Struct({
    ...CloudMachineSizeInputAbout,
    kind: Schema.Literal("choice"),
    options: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
    value: Schema.String,
  }),
  Schema.Struct({
    ...CloudMachineSizeInputAbout,
    kind: Schema.Literal("number"),
    min: Schema.Number,
    max: Schema.Number,
    step: Schema.Number,
    unit: Schema.optionalKey(Schema.String),
    /** Whether it may be null, for whatever the provider gives. */
    optional: Schema.Boolean,
    value: Schema.NullOr(Schema.Number),
  }),
]);
export type CloudMachineSizeInput = typeof CloudMachineSizeInput.Type;

/** By the input's `id`. */
export type CloudMachineSizeValues = Readonly<Record<string, string | number | null>>;

export const CloudMachineSizing = Schema.Struct({
  inputs: Schema.Array(CloudMachineSizeInput),
  /** Inputs that no longer fitted, and became the nearest that does. */
  changed: Schema.Array(Schema.String),
  size: Schema.Struct(CloudMachineHardware),
  estimatedUsdPerHour: Schema.Number,
  /** What an admin allows for one machine. */
  limitUsdPerHour: Schema.NullOr(Schema.Number),
});
export type CloudMachineSizing = typeof CloudMachineSizing.Type;

export const CloudMachineOptions = Schema.Union([
  Schema.Struct({
    available: Schema.Literal(true),
    isAdmin: Schema.optionalKey(Schema.Boolean),
    /** An older server saved the settings: nobody starts a machine until an admin saves them again. */
    needsSaving: Schema.optionalKey(Schema.Boolean),
    /** Null when the provider cannot pause a machine. */
    pauseKeeps: Schema.NullOr(Schema.String),
    sizes: Schema.Array(CloudMachineSize),
    /** Whether people may also say the size themselves, with the provider's inputs. */
    ownSizes: Schema.Boolean,
    /** Whole names, or `github.com/owner/*`. */
    repositories: Schema.Array(Schema.String),
    idleMinutes: Schema.Number,
    keepDays: Schema.Number,
  }),
  /** The server has them, and no admin has set them up. */
  Schema.Struct({
    available: Schema.Literal(false),
    /** Whether this person is one who can. */
    isAdmin: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type CloudMachineOptions = typeof CloudMachineOptions.Type;
export type AvailableCloudMachineOptions = Extract<CloudMachineOptions, { available: true }>;

const CloudMachineImage = Schema.Struct({
  /** `oci`, `template`, `vm` or `snapshot`, as the provider has them. */
  kind: Schema.String,
  ref: Schema.String,
});

/** Null for no limit. */
const CloudMachineLimits = Schema.Struct({
  runningPerUser: Schema.NullOr(Schema.Number),
  running: Schema.NullOr(Schema.Number),
  monthlyUsd: Schema.NullOr(Schema.Number),
  usdPerHour: Schema.NullOr(Schema.Number),
  monthlyAiTokens: Schema.NullOr(Schema.Number),
  monthlyAiTokensPerMachine: Schema.NullOr(Schema.Number),
});
export type CloudMachineLimits = typeof CloudMachineLimits.Type;

/** What the admins of a team decide for everyone's cloud machines. */
export const CloudMachineSettings = Schema.Struct({
  image: CloudMachineImage,
  /** By name, with what the provider made of the values. */
  sizes: Schema.Record(
    Schema.String,
    Schema.Struct({
      values: Schema.Record(
        Schema.String,
        Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
      ),
      ...CloudMachineHardware,
      /** Null for one from an older server, while the provider does not answer. */
      usdPerHour: Schema.NullOr(Schema.Number),
    }),
  ),
  ownSizes: Schema.Boolean,
  repositories: Schema.Array(Schema.String),
  worktreesPerMachine: Schema.Number,
  limits: CloudMachineLimits,
  idleMinutes: Schema.Number,
  keepDays: Schema.Number,
});
export type CloudMachineSettings = typeof CloudMachineSettings.Type;

/** What an admin sees. A key is never shown again, only its last characters. */
export const CloudMachineTeam = Schema.Struct({
  settings: Schema.NullOr(CloudMachineSettings),
  needsSaving: Schema.optionalKey(Schema.Boolean),
  provider: Schema.NullOr(
    Schema.Struct({ driver: Schema.String, keyHint: Schema.NullOr(Schema.String) }),
  ),
  github: Schema.NullOr(
    Schema.Struct({ app: Schema.String, clientId: Schema.String, write: Schema.Boolean }),
  ),
  /** By the name of the AI provider. */
  ai: Schema.Record(Schema.String, Schema.Struct({ keyHint: Schema.String })),
  aiTokensThisMonth: Schema.Number,
  bookedThisMonthUsd: Schema.Number,
  /** At the provider, and not on anyone's list. */
  unknownMachines: Schema.Number,
  offers: Schema.Struct({
    providers: Schema.Array(Schema.Struct({ driver: Schema.String, needsKey: Schema.Boolean })),
    ai: Schema.Array(Schema.Struct({ name: Schema.String, title: Schema.String })),
  }),
});
export type CloudMachineTeam = typeof CloudMachineTeam.Type;

/** The sizes as their values alone: the provider says the rest. */
export interface CloudMachineSettingsRequest extends Omit<CloudMachineSettings, "sizes"> {
  readonly sizes: Readonly<Record<string, { readonly values: CloudMachineSizeValues }>>;
}

export const CloudMachineList = Schema.Struct({
  machines: Schema.Array(CloudMachine),
  cursor: Schema.Number,
});
export type CloudMachineList = typeof CloudMachineList.Type;

export const CloudMachineChanges = Schema.Struct({
  machines: Schema.Array(CloudMachine),
  cursor: Schema.Number,
  /** The cursor is too old: read the list again. */
  reset: Schema.Boolean,
});
export type CloudMachineChanges = typeof CloudMachineChanges.Type;

export interface CloudMachineStartRequest {
  /** The same one again answers with the machine it made. */
  readonly requestId: string;
  /** The name of one, or what the provider's inputs were set to. */
  readonly size: string | CloudMachineSizeValues;
  readonly repository: string;
  readonly branch?: string;
}

/** What a refused request says. `error` is for the app to put into words. */
export const CloudMachineRefusal = Schema.Struct({
  error: Schema.String,
  message: Schema.optionalKey(Schema.String),
  unsaved: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  work: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type CloudMachineRefusal = typeof CloudMachineRefusal.Type;
