// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { settingsSearch } from "./settingsSearch";

it("does not move focus to a different setting after duplicate labels redraw", () => {
  const section = document.createElement("section");
  const draw = () => {
    section.innerHTML = '<h2>Accounts</h2><button id="first">Change</button><button id="second">Change</button>';
  };
  draw();
  const search = settingsSearch(document.createElement("nav"), () => [section], () => {});
  document.body.append(search.element, section);
  try {
    const input = search.element.querySelector("input")!;
    input.value = "change";
    input.dispatchEvent(new Event("input"));
    const buttons = () => search.element.querySelectorAll<HTMLButtonElement>(".settings-search-results button");
    const oldButton = buttons()[1];
    draw();
    oldButton.click();
    expect(section.querySelector(".settings-search-highlight")).toBeNull();
    buttons()[1].click();
    expect(section.querySelector(".settings-search-highlight")?.id).toBe("second");
    expect(document.activeElement?.id).toBe("second");
  } finally {
    search.dispose();
    search.element.remove();
    section.remove();
  }
});
