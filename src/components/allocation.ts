// The share of agents each project gets: a % badge beside each project's name in the sidebar
// (only with two or more projects), and a dialog with one bar split by draggable dividers. The
// agent total is the Macs' estimated capacity, so the dialog asks nothing but the split.
import { call, render } from "../app";
import { SOON } from "../renderSoon";
import { button, h } from "../dom";
import { isRemoteAgent } from "../logic";
import { type Allocation, type CapacityAnswer, type Shares, badgeText, moveDivider, nextCapacity, parseShare, placeLabels, setShare, shareText, sharesFor } from "../allocationLogic";
import { closeX } from "./closeX";
import { ownProjects } from "../role";

const KEY = "yoke.allocation";
// Light fills, so the ink % on each segment stays readable.
const FILLS = ["#FFB200", "#9FC5E8", "#B6D7A8", "#F4B6C2", "#C9B6E4", "#F9CB9C", "#A2D9D3", "#D9D2C5"];

let open = false;
/** The dialog while it's open, kept between renders so a share being typed survives them. */
let shown: { scrim: HTMLElement; body: HTMLElement } | null = null;
/** The project whose share is being typed. */
let editing: string | null = null;
/** Capacity requests made so far; an answer to an older one is dropped. */
let asks = 0;
/** Saves the share being typed, if any; set while a field is open. */
let commitOpen: (() => void) | null = null;

function projects() {
  return ownProjects().filter((p) => !isRemoteAgent(p));
}

function load(): Allocation {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Allocation> | null;
    return {
      shares: saved?.shares ?? {},
      hosts: saved?.hosts,
      agents: typeof saved?.agents === "number" ? saved.agents : null,
      ...(Number.isInteger(saved?.macs) && saved!.macs! >= 1 ? { macs: saved!.macs } : {}),
    };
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
  if (!ownProjects().length) return;
  const next = JSON.stringify({ shares: currentShares(), agents: load().agents });
  if (next === sent) return;
  sent = next;
  call("set_allocation", { allocation: JSON.parse(next) }).catch(() => (sent = ""));
}

/** Every listed project's share, in sidebar order. */
export function currentShares(): Shares {
  return sharesFor(projects().map((p) => p.id), load().shares);
}

/** The badge after a project's name, or null with fewer than two projects to split agents between
 *  and on the one this Mac joined, whose agents aren't its to split. */
/** The project's share of agents as the badge words it, or null where no badge shows. */
export function shareLabel(id: string): string | null {
  if (!projects().some((x) => x.id === id) || projects().length < 2) return null;
  return `${badgeText(currentShares()[id] ?? 0)} of agents`;
}

export function allocationBadge(id: string): HTMLElement | null {
  const p = projects().find((x) => x.id === id);
  if (!p || projects().length < 2) return null;
  const share = currentShares()[id] ?? 0;
  const b = button(badgeText(share), () => openAllocation(), "alloc-badge");
  b.setAttribute("aria-label", `${p.name}: ${share}% of agents. Change the split`);
  b.setAttribute("title", "Share of agents. Click to change the split");
  return b;
}

export function openAllocation() {
  open = true;
  // Ask again on every open: Macs come and go. The last estimate shows until this one arrives;
  // only the newest request's answer counts, so if that one fails the saved total stays even
  // when an older request succeeds.
  const asked = ++asks;
  call<CapacityAnswer>("capacity_estimate")
    .then((r) => {
      const next = asked === asks ? nextCapacity(load(), r) : null;
      if (next) save({ ...load(), ...next });
    })
    .catch(() => {})
    .finally(render);
  render();
}

export function closeAllocation() {
  if (!open) return;
  open = false;
  editing = null;
  commitOpen = null;
  render();
}

// Which labels fit depends on the dialog's width, which follows the window's.
window.addEventListener("resize", () => open && render(SOON));

document.addEventListener(
  "keydown",
  (e) => {
    // Escape in a share being typed cancels the typing, not the dialog.
    if (e.key === "Escape" && open && !editing) {
      e.preventDefault();
      closeAllocation();
    }
  },
  true,
);

export function allocationOverlay(): HTMLElement | null {
  if (!open || projects().length < 2) {
    shown = null;
    editing = null;
    return (open = false), null;
  }
  if (!shown) {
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
    shown = { scrim, body };
  }
  // An edit whose project is gone is dropped.
  if (editing && !projects().some((p) => p.id === editing)) editing = null;
  if (!editing) draw(shown.body);
  return shown.scrim;
}

