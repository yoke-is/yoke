// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
vi.mock("../app", () => ({ call }));

describe("links in chat messages", () => {
  it("make a reply's bare URLs and Markdown links open in the default browser", async () => {
    const { markdown } = await import("./markdownView");
    const [p] = markdown("Pushed: https://github.com/yoke-is/yoke/pull/13. Notes in [the doc](https://x.test/doc).");
    const links = [...p.querySelectorAll<HTMLElement>('[role="link"]')];
    expect(links.map((a) => [a.querySelector(".pr-label")?.textContent ?? a.textContent, a.dataset.href])).toEqual([
      ["https://github.com/yoke-is/yoke/pull/13", "https://github.com/yoke-is/yoke/pull/13"],
      ["the doc", "https://x.test/doc"],
    ]);
    // Never an href the webview could follow in this window.
    expect(links.every((a) => !a.hasAttribute("href"))).toBe(true);
    links[0].click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/13" });
  });
});
