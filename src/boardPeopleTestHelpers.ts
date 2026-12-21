import { expect } from "vitest";

/** The people field `at` is in or holds: its box, its row, or the field itself. */
export function peoplePicker(at: Element | null): HTMLElement | null {
  return at?.closest<HTMLElement>(".task-people-picker") ?? at?.querySelector<HTMLElement>(".task-people-picker") ?? null;
}

/** The field's name box, which shows only while nobody is chosen or the field was opened. */
export function peopleBox(at: Element | null): HTMLInputElement | null {
  return peoplePicker(at)?.querySelector<HTMLInputElement>("input.task-person-input") ?? null;
}

/** The full label of each person picked, as its pill's tooltip gives it: the pill shows the name alone. */
export function selectedPeople(picker: Element | null): string[] {
  return [...(picker?.querySelectorAll<HTMLElement>(".arci-chip") ?? [])].map((pill) => pill.dataset.label!.trim());
}

/** The name each picked person's pill shows. */
export function shownPeople(picker: Element | null): string[] {
  return [...(picker?.querySelectorAll(".arci-chip .arci-person") ?? [])].map((person) => person.textContent!.trim());
}

export function selectedPerson(at: Element | null): string | undefined {
  return selectedPeople(peoplePicker(at))[0];
}

function peopleOptions(at: Element | null, query = ""): HTMLElement[] {
  const input = peopleBox(at);
  expect(input, "the field's name box (remove the person shown, or press +, to open it)").not.toBeNull();
  if (!input) return [];
  if (input.getAttribute("aria-expanded") !== "true") input.click();
  if (input.value !== query) {
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return [...(peoplePicker(input)?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
}

const optionName = (option: HTMLElement) => (option.querySelector(".task-people-name") ?? option).textContent!.trim();

export function optionTexts(at: Element | null): string[] {
  return peopleOptions(at).map(optionName);
}

export function selectPerson(at: Element | null, name: string, query = name): void {
  const option = peopleOptions(at, query).find((option) => optionName(option) === name);
  expect(option, `suggestion for ${name}`).toBeDefined();
  option!.click();
}

/** Press the x on the pill of `name` (the first pill without one), which removes them or, for a field
 *  that always names someone, opens its box. */
export function removePerson(at: Element | null, name?: string): void {
  const pills = [...(peoplePicker(at)?.querySelectorAll<HTMLElement>(".arci-chip") ?? [])];
  const pill = name === undefined ? pills[0] : pills.find((p) => p.dataset.label?.trim() === name);
  const x = pill?.querySelector<HTMLButtonElement>(".arci-remove");
  expect(x, `an x on ${name ?? "the pill"}`).toBeTruthy();
  x!.click();
}

/** Close a field's opened box with Escape: the first hides its suggestions, the second the box. */
export function closePeople(at: Element | null): void {
  for (let i = 0; i < 2; i++) peopleBox(at)?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
}

/** The choices of a field that always names someone, read by opening its box with the x and
 *  closing it again. */
export function choicesBehindX(at: () => Element | null): string[] {
  if (!peopleBox(at())) removePerson(at());
  const texts = optionTexts(at());
  closePeople(at());
  return texts;
}

/** Pick `name` in a field that always names someone: its x opens the box, then the pick. */
export function pickBehindX(at: () => Element | null, name: string, query = name): void {
  if (!peopleBox(at())) removePerson(at());
  selectPerson(at(), name, query);
}

type Field = () => Element | null;

/** Add `name` to a field of several people: its + opens the box when someone is listed already. */
export function addPerson(at: Field, name: string, query = name): void {
  openPeople(at);
  selectPerson(at(), name, query);
}

/** What a field of several people offers to add, read through its + when it lists someone. */
export function addChoices(at: Field): string[] {
  openPeople(at);
  return optionTexts(at());
}

function openPeople(at: Field): void {
  if (peopleBox(at())) return;
  const more = peoplePicker(at())?.querySelector<HTMLButtonElement>(".task-people-add");
  expect(more, "the field's +").toBeTruthy();
  more!.click();
}
