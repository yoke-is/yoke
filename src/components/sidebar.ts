import logoUrl from "../assets/yoke-logo.svg";
import { loadProjects, removeProject, renameProject, select, setMode, state } from "../app";
import { controlContext, projectContext, withContext } from "../context";
import { button, h, img } from "../dom";
import { isRemoteAgent, kitchenLabel, type Project } from "../logic";
import { ensureLights, lightOf } from "../statusLights";
import { cachedForm } from "./forms";
import { trashButton } from "./trash";
import { versionLabel } from "./versionLabel";

export function sidebar(): HTMLElement {
  ensureLights();
  const list = h("ul", { class: "projects" });
  // Other Macs' agents are listed under Remote in the agents panel instead.
  for (const p of state.projects.filter((x) => !isRemoteAgent(x))) {
    const current = p.id === state.selected;
    const li = withContext(h("li", {}), projectContext(p, current));
    if (state.mode.kind === "rename" && state.mode.id === p.id) {
      li.append(cachedForm(`rename:${p.id}`, () => renameForm(p)));
    } else {
      const light = lightOf(p);
      // The initial's square carries the status colour.
      const mono = h("span", { class: `mono ${light?.color ?? ""}` }, initial(p.name));
      if (light) {
        mono.setAttribute("title", light.why);
        mono.setAttribute("aria-label", `Status ${light.color}: ${light.why}`);
      }
      const row = button([mono, h("span", { class: "name" }, p.name), h("span", { class: "sub" }, subtitle(p))], () => select(p.id), "proj");
      if (current) row.setAttribute("aria-current", "true");
      li.append(row);
      // A guest's project is the host's: renaming and forgetting it are the host's (D9).
      if (state.role !== "guest") {
        row.setAttribute("title", "Double-click (or F2) to rename");
        row.addEventListener("dblclick", () => setMode({ kind: "rename", id: p.id }));
        row.addEventListener("keydown", (ev) => {
          if (ev.key === "F2") setMode({ kind: "rename", id: p.id });
        });
        li.append(trashButton(`remove:${p.id}`, `Remove ${p.name}`, `Forget ${p.name}? Its folder stays.`, "Forget", () => removeProject(p)));
      }
    }
    list.append(li);
  }
  return h(
    "nav",
    { class: "side", "aria-label": "Projects" },
    img(logoUrl, "lockup", "Yoke"),
    h("h2", {}, "Projects"),
    state.loadError ? h("p", { class: "error" }, state.loadError.message) : null,
    list,
    h("div", { class: "grow" }),
    // Adding projects and Settings (bots, tool paths) are the host's (D9).
    state.role === "guest"
      ? null
      : withContext(button([h("span", {}, "+"), "Add project"], () => setMode({ kind: "add" }), "add"), controlContext("Add a project to Yoke")),
    state.role === "guest"
      ? null
      : withContext(button([h("span", {}, "⚙"), "Settings"], () => setMode({ kind: "settings" }), "add"), controlContext("Open Settings: bots and tool paths")),
    versionLabel(),
  );
}

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

function subtitle(p: Project): string {
  return p.subtitle?.trim() || kitchenLabel(p);
}

/** Name and subtitle in place; Enter saves, Escape leaves both as they were. */
function renameForm(p: Project): HTMLElement {
  const input = h("input", { value: p.name, "aria-label": "Project name" });
  const sub = h("input", { value: p.subtitle ?? "", placeholder: kitchenLabel(p), "aria-label": "Project subtitle" });
  const form = h("form", { class: "rename" }, input, sub, h("button", { type: "submit", hidden: "" }));
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const name = input.value.trim();
    if (name) renameProject(p.id, name, sub.value.trim());
  });
  form.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      setMode({ kind: "view" });
      loadProjects();
    }
  });
  queueMicrotask(() => input.select());
  return form;
}
