import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

it("keeps the names of real people, projects and Macs out of the mock's sample data and the release scenes", () => {
  const sample = readdirSync(new URL(".", import.meta.url)).filter((file) => /\.(ts|html)$/.test(file) && !file.endsWith(".test.ts"));
  const lines = [...sample.map((file) => `./${file}`), "../test-fixtures/audit-gate.json", "../scripts/screenshots/release-scenes.mjs"]
    .flatMap((file) => read(file).split("\n").map((line) => `${file}: ${line.trim()}`));
  // Help's Send DM writes to the Yoke team member named DROdio, so that conversation keeps the name.
  const yokeTeam = /supportdm {2,}|support_dm_\*|cs_00000000000000d1|Hey @DROdio|DROdio, the founder of Yoke/;
  // A comment in mock.ts that lists its flags; nothing shows it.
  const flagNote = /^\.\/mock\.ts: \/\/ {3}shared {2,}a second local project, DROdio's$/;
  const real = /arcanist|drodio|amforge|pool[ -]house|mark ku|megan|\bmark['’]s\b/i;
  expect(lines.filter((line) => yokeTeam.test(line)), "the app still names DROdio").not.toEqual([]);
  expect(lines.filter((line) => real.test(line) && !yokeTeam.test(line) && !flagNote.test(line))).toEqual([]);
});
