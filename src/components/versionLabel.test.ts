// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const notes = { version: "0.2.0", notes: "- **Faster.** Much." };
let backend: { whats_new: (a: { again: boolean }) => unknown };
const call = vi.fn(async (cmd: string, a?: unknown) => {
  if (cmd === "app_version") return "0.2.0";
  if (cmd === "update_schedule") return { e2e_restart_ms: null };
  if (cmd === "whats_new") return backend.whats_new(a as { again: boolean });
  if (cmd === "update_check") return { kind: "up-to-date" };
  return null;
});
vi.mock("../app", () => ({ call, render: vi.fn() }));
const reviewAutonomyAfterUpdate = vi.fn();
vi.mock("./autonomyReview", () => ({ reviewAutonomyAfterUpdate }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

async function launch() {
  const mod = await import("./versionLabel");
  await mod.startUpdates();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("whats_new", { again: false }));
  await Promise.resolve();
  return mod;
}

describe("what's new", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    reviewAutonomyAfterUpdate.mockClear();
    backend = { whats_new: ({ again }) => (again ? notes : null) };
  });

  it("shows nothing at launch when the backend has nothing new", async () => {
    const { whatsNewModal } = await launch();
    expect(whatsNewModal()).toBeNull();
  });

  it("shows the notes after an update, and its X records the version as seen", async () => {
    backend.whats_new = () => notes;
    const { whatsNewModal } = await launch();
    const modal = whatsNewModal()!;
    expect(modal.querySelector("h2")?.textContent).toBe("What's new in Yoke v0.2.0");
    expect(modal.querySelector("li strong")?.textContent).toBe("Faster.");
    expect([...modal.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Close"]);
    modal.querySelector<HTMLElement>("[aria-label=Close]")!.click();
    expect(whatsNewModal()).toBeNull();
    expect(call).toHaveBeenCalledWith("whats_new_seen", { version: "0.2.0" });
  });

  it("keeps the reader's place in the notes when the window renders again", async () => {
    backend.whats_new = () => notes;
    const { whatsNewModal } = await launch();
    const notesEl = (m: HTMLElement) => m.querySelector<HTMLElement>(".notes")!;
    const first = whatsNewModal()!;
    document.body.replaceChildren(first);
    notesEl(first).scrollTop = 40;
    // A render (every second while voice counts down) builds the window while the dialog is
    // still in the page, then swaps it in; the browser resets the scroll of a box taken out.
    const again = whatsNewModal()!;
    first.remove();
    notesEl(first).scrollTop = 0;
    document.body.replaceChildren(again);
    await Promise.resolve();
    expect(notesEl(again).scrollTop).toBe(40);
    document.body.replaceChildren();
  });

  it("builds the dialog afresh after it was closed", async () => {
    backend.whats_new = () => ({ ...notes });
    const { whatsNewModal, versionLabel } = await launch();
    const first = whatsNewModal()!;
    first.querySelector<HTMLElement>("[aria-label=Close]")!.click();
    expect(whatsNewModal()).toBeNull();
    (versionLabel()!.querySelector("button.version") as HTMLElement).click();
    await vi.waitFor(() => expect(whatsNewModal()).not.toBeNull());
    expect(whatsNewModal()).not.toBe(first);
  });

  it("Escape closes an enlarged demo first, then the dialog", async () => {
    backend.whats_new = () => ({ version: "0.2.0", notes: "### Agents\n- **Rows:** one line. <!-- demo:agent-row -->" });
    const { whatsNewModal, escapeWhatsNew } = await launch();
    const modal = whatsNewModal()!;
    document.body.replaceChildren(modal);
    modal.querySelector<HTMLElement>(".demo-open")!.click();
    expect(modal.querySelector(".demo-zoom")).not.toBeNull();
    expect(escapeWhatsNew()).toBe(true);
    expect(modal.querySelector(".demo-zoom")).toBeNull();
    expect(whatsNewModal()).not.toBeNull();
    expect(escapeWhatsNew()).toBe(true);
    expect(whatsNewModal()).toBeNull();
    expect(escapeWhatsNew()).toBe(false);
    document.body.replaceChildren();
  });

  it("closes on Escape and on a click outside, but not on a click inside", async () => {
    backend.whats_new = () => notes;
    const { whatsNewModal, escapeWhatsNew } = await launch();
    expect(escapeWhatsNew()).toBe(true);
    expect(whatsNewModal()).toBeNull();
    backend.whats_new = () => notes;
    const again = await launch();
    const scrim = again.whatsNewModal()!;
    (scrim.querySelector(".notes") as HTMLElement).click();
    expect(again.whatsNewModal()).not.toBeNull();
    scrim.click();
    expect(again.whatsNewModal()).toBeNull();
  });

  it("the version label reopens this version's notes and still checks for an update", async () => {
    const { whatsNewModal, versionLabel } = await launch();
    expect(whatsNewModal()).toBeNull();
    (versionLabel()!.querySelector("button.version") as HTMLElement).click();
    await vi.waitFor(() => expect(whatsNewModal()).not.toBeNull());
    expect(call).toHaveBeenCalledWith("whats_new", { again: true });
    expect(call).toHaveBeenCalledWith("update_check");
  });

  it("offers the autonomy review only when What's new opens by itself after an update", async () => {
    const quiet = await launch();
    (quiet.versionLabel()!.querySelector("button.version") as HTMLElement).click();
    await vi.waitFor(() => expect(quiet.whatsNewModal()).not.toBeNull());
    expect(reviewAutonomyAfterUpdate).not.toHaveBeenCalled();

    vi.resetModules();
    backend.whats_new = () => notes;
    const updated = await launch();
    expect(reviewAutonomyAfterUpdate).toHaveBeenCalledTimes(1);
    expect(updated.upgradeNoticeOpen()).toBe(true);
    updated.whatsNewModal()!.querySelector<HTMLElement>("[aria-label=Close]")!.click();
    expect(updated.upgradeNoticeOpen()).toBe(false);
  });
});
