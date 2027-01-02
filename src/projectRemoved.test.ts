// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

let refuse = false;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "remove_project" && refuse) throw { kind: "failed", message: "The disk is busy." };
    return cmd === "list_projects" ? [] : null;
  }),
}));
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "studio", name: "yoke" }, chief: "AD" };
const { removeProject, forgetMac } = await import("./app");
const { forgetBox } = await import("./boxDrafts");
const { cardDraft, keepCardDraft } = await import("./cardDrafts");
beforeEach(() => {
  refuse = false;
  vi.mocked(forgetBox).mockClear();
});

it.each([["Remove", removeProject], ["Forget this Mac", forgetMac]])("%s takes the project's unsent words with it, only once it is removed", async (_, remove) => {
  keepCardDraft("p", "yoke-1", "about the card");
  refuse = true;
  await remove(p as never);
  expect(forgetBox).not.toHaveBeenCalled();
  expect(cardDraft("p", "yoke-1")).toBe("about the card");
  refuse = false;
  await remove(p as never);
  expect(vi.mocked(forgetBox).mock.calls).toEqual([["p"]]);
  expect(cardDraft("p", "yoke-1")).toBe("");
  expect(localStorage.getItem("yoke.card-drafts.p")).toBeNull();
});
