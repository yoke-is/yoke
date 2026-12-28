// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { listedMacsSection } from "./listedMacs";

const settle = () => new Promise((r) => setTimeout(r));
const names = (el: HTMLElement) => [...el.querySelectorAll("li strong")].map((n) => n.textContent);
const submit = (el: HTMLElement, name: string) => {
  el.querySelector<HTMLInputElement>('input[type="text"]')!.value = name;
  el.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
};

it("keeps a change made before the first read answers", async () => {
  let first!: (macs: unknown) => void;
  const call = vi.fn((cmd: string) => cmd === "macs_listed" ? new Promise((r) => { first = r; }) : Promise.resolve([{ name: "Bravo", role: "ci" }]));
  const el = listedMacsSection(call as never);
  el.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked = true;
  submit(el, "Bravo");
  await settle();
  expect(call).toHaveBeenLastCalledWith("mac_list", { name: "Bravo", role: "ci" });
  first([]);
  await settle();
  expect(names(el)).toEqual(["Bravo"]);
});

it("keeps what was typed when a Mac can't be listed, and says why", async () => {
  const call = vi.fn(async (cmd: string) => { if (cmd === "mac_list") throw { message: "Your projects can see 40 of your Macs." }; return []; });
  const el = listedMacsSection(call as never);
  await settle();
  submit(el, "Bravo");
  await settle();
  expect(el.querySelector('[role="alert"]')!.textContent).toBe("Your projects can see 40 of your Macs.");
  expect(el.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe("Bravo");
});
