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
});

describe("images in persisted chat Markdown", () => {
  it("shows embedded reply images and enlarges them without opening a URL", async () => {
    const { markdown } = await import("./markdownView");
    const src = "data:image/png;base64,aGVsbG8=";
    const p = document.createElement("div");
    p.append(...markdown(`Choose A:\n![Option A](${src})`));
    document.body.append(p);
    try {
      expect(p.querySelector("img")?.getAttribute("src")).toBe(src);
      expect(p.querySelector("img")?.alt).toBe("Option A");
      p.querySelector<HTMLButtonElement>(".message-image")!.click();
      const dialog = document.querySelector<HTMLDialogElement>(".image-dialog")!;
      expect(dialog.querySelector("img")?.src).toBe(src);
      dialog.querySelector<HTMLButtonElement>("button")!.click();
      expect(document.querySelector(".image-dialog")).toBeNull();
    } finally {
      p.remove();
      document.querySelector(".image-scrim")?.remove();
    }
  });

  it("never loads remote, local-path, SVG or executable images", async () => {
    const { markdown } = await import("./markdownView");
    for (const src of ["https://tracker.test/a.png", "/private/tmp/a.png", "file:///etc/passwd", "data:image/svg+xml;base64,PHN2Zz4=", "javascript:alert(1)"]) {
      expect(markdown(`![Option](${src})`).some((p) => p.querySelector("img"))).toBe(false);
    }
  });
});

it("groups adjacent labeled choices while keeping prose between separate groups", async () => {
  const { markdown } = await import("./markdownView");
  const image = (label: string) => `![${label}](data:image/png;base64,YQ==)`;
  const nodes = markdown(image("A")+"\n\n"+image("B")+"\n\nWhy these differ.\n\n"+image("C"));
  expect(nodes[0].className).toBe("image-choices");
  expect(nodes[0].querySelectorAll(".message-image")).toHaveLength(2);
  expect(nodes[0].textContent).toBe("AB");
  expect(nodes[1].textContent).toBe("Why these differ.");
  expect(nodes[2].className).toBe("message-media");
});
