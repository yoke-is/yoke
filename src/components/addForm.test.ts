// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

let finish: (err: unknown) => void = () => {};
const app = { addProject: vi.fn(() => new Promise((r) => (finish = r))), setMode: vi.fn() };
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

it("shows it's working while the project is prepared, and adds it once", async () => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  form.querySelector<HTMLInputElement>("[name=name]")!.value = "Sparkle";
  form.querySelector<HTMLInputElement>("[name=folder]")!.value = "/Users/me/sparkle";
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
  form.requestSubmit();
  expect(submit.disabled).toBe(true);
  expect(submit.textContent).toBe("Adding…");
  expect(form.getAttribute("aria-busy")).toBe("true");
  form.requestSubmit();
  expect(app.addProject).toHaveBeenCalledTimes(1);
  finish({ message: "Could not prepare this project's swarm." });
  await new Promise((r) => setTimeout(r, 0));
  expect(submit.disabled).toBe(false);
  expect(submit.textContent).toBe("Add project");
  expect(form.getAttribute("aria-busy")).toBe("false");
  expect(form.querySelector(".errors")?.textContent).toBe("Could not prepare this project's swarm.");
});

it("can't be edited or cancelled while adding, and keeps Choose… off for another Mac after a failed add", async () => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  const field = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
  const button = (label: string) => [...form.querySelectorAll("button")].find((b) => b.textContent === label)!;
  field("name").value = "Sparkle";
  field("folder").value = "/Users/me/sparkle";
  field("host").value = "imac";
  field("host").dispatchEvent(new Event("input"));
  form.requestSubmit();
  expect(["name", "folder", "host"].map((n) => field(n).readOnly)).toEqual([true, true, true]);
  expect([button("Choose…").disabled, button("Cancel").disabled]).toEqual([true, true]);
  finish({ message: "Could not prepare this project's swarm." });
  await new Promise((r) => setTimeout(r, 0));
  expect(["name", "folder", "host"].map((n) => field(n).readOnly)).toEqual([false, false, false]);
  expect([button("Choose…").disabled, button("Cancel").disabled]).toEqual([true, false]);
});

it("opens the project only while this form is on screen", async () => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  document.body.append(form);
  form.querySelector<HTMLInputElement>("[name=name]")!.value = "Sparkle";
  form.querySelector<HTMLInputElement>("[name=folder]")!.value = "/Users/me/sparkle";
  app.addProject.mockClear();
  form.requestSubmit();
  const shown = (app.addProject.mock.calls[0] as unknown[])[1] as () => boolean;
  expect(shown()).toBe(true);
  form.remove();
  expect(shown()).toBe(false);
  finish(null);
});

it("asks only for a name: a new project's folder is made for it on this Mac", async () => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  const field = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
  const shown = (el: Element) => !el.closest("[hidden]");
  expect(shown(field("name"))).toBe(true);
  expect([shown(field("host")), shown(field("folder"))]).toEqual([false, false]);
  expect(form.textContent).toContain("It gets a new folder in ~/Projects");
  field("name").value = "Alligator Simulator";
  app.addProject.mockClear();
  form.requestSubmit();
  expect(form.querySelector(".errors")?.textContent).toBe("");
  expect(app.addProject).toHaveBeenCalledTimes(1);
  expect((app.addProject.mock.calls[0] as unknown[])[0]).toMatchObject({ name: "Alligator Simulator", folder: "", host: "local" });
  finish(null);
});

it("still adds an existing folder, or a project on another Mac, behind Use an existing folder", async () => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  const field = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
  const toggle = [...form.querySelectorAll("button")].find((b) => b.textContent === "Use an existing folder or another Mac…")!;
  toggle.click();
  expect([field("host"), field("folder")].map((el) => !el.closest("[hidden]"))).toEqual([true, true]);
  expect(toggle.hidden).toBe(true);
  // Left empty on this Mac, Folder still gets a new one, and the form still says so.
  expect(form.textContent).toContain("Leave Folder empty on this Mac for a new one in ~/Projects.");
  field("name").value = "Mine";
  field("host").value = "imac";
  field("host").dispatchEvent(new Event("input"));
  app.addProject.mockClear();
  form.requestSubmit();
  expect(form.querySelector(".errors")?.textContent).toBe("Pick the project's folder.");
  expect(app.addProject).not.toHaveBeenCalled();
  field("folder").value = "/Users/me/mine";
  form.requestSubmit();
  expect((app.addProject.mock.calls[0] as unknown[])[0]).toMatchObject({ name: "Mine", folder: "/Users/me/mine", host: "imac" });
  finish(null);
});
