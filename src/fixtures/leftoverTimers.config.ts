import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/fixtures/leftoverTimers.fixture.ts"],
    // Its afterAll runs after the guard's: hooks end in the reverse of the order they were added.
    setupFiles: ["src/fixtures/leftoverTimers.after.ts", "src/vitestSetup.ts"],
  },
});
