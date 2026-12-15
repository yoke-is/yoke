// The share of agents each project gets: a % badge beside each project's name in the sidebar
// (only with two or more projects), and a dialog with one bar split by draggable dividers.
import { call, render, state } from "../app";
import { button, h } from "../dom";
import { isRemoteAgent } from "../logic";
import { type Allocation, type Shares, badgeText, moveDivider, parseAgents, segmentNote, sharesFor } from "../allocationLogic";
import { closeX } from "./closeX";

const KEY = "yoke.allocation";
// Light fills, so the ink % on each segment stays readable.
const FILLS = ["#FFB200", "#9FC5E8", "#B6D7A8", "#F4B6C2", "#C9B6E4", "#F9CB9C", "#A2D9D3", "#D9D2C5"];

let open = false;
/**
 * Room for MORE agents (free memory and idle CPU), so it is a hint, never the total. Null when no
 * Mac answered, undefined before the estimate arrives; `complete` is false when some Macs didn't answer.
 */
let estimate: { agents: number; complete: boolean } | null | undefined;

function projects() {
  return state.projects.filter((p) => !isRemoteAgent(p));
}

function load(): Allocation {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Allocation> | null;
    return { shares: saved?.shares ?? {}, agents: typeof saved?.agents === "number" ? saved.agents : null };
  } catch {
    return { shares: {}, agents: null };
  }
}

function save(a: Allocation) {
  localStorage.setItem(KEY, JSON.stringify(a));
  syncAllocation();
}

let sent = "";
/** Give the host's Mac the split as it stands (the default equal one included), so each
 * project's Concierge starts agents and hands out work within its share. Sends only changes. */
export function syncAllocation() {
  if (state.role === "guest" || !state.projects.length) return;
  const next = JSON.stringify({ shares: currentShares(), agents: load().agents });
  if (next === sent) return;
  sent = next;
  call("set_allocation", { allocation: JSON.parse(next) }).catch(() => (sent = ""));
}

/** Every listed project's share, in sidebar order. */
export function currentShares(): Shares {
  return sharesFor(projects().map((p) => p.id), load().shares);
}

/** The badge after a project's name, or null with fewer than two projects. */
export function allocationBadge(id: string): HTMLElement | null {
  if (projects().length < 2) return null;
  const share = currentShares()[id] ?? 0;
  const name = projects().find((p) => p.id === id)?.name ?? "";
  const b = button(badgeText(share), () => openAllocation(), "alloc-badge");
  b.setAttribute("aria-label", `${name}: ${share}% of agents. Change the split`);
  b.setAttribute("title", "Share of agents. Click to change the split");
  return b;
}

export function openAllocation() {
  open = true;
  // Load changes, so ask again on every open; the last answer shows until this one arrives.
  call<{ agents: number | null; complete?: boolean }>("capacity_estimate")
    .then((r) => {
      const complete = r?.complete !== false;
      const agents = typeof r?.agents === "number" ? r.agents : null;
      estimate = agents === null || (agents === 0 && !complete) ? null : { agents, complete };
    })
    .catch(() => (estimate = null))
    .finally(render);
  render();
}

export function closeAllocation() {
  if (!open) return;
  open = false;
  render();
}

document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && open) {
      e.preventDefault();
      closeAllocation();
    }
  },
  true,
);

export function allocationOverlay(): HTMLElement | null {
  if (!open || projects().length < 2) return (open = false), null;
  const body = h("div", { class: "alloc-body" });
  const dialog = h(
    "div",
    { class: "whats-new dialog alloc", role: "dialog", "aria-modal": "true", "aria-label": "Split agents across projects" },
    closeX(closeAllocation),
    h("h2", {}, "Split agents across projects"),
    body,
  );
  const scrim = h("div", { class: "whats-new-scrim" }, dialog);
  scrim.addEventListener("click", (e) => e.target === scrim && closeAllocation());
  draw(body);
  return scrim;
}

