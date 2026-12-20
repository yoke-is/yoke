import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

it("lists every URL flag the mock page reads at the top of mock.ts, and only those", () => {
  const mock = read("./mock.ts");
  const listed = new Set([...mock.slice(0, mock.indexOf("\nimport ")).matchAll(/^\/\/ {3}([a-z][\w-]*)/gm)].map((m) => m[1]));
  // Every file mock.html loads that reads the page's query string; voice.html lists its own.
  const sources = ["./mock.ts", "./mockAgents.ts", "./mockAvailability.ts", "./visualWorkEntry.ts"].map(read).join("\n");
  const flags = /(?:\bparams|URLSearchParams\(location\.search\))\.(?:get|has)\("([\w-]+)"\)/g;
  const readFlags = new Set([...sources.matchAll(flags)].map((m) => m[1]));
  expect(readFlags.size).toBeGreaterThan(50);
  expect([...readFlags].filter((f) => !listed.has(f)), "read but not listed").toEqual([]);
  expect([...listed].filter((f) => !readFlags.has(f)), "listed but not read").toEqual([]);
});
