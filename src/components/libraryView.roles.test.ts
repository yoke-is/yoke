// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const item = { id: "01ITEM", kind: "text", title: "Meeting notes", mime: "text/plain", size: 13, excerpt: "meeting notes", file: "01ITEM.txt", added_by: "DROdio", added_at: 1 };
const call = vi.fn(async (cmd: string) => (cmd === "library_list" ? [item] : null) as unknown);
const app = {
  call,
  render: vi.fn(),
  state: { role: "host", joined: null as { access: string } | null },
};
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

/** The Library page once its list has loaded, as `who` sees it. */
async function page(role: "host" | "guest", access?: string) {
  vi.resetModules();
  app.state.role = role;
  app.state.joined = access ? { access } : null;
  const { libraryView } = await import("./libraryView");
  libraryView(p as never);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("library_list", { id: "p" }));
  await new Promise((r) => setTimeout(r));
  return libraryView(p as never);
}

describe("the Library page at each role", () => {
  beforeEach(() => call.mockClear());

  it("gives a Viewer the items to open, with nothing to add or remove", async () => {
    const el = await page("guest", "viewer");
    expect(el.textContent).toContain("Meeting notes");
    expect(el.querySelector(".lib-adders")).toBeNull();
    expect(el.querySelector('[aria-label^="Remove"]')).toBeNull();
    expect(el.textContent).toContain("As a Viewer you can look at and open items.");
    // Open and Download act on the host's Mac: not a guest's.
    expect(el.querySelector('[aria-label^="Download"]')).toBeNull();
    expect(el.querySelector('[aria-label="Open Meeting notes"]')).toBeNull();
  });

  it("lets a Collaborator add but leaves removing to the host", async () => {
    const el = await page("guest", "collaborator");
    expect(el.querySelector(".lib-adders")).not.toBeNull();
    expect(el.querySelector('[aria-label^="Remove"]')).toBeNull();
    expect(el.textContent).toContain("saved there under your name");
  });

  it("gives the host everything, with no guest note", async () => {
    const el = await page("host");
    expect(el.querySelector(".lib-adders")).not.toBeNull();
    expect(el.querySelector('[aria-label="Remove Meeting notes"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Download Meeting notes"]')).not.toBeNull();
    expect(el.querySelector(".lib-guest")).toBeNull();
  });
});
