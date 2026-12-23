import { afterAll } from "vitest";

const later = setTimeout;
afterAll(async () => {
  await new Promise((done) => later(done, 200));
  const late = (globalThis as { __late?: string[] }).__late;
  if (late) throw new Error(`fired after the file ended: ${[...new Set(late)].join(", ")}`);
});
