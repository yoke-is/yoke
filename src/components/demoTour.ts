// One authored note at a time, anchored to a measured point in the captured image.
import { h } from "../dom";
import { closeX } from "./closeX";
import type { FeatureStep } from "./releaseCaptures";

export function demoTour(stage: HTMLElement, image: HTMLElement, steps: readonly FeatureStep[], close: () => void) {
  const target = h("span", { class: "demo-target", "aria-hidden": "true" });
  const imageRegion = h("div", { class: "demo-image-region" }, image, target);
  const note = h("p", { class: "demo-step-note", "aria-live": "polite", "aria-atomic": "true" });
  const count = h("span", { class: "demo-step-count" });
  const back = h("button", { type: "button", "aria-label": "Back, previous step" }, "← Back");
  const next = h("button", { type: "button", "aria-label": "Next, next step" }, "Next →");
  const x = closeX(close);
  const card = h("aside", { class: "demo-tour-card", "aria-label": "Feature walkthrough" }, x, note, h("div", { class: "demo-step-controls" }, back, count, next));
  const line = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  line.setAttribute("class", "demo-callout-line");
  line.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(line.namespaceURI, "path");
  line.append(path);
  stage.replaceChildren(imageRegion, line, card);
  stage.classList.add("guided-stage");
  let index = 0;
  let frame = 0;
  function point() {
    if (!stage.isConnected) return;
    const host = stage.getBoundingClientRect(), to = target.getBoundingClientRect(), from = card.getBoundingClientRect();
    const region = imageRegion.getBoundingClientRect();
    const imageY = to.top + to.height / 2 - region.top;
    stage.classList.toggle("room-for-note", from.height + 16 > Math.max(imageY, region.height - imageY));
    if (!host.width || !host.height) return;
    const tx = to.left + to.width / 2 - host.left, ty = to.top + to.height / 2 - host.top;
    const x = Math.max(from.left + 12, Math.min(to.left + to.width / 2, from.right - 12)) - host.left;
    const y = (to.top < from.top ? from.top : from.bottom) - host.top;
    line.setAttribute("viewBox", `0 0 ${host.width} ${host.height}`);
    path.setAttribute("d", `M ${x} ${y} L ${tx} ${ty}`);
  }
  function draw() {
    const step = steps[index];
    note.textContent = step.text;
    count.textContent = `${index + 1} of ${steps.length}`;
    target.style.left = `${step.target.x}%`;
    target.style.top = `${step.target.y}%`;
    card.style.setProperty("--point-x", `${step.target.x}%`);
    card.classList.toggle("note-above", step.target.y > 50);
    back.disabled = index === 0;
    next.disabled = index === steps.length - 1;
    if (document.activeElement === back && back.disabled) next.focus();
    if (document.activeElement === next && next.disabled) back.focus();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(point);
  }
  back.addEventListener("click", () => { if (index > 0) { index -= 1; draw(); } });
  next.addEventListener("click", () => { if (index < steps.length - 1) { index += 1; draw(); } });
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(point);
  observer?.observe(stage);
  observer?.observe(card);
  window.addEventListener("resize", point);
  draw();
  return { focus: () => x.focus(), dispose: () => { observer?.disconnect(); window.removeEventListener("resize", point); cancelAnimationFrame(frame); } };
}
