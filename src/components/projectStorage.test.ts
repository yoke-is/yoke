// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { projectStorage } from "./projectStorage";

it("defaults to local and asks just once for a shared database", async () => {
  const picker = projectStorage();
  expect(picker.value()).toEqual({tasks:"beads", memories:"beads", chat:"jsonl", credentials:{}});
  const choose = (key: string, value: string) => {
    const select = picker.element.querySelector<HTMLSelectElement>(`[name=${key}]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change"));
  };
  choose("tasks", "postgres");
  choose("memories", "postgres");
  expect(picker.element.querySelectorAll("[name=database]")).toHaveLength(1);
  expect(picker.error()).toMatch(/Postgres/);
  picker.element.querySelector<HTMLInputElement>("[name=database]")!.value = "postgresql://user:secret@db/sample";
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  picker.element.querySelector<HTMLButtonElement>("button")!.click();
  expect(copy.mock.calls[0][0]).toMatch(/tasks.*memories/i);
  expect(copy.mock.calls[0][0]).not.toContain("secret");
  choose("tasks", "beads");
  choose("memories", "markdown");
  expect(picker.value().credentials).not.toHaveProperty("database");
  expect(picker.error()).toBeNull();
  copy.mockRestore();
});

it("offers Beads and Postgres for tasks, not Linear", () => {
  const { element } = projectStorage();
  expect([...element.querySelectorAll("[name=tasks] option")].map((o) => o.textContent)).toEqual(["Local · Beads", "Postgres"]);
  expect(element.textContent).not.toContain("Linear");
});

it.each(["local","staging","prod"])("keeps cloud choices independent of the %s category", environment => {
  const picker = projectStorage();
  const input = (name: string) => picker.element.querySelector<HTMLInputElement>(`[name=${name}]`)!;
  for (const [name, value] of Object.entries({environment, tasks:"beads", memories:"memorycloud", chat:"webdav"})) {
    input(name).value = value;
    input(name).dispatchEvent(new Event("change"));
  }
  expect(input("memorycloud").type).toBe("password");
  for (const [name,value] of Object.entries({archive:"https://host/a",username:"me",password:"app"})) input(name).value = value;
  expect(picker.error()).toMatch(/Memory Stack/);
  input("memorycloud").value = "example";
  expect(picker.error()).toBeNull();
  expect(picker.value().environment ?? "local").toBe(environment);
  expect(picker.value()).toMatchObject({tasks:"beads",memories:"memorycloud",chat:"webdav"});
  input("memories").value = "beads";
  input("memories").dispatchEvent(new Event("change"));
  expect(picker.value().credentials).not.toHaveProperty("memorycloud");
});
