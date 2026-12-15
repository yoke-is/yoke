// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { bindSettingsDetails, keyedSettingsDetails, settingsDetails, settingsHelp } from "./settingsDetails";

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
  const root = document.createElement("section"); root.append(old);
  document.body.append(root); bindSettingsDetails(root);
  try {
    old.open = true;
    const next = settingsHelp("Only selected projects are sent.");
    expect(next.open).toBe(true);
    expect(next.querySelector("summary")?.getAttribute("aria-label")).toContain("Only selected projects");
  } finally { root.remove(); bindSettingsDetails(null); }
});

it("keeps identical proposal texts independent by stable id and ignores older views", () => {
  const stale = document.createElement("section"), current = document.createElement("section");
  const text = () => { const p = document.createElement("p"); p.textContent = "Same proposal."; return p; };
  const old = keyedSettingsDetails("one", "Review update", text()); old.open = true; stale.append(old);
  document.body.append(stale, current); bindSettingsDetails(current);
  try {
    const first = keyedSettingsDetails("one", "Review update", text());
    expect(first.open).toBe(false);
    const second = keyedSettingsDetails("two", "Review update", text()); current.append(first, second); first.open = true;
    expect(keyedSettingsDetails("one", "Review update", text()).open).toBe(true);
    expect(keyedSettingsDetails("two", "Review update", text()).open).toBe(false);
  } finally { stale.remove(); current.remove(); bindSettingsDetails(null); }
});
