import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";

/** The server was updated, and its settings are from before that. */
export const CLOUD_MACHINES_NEED_SAVING = msg(
  "Nobody can start a new cloud machine right now. An admin has to open Machines and limits in T3 Code's settings on a computer and press Save.",
);

const REFUSALS: Readonly<Record<string, string>> = {
  limit_reached: msg("You have as many cloud machines as an admin allows."),
  budget_reached: msg("The money set aside for cloud machines this month is used up."),
  repository_not_allowed: msg("An admin has to allow this repository first."),
  busy: msg("An agent is at work on this machine."),
  unsaved_work: msg("This machine has work that is saved nowhere else."),
  changed: msg("This machine has changed in the meantime. Check it and try again."),
  not_set_up: msg("An admin has to set up cloud machines first."),
  settings_outdated: CLOUD_MACHINES_NEED_SAVING,
  size_gone: msg("This size is no longer offered. Choose another one."),
  provider_refused: msg("The cloud provider refused this. An admin can see why."),
  machines_exist: msg("There are still cloud machines at this provider. Delete them first."),
  ai_refused: msg("The AI provider refused this key."),
  ai_unavailable: msg("The AI provider did not answer. Try again."),
  github_refused: msg("GitHub refused this app. Check its ID, its key and what it may do."),
  github_unavailable: msg("GitHub did not answer. Try again."),
  provider_unavailable: msg("The cloud provider did not answer. Try again."),
  unsupported: msg("This cloud provider cannot do this."),
  forbidden: msg("You are not allowed to do this."),
  not_found: msg("This cloud machine no longer exists."),
  not_linked_yet: msg("The environment's T3 Connect tunnel is still being set up."),
  invalid: msg("The server did not understand this request. Check what you entered."),
};

/** The server answered, and said no. */
export class CloudMachinesRefusedError extends Schema.TaggedError<CloudMachinesRefusedError>()(
  "CloudMachinesRefusedError",
  {
    /** `unavailable` for anything the server did not put a code on. */
    code: Schema.String,
    /** What would be lost, with `unsaved_work`. */
    work: Schema.Array(Schema.String),
    /** In the server's own words, for an admin who sets things up. */
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      REFUSALS[this.code] ?? msg("Cloud machines cannot be reached at the moment. Try again."),
    ];
  }
}

export const isCloudMachinesRefusedError = Schema.is(CloudMachinesRefusedError);
