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
