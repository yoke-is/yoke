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
  choose("tasks", "linear");
  choose("memories", "markdown");
  expect(picker.value().credentials).not.toHaveProperty("database");
  expect(picker.error()).toMatch(/Linear/);
  copy.mockRestore();
});
