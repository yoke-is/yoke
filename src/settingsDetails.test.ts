// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { settingsDetails, settingsHelp } from "./settingsDetails";

it("keeps explanatory facts in a closed native disclosure", () => {
  const details = settingsHelp("Only selected projects are sent.", "The provider keeps what it receives.");
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe("More");
  expect([...details.querySelectorAll("p")].map(p => p.textContent)).toEqual([
    "Only selected projects are sent.", "The provider keeps what it receives.",
  ]);
});

it("keeps an editor's value and handler when its disclosure is opened", () => {
  const input = document.createElement("textarea");
  input.value = "My instructions";
  let saved = "";
  const save = document.createElement("button");
  save.onclick = () => { saved = input.value; };
  const details = settingsDetails("Instructions", input, save);
  details.open = true;
  input.value = "Edited instructions";
  save.click();
  expect(saved).toBe("Edited instructions");
  expect(details.querySelector("textarea")).toBe(input);
});

it("preserves an open disclosure across redraw without hiding its editor", () => {
  const old = settingsHelp("Only selected projects are sent.");
  document.body.append(old);
  try {
    old.open = true;
    const next = settingsHelp("Only selected projects are sent.");
    expect(next.open).toBe(true);
    expect(next.querySelector("summary")?.getAttribute("aria-label")).toContain("Only selected projects");
  } finally { old.remove(); }
});