function draw(body: HTMLElement) {
  const list = projects();
  const ids = list.map((p) => p.id);
  const saved = load();
  const shares = sharesFor(ids, saved.shares);
  const total = saved.agents;
  const set = (next: Shares) => {
    save({ ...load(), shares: next });
    draw(body);
  };

  const bar = h("div", { class: "alloc-bar" });
  list.forEach((p, i) => {
    const share = shares[p.id];
    const seg = h("div", { class: "alloc-seg", style: `flex-basis: ${share}%; background: ${FILLS[i % FILLS.length]}` }, share >= 8 ? `${share}%` : "");
    seg.setAttribute("title", `${p.name}: ${share}%`);
    bar.append(seg);
    if (i < list.length - 1) bar.append(divider(ids, shares, i, list[i].name, list[i + 1].name, set));
  });

  const legend = h(
    "ul",
    { class: "alloc-legend" },
    ...list.map((p, i) =>
      h(
        "li",
        {},
        h("span", { class: "alloc-swatch", style: `background: ${FILLS[i % FILLS.length]}` }),
        h("span", { class: "alloc-name" }, p.name),
        h("b", {}, `${shares[p.id]}%`),
        h("span", { class: "alloc-note" }, segmentNote(shares[p.id], total)),
      ),
    ),
  );

  const input = h("input", {
    class: "alloc-total",
    inputmode: "numeric",
    "aria-label": "Agents your Macs can run at once",
    value: saved.agents === null ? "" : String(saved.agents),
  }) as HTMLInputElement;
  const said = h("span", { class: "muted" }, totalHint(saved.agents, estimate));
  input.addEventListener("change", () => {
    const n = parseAgents(input.value);
    if (n === "invalid") {
      said.textContent = "A whole number from 1 to 500.";
      return;
    }
    save({ ...load(), agents: n });
    draw(body);
  });

  body.replaceChildren(
    h("p", { class: "muted" }, "Drag a divider to give a project more or less of the agents. The bar is always 100%."),
    bar,
    legend,
    h("label", { class: "alloc-total-row" }, "Agents your Macs can run at once ", input, " ", said),
    h(
      "p",
      { class: "alloc-pending" },
      "Once you type how many agents your Macs can run, Yoke tells each project's Concierge to keep within about its share of them. A project with nothing for its agents to do lends its share to the others until it has work again. 0% pauses a project.",
    ),
  );
}

function totalHint(typed: number | null, est: typeof estimate): string {
  if (est === undefined) return "Estimating…";
  if (est === null) return typed !== null ? "Your number." : "Yoke couldn't estimate this; type a number.";
  const room = `Yoke estimates room for about ${est.agents} more agent${est.agents === 1 ? "" : "s"}${est.complete ? "" : " on the Macs that answered"}.`;
  return typed !== null ? `Your number. ${room}` : `${room} Type how many your Macs can run at once.`;
}

function divider(ids: string[], shares: Shares, i: number, left: string, right: string, set: (s: Shares) => void): HTMLElement {
  const at = ids.slice(0, i + 1).reduce((n, id) => n + shares[id], 0);
  const d = h("div", {
    class: "alloc-divider",
    role: "separator",
    tabindex: "0",
    "aria-orientation": "vertical",
    "aria-valuemin": "0",
    "aria-valuemax": "100",
    "aria-valuenow": String(at),
    "aria-label": `Between ${left} and ${right}`,
  });
  d.dataset.i = String(i);
  // Redraws replace the bar and this divider, so the drag listens on the window and measures
  // whichever bar is showing; every move starts from the split as it was when the drag began.
  d.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const move = (ev: PointerEvent) => {
      const r = document.querySelector(".alloc-bar")?.getBoundingClientRect();
      if (r && r.width > 0) set(moveDivider(ids, shares, i, ((ev.clientX - r.left) / r.width) * 100));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      render();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up, { once: true });
  });
  d.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!step) return;
    e.preventDefault();
    set(moveDivider(ids, shares, i, at + step * (e.shiftKey ? 5 : 1)));
    render();
    (document.querySelector(`.alloc-divider[data-i="${i}"]`) as HTMLElement | null)?.focus();
  });
  return d;
}
