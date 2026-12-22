// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const local = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const state = { role: "host", selected: "p", joined: null as unknown, projects: [local, { ...local, id: "far", kitchen: { host: "imac", name: "yoke" } }] };
const call = vi.fn(async (..._a: unknown[]) => "# Autonomy by role\n\nOwners: **every level**. See [b](/y/b.md)." as unknown);
vi.mock("../app", () => ({ call, state }));

const PATH = "/y/docs/autonomy-by-role-evaluation.md";
const draw = async (project: string | null, agent = true) => {
  const { markdown } = await import("./markdownView");
  document.body.replaceChildren(...markdown(`Read **[the evaluation](${PATH}:12)**.`, undefined, undefined, "", undefined, project, undefined, agent));
  return document.querySelector<HTMLElement>(".file-link")!;
};
const settled = () => vi.waitFor(() => expect(document.querySelector(".viewer-text, .toast")).not.toBeNull());

afterEach(() => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  document.body.replaceChildren();
  state.role = "host";
  state.joined = null;
  call.mockClear();
});

it("opens an agent's linked document in Yoke, read as Markdown, and gives focus back", async () => {
  const link = await draw("p");
  expect([link.tagName, link.textContent]).toEqual(["BUTTON", "the evaluation"]);
  link.click();
  await settled();
  expect(call.mock.calls).toEqual([["project_file_read", { id: "p", path: PATH }]]);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.getAttribute("aria-label")).toBe("autonomy-by-role-evaluation.md");
  expect([...dialog.querySelectorAll(".viewer-text strong")].map((e) => e.textContent)).toEqual(["Autonomy by role", "every level"]);
  // A document isn't an agent's message: what it links to doesn't open.
  expect(dialog.querySelector("button.file-link")).toBeNull();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(link);
});

it("says a refusal as the backend words it, and hides any other failure", async () => {
  call.mockRejectedValueOnce({ kind: "refused", message: "That file is outside this project's folder." });
  (await draw("p")).click();
  await settled();
  expect(document.querySelector(".toast")?.textContent).toBe("That file is outside this project's folder.");
  call.mockRejectedValueOnce({ kind: "failed", message: "os error 5" });
  (await draw("p")).click();
  await settled();
  expect(document.querySelector(".toast")?.textContent).toBe("Yoke couldn't open that file.");
});

it("shows only the label, marked as not shared, to a guest, for another Mac's project and in a person's message", async () => {
  const plain = async (project: string | null, agent = true) => {
    const link = await draw(project, agent);
    link.click();
    expect([link.tagName, link.textContent]).toEqual(["SPAN", "the evaluation (file not shared here)"]);
    expect(document.body.innerHTML).not.toContain(PATH);
  };
  await plain("far");
  await plain("p", false);
  await plain(null);
  state.role = "guest";
  await plain("p");
  expect(call).not.toHaveBeenCalled();
});
