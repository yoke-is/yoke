// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
const app = { call, render: vi.fn(), state: { role: "host", projects: [] as unknown[], status: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, subtitle: "" } as never;
const times = {
  messages: 72,
  stages: [
    { stage: "received", count: 72, median_ms: 640, p95_ms: 4_200 },
    { stage: "first_words", count: 66, median_ms: 146_000, p95_ms: 3_156_000 },
    { stage: "answered", count: 58, median_ms: 344_000, p95_ms: 5_460_000 },
  ],
  stand_in: 3,
  raced: 0,
};

/** The section once its read is in. */
async function drawn() {
  const { replyTimes } = await import("./replyTimes");
  const reads = call.mock.calls.length;
  replyTimes(p);
  if (call.mock.calls.length > reads) await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
  return replyTimes(p);
}
const cells = (el: HTMLElement) => [...el.querySelectorAll("tr")].map((r) => [...r.children].map((c) => c.textContent));

describe("reply times", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    call.mockReset().mockResolvedValue(times);
    app.render.mockReset();
    app.state.role = "host";
  });

  it("starts closed, and opens to each stage's median and 95%, with Yoke's own line counted apart", async () => {
    const closed = (await drawn())!;
    expect(call.mock.calls).toEqual([["message_timing_read", { id: "p" }]]);
    expect(closed.textContent).toBe("Reply times, last 24 hours");
    expect(closed.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
    closed.querySelector("button")!.click();
    const open = (await drawn())!;
    expect(open.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(cells(open)).toEqual([
      ["", "Median", "95%", "of 72"],
      ["Received", "0.6s", "4.2s", "72"],
      ["First reply", "2m 26s", "52m 36s", "66"],
      ["Full answer", "5m 44s", "1h 31m", "58"],
    ]);
    expect(open.querySelector(".note")!.textContent).toBe("Yoke's own “I'm reading this” line: 3 of 72. It isn't counted as a first reply.");
  });

  it("says nothing of Yoke's own line while none was shown", async () => {
    call.mockResolvedValue({ ...times, stand_in: 0 });
    (await drawn())!.querySelector("button")!.click();
    const open = (await drawn())!;
    expect(open.querySelector("table")).not.toBeNull();
    expect(open.querySelector(".note")).toBeNull();
  });

  it("rounds a wait without ever saying 60 seconds", async () => {
    const { wait } = await import("../replyTimesLogic");
    expect([0, 9_949, 9_950, 59_499, 59_500, 3_599_500].map(wait)).toEqual(["0.0s", "9.9s", "10s", "59s", "1m 0s", "1h 0m"]);
  });

  it("reads again a minute later, and not on the redraws in between", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await drawn();
      await drawn();
      expect(call).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 60_000);
      await drawn();
      expect(call).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows nothing while the read is out or when nothing was sent, and says when it fails", async () => {
    let answer = (_: unknown) => {};
    call.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const { replyTimes } = await import("./replyTimes");
    expect(replyTimes(p)).toBeNull();
    answer({ messages: 0, stages: [], stand_in: 0, raced: 0 });
    await vi.waitFor(() => expect(app.render).toHaveBeenCalled());
    expect(replyTimes(p)).toBeNull();

    vi.resetModules();
    app.render.mockReset();
    call.mockRejectedValueOnce({ kind: "io", message: "disk" });
    expect((await drawn())!.querySelector(".note")!.textContent).toBe("Couldn't read the reply times.");
  });

  it("asks nothing and shows nothing in a guest's window", async () => {
    app.state.role = "guest";
    const { replyTimes } = await import("./replyTimes");
    expect(replyTimes(p)).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});
