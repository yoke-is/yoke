// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

vi.mock("../app", () => ({ refreshProject: vi.fn(), render: vi.fn(), state: { status: new Map() } }));
const { unreachableBanner, unreachableProblem } = await import("./status");
const { state } = (await import("../app")) as unknown as { state: { status: Map<string, unknown> } };
const { resetClosedBanners } = await import("./bannerClose");

const p = { id: "p", name: "Box", folder: "/w", kitchen: { host: "box", name: "chef" } } as Parameters<typeof unreachableBanner>[0];

it("shows a command in the error as code with a copy button, not as backticked prose", () => {
  const message =
    "can't reach box: Yoke couldn't confirm that the Mac answering is the one this Mac knows as box. If it is, connect once in Terminal with `ssh -o HostKeyAlias=box box.local` and accept its key, then try again.";
  const banner = unreachableBanner(p, { kind: "unreachable", message })!;
  expect(banner.querySelector(".code-chip code")?.textContent).toBe("ssh -o HostKeyAlias=box box.local");
  expect(banner.querySelector(".code-chip button")).not.toBeNull();
  expect(banner.textContent).not.toContain("`");
  expect(banner.textContent).toContain("connect once in Terminal with");
});

it("closes with its x until the error changes, while local storage can't be written", () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  try {
    const e = { kind: "unreachable" as const, message: "can't reach box: timed out" };
    unreachableBanner(p, e)!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
    expect(unreachableBanner(p, e), "closed for the rest of this window").toBeNull();
    expect(unreachableBanner(p, { ...e, message: "can't reach box: connection refused" })).not.toBeNull();
  } finally {
    setItem.mockRestore();
    resetClosedBanners();
    // happy-dom's storage can take the write despite the spy; nothing closed here may outlive the test.
    localStorage.removeItem("yoke.dismissed-banners");
  }
});

it("stays closed across a reload until the error changes, from local storage", () => {
  const e = { kind: "unreachable" as const, message: "can't reach box: timed out" };
  resetClosedBanners();
  localStorage.removeItem("yoke.dismissed-banners");
  try {
    unreachableBanner(p, e)!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
    // A reload forgets the window's memory; local storage still says it was closed.
    resetClosedBanners();
    expect(unreachableBanner(p, e), "still closed after a reload").toBeNull();
    expect(unreachableBanner(p, { ...e, message: "can't reach box: connection refused" }), "a new error shows").not.toBeNull();
  } finally {
    resetClosedBanners();
    localStorage.removeItem("yoke.dismissed-banners");
  }
});

it("shows a closed notice again when the host is reached and then lost again", () => {
  const e = { kind: "unreachable" as const, message: "can't reach box: timed out" };
  try {
    unreachableBanner(p, e)!.querySelector<HTMLButtonElement>('[aria-label="Close this notice"]')!.click();
    state.status.set("p", "loading");
    unreachableProblem(p);
    expect(unreachableBanner(p, e), "not seen reachable yet").toBeNull();
    state.status.set("p", { kitchen_id: "k", agents: [] });
    unreachableProblem(p);
    expect(unreachableBanner(p, e), "lost again after it was reached").not.toBeNull();
  } finally {
    state.status.clear();
    resetClosedBanners();
    localStorage.removeItem("yoke.dismissed-banners");
  }
});
