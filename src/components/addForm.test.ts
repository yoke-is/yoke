// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "@tauri-apps/plugin-dialog";
import { expect, it, vi } from "vitest";
import { askedFolder } from "../askedFolder";

let finish: (err: unknown) => void = () => {};
const app = { addProject: vi.fn(() => new Promise((r) => (finish = r))), setMode: vi.fn(), call: vi.fn(async () => null) };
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

it.each([
  [{ kind: "failed", message: "command failed: kitchen open: exit status 1" }, "Yoke couldn't set it up. Try again, and use Report a problem if it keeps happening."],
  [{ kind: "unreachable", message: "can't reach mini: me@mini: Permission denied (publickey).; the remote project was not added" }, "The project's Mac refused the login. Check the account name, that this Mac's SSH key is authorized there, and that Remote Login allows that account (System Settings → General → Sharing), then try again."],
  // Trying again can't make the folder: the way out is in the error alone.
  [{ kind: "failed", message: "command failed: Couldn't make a folder for it in ~/Projects. Use an existing folder instead." }, "Couldn't make a folder for it in ~/Projects. Use an existing folder instead."],
  [{ kind: "failed", message: "command failed: Every folder name for Sparkle in ~/Projects is taken. Use an existing folder instead." }, "Every folder name for Sparkle in ~/Projects is taken. Use an existing folder instead."],
  // The project's own name can hold a tool's.
  [{ kind: "failed", message: "command failed: Every folder name for gh-tools in ~/Projects is taken. Use an existing folder instead." }, "Every folder name for gh-tools in ~/Projects is taken. Use an existing folder instead."],
  // The command to run is in the error alone, so the form keeps it.
  [{ kind: "unreachable", message: "can't reach mini: Yoke couldn't confirm that the Mac answering is the one this Mac knows as mini. If it is, connect once in Terminal with `ssh mini` and accept its key, then try again.; the remote project was not added" }, "Yoke couldn't confirm it's the right Mac. If it is, connect once in Terminal with `ssh mini` and accept its key, then try again."],
])("says why a project wasn't added in plain words: %o", async (error, words) => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  form.querySelector<HTMLInputElement>("[name=name]")!.value = "Sparkle";
  form.querySelector<HTMLInputElement>("[name=folder]")!.value = "/Users/me/sparkle";
  form.requestSubmit();
  finish(error);
  await new Promise((r) => setTimeout(r, 0));
  expect(form.querySelector(".errors")?.textContent).toBe(words);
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

it("says macOS may ask before a project is added from a folder it guards, typed or picked, on this Mac only", async () => {
  const { addForm } = await import("./addForm");
  const form = addForm() as HTMLFormElement;
  const type = (n: string, value: string) => {
    const field = form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
    field.value = value;
    field.dispatchEvent(new Event("input"));
  };
  const said = () => form.querySelector(".add-mac-asks")!.textContent;
  expect(said()).toBe("");
  type("folder", "/Users/me/Downloads/my-app");
  expect(said()).toBe("This folder is in Downloads, so macOS may ask to let Yoke or its agents use your Downloads folder. They need it to work on this project.");
  type("host", "imac");
  expect(said()).toBe("");
  type("host", "local");
  type("folder", "/Users/me/Projects/my-app");
  expect(said()).toBe("");
  vi.mocked(open).mockResolvedValueOnce("/Users/me/Documents/book");
  [...form.querySelectorAll("button")].find((b) => b.textContent === "Choose…")!.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(said()).toContain("use your Documents folder");
  form.querySelector<HTMLInputElement>("[name=withoutAgents]")!.click();
  type("folder", "/Users/me/Desktop/site");
  expect(said(), "a project without agents too").toContain("use your Desktop folder");
});

it.each([
  ["/Users/me/Downloads", "Downloads"],
  ["~/Desktop/site", "Desktop"],
  [" /Users/me/documents/x ", "Documents"],
  ["/Users/me/Downloads-old/x", null],
  ["/Users/me/Projects/Downloads", null],
  ["/Volumes/disk/Downloads", null],
  ["", null],
])("knows which folder macOS guards: %s", (path, folder) => {
  expect(askedFolder(path)).toBe(folder);
});

it.each(["Desktop", "Documents", "Downloads"])("gives macOS's %s prompt a reason, and says Yoke works without it", (folder) => {
  const plist = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src-tauri/Info.plist"), "utf8");
  const prompt = new RegExp(`<key>NS${folder}FolderUsageDescription</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1] ?? "";
  expect(prompt).toContain(`in your ${folder} folder`);
  expect(prompt).toContain("Yoke works without it");
});

it("makes a project without agents when asked, on a Mac that could run them, and only on this Mac", async () => {
  const { addForm } = await import("./addForm");
  const ask = async (without: boolean, press: boolean, host = "local") => {
    app.addProject.mockClear();
    const form = addForm(without) as HTMLFormElement;
    const field = (n: string) => form.querySelector<HTMLInputElement>(`[name=${n}]`)!;
    if (press) field("withoutAgents").click();
    field("name").value = "Garden";
    field("folder").value = "/garden";
    field("host").value = host;
    field("host").dispatchEvent(new Event("input"));
    form.requestSubmit();
    finish(null);
    await new Promise((r) => setTimeout(r, 0));
    return (app.addProject.mock.calls[0] as unknown[])[0] as { withoutAgents?: boolean };
  };
  expect((await ask(false, false)).withoutAgents).toBeUndefined();
  expect((await ask(false, true)).withoutAgents).toBe(true);
  expect((await ask(true, false)).withoutAgents).toBe(true);
  expect((await ask(true, false, "imac")).withoutAgents).toBeUndefined();
});

it("on a Mac that can't run agents says so, with nothing to choose", async () => {
  const { addForm } = await import("./addForm");
  app.call.mockResolvedValueOnce([{ id: "claude", done: false, detail: "" }] as never);
  const form = addForm();
  const box = form.querySelector<HTMLInputElement>("[name=withoutAgents]")!;
  await vi.waitFor(() => expect(box.disabled).toBe(true));
  expect(box.checked).toBe(true);
  expect(form.textContent).toContain("This Mac isn't set up for agents.");
});
