import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/fixtures/leftoverTimers.fixture.ts", "src/fixtures/leftoverTimers.node.fixture.ts"],
    // The first one's afterAll runs last: hooks end in the reverse of the order they were added.
    setupFiles: ["src/fixtures/leftoverTimers.after.ts", "src/vitestSetup.ts"],
  },
});
