import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

it("keeps the names of real people, projects and Macs out of the mock's sample data and the release scenes", () => {
  const sample = readdirSync(new URL(".", import.meta.url)).filter((file) => /\.(ts|html)$/.test(file) && !file.endsWith(".test.ts"));
  // A .local.json file is private to one Mac, and a failure here prints the lines it finds.
  const fixtures = readdirSync(new URL(".", import.meta.url)).filter((file) => /(?<!\.local)\.json$/.test(file)).map((file) => `./${file}`);
  const imported = [...read("./mock.ts").matchAll(/ from "(\.\.\/.+\.json)"/g)].map(([, file]) => file);
  expect(imported, "the fixtures mock.ts imports are found").toContain("../test-fixtures/audit-gate.json");
  // Help's Send DM writes to the Yoke team member named DROdio, so that conversation keeps the name, once a line.
  const yokeTeam = /supportdm {2,}|support_dm_\*|cs_00000000000000d1|Hey @DROdio|DROdio, the founder of Yoke/;
  const real = /arcanist|drodio|amforge|pool[ -]house|mark ku|megan|\bmark['’]s\b|\bph-?[\d$]/i;
  const lines = [...sample.map((file) => `./${file}`), ...fixtures, ...imported, "../scripts/screenshots/release-scenes.mjs"]
    .flatMap((file) => read(file).split("\n").map((line) => `${file}: ${line.trim()}`));
  expect(lines.filter((line) => yokeTeam.test(line)), "the app still names DROdio").not.toEqual([]);
  expect(lines.filter((line) => real.test(yokeTeam.test(line) ? line.replace("DROdio", "") : line))).toEqual([]);
});
