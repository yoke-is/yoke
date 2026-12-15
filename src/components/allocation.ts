// The share of agents each project gets: a % badge beside each project's name in the sidebar
// (only with two or more projects), and a dialog with one bar split by draggable dividers.
import { call, render, state } from "../app";
import { button, h } from "../dom";
import { isRemoteAgent } from "../logic";
import { type Allocation, type Shares, badgeText, moveDivider, parseShare, placeLabels, segmentText, setShare, sharesFor } from "../allocationLogic";
import { closeX } from "./closeX";

const KEY = "yoke.allocation";
// Light fills, so the ink % on each segment stays readable.
const FILLS = ["#FFB200", "#9FC5E8", "#B6D7A8", "#F4B6C2", "#C9B6E4", "#F9CB9C", "#A2D9D3", "#D9D2C5"];

let open = false;
/** How many agents this Mac can run at once, as Yoke estimates it from its cores and memory:
 * undefined before the estimate arrives, null when it couldn't be read. */
let total: number | null | undefined;
/** The project whose share is being typed in place of its percent, and what's typed so far
 * (the window redraws while it's typed). */
let typing: string | null = null;
let draft = "";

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
  call<{ total?: number | null }>("capacity_estimate")
    .then(
      (r) => (typeof r?.total === "number" && r.total > 0 ? r.total : null),
      () => null,
    )
    .then((t) => {
      total = t;
      // The Concierges keep within their share of this total; with none, within their share.
      if (load().agents !== t) save({ ...load(), agents: t });
    })
    .finally(render);
  render();
}

export function closeAllocation() {
  if (!open) return;
  open = false;
  typing = null;
  render();
}

document.addEventListener(
  "keydown",
  (e) => {
    // Escape in a typed share only stops the typing.
    if (e.key === "Escape" && open && !(e.target as Element | null)?.closest?.(".alloc-type")) {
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

/** The bar's width as laid out, or, where nothing is laid out (tests), the dialog's
 *  (`.dialog.alloc`) less its side padding. */
function barWidth(bar: HTMLElement): number {
  return bar.getBoundingClientRect().width || Math.min(560, window.innerWidth - 48) - 44;
}

// Labels are placed for the bar's width, so a window that changes size places them again.
window.addEventListener("resize", () => open && render());

/** How wide `text` is in the segment's font, in px, measured off-screen in the page. */
function textWidth(text: string, bold: boolean): number {
  const m = h("span", { class: `alloc-measure${bold ? " alloc-name" : ""}` }, text);
  document.body.append(m);
  const width = m.getBoundingClientRect().width;
  m.remove();
  return width || text.length * 7;
}

function draw(body: HTMLElement) {
  const list = projects();
  const ids = list.map((p) => p.id);
  const shares = sharesFor(ids, load().shares);
  const count = total ?? null;
  const set = (next: Shares) => {
    save({ ...load(), shares: next });
    draw(body);
  };

  const label = (p: (typeof list)[number]) => {
    const share = shares[p.id];
    const value =
      typing === p.id
        ? shareInput(p.name, share, (n) => {
            typing = null;
            draft = "";
            if (n === null) draw(body);
            else set(setShare(ids, shares, p.id, n));
          })
        : button(segmentText(share, count), () => {
            typing = p.id;
            draft = String(share);
            draw(body);
            (body.querySelector(".alloc-type") as HTMLInputElement | null)?.select();
          }, "alloc-value");
    if (value instanceof HTMLButtonElement) value.setAttribute("aria-label", `${p.name}: ${share}%. Type a share`);
    return [h("span", { class: "alloc-name" }, p.name), value];
  };

  const segs = list.map((p, i) => h("div", { class: "alloc-seg", style: `flex-basis: ${shares[p.id]}%; background: ${FILLS[i % FILLS.length]}` }));
  const bar = h("div", { class: "alloc-bar" }, ...segs.flatMap((seg, i) => (i < list.length - 1 ? [seg, divider(ids, shares, i, list[i].name, list[i + 1].name, set)] : [seg])));
  const under = h("div", { class: "alloc-under" });
  body.replaceChildren(...(total === null ? [] : [h("p", { class: "alloc-capacity" }, `Your Mac can run ~${total ?? "…"} agents at once`)]), bar, under);
  const width = barWidth(bar);
  // Room for the text (the value's button pads it 2px a side) and, under the bar, the dot and
  // gap beside it (13px), with a few px to spare.
  const places = placeLabels(
    list.map((p) => {
      const inner = Math.max(textWidth(p.name, true), textWidth(segmentText(shares[p.id], count), false) + 4) + 3;
      return { share: shares[p.id], inner, need: inner + 13 };
    }),
    width,
  );
  list.forEach((p, i) => {
    const fill = FILLS[i % FILLS.length];
    const at = places[i];
    if (at.inside) segs[i].append(...label(p));
    else under.append(h("div", { class: "alloc-label", style: `left: ${at.left}px; top: ${at.row * 34}px` }, h("span", { class: "alloc-dot", style: `background: ${fill}` }), h("span", { class: "alloc-text" }, ...label(p))));
  });
  const rows = places.reduce((n, at) => (at.inside ? n : Math.max(n, at.row + 1)), 0);
  under.style.height = `${rows * 34}px`;
  const typed = body.querySelector(".alloc-type") as HTMLInputElement | null;
  if (typed && document.activeElement !== typed) {
    typed.focus();
    typed.setSelectionRange(typed.value.length, typed.value.length);
  }
}

/** A share typed in place of the percent: Enter or leaving it sets it, Escape keeps the old one. */
function shareInput(name: string, share: number, done: (n: number | null) => void): HTMLInputElement {
  const input = h("input", { class: "alloc-type", inputmode: "numeric", value: draft || String(share), "aria-label": `${name}'s share, in percent` }) as HTMLInputElement;
  input.addEventListener("input", () => (draft = input.value));
  let finished = false;
  const finish = (n: number | null) => {
    if (finished) return;
    finished = true;
    done(n);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(parseShare(input.value));
    else if (e.key === "Escape") {
      e.preventDefault();
      finish(null);
    }
  });
  // A redraw replaces the box while it's typed in; only leaving it on purpose sets the share.
  input.addEventListener("blur", () => input.isConnected && finish(parseShare(input.value)));
  return input;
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
  }, h("span", { class: "alloc-pull" }), h("span", { class: "alloc-tab" }));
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
