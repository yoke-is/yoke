import { open } from "@tauri-apps/plugin-dialog";
import { addProject, call, setMode, type KitchenInfo } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isRemote, validateNewProject, type UiError } from "../logic";

export function addForm(): HTMLElement {
  const name = h("input", { name: "name", placeholder: "Project name" });
  const folder = h("input", { name: "folder", placeholder: "/path/to/project" });
  const host = h("input", { name: "host", value: "local", placeholder: "local or ssh host" });
  const kitchen = h("select", { name: "kitchen" });
  const kitchenText = h("input", { name: "kitchenText", placeholder: "kitchen name (blank = discover)" });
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

  const refreshKitchenField = async () => {
    const remote = isRemote(host.value);
    kitchen.hidden = remote;
    kitchenText.hidden = !remote;
    pick.disabled = remote;
    if (remote) return;
    kitchen.replaceChildren(h("option", { value: "" }, "loading kitchens…"));
    try {
      const ks = await call<KitchenInfo[]>("list_kitchens", { host: "local" });
      kitchen.replaceChildren(
        h("option", { value: "" }, ks.length ? "Choose a kitchen" : "No kitchens on this Mac"),
        ...ks.map((k) => h("option", { value: k.name }, `${k.name}${k.running ? "" : " (not running)"}`)),
      );
    } catch (e) {
      kitchen.replaceChildren(h("option", { value: "" }, `can't list kitchens: ${(e as UiError).message}`));
    }
  };
  host.addEventListener("change", refreshKitchenField);
  queueMicrotask(refreshKitchenField);

  const form = withContext(
    h(
      "form",
      { class: "add-form" },
      h("label", {}, "Name", name),
      h("label", {}, "Host", host),
      h("label", {}, "Folder", h("span", { class: "row" }, folder, pick)),
      h("label", {}, "Kitchen", kitchen, kitchenText),
      errors,
      h(
        "div",
        { class: "actions" },
        h("button", { type: "submit", class: "btn primary" }, "Add project"),
        button("Cancel", () => setMode({ kind: "view" }), "btn"),
      ),
    ),
    controlContext("Form for adding a project: name, ssh host, folder and kitchen"),
  );
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = {
      name: name.value,
      folder: folder.value,
      host: host.value.trim() || "local",
      kitchen: isRemote(host.value) ? kitchenText.value : kitchen.value,
    };
    const errs = validateNewProject(f);
    errors.replaceChildren(...errs.map((e) => h("li", {}, e)));
    if (errs.length) return;
    const err = await addProject(f);
    if (err) errors.replaceChildren(h("li", {}, err.message));
  });
  return form;
}
