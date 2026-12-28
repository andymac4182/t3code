import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";

it("keeps sealed route discovery, admission and shutdown isolated on loopback", async ({
  signal,
}) => {
  // Run in a dedicated process since the fixture changes the clock and Node's built-in modules.
  const file = NodeURL.fileURLToPath(new URL("./test-sealedRoutes.ts", import.meta.url));
  let passed = 0;
  for await (const event of NodeTest.run({ files: [file], signal })) {
    if (event.type === "test:fail") {
      throw new Error(event.data.name, { cause: event.data.details.error });
    }
    if (event.type === "test:pass") passed++;
  }
  expect(passed).toBeGreaterThan(0);
});
