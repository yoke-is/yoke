// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";
afterEach(stopBoard);
it("renders shorthand PR pills in task descriptions and comments using the Board's command function", async () => {
  const b = { ...beads[0], description: "Review PR #326 and yoke-site#58." };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return [b];
    if (cmd === "bead_show") return { bead: b, comments: [{ author: "AD", text: "PR #327", created_at: null }] };
    if (cmd === "pull_request") return { repo: "team/app", url: `https://github.com/team/app/pull/${args!.number}`, state: "closed" };
    return null;
  });
  const view = boardView({ ...room, folder: "/work" }, call as never, false);
  await vi.waitFor(() => expect(view.querySelector(".card")).not.toBeNull());
  await openBead(b.id);
  await vi.waitFor(() => expect(view.querySelectorAll('.drawer .pr-pill[data-state="closed"]')).toHaveLength(3));
  view.querySelector<HTMLButtonElement>(".card-comment .pr-pill")!.click();
  expect(call).toHaveBeenLastCalledWith("open_url", { url: "https://github.com/team/app/pull/327" });
});
