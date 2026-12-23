import { afterAll } from "vitest";

const later = setTimeout;
// The page goes, as when a file's environment is torn down, and the timers left over fire.
afterAll(async () => {
  if (typeof document === "undefined") return;
  // The file has ended but its page is still there: a missing browser name is a real failure.
  Reflect.deleteProperty(globalThis, "matchMedia");
  setTimeout(() => (0, eval)("matchMedia"), 1);
  await new Promise((done) => later(done, 10));
  Reflect.deleteProperty(globalThis, "document");
  await new Promise((done) => later(done, 200));
});
