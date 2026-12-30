// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { onRender, render } from "./app";
import { Arrival, SOON, SOON_BATCH } from "./renderSoon";

const frames = vi.hoisted(() => {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (frames.set(++next, cb), next));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  return frames;
});
const frame = () => {
  const due = [...frames.values()];
  frames.clear();
  for (const cb of due) cb(0);
};
afterEach(() => {
  vi.useRealTimers();
  frame();
  // A draw on the real clock, so no test inherits another's batch window or pending read.
  onRender(() => {});
  render();
});

it("tells the dev-only trace hook about every render, and whether it was a SOON one", () => {
  const why = vi.fn();
  (globalThis as { __renderWhy?: (soon: boolean) => void }).__renderWhy = why;
  try {
    render();
    render(SOON);
  } finally {
    delete (globalThis as { __renderWhy?: unknown }).__renderWhy;
  }
  expect(why.mock.calls).toEqual([[false], [true]]);
});

it("draws a burst of background reads once, at the next frame", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const draws = vi.fn();
  render();
  vi.advanceTimersByTime(SOON_BATCH.ms + 1);
  onRender(draws);
  for (let i = 0; i < 10; i++) render(SOON);
  expect(draws).not.toHaveBeenCalled();
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
});

it("draws at once without SOON, and that draw stands in for a pending one", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn();
    onRender(draws);
    render(SOON);
    render();
    expect(draws).toHaveBeenCalledTimes(1);
    frame();
    expect(draws).toHaveBeenCalledTimes(1);
    render(SOON);
    vi.advanceTimersByTime(SOON_BATCH.ms);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("takes only SOON itself as a request to wait: a value passed by .then(render) draws at once", () => {
  const draws = vi.fn();
  onRender(draws);
  render({ soon: true });
  expect(draws).toHaveBeenCalledTimes(1);
});

it("draws background reads that land soon after a draw once, when the batch window ends", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn();
    onRender(draws);
    render(); // the thread arrives
    expect(draws).toHaveBeenCalledTimes(1);
    // Reads land 150 and 250 ms later, in different frames.
    vi.advanceTimersByTime(150);
    render(SOON);
    frame();
    vi.advanceTimersByTime(100);
    render(SOON);
    frame();
    expect(draws).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(SOON_BATCH.ms);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
    // A read long after the last draw waits only for the next frame.
    vi.advanceTimersByTime(SOON_BATCH.ms + 1);
    render(SOON);
    frame();
    expect(draws).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("waits on one timer when a redraw asks for a background one itself, and a later ask joins it", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn().mockImplementationOnce(() => render(SOON));
    onRender(draws);
    render();
    expect(vi.getTimerCount()).toBe(1);
    render(SOON);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(SOON_BATCH.ms);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("draws a pending background read at once when anything else draws first", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const draws = vi.fn();
    onRender(draws);
    render();
    render(SOON);
    render();
    expect(draws).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(SOON_BATCH.ms * 2);
    frame();
    expect(draws).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

/** A window drawn a while ago, so a waiting redraw comes at the next frame. */
function quiet(draw: (came?: ReadonlySet<string>) => void) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onRender(draw);
  render();
  vi.advanceTimersByTime(SOON_BATCH.ms + 1);
}
const came = (draws: { mock: { calls: unknown[][] } }) => draws.mock.calls.map(([c]) => (c ? [...(c as Set<string>)] : "everything"));

it("draws messages that arrive together once, at the next frame, naming the projects they came to", () => {
  const draws = vi.fn();
  quiet(draws);
  render(new Arrival("a"));
  render(new Arrival("b"));
  render(new Arrival("a"));
  expect(draws).toHaveBeenCalledTimes(1);
  frame();
  expect(came(draws)).toEqual(["everything", ["a", "b"]]);
  // Told once: the next draw names only what came after.
  vi.advanceTimersByTime(SOON_BATCH.ms + 1);
  render(new Arrival("b"));
  frame();
  expect(came(draws)).toEqual(["everything", ["a", "b"], ["b"]]);
});

it("draws everything when anything else asked too, in either order", () => {
  const draws = vi.fn();
  quiet(draws);
  render(new Arrival("a"));
  render(SOON);
  frame();
  vi.advanceTimersByTime(SOON_BATCH.ms + 1);
  render(SOON);
  render(new Arrival("a"));
  frame();
  render(new Arrival("a"));
  render();
  expect(came(draws)).toEqual(["everything", "everything", "everything", "everything"]);
});

it("draws everything after a draw that failed, and for a view that has drawn nothing yet", () => {
  let fail = true;
  const draws = vi.fn(() => { if (fail) throw new Error("mid-draw"); });
  quiet(() => {});
  onRender(draws);
  render(new Arrival("a"));
  expect(frame).toThrow("mid-draw");
  fail = false;
  vi.advanceTimersByTime(SOON_BATCH.ms + 1);
  render(new Arrival("a"));
  frame();
  expect(came(draws)).toEqual(["everything", "everything"]);
});

it("draws what arrives in a hidden window at once, so it isn't all new on the way back", () => {
  const draws = vi.fn();
  quiet(draws);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  render(new Arrival("a"));
  expect(came(draws)).toEqual(["everything", ["a"]]);
  hidden.mockRestore();
  render(new Arrival("a"));
  expect(draws).toHaveBeenCalledTimes(2);
});

it("draws what arrived and still waits when the window is hidden, and nothing when nothing arrived", () => {
  const draws = vi.fn();
  quiet(draws);
  render(new Arrival("a"));
  expect(draws).toHaveBeenCalledTimes(1);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(came(draws)).toEqual(["everything", ["a"]]);
  hidden.mockRestore();
  frame();
  expect(draws).toHaveBeenCalledTimes(2);
});

it("draws a line just saved within a tenth of a second of the last redraw, even with a background one waiting", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const draws = vi.fn();
  onRender(draws);
  render();
  draws.mockClear();
  render(SOON);
  render(new Arrival("a", true));
  vi.advanceTimersByTime(60);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1000);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
});

it("leaves time between redraws for saved lines when each redraw is slow", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const draws = vi.fn(() => void vi.advanceTimersByTime(80));
  onRender(draws);
  render();
  draws.mockClear();
  render(new Arrival("a", true));
  vi.advanceTimersByTime(70);
  frame();
  expect(draws).not.toHaveBeenCalled();
  vi.advanceTimersByTime(20);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
});

it("spaces the redraws for saved lines while the window is hidden, where no frame comes", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const draws = vi.fn();
  onRender(draws);
  render();
  vi.advanceTimersByTime(1000);
  draws.mockClear();
  render(SOON);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    for (let i = 0; i < 10; i++) render(new Arrival("a", true));
    expect(draws).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60);
    expect(draws).toHaveBeenCalledTimes(2);
  } finally {
    hidden.mockRestore();
  }
});
