// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { findSettings } from "./settingsSearchLogic";

function find(markup: string) {
  document.body.innerHTML = markup;
  const sections = [...document.querySelectorAll<HTMLElement>("section")];
  return (query: string) => findSettings(sections, query);
}

afterEach(() => document.body.replaceChildren());

it("matches labels and their help in closed disclosures", () => {
  const search = find(`
    <section>
      <h2>Autonomy</h2>
      <details>
        <summary>Fine-tune this level</summary>
        <label>Automatic deploys <input type="checkbox"></label>
        <details class="settings-more">
          <summary aria-label="More: Approval thresholds">More</summary>
          <p>Approval thresholds still apply.</p>
        </details>
      </details>
    </section>`);
  expect(search("AuToMaTiC deploy")[0].title).toBe("Automatic deploys");
  expect(search("approval thresholds")[0].title).toBe("Automatic deploys");
  expect(search("approval thresholds")[0].target.closest("details")?.open).toBe(false);
});

it("gives explicitly associated help to its own control", () => {
  const search = find(`
    <section>
      <h2>Your Mac</h2>
      <label>Natural voice <input type="checkbox"></label>
      <p class="help" id="fallback">Use this Mac’s fallback for previews.</p>
      <label>Default voice <select aria-describedby="fallback"><option>Option name</option></select></label>
    </section>`);
  expect(search("MAC'S fallback").map((item) => item.title)).toEqual(["Default voice"]);
  expect(search("option name")).toEqual([]);
});

it("matches section descriptions and gives adjacent help to its setting", () => {
  const search = find(`
    <section>
      <h2>Your Mac</h2>
      <p class="help">Choose how this computer connects.</p>
    </section>
    <section>
      <h2>Updates</h2>
      <label>Automatic updates <input type="checkbox"></label>
      <p class="help">A new version downloads in the background.</p>
    </section>`);
  expect(search("how this computer connects").map((item) => item.title)).toEqual(["Your Mac"]);
  expect(search("downloads in the background").map((item) => item.title)).toEqual(["Automatic updates"]);
});

it("keeps a section and its same-named control, skipping hidden controls and changing statuses", () => {
  const search = find(`
    <section>
      <h2>Guidelines</h2>
      <textarea aria-label="Guidelines">Saved value</textarea>
      <p class="help" role="status">Recent response</p>
      <div hidden><button>Secret option</button></div>
      <div aria-live="polite"><h3>Public subsection</h3></div>
    </section>
    <section hidden><h2>Hidden feature</h2></section>`);
  expect(search("guidelines").map((item) => item.target.tagName)).toEqual(["H2", "TEXTAREA"]);
  expect(search("public subsection")).toHaveLength(1);
  for (const query of ["saved value", "recent response", "secret option", "hidden feature"]) expect(search(query)).toEqual([]);
});

it("doesn't list a heading's ? help icon as a setting", () => {
  const search = find(`
    <section>
      <h2>Updates<button class="help-ask" aria-label="Ask about the Updates settings"></button></h2>
      <label>Check for updates automatically <input type="checkbox"></label>
    </section>`);
  expect(search("ask about").map((item) => item.title)).toEqual([]);
  expect(search("updates").map((item) => item.title)).toEqual(["Updates", "Check for updates automatically"]);
});
