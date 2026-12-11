import logoUrl from "../assets/yoke-logo.svg";
import { loadProjects, renameProject, select, setMode, state } from "../app";
import { controlContext, projectContext, withContext } from "../context";
import { button, h, img } from "../dom";
import { kitchenLabel, type Project } from "../logic";
import { ensureLights, lightOf } from "../statusLights";
import { cachedForm } from "./forms";
import { versionLabel } from "./versionLabel";

export function sidebar(): HTMLElement {
  ensureLights();
  const list = h("ul", { class: "projects" });
  for (const p of state.projects) {
    const current = p.id === state.selected;
    const li = withContext(h("li", {}), projectContext(p, current));
    if (state.mode.kind === "rename" && state.mode.id === p.id) {
      li.append(cachedForm(`rename:${p.id}`, () => renameForm(p)));
    } else {
      const light = lightOf(p);
      const row = button(
        [
          h("span", { class: "mono" }, initial(p.name)),
          h("span", { class: "name" }, p.name),
          h("span", { class: "sub" }, kitchenLabel(p)),
          light ? h("span", { class: `light ${light.color}`, title: light.why, role: "img", "aria-label": `Status ${light.color}: ${light.why}` }) : null,
        ],
        () => select(p.id),
        "proj",
      );
      if (current) row.setAttribute("aria-current", "true");
      li.append(row);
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

function renameForm(p: Project): HTMLElement {
  const input = h("input", { value: p.name, "aria-label": "Project name" });
  const form = h("form", { class: "rename" }, input);
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const name = input.value.trim();
    if (name) renameProject(p.id, name);
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      setMode({ kind: "view" });
      loadProjects();
    }
  });
  queueMicrotask(() => input.select());
  return form;
}
