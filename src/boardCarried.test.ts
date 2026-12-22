// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openBead, stopBoard } from "./board";
import { gather, restore } from "./carry";
import { hostBoard, hostDrawer, hostProject } from "./boardTestFixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

afterEach(() => {
  stopBoard();
  document.body.replaceChildren();
});

describe("a card's post a reload carried", () => {
  it("waits through another view until its card's box shows it", async () => {
    const carried = { project: hostProject.id, place: "board", key: "discussion:yoke-5si.6", text: "Not sent yet" };
    restore([carried]);
    hostBoard();
    // Another view: the Board goes, and what it hadn't let go of stays.
    stopBoard();
    document.body.replaceChildren();
    expect((await gather()).filter((c) => c.place === "board")).toEqual([carried]);
    const { el } = hostBoard();
    await vi.waitFor(() => expect(el.textContent).toContain("Card panel"));
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(hostDrawer(el)?.querySelector<HTMLTextAreaElement>(".discussion-box textarea")?.value).toBe("Not sent yet"));
  });

  it("keeps an epic post it carried through another view too", async () => {
    const carried = { project: hostProject.id, place: "board", key: "discussion:epic-1", text: "About the epic" };
    restore([carried]);
    hostBoard();
    stopBoard();
    expect((await gather()).filter((c) => c.key === carried.key)).toEqual([carried]);
  });
});
