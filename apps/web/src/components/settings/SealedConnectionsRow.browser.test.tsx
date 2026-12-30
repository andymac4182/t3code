import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CreateSealedLinkResult } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";
import { confirmDialogsFor } from "../../confirmDialog";
import { SealedConnectionsRow, SealedInvitation } from "./SealedConnectionsRow";

const host = EnvironmentId.make("machine");

it("offers a way to cancel before disconnecting ordinary clients", async () => {
  const updated = Promise.withResolvers<void>();
  const update = vi.fn(() => updated.resolve());
  const dialogs = confirmDialogsFor(window);
  const unsubscribe = dialogs.subscribe(() => {});
  try {
    await using screen = await render(
      <SealedConnectionsRow environmentId={host} mode="off" onModeChange={update} canManage />,
    );
    for (const decision of [false, true]) {
      await screen.getByRole("combobox", { name: "Encrypted connections" }).click();
      await page.getByRole("option", { name: "Required" }).click();
      const question = dialogs.read();
      expect(question).toMatchObject({
        status: "confirming",
        message: expect.stringContaining("disconnects"),
      });
      expect(update).not.toHaveBeenCalled();
      dialogs.respond(question, decision);
      dialogs.completeClose(dialogs.read());
    }
    await updated.promise;
    expect(update).toHaveBeenCalledExactlyOnceWith("only");
  } finally {
    dialogs.reset();
    unsubscribe();
  }
});

it("issues only one invitation while waiting and stops offering it when it expires", async () => {
  const pending = Promise.withResolvers<Extract<CreateSealedLinkResult, { type: "link" }>>();
  const issue = vi.fn(() => pending.promise);
  await using screen = await render(
    <SealedInvitation environmentId={host} canManage issue={issue} onDone={() => {}} />,
  );
  const add = screen.getByRole("button", { name: "Add a device" });
  await add.click();
  await expect.element(add).toBeDisabled();
  expect(issue).toHaveBeenCalledOnce();

  const now = Date.parse("2026-12-10T12:00:00Z");
  using _timers = fakeTimers();
  vi.setSystemTime(now);
  pending.resolve({
    type: "link",
    link: "one-use-link",
    expiresAt: DateTime.makeUnsafe(now + 600_000),
  });
  const link = screen.getByRole("textbox", { name: "Link for one device" });
  await expect.element(link).toHaveValue("one-use-link");
  await vi.advanceTimersByTimeAsync(600_000);
  await expect.element(link).not.toBeInTheDocument();
  await expect.element(add).toBeEnabled();
});
