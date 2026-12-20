// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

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
