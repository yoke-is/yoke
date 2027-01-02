// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("../app", () => app);
const signInAgain = vi.hoisted(() => vi.fn());
vi.mock("../signin", async (real) => ({ ...await real<typeof import("../signin")>(), signInAgain }));

const person = (user_id: string, name = "Ana Lee") => ({ user_id, name, email: "", org: null, org_name: null }) as never;
const project = (over: object = {}) => ({ project: "p", name: "Garden", role: "collaborator", admitted: true, host: "Noor Aziz", onServer: false, ...over });
const settled = () => new Promise((r) => setTimeout(r));
let joinedList: typeof import("./joinedList")["joinedList"];

beforeEach(async () => {
  vi.resetModules();
  app.call.mockReset();
  app.render.mockReset();
  ({ joinedList } = await import("./joinedList"));
});

async function rows(projects: object[], incomplete = false) {
  app.call.mockResolvedValue({ projects, incomplete });
  joinedList(person("u"));
  await settled();
  const el = joinedList(person("u"));
  return { el, said: [...(el?.querySelectorAll("li") ?? [])].map((li) => [li.querySelector("strong")!.textContent, li.querySelector(".note")!.textContent]) };
}

it("asks nothing while nobody is signed in", () => {
  expect(joinedList(null)).toBeNull();
  expect(app.call).not.toHaveBeenCalled();
});

it("reads once for the person signed in, however often the screen is drawn", async () => {
  await rows([project()]);
  joinedList(person("u"));
  expect(app.call.mock.calls).toEqual([["auth_joined", { expectedUser: "u" }]]);
});

it("says how each project opens", async () => {
  const { said } = await rows([
    project(),
    project({ name: "Launch", role: "owner" }),
    project({ name: null, host: "" }),
    project({ name: "News", admitted: false }),
    project({ name: "Recipes", role: "owner", host: "Ana Lee" }),
    project({ name: "Plans", role: "owner", host: "" }),
    project({ name: "Books", onServer: undefined }),
    project({ name: "Films", onServer: undefined, admitted: false }),
  ]);
  expect(said).toEqual([
    ["Garden", "Noor Aziz's project. Paste its invite link to open it here."],
    ["Launch", "Noor Aziz's project. Paste its invite link to open it here."],
    ["Untitled project", "Paste its invite link to open it here."],
    ["News", "Waiting for Noor Aziz to let you in. Then paste an invite link to open it here."],
    ["Recipes", "If you made it, it's on the Mac you shared it from. If you were invited, paste its invite link."],
    ["Plans", "If you made it, it's on the Mac you shared it from. If you were invited, paste its invite link."],
    ["Books", "Open it in your browser, at app.yoke.is."],
    ["Films", "Waiting for Noor Aziz to let you in. Then it opens in your browser, at app.yoke.is."],
  ]);
});

it("shows nothing for an account in no project, unless one may be missing", async () => {
  expect((await rows([])).el).toBeNull();
  vi.resetModules();
  ({ joinedList } = await import("./joinedList"));
  expect((await rows([], true)).el!.textContent).toContain("One of your projects may be missing");
});

it("mentions a new link only when a listed project needs one", async () => {
  expect((await rows([project()])).el!.textContent).toContain("If a link no longer works");
  vi.resetModules();
  ({ joinedList } = await import("./joinedList"));
  expect((await rows([project({ role: "owner", host: "Ana Lee" })])).el!.textContent).not.toContain("If a link no longer works");
});

it("checks again for someone still waiting to be let in, and offers that to nobody else", async () => {
  expect((await rows([project()])).el!.querySelector("button")).toBeNull();
  vi.resetModules();
  ({ joinedList } = await import("./joinedList"));
  const { el } = await rows([project({ admitted: false })]);
  expect(el!.textContent).toContain("If a link no longer works");
  const press = (label: string) => [...joinedList(person("u"))!.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  let fail!: (e: unknown) => void;
  app.call.mockImplementation(() => new Promise((_, no) => (fail = no)));
  app.call.mockClear();
  press("Check again");
  press("Checking…");
  expect(app.call).toHaveBeenCalledTimes(1);
  expect(joinedList(person("u"))!.querySelectorAll("li")).toHaveLength(1);
  fail({ kind: "account", message: "Too many tries." });
  await settled();
  expect(joinedList(person("u"))!.querySelectorAll("li")).toHaveLength(1);
  expect(joinedList(person("u"))!.querySelector(".error")!.textContent).toContain("Yoke couldn't check again, so this list may be out of date. Too many tries.");
  app.call.mockResolvedValue({ projects: [project()], incomplete: false });
  press("Try again");
  await settled();
  expect(joinedList(person("u"))!.querySelector(".error")).toBeNull();
  expect(joinedList(person("u"))!.querySelector("li .note")!.textContent).toBe("Noor Aziz's project. Paste its invite link to open it here.");
});

it("says a failed read failed, and Try again reads again", async () => {
  app.call.mockRejectedValueOnce({ kind: "account", message: "Check your connection and try again." });
  joinedList(person("u"));
  await settled();
  const el = joinedList(person("u"))!;
  expect(el.querySelector(".error")!.textContent).toContain("Yoke couldn't load your projects. Check your connection and try again.");
  app.call.mockResolvedValue({ projects: [project()], incomplete: false });
  el.querySelector("button")!.click();
  expect(joinedList(person("u"))!.querySelector("button")!.textContent).toBe("Checking…");
  await settled();
  expect(joinedList(person("u"))!.querySelectorAll("li")).toHaveLength(1);
});

it("says nothing loaded when a second look fails with no rows on screen", async () => {
  const { el } = await rows([], true);
  app.call.mockRejectedValue({ kind: "account", message: "Too many tries." });
  el!.querySelector("button")!.click();
  await settled();
  expect(joinedList(person("u"))!.querySelector(".error")!.textContent).toBe("Yoke couldn't load your projects. Too many tries. Try again");
});

it("offers to log in again when the sign-in no longer works, and never shows raw error text", async () => {
  const error = { kind: "auth", message: "zqxv raw" };
  app.call.mockRejectedValueOnce(error);
  joinedList(person("u"));
  await settled();
  const el = joinedList(person("u"))!;
  expect(el.querySelector(".error")!.textContent).toBe("Yoke couldn't load your projects. Your sign-in no longer works. Log in again");
  el.querySelector("button")!.click();
  expect(signInAgain).toHaveBeenCalledWith(expect.objectContaining({ kind: "auth" }), "see your projects", expect.any(Function));
  vi.resetModules();
  ({ joinedList } = await import("./joinedList"));
  app.call.mockRejectedValueOnce({ kind: "failed", message: "zqxv raw" });
  joinedList(person("u"));
  await settled();
  expect(joinedList(person("u"))!.textContent).not.toContain("zqxv");
});

it("never shows one account's projects to the next, whichever answer comes first", async () => {
  let first!: (v: unknown) => void;
  app.call.mockImplementation((_: string, a: { expectedUser: string }) => a.expectedUser === "u1"
    ? new Promise((r) => (first = r))
    : Promise.resolve({ projects: [project({ name: "Second's" })], incomplete: false }));
  joinedList(person("u1"));
  joinedList(person("u2"));
  await settled();
  app.render.mockClear();
  first({ projects: [project({ name: "First's" })], incomplete: false });
  await settled();
  expect(app.render).not.toHaveBeenCalled();
  expect(joinedList(person("u2"))!.querySelector("strong")!.textContent).toBe("Second's");
  joinedList(null);
  expect(joinedList(person("u1"))!.textContent).toContain("Looking for projects");
});
