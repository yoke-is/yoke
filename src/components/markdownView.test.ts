// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

const call = vi.fn(async (..._a: unknown[]) => null as unknown);
vi.mock("../app", () => ({ call }));

describe("links in chat messages", () => {
  it("make a reply's bare URLs and Markdown links open in the default browser", async () => {
    const { markdown } = await import("./markdownView");
    const [p] = markdown("Pushed: https://github.com/yoke-is/yoke/pull/13. Notes in [the doc](https://x.test/doc).");
    const links = [...p.querySelectorAll<HTMLElement>("a")];
    expect(links.map((a) => [a.textContent, a.dataset.href])).toEqual([
      ["https://github.com/yoke-is/yoke/pull/13", "https://github.com/yoke-is/yoke/pull/13"],
      ["the doc", "https://x.test/doc"],
    ]);
    // Never an href the webview could follow in this window.
    expect(links.every((a) => !a.hasAttribute("href"))).toBe(true);
    links[0].click();
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/yoke-is/yoke/pull/13" });
  });

  it("make the human's own links clickable while the rest stays plain text", async () => {
    const { linkedText } = await import("./markdownView");
    const div = document.createElement("div");
    div.append(...(linkedText("*Capture*: https://chief.bot/c/5cff9877, and javascript:alert(1)") as (string | Node)[]));
    const [a] = [...div.querySelectorAll<HTMLElement>("a")];
    expect(div.querySelectorAll("a")).toHaveLength(1);
    expect(div.querySelector("em")).toBeNull();
    expect(a.textContent).toBe("https://chief.bot/c/5cff9877");
    a.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://chief.bot/c/5cff9877" });
    expect(div.textContent).toBe("*Capture*: https://chief.bot/c/5cff9877, and javascript:alert(1)");
  });
});
