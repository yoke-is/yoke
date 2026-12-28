// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { blogSettingsSection } from "./blogSettings";

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("Settings → Blogs", () => {
  it("connects a blog, forgets the typed key, lists it and disconnects it", async () => {
    let blogs: { id: string; name: string; url: string; can_undo: boolean }[] = [];
    const call = vi.fn(async (cmd: string, a?: Record<string, unknown>) => {
      if (cmd === "blog_list") return blogs;
      if (cmd === "blog_connect") {
        const b = { id: "b1", name: String(a!.name), url: String(a!.url), can_undo: false };
        blogs = [b];
        return b;
      }
      if (cmd === "blog_disconnect") blogs = [];
      return null;
    });
    const el = blogSettingsSection(call as never);
    await flush();
    const field = (label: string) => el.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    expect(field("Key").type).toBe("password");
    field("Blog name").value = "Team blog";
    field("MCP address").value = "https://example.com/api/mcp/";
    field("Key").value = "k-1";
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Connect")!.click();
    await flush();
    expect(call).toHaveBeenCalledWith("blog_connect", { name: "Team blog", url: "https://example.com/api/mcp/", key: "k-1" });
    expect(field("Key").value).toBe("");
    expect(el.textContent).toContain("Team blog is connected. Its server can’t delete drafts, so Undo won’t be offered for them.");
    expect(el.querySelector(".blog-list")!.textContent).toContain("Team blog");
    expect([...el.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!.classList.contains("danger")).toBe(true);
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Disconnect")!.click();
    await flush();
    expect(call).toHaveBeenCalledWith("blog_disconnect", { id: "b1" });
    expect(el.querySelector(".blog-list")!.children).toHaveLength(0);
    expect(el.textContent).toContain("Drafts already saved stay on the blog.");
  });

  it("says why a connect failed and clears the key anyway", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "blog_list") return [];
      throw { kind: "refused", message: "This blog’s server doesn’t offer upload_image, which Yoke needs to save a draft with a picture." };
    });
    const el = blogSettingsSection(call as never);
    el.querySelector<HTMLInputElement>('[aria-label="Key"]')!.value = "k-2";
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Connect")!.click();
    await flush();
    expect(el.textContent).toContain("doesn’t offer upload_image");
    expect(el.querySelector<HTMLInputElement>('[aria-label="Key"]')!.value).toBe("");
  });
});
