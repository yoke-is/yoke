// @vitest-environment node
// Run by src/vitestSetup.test.ts in a Vitest of its own: a file that never had a page.
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("looks for a page while it runs", async () => {
  // A real failure, which must still fail the run.
  setTimeout(() => document.createElement("p"), 1);
  await promisify(setTimeout)(10);
  expect(typeof document).toBe("undefined");
});
