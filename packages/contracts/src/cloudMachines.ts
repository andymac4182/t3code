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

export const CloudMachine = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Grows with every change, so a change can name what the person was looking at. */
  version: Schema.Number,
  state: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  size: Schema.String,
  /** As `github.com/owner/name`. */
  repository: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  /** `waiting`, `ready`, `no_access` or `failed`: whether the repository is on the machine. */
  checkout: Schema.optionalKey(Schema.String),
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
  cpus: Schema.Number,
  memoryGb: Schema.Number,
  diskGb: Schema.Number,
  estimatedUsdPerHour: Schema.Number,
});
export type CloudMachineSize = typeof CloudMachineSize.Type;

export const CloudMachineOptions = Schema.Union([
  Schema.Struct({
    available: Schema.Literal(true),
    /** Null when the provider cannot pause a machine. */
    pauseKeeps: Schema.NullOr(Schema.String),
    sizes: Schema.Array(CloudMachineSize),
    /** Whole names, or `github.com/owner/*`. */
    repositories: Schema.Array(Schema.String),
    idleMinutes: Schema.Number,
    keepDays: Schema.Number,
  }),
  /** The server has them, and no admin has set them up. */
  Schema.Struct({ available: Schema.Literal(false) }),
]);
export type CloudMachineOptions = typeof CloudMachineOptions.Type;
export type AvailableCloudMachineOptions = Extract<CloudMachineOptions, { available: true }>;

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
  readonly size: string;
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
