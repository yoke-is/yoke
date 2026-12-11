import symbolUrl from "../assets/yoke-symbol.svg";
import { selectedProject, setView, state } from "../app";
import { controlContext, withContext, type View } from "../context";
import { button, h, img } from "../dom";
import { conciergeName } from "../agentLogic";
import { kitchenLabel } from "../logic";

/** Shared by chat and board: rake mark + title, Chat | Board. */
export function toolbar(): HTMLElement {
  const p = selectedProject();
  if (state.mode.kind === "add" || state.mode.kind === "settings") {
    return h("header", { class: "bar" }, img(symbolUrl, "mark"), h("h1", {}, state.mode.kind === "add" ? "Add a project" : "Settings"));
  }
  if (!p) return h("header", { class: "bar" }, img(symbolUrl, "mark"), h("h1", {}, "Yoke"));

  const toggle = h("div", { class: "modes", role: "group", "aria-label": "View" });
  for (const v of ["chat", "board"] as View[]) {
    const b = withContext(
      button(v === "chat" ? "Chat" : "Board", () => setView(v)),
      controlContext(v === "chat" ? `Show the chat with ${conciergeName(p)}` : "Show this project's task board", p),
    );
    b.setAttribute("aria-pressed", String(state.view === v));
    toggle.append(b);
  }

  return h(
    "header",
    { class: "bar" },
    img(symbolUrl, "mark"),
    h("h1", {}, p.name),
    h("span", { class: "meta" }, state.role === "guest" ? `The host's ${conciergeName(p)}${state.joined ? ` · you're ${state.joined.name}, a guest` : ""}` : `${conciergeName(p)} · ${kitchenLabel(p)}`),
    h("span", { class: "spacer" }),
    toggle,
    h("span", { class: "spacer" }),
  );
}
