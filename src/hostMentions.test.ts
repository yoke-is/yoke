import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { mentionsAny, personMentions } from "./peopleMentionLogic";

// control.rs reads the same fixture (mentions), so the phone notifies the host for exactly the
// @-mentions of them the app shows: a handle rule changed on one side fails the other's test.
const cases = JSON.parse(readFileSync(new URL("../test-fixtures/host-mentions.json", import.meta.url), "utf8")) as {
  name: string;
  host: string;
  text: string;
  mentions: boolean;
}[];

it.each(cases)("$name", ({ host, text, mentions }) => {
  const handles = personMentions("p", [{ name: host, self: true }], []).map((m) => m.handle);
  expect(mentionsAny(text, handles)).toBe(mentions);
});
