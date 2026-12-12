// The Kitchens view: one card per kitchen, the concierge's first. Read when opened and
// every few seconds while it stays open.
import { call, render, select, setMode, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { problemDetail, type UiError } from "../logic";
import { cardWords, type KitchenCard } from "../kitchensLogic";

const EVERY_MS = 10_000;
let cards: KitchenCard[] | null = null;
let problem: string | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
/** The session whose read is on its way, if any; a reopened view doesn't wait on an old one. */
let reading: number | null = null;
/** Bumped on leaving the view, so a read still on its way is dropped. */
let session = 0;

async function read() {
  if (reading === session) return;
  const mine = session;
  reading = mine;
  try {
    const next = await call<KitchenCard[]>("kitchens_overview");
    if (mine !== session) return;
    // An unchanged read leaves the page as it is, keeping hover, focus and scroll.
    const same = problem === null && JSON.stringify(next) === JSON.stringify(cards);
    cards = next;
    problem = null;
    if (same) return;
  } catch (e) {
    if (mine !== session) return;
    // No old counts under a failed read: the view says it couldn't read them.
    cards = null;
    problem = (e as UiError).message;
  } finally {
    if (reading === mine) reading = null;
  }
  if (state.mode.kind === "kitchens") render();
  else stopKitchens();
}

/** Stop reading kitchens; the view calls this itself once it's left. */
export function stopKitchens() {
  if (timer) clearInterval(timer);
  timer = null;
  session++;
  // Reopened, the view reads afresh instead of showing old counts.
  cards = null;
  problem = null;
}

function open(c: KitchenCard) {
  const p = c.projects[0];
  if (!p) return;
  setMode({ kind: "view" });
  select(p.id);
}

function cardView(c: KitchenCard): HTMLElement {
  const w = cardWords(c);
  const body = [
    h("span", { class: "k-head" }, h("span", { class: `k-dot ${w.tone}`, "aria-hidden": "true" }), h("strong", {}, w.title), c.concierge ? h("span", { class: "k-tag" }, "Concierge kitchen") : null),
    h("span", { class: "k-place" }, w.place),
    h("span", { class: `k-state ${w.tone}` }, w.state),
    w.agents ? h("span", {}, w.agents) : null,
    w.reports ? h("span", { class: c.unread ? "k-unread" : "" }, w.reports) : null,
    // Only the reason a host is out of reach, in the app's words; never a raw error.
    c.reach === "unreachable" && c.problem ? h("span", { class: "k-problem" }, problemDetail(c.host, c.problem)) : null,
  ];
  if (!c.projects.length) return h("li", { class: "k-card" }, ...body);
  return h("li", {}, withContext(button(body, () => open(c), "k-card"), controlContext(`Open ${w.title}`)));
}

export function kitchensView(): HTMLElement {
  if (!timer) {
    void read();
    timer = setInterval(() => void read(), EVERY_MS);
  }
  const list =
    cards === null
      ? h("p", { class: "muted" }, problem ? `Kitchens couldn't be read: ${problem}` : "Reading kitchens…")
      : h("ul", { class: "k-cards" }, ...cards.map(cardView));
  return h(
    "div",
    { class: "kitchens" },
    h("div", { class: "k-top" }, h("h2", {}, "Kitchens"), button("Done", () => (stopKitchens(), setMode({ kind: "view" })), "btn")),
    h("p", { class: "muted" }, "Each project's Concierge and agents. The Concierge kitchen hands work to the others."),
    list,
  );
}
