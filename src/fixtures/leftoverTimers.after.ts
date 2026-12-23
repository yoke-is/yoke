import { afterAll } from "vitest";

const later = setTimeout;
// The page goes, as when a file's environment is torn down, and the timers left over fire.
afterAll(async () => {
  Reflect.deleteProperty(globalThis, "document");
  await new Promise((done) => later(done, 200));
});
