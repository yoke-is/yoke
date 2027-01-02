import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/fixtures/blockedWorker.fixture.ts"],
    setupFiles: ["src/vitestSetup.ts"],
    pool: "forks",
    poolOptions: { forks: { execArgv: ["--require", "./src/fixtures/blockedWorker.shortWait.cjs"] } },
  },
});
