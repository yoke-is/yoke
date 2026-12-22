// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { h } from "../dom";
import { observeStop } from "../stopSignal";
import { blockedDialog } from "./blockedDialog";
import { prPill } from "./prPill";

vi.mock("../app", () => ({ call: vi.fn(async () => null), state: { role: "host" } }));

it("keeps a pull request's pill over a redraw with the same words, and reads its state again", async () => {
  observeStop(false);
  let state = "open";
  const invoke = vi.fn(async () => ({ repo: "team/app", url: "https://github.com/team/app/pull/77", state }));
  const draw = () => {
    const el = h("section", { class: "unblock" }, prPill({ kind: "pr", text: "PR #77", repo: "team/app", number: 77 }, "p", invoke as never));
    return { el, drawn: el.outerHTML };
  };
  const from = h("button", {});
  document.body.append(from);
  const first = draw();
  const dialog = blockedDialog({ title: "What blocks task-1", detail: first, from, closed: () => {} });
  const pill = first.el.querySelector<HTMLElement>(".pr-pill")!;
  await vi.waitFor(() => expect(pill.dataset.state).toBe("open"));
  state = "merged";
  const later = Date.now() + 60_001;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
  try {
    // The board's next draw, made before anything was read for it.
    dialog.show({ el: h("section", {}), drawn: first.drawn });
    expect(pill.isConnected).toBe(true);
    await vi.waitFor(() => expect(pill.dataset.state).toBe("merged"));
  } finally {
    clock.mockRestore();
    dialog.close();
  }
  expect(document.activeElement).toBe(from);
});
