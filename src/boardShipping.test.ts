// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGE_TICK_MS, boardView, stopBoard } from "./board";
import { beads, room } from "./boardTestFixtures";
import { STAGE_MS, forgetShipping } from "./shipStage";
import { observeStop } from "./stopSignal";

const proj = { id: "p1", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
const done = (id: string, close_reason: string) => ({ ...beads[0], id, title: id, status: "closed", close_reason });
const tasks = [
  done("t-plain", "Closed"),
  done("t-open", "Fixed by #11"),
  done("t-merged", "Merged in #12 (abc1234)"),
  done("t-live", "Closed on merge: yoke-is/yoke#13 merged as cfc6ccad33"),
];
const stages: Record<number, { state: string | null; live: string | null }> = {
  11: { state: "open", live: null },
  12: { state: "merged", live: null },
  13: { state: "merged", live: "release v0.1.12" },
};

function board(project = proj, list = tasks, guest = false) {
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "beads_list") return list;
    if (cmd === "pull_request_stage") return { repo: "yoke-is/yoke", url: "", ...stages[Number(args!.number)] };
    return null;
  });
  const el = boardView(project, call as never, guest);
  document.body.append(el);
  return { el, call };
}
const stageOf = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-bead="${id}"] .card-ship`);

beforeEach(() => { forgetShipping(); observeStop(false); });
afterEach(() => { stopBoard(); document.body.replaceChildren(); });

it("shows how far each done task shipped, and plain Done for one with no pull request", async () => {
  const { el, call } = board();
  await vi.waitFor(() => expect(stageOf(el, "t-live")?.textContent).toBe("In production"));
  expect(stageOf(el, "t-open")!.textContent).toBe("PR open");
  expect(stageOf(el, "t-merged")!.textContent).toBe("Merged");
  expect(stageOf(el, "t-live")!.title).toBe("yoke-is/yoke#13 in release v0.1.12");
  expect(stageOf(el, "t-plain")).toBeNull();
  expect(call).toHaveBeenCalledWith("pull_request_stage", { id: "p1", repo: "yoke-is/yoke", number: 13 });
  expect(call).toHaveBeenCalledWith("pull_request_stage", { id: "p1", repo: null, number: 12 });
});

it("never says In production for a project GitHub shows no release or deployment for", async () => {
  stages[13] = { state: "merged", live: null };
  try {
    const { el } = board();
    await vi.waitFor(() => expect(stageOf(el, "t-live")?.textContent).toBe("Merged"));
    expect(el.textContent).not.toContain("In production");
  } finally {
    stages[13] = { state: "merged", live: "release v0.1.12" };
  }
});

it("shows no stage it couldn't read", async () => {
  const { el, call } = board(proj, [done("t-x", "Fixed by #99")]);
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("pull_request_stage", expect.anything()));
  await new Promise((r) => setTimeout(r, 0));
  expect(stageOf(el, "t-x")?.textContent ?? "").toBe("");
});

it("asks nothing on a guest's board", async () => {
  const { el, call } = board(room, tasks, true);
  await vi.waitFor(() => expect(el.querySelector('[data-bead="t-live"]')).not.toBeNull());
  await new Promise((r) => setTimeout(r, 0));
  expect(el.querySelector(".card-ship")).toBeNull();
  expect(call).not.toHaveBeenCalledWith("pull_request_stage", expect.anything());
});

it("asks nothing while everything is stopped", async () => {
  observeStop(true);
  const { el, call } = board();
  await vi.waitFor(() => expect(el.querySelector('[data-bead="t-live"]')).not.toBeNull());
  await new Promise((r) => setTimeout(r, 0));
  expect(el.querySelector(".card-ship:not([hidden])")).toBeNull();
  expect(call).not.toHaveBeenCalledWith("pull_request_stage", expect.anything());
});

it("moves a card on to In production while the task list stays the same", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    stages[13] = { state: "merged", live: null };
    const { el } = board(proj, [tasks[3]]);
    await vi.waitFor(() => expect(stageOf(el, "t-live")?.textContent).toBe("Merged"));
    stages[13] = { state: "merged", live: "release v0.1.12" };
    vi.setSystemTime(Date.now() + STAGE_MS);
    vi.advanceTimersByTime(AGE_TICK_MS);
    await vi.waitFor(() => expect(stageOf(el, "t-live")?.textContent).toBe("In production"));
  } finally {
    stages[13] = { state: "merged", live: "release v0.1.12" };
    vi.useRealTimers();
  }
});

it("fills in a stage drawn while everything was stopped once it resumes", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    observeStop(true);
    const { el, call } = board(proj, [tasks[3]]);
    await vi.waitFor(() => expect(el.querySelector('[data-bead="t-live"]')).not.toBeNull());
    expect(call).not.toHaveBeenCalledWith("pull_request_stage", expect.anything());
    observeStop(false);
    vi.advanceTimersByTime(AGE_TICK_MS);
    await vi.waitFor(() => expect(stageOf(el, "t-live")?.textContent).toBe("In production"));
    const line = stageOf(el, "t-live")!.firstChild;
    vi.advanceTimersByTime(AGE_TICK_MS);
    await new Promise((r) => setTimeout(r, 0));
    expect(stageOf(el, "t-live")!.firstChild, "an unchanged stage isn't drawn again").toBe(line);
  } finally {
    vi.useRealTimers();
  }
});
