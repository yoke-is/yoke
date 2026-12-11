import symbolUrl from "../assets/yoke-symbol.svg";
import { removeProject, selectedProject, setMode, setView, state } from "../app";
import { controlContext, withContext, type View } from "../context";
import { button, h, img } from "../dom";
import { kitchenLabel } from "../logic";

/** Shared by chat and board: rake mark + title, Chat | Board, project actions. */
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
      controlContext(v === "chat" ? "Show the chat with this project's chief of staff" : "Show this project's task board", p),
    );
    b.setAttribute("aria-pressed", String(state.view === v));
    toggle.append(b);
  }

  const confirming = state.mode.kind === "confirm-remove" && state.mode.id === p.id;
  // A guest's project is the host's: leaving is in the thread's facts.
  const actions = state.role === "guest" ? null : h(
    "div",
    { class: "actions" },
    ...(confirming
      ? [
          h("span", { class: "confirm" }, "Forget this project? Its folder stays."),
          withContext(button("Forget", () => removeProject(p), "danger"), controlContext("Confirm: forget this project in Yoke", p)),
          button("Cancel", () => setMode({ kind: "view" })),
        ]
      : [
          withContext(button("Rename", () => setMode({ kind: "rename", id: p.id })), controlContext("Rename this project", p)),
          withContext(button("Remove", () => setMode({ kind: "confirm-remove", id: p.id }), "danger"), controlContext("Forget this project in Yoke (its folder is kept)", p)),
        ]),
  );

  return h(
    "header",
    { class: "bar" },
    img(symbolUrl, "mark"),
    h("h1", {}, p.name),
    h("span", { class: "meta" }, state.role === "guest" ? `Chief of staff: the host's sous${state.joined ? ` · you're ${state.joined.name}, a guest` : ""}` : `Chief of staff: sous of ${kitchenLabel(p)}`),
    h("span", { class: "spacer" }),
    toggle,
    h("span", { class: "spacer" }),
    actions,
  );
}
