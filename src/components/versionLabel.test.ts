// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const notes = { version: "0.2.0", notes: "- **Faster.** Much." };
let backend: { whats_new: (a: { again: boolean }) => unknown };
const call = vi.fn(async (cmd: string, a?: unknown) => {
  if (cmd === "app_version") return "0.2.0";
  if (cmd === "update_schedule") return { e2e_restart_ms: null };
  if (cmd === "whats_new") return backend.whats_new(a as { again: boolean });
  if (cmd === "update_check") return checkOutcome;
  return null;
});
let checkOutcome: unknown = { kind: "up-to-date" };
vi.mock("../app", () => ({ call, render: vi.fn() }));
const reviewAutonomyAfterUpdate = vi.fn();
vi.mock("./autonomyReview", () => ({ reviewAutonomyAfterUpdate }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

/** Click the account menu's item named `label`. */
function pick(items: HTMLElement[], label: string) {
  const all = items.flatMap((el) => [el, ...el.querySelectorAll<HTMLElement>("button")]);
  const b = all.find((el) => el.tagName === "BUTTON" && el.textContent === label);
  if (!b) throw new Error(`no ${label} in ${all.map((el) => el.textContent).join(" | ")}`);
  b.click();
}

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
    checkOutcome = { kind: "up-to-date" };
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

  it("credits the people who built Yoke under the notes, with a link to their page", async () => {
    backend.whats_new = () => notes;
    const { whatsNewModal } = await launch();
    const credit = whatsNewModal()!.querySelector(".notes + .credit")!;
    expect(credit.textContent).toBe("Crafted with ❤️ by these contributors");
    const to = credit.querySelector<HTMLElement>('[role="link"]')!;
    expect(to.textContent).toBe("these contributors");
    to.click();
    expect(call).toHaveBeenCalledWith("open_url", { url: "https://yoke.is/contributors" });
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
    const { whatsNewModal, updateMenuItems } = await launch();
    const first = whatsNewModal()!;
    first.querySelector<HTMLElement>("[aria-label=Close]")!.click();
    expect(whatsNewModal()).toBeNull();
    pick(updateMenuItems(() => {}), "What's new in 0.2.0");
    await vi.waitFor(() => expect(whatsNewModal()).not.toBeNull());
    expect(whatsNewModal()).not.toBe(first);
  });

  it("waits while the ask for a missing name is open, and Escape there leaves it unseen", async () => {
    backend.whats_new = () => notes;
    const { whatsNewModal, escapeWhatsNew } = await launch();
    const { askJoinName } = await import("./joinName");
    const asked = askJoinName(async () => null);
    expect(whatsNewModal()).toBeNull();
    expect(escapeWhatsNew()).toBe(false);
    document.querySelector<HTMLElement>("dialog.join-name .join-name-cancel")!.click();
    await asked;
    expect(whatsNewModal()).not.toBeNull();
    expect(call).not.toHaveBeenCalledWith("whats_new_seen", expect.anything());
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

  it("the menu's What's new reopens this version's notes and closes the menu", async () => {
    const { whatsNewModal, updateMenuItems } = await launch();
    expect(whatsNewModal()).toBeNull();
    const close = vi.fn();
    pick(updateMenuItems(close), "What's new in 0.2.0");
    await vi.waitFor(() => expect(whatsNewModal()).not.toBeNull());
    expect(call).toHaveBeenCalledWith("whats_new", { again: true });
    expect(close).toHaveBeenCalled();
  });

  it("shows the version, and Check for updates answers beside it with the menu still open", async () => {
    const { updateMenuItems } = await launch();
    const close = vi.fn();
    const items = updateMenuItems(close);
    expect(items[0].textContent).toBe("Yoke v0.2.0");
    pick(items, "Check for updates");
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("update_check"));
    await vi.waitFor(() => expect(updateMenuItems(close)[0].textContent).toBe("Yoke v0.2.0Up to date"));
    expect(close).not.toHaveBeenCalled();
  });

  it("counts a check the person asked for that failed, and none that worked", async () => {
    const { updateMenuItems } = await launch();
    const { onFailed } = await import("../called");
    const wrong: string[] = [];
    onFailed((kind) => wrong.push(kind));
    const check = async (said: string) => {
      pick(updateMenuItems(vi.fn()), "Check for updates");
      await vi.waitFor(() => expect(updateMenuItems(vi.fn())[0].textContent).toBe(`Yoke v0.2.0${said}`));
    };
    await check("Up to date");
    expect(wrong).toEqual([]);
    checkOutcome = { kind: "error", message: "offline" };
    await check("Couldn't check");
    expect(wrong).toEqual(["update_failed"]);
    // A restart into the update that couldn't start.
    checkOutcome = { kind: "ready", version: "0.3.0" };
    pick(updateMenuItems(vi.fn()), "Check for updates");
    await vi.waitFor(() => expect(updateMenuItems(vi.fn()).some((e) => e.textContent?.includes("Update now"))).toBe(true));
    call.mockRejectedValueOnce({ message: "no room" });
    pick(updateMenuItems(vi.fn()), "Update now");
    await vi.waitFor(() => expect(wrong).toEqual(["update_failed", "update_failed"]));
    onFailed(null);
  });

  it("offers Update now in place of Check for updates once an update is ready", async () => {
    checkOutcome = { kind: "ready", version: "0.3.0" };
    const m = await launch();
    pick(m.updateMenuItems(() => {}), "Check for updates");
    await vi.waitFor(() => expect(m.updateReady()).toBe(true));
    const items = m.updateMenuItems(() => {});
    expect(items[0].textContent).toBe("Yoke v0.2.0Update ready");
    expect(items.map((el) => el.textContent)).not.toContain("Check for updates");
    pick(items, "Update now");
    expect(call).toHaveBeenCalledWith("update_restart");
  });

  it("keys Check for updates and Update now alike, so focus stays on that place when one becomes the other", async () => {
    checkOutcome = { kind: "ready", version: "0.3.0" };
    const m = await launch();
    const key = (label: string) => m.updateMenuItems(() => {}).find((el) => el.textContent === label)?.dataset.focusKey;
    const before = key("Check for updates");
    pick(m.updateMenuItems(() => {}), "Check for updates");
    await vi.waitFor(() => expect(m.updateReady()).toBe(true));
    expect(before).toBe("account-menu:update");
    expect(key("Update now")).toBe(before);
  });

  it("Install updates automatically is a checkbox kept across launches", async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) });
    const m = await launch();
    const box = () => m.updateMenuItems(() => {}).find((el) => el.getAttribute("role") === "menuitemcheckbox")!;
    expect(box().textContent).toBe("Install updates automatically");
    expect(box().getAttribute("aria-checked")).toBe("false");
    box().click();
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem("yoke.update.auto-restart")).toBe("true");
    vi.resetModules();
    const again = await launch();
    expect(again.updateMenuItems(() => {}).find((el) => el.getAttribute("role") === "menuitemcheckbox")!.getAttribute("aria-checked")).toBe("true");
    vi.unstubAllGlobals();
  });

  it("offers the autonomy review only when What's new opens by itself after an update", async () => {
    const quiet = await launch();
    pick(quiet.updateMenuItems(() => {}), "What's new in 0.2.0");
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

  it("says What's new may still come until launch has looked for it", async () => {
    let answer = (_: null) => {};
    backend.whats_new = () => new Promise((r) => (answer = r)) as never;
    const m = await launch();
    expect([m.upgradeNoticeDue(), m.upgradeNoticeOpen()]).toEqual([true, false]);
    answer(null);
    await vi.waitFor(() => expect(m.upgradeNoticeDue()).toBe(false));
  });
});
