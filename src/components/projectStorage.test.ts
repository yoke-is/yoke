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

it("reveals the self-hosted MemoryStack fields and validates the address and key", () => {
  const picker = projectStorage();
  const memories = picker.element.querySelector<HTMLSelectElement>("[name=memories]")!;
  memories.value = "memorystack";
  memories.dispatchEvent(new Event("change"));
  const endpoint = picker.element.querySelector<HTMLInputElement>("[name=endpoint]")!;
  const key = picker.element.querySelector<HTMLInputElement>("[name=memorystack]")!;
  expect(endpoint.closest<HTMLElement>(".storage-options")!.hidden).toBe(false);
  expect(key.type).toBe("password");
  expect(picker.error()).toBe("Enter your MemoryStack HTTPS address and API key.");
  endpoint.value = "http://ms.example/api/v1";
  key.value = "fixture";
  expect(picker.error()).toBe("Enter your MemoryStack HTTPS address and API key.");
  endpoint.value = "https://ms.example/api/v1";
  expect(picker.error()).toBeNull();
  expect(picker.value().credentials).toMatchObject({ endpoint: "https://ms.example/api/v1", memorystack: "fixture" });
});

it.each(["local","staging","prod"])("keeps cloud choices independent of the %s category", environment => {
  const picker = projectStorage();
  const input = (name: string) => picker.element.querySelector<HTMLInputElement>(`[name=${name}]`)!;
  for (const [name, value] of Object.entries({environment, tasks:"linear", memories:"memorycloud", chat:"webdav"})) {
    input(name).value = value;
    input(name).dispatchEvent(new Event("change"));
  }
  expect(input("memorycloud").type).toBe("password");
  for (const [name,value] of Object.entries({team:"PR",linear:"private",archive:"https://host/a",username:"me",password:"app"})) input(name).value = value;
  expect(picker.error()).toMatch(/Memory Stack/);
  input("memorycloud").value = "example";
  expect(picker.error()).toBeNull();
  expect(picker.value().environment ?? "local").toBe(environment);
  expect(picker.value()).toMatchObject({tasks:"linear",memories:"memorycloud",chat:"webdav"});
  input("memories").value = "beads";
  input("memories").dispatchEvent(new Event("change"));
  expect(picker.value().credentials).not.toHaveProperty("memorycloud");
});
