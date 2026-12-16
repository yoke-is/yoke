import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { JOIN_ERRORS } from "./mockJoinErrors";

it("shows each redeem error with the core's own text", () => {
  const core = readFileSync(new URL("../src-tauri/src/guest.rs", import.meta.url), "utf8");
  for (const [code, text] of Object.entries(JOIN_ERRORS)) expect(core, code).toContain(`"${text}"`);
  // Every code the relay's redeem answers with, so ?joinerror= can show each.
  const relay = readFileSync(new URL("../relay/src/room.ts", import.meta.url), "utf8");
  const redeem = relay.slice(relay.indexOf("private async redeem("), relay.indexOf("private", relay.indexOf("private async redeem(") + 1));
  const codes = [...redeem.matchAll(/error\("(\w+)", \d+\)/g)].map((m) => m[1]).filter((c) => c !== "bad_invite");
  expect(codes.length).toBeGreaterThan(5);
  for (const code of codes) expect(Object.keys(JOIN_ERRORS)).toContain(code);
});
