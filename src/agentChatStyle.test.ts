import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("marks agent attention with text rather than a left-edge accent", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  for (const selector of [".msg.agent-chat", ".msg.agent-needs-you"]) {
    const rule = css.slice(css.indexOf(`${selector} {`)).split("}")[0];
    expect(rule).not.toMatch(/border-left|box-shadow|linear-gradient/);
  }
  expect(css).toContain(".agent-needs-label { color: var(--danger); }");
});
