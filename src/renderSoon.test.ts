// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { onRender, render } from "./app";
import { SOON } from "./renderSoon";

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
  frame();
  onRender(() => {});
});

it("draws a burst of background reads once, at the next frame", () => {
  const draws = vi.fn();
  onRender(draws);
  for (let i = 0; i < 10; i++) render(SOON);
  expect(draws).not.toHaveBeenCalled();
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
});

it("draws at once without SOON, and that draw stands in for a pending one", () => {
  const draws = vi.fn();
  onRender(draws);
  render(SOON);
  render();
  expect(draws).toHaveBeenCalledTimes(1);
  frame();
  expect(draws).toHaveBeenCalledTimes(1);
  render(SOON);
  frame();
  expect(draws).toHaveBeenCalledTimes(2);
});

it("takes only SOON itself as a request to wait: a value passed by .then(render) draws at once", () => {
  const draws = vi.fn();
  onRender(draws);
  render({ soon: true });
  expect(draws).toHaveBeenCalledTimes(1);
});
