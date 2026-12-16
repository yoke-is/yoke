import { expect } from "vitest";

export function peoplePicker(input: HTMLInputElement | null): HTMLElement | null {
  return input?.closest<HTMLElement>(".task-people-picker") ?? null;
}

export function selectedPeople(picker: Element | null): string[] {
  return [...(picker?.querySelectorAll(".arci-chip .arci-person") ?? [])].map((person) => person.textContent!.trim());
}

export function selectedPerson(input: HTMLInputElement | null): string | undefined {
  return selectedPeople(peoplePicker(input))[0];
}

function peopleOptions(input: HTMLInputElement | null, query = ""): HTMLElement[] {
  if (!input) return [];
  if (input.getAttribute("aria-expanded") !== "true") input.click();
  if (input.value !== query) {
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return [...(peoplePicker(input)?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
}

export function optionTexts(input: HTMLInputElement | null): string[] {
  return peopleOptions(input).map((option) => option.textContent!.trim());
}

export function selectPerson(input: HTMLInputElement | null, name: string, query = name): void {
  const option = peopleOptions(input, query).find((option) => option.textContent!.trim() === name);
  expect(option, `suggestion for ${name}`).toBeDefined();
  option!.click();
}