// Text widths for fitting and placing labels before layout, measured in headless Chrome: 12px
// semibold runs about 6.4px a character and the 11px second line about 5.6px.
const CHAR_PX = 6.6;
const SMALL_PX = 5.8;
const PAD_PX = 8;
// The dialog's width and side padding, as styles.css sets them for .dialog.alloc and .whats-new.
const barPx = () => Math.max(120, Math.min(640, window.innerWidth - 48) - 44);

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
  const px = barPx();
  const fits = (share: number, text: string, perChar = CHAR_PX, pad = PAD_PX) => (share / 100) * px >= text.length * perChar + pad;

  const bar = h("div", { class: "alloc-bar" });
  const labels: { center: number; width: number; el: HTMLElement }[] = [];
  let at = 0;
  list.forEach((p, i) => {
    const share = shares[p.id];
    const { percent, agents } = shareText(share, total);
    // As much as fits goes in the segment, on one line or two, and the rest after the name below it.
    const count = agents.slice(2, -1);
    const inside = fits(share, percent + agents)
      ? "all"
      : fits(share, percent) && (!count || fits(share, count, SMALL_PX, PAD_PX / 2))
        ? "stacked"
        : fits(share, percent)
          ? "percent"
          : "none";
    const seg = h("div", { class: "alloc-seg", style: `flex-basis: ${share}%; background: ${FILLS[i % FILLS.length]}` });
    seg.setAttribute("title", `${p.name}: ${percent}${agents}`);
    if (inside !== "none") seg.append(pct(body, p.id, p.name, share));
    if (inside === "all") seg.append(agents);
    if (inside === "stacked" && count) seg.append(h("small", {}, count));
    bar.append(seg);
    if (i < list.length - 1) bar.append(divider(ids, shares, i, list[i].name, list[i + 1].name, set));
    const tail = inside === "all" || inside === "stacked" ? "" : inside === "percent" ? agents : null;
    const el = h("span", { class: "alloc-name" }, p.name, tail === null ? " " : "", tail === null ? pct(body, p.id, p.name, share) : "", tail ?? agents);
    const chars = p.name.length + (tail === null ? 1 + percent.length + agents.length : tail.length);
    labels.push({ center: at + share / 2, width: Math.min(100, ((chars * CHAR_PX) / px) * 100), el });
    at += share;
  });

  const places = placeLabels(labels);
  const rows = Math.max(1, ...places.map((p) => p.row + 1));
  const names = h("div", { class: "alloc-names", style: `height: ${rows * 18}px` });
  labels.forEach(({ center, el }, i) => {
    const { left, row } = places[i];
    el.style.cssText = `left: ${left}%; top: ${row * 18}px`;
    // A name that dropped a row points back up at its segment.
    if (row > 0) names.append(h("i", { class: "alloc-tick", style: `left: ${center}%; height: ${row * 18 + 20}px` }));
    names.append(el);
  });

  body.replaceChildren(
    h("p", { class: "alloc-capacity" }, total === null ? "" : `Your Mac${(saved.macs ?? 1) > 1 ? "s" : ""} can run ~${total} agents at once`),
    h("div", { class: "alloc-track" }, bar, names),
  );
}

/** A share's percent: click it to type a number instead of dragging. */
function pct(body: HTMLElement, id: string, name: string, share: number): HTMLElement {
  if (editing !== id) {
    const start = () => {
      commitOpen?.();
      editing = id;
      draw(body);
      const input = body.querySelector<HTMLInputElement>(".alloc-edit");
      input?.focus();
      input?.select();
    };
    const b = button(`${share}%`, start, "alloc-pct");
    // Starting on press, not click: pressing here blurs any field being typed, and that commit
    // redraws the bar, so the release would land on a button that's gone. Keyboard uses click.
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      start();
    });
    b.setAttribute("aria-label", `${name}: ${share}%. Type a share`);
    b.dataset.id = id;
    return b;
  }
  const input = h("input", { class: "alloc-edit", inputmode: "numeric", value: String(share), "aria-label": `${name}'s share, 0 to 100` }) as HTMLInputElement;
  // Commits against the split as it is now, not as it was when the edit began.
  const done = (keep: boolean) => {
    if (editing !== id) return;
    editing = null;
    commitOpen = null;
    const n = keep ? parseShare(input.value) : null;
    const now = projects().map((p) => p.id);
    if (n !== null && now.includes(id)) save({ ...load(), shares: setShare(now, sharesFor(now, load().shares), id, n) });
    draw(body);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === "Escape") {
      e.preventDefault();
      done(e.key === "Enter");
      [...body.querySelectorAll<HTMLElement>(".alloc-pct")].find((b) => b.dataset.id === id)?.focus();
    }
  });
  // A render can take the field out of the page for a moment; only a real blur commits.
  input.addEventListener("blur", () => input.isConnected && done(true));
  commitOpen = () => done(true);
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
  }, h("i", { class: "alloc-tab" }));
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
