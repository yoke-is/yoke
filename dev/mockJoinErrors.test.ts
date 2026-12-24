import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { JOIN_ERRORS } from "./mockJoinErrors";

/** The text `RelayRedeem` shows for the relay's answer `status` + `code`: the arm naming the code,
 *  else that status's catch-all. A constant is followed to its string. */
function coreText(core: string, status: string, code: string): string | undefined {
  const redeem = core.slice(core.indexOf("impl Redeem for RelayRedeem"));
  const arm = (err: string) => new RegExp(`^\\s*\\(${status}, ${err}\\) => ("[^"]*"|[A-Z_]+)`, "m").exec(redeem)?.[1];
  const said = arm(`"${code}"`) ?? arm("_");
  if (said?.startsWith('"')) return said.slice(1, -1);
  return said && new RegExp(`const ${said}: &str =\\s*"([^"]*)"`).exec(core)?.[1];
}

it("shows each redeem error with the core's own text", () => {
  const core = readFileSync(new URL("../src-tauri/src/guest.rs", import.meta.url), "utf8");
  const relay = readFileSync(new URL("../relay/src/room.ts", import.meta.url), "utf8");
  for (const [code, text] of Object.entries(JOIN_ERRORS)) {
    const status = new RegExp(`error\\("${code}", (\\d+)\\)`).exec(relay)?.[1];
    expect(status, code).toBeDefined();
    expect(coreText(core, status!, code), code).toBe(text);
  }
  // Every code the relay's redeem answers this app with, so ?joinerror= can show each. `name_needed` is
  // only for an app that sends `asks_name`, which `RelayRedeem` doesn't.
  expect(core).not.toContain("asks_name");
  const redeem = relay.slice(relay.indexOf("private async redeem("), relay.indexOf("private", relay.indexOf("private async redeem(") + 1));
  const codes = [...redeem.matchAll(/error\("(\w+)", \d+\)/g)].map((m) => m[1]).filter((c) => c !== "bad_invite" && c !== "name_needed");
  expect(codes.length).toBeGreaterThan(5);
  for (const code of codes) expect(Object.keys(JOIN_ERRORS)).toContain(code);
});
