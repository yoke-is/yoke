import { open } from "@tauri-apps/plugin-dialog";
import { addProject, setMode } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, validateNewProject } from "../logic";

export function addForm(): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or ssh host" });
  const kitchenText = h("input", { name: "kitchenText", placeholder: "kitchen name (blank = discover)" });
  const kitchenLabel = h("label", {}, "Kitchen", kitchenText);
  const ownTeam = h(
    "p",
    { class: "muted" },
    "This project gets its own Concierge and agents, started in its folder, and its own beads if the folder has none.",
  );
  const errors = h("ul", { class: "errors" });

  const pick = withContext(
    button("Choose…", async () => {
      const dir = await open({ directory: true, multiple: false });
      if (typeof dir === "string") {
        folder.value = dir;
        if (!name.value) name.value = dir.split("/").filter(Boolean).pop() ?? "";
      }
    }),
    controlContext("Pick the new project's folder"),
  );

  const refreshKitchenField = () => {
    const remote = isRemote(host.value);
    kitchenLabel.hidden = !remote;
    ownTeam.hidden = remote;
    pick.disabled = remote;
  };
  host.addEventListener("input", refreshKitchenField);
  refreshKitchenField();

  const form = withContext(
    h(
      "form",
      { class: "add-form" },
      h("label", {}, "Name", name),
      h("label", {}, "Host", host),
      h("label", {}, "Folder", h("span", { class: "row" }, folder, pick)),
      kitchenLabel,
      ownTeam,
      errors,
      h(
        "div",
        { class: "actions" },
        h("button", { type: "submit", class: "btn primary" }, "Add project"),
        button("Cancel", () => setMode({ kind: "view" }), "btn"),
      ),
    ),
    controlContext("Form for adding a project: name, ssh host, folder, and a kitchen for another Mac"),
  );
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = {
      name: name.value,
      folder: folder.value,
      host: host.value.trim() || "local",
      kitchen: isRemote(host.value) ? kitchenText.value : "",
    };
    const errs = validateNewProject(f);
    errors.replaceChildren(...errs.map((e) => h("li", {}, e)));
    if (errs.length) return;
    const err = await addProject(f);
    if (err) errors.replaceChildren(h("li", {}, err.message));
  });
  return form;
}
