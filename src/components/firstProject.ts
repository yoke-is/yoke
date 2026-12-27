/** The last step of setup: the first project, in a folder Yoke makes for it or in one the person has. */
import { open } from "@tauri-apps/plugin-dialog";
import { button, focusKeyed, h } from "../dom";

/** `add` gets the project's name and its folder, which is empty for a new one. `ready` is asked before
 *  the folder window opens, so nobody picks a folder that then can't be used. */
export function firstProject(add: (name: string, folder: string) => void, ready: () => boolean) {
  const name = focusKeyed(h("input", { name: "project-name", placeholder: "What are you working on?", autocomplete: "off" }), "first-project-name");
  const create = focusKeyed(h("button", { type: "submit", class: "btn primary" }, "Create project"), "first-project-create");
  const existing = focusKeyed(button("Use a folder I already have…", async () => {
    if (!ready()) return;
    const folder = await open({ directory: true, multiple: false });
    if (typeof folder !== "string" || !element.isConnected) return;
    add(name.value.trim() || (folder.split("/").filter(Boolean).pop() ?? ""), folder);
  }, "link first-project-folder"), "first-project-folder");
  const element = h("form", { class: "first-project" },
    h("label", {}, "Name your first project", name),
    h("p", { class: "note" }, "Yoke makes a new folder for it, in Projects in your home folder. Its agents work there."),
    create,
    h("div", { class: "first-project-existing" },
      existing,
      h("p", { class: "note" }, "Pick this if your work is already in a folder on this Mac: agents can read, change and run anything in it, its Claude settings included, so choose only a folder you trust.")));
  element.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!create.disabled) add(name.value.trim(), "");
  });
  return {
    element,
    /** Nothing can be sent while something runs; `adding` when that is this project. */
    busy(on: boolean, adding: boolean) {
      name.readOnly = on;
      create.disabled = existing.disabled = on;
      create.textContent = adding ? "Creating…" : "Create project";
      element.setAttribute("aria-busy", String(adding));
    },
  };
}
