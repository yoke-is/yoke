// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ call: vi.fn(), lastBuildView: () => "board", render: vi.fn(), setView: vi.fn(), swarmPreparing: () => false, state: { status: new Map<string, unknown>() } }));
const chat = vi.hoisted(() => ({ sendMessage: vi.fn(), threadTurns: vi.fn(() => [] as unknown[]) }));
const writeRequest = vi.hoisted(() => vi.fn());
const role = vi.hoisted(() => ({ access: "contributor", server: undefined as object | undefined }));
vi.mock("../app", () => app);
vi.mock("../chat", () => chat);
vi.mock("./chatView", () => ({ showInChat: vi.fn() }));
vi.mock("./composer", () => ({ writeRequest }));
vi.mock("../role", async (original) => ({ ...(await original<object>()), accessIn: () => role.access, onServer: () => role.server }));
vi.mock("./starterCi", () => ({ starterCi: () => null, reloadCi: vi.fn() }));
vi.mock("./knightwatchAsk", () => ({ knightwatchAsk: () => null, reloadAsk: vi.fn() }));
vi.mock("./shippingStats", () => ({ shippingSection: () => null, reloadShipping: vi.fn() }));
import { deployView, discoveryView } from "./deployView";
import { noTasks } from "./emptyTab";
import { firstDeploy } from "./sitePreview";
import type { Project } from "../logic";
import { keepSettingsDraft, projectBox } from "../settingsDrafts";

let n = 0;
let project: Project;
beforeEach(() => { vi.clearAllMocks(); project = { id: `p${++n}`, name: "Garden" } as Project; });

const folder = { local: true, site: null, live: null, history: [], products: [], unlisted: [], pack: { state: "none", paid_until: null, price_credits: 5 } };
/** Reads the project's site as `site` answers. */
async function reads(site: object | Error) {
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd !== "site_deploy_state") return null;
    if (site instanceof Error) throw site;
    return { ...folder, ...site };
  });
  firstDeploy(project);
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
const NO_ORIGIN = "No GitHub.com origin was detected. Other hosts and folders can use a deployment note.";
const value = { repository: null, methods: [], instructions: null, warnings: [NO_ORIGIN], needs_instructions: true };
const state = (more: object = {}, over: object = {}) => ({ loading: false, sending: false, sent: false, value: { ...value, ...more }, ...over });
const ship = (more: object = {}, over: object = {}) => discoveryView(project, state(more, over) as never, vi.fn());
/** Words typed in the project's deployment note and not saved; null clears them. */
const typed = (words: string | null) => keepSettingsDraft(projectBox("deploy-note", project.id), words);
const intro = (view: HTMLElement) => view.querySelector(".empty-tab");

it("says what Ship is for while nothing has shipped, with a request to start from that it doesn't send", async () => {
  await reads({});
  const view = ship();
  expect([...view.querySelectorAll("h2")].map((e) => e.textContent)).toEqual(["Nothing shipped from Yoke yet"]);
  expect(intro(view)!.textContent).toContain("Ship is where your work goes out to people, such as a web page, an app or a release.");
  intro(view)!.querySelector<HTMLButtonElement>(".btn.primary")!.click();
  expect(writeRequest).toHaveBeenCalledWith(project, expect.stringMatching(/^Make a simple web page/));
  expect(chat.sendMessage).not.toHaveBeenCalled();
  const other = view.querySelector<HTMLDetailsElement>(".deploy-already")!;
  expect([other.open, !!other.querySelector(".deploy-document"), !!other.querySelector(".deploy-note-write")]).toEqual([false, true, true]);
});

it.each(["this Mac", "the host's Mac"])("offers no request to agents where %s has none in the project", async (where) => {
  if (where === "this Mac") project = { ...project, kitchen: { host: "local", name: `no-swarm:${project.id}` } };
  else app.state.status.set(project.id, { without_agents: true });
  await reads({});
  for (const tab of [intro(ship())!, noTasks(project)]) {
    expect(tab.querySelector("h2")).not.toBeNull();
    expect([tab.querySelector(".empty-tab-example"), tab.querySelector("button.primary")]).toEqual([null, null]);
  }
  // Nor to a Concierge that isn't there: only the note to write, once something else ships it too.
  for (const view of [ship(), ship({ methods: [{ name: "Release", evidence: "v1", candidate: true }] })]) {
    expect(view.querySelector(".deploy-title")!.textContent).not.toContain("Concierge");
    expect(view.querySelector(".deploy-note-write > summary")!.textContent).toBe("Write it yourself");
  }
});

it("keeps the other ways to say how it ships open across a redraw, once opened", async () => {
  await reads({});
  const s = state();
  const draw = () => { const v = discoveryView(project, s as never, vi.fn()); document.body.replaceChildren(v); return v.querySelector<HTMLDetailsElement>(".deploy-already")!; };
  const first = draw();
  first.open = true;
  first.dispatchEvent(new Event("toggle"));
  expect(draw().open).toBe(true);
});

it("leaves the first step to Deploy preview once the folder has something to deploy", async () => {
  await reads({ site: "dist" });
  expect(intro(ship())).not.toBeNull();
  expect(intro(ship())!.querySelector("button.primary")).toBeNull();
});

it.each([
  ["a taken-down preview", { history: [{ action: "take_down" }] }],
  ["a live preview", { live: "https://x.example" }],
  ["a preview the relay holds", { pack: { state: "paused" } }],
  ["a product of its own", { products: [{ id: "p.a", name: "Dash" }] }],
  ["a preview this Mac never logged", { unlisted: [{ id: "p.b" }] }],
  ["a project on another Mac", { local: false }],
  ["a site that couldn't be read", new Error("x")],
])("keeps Ship's usual words, and its request to the Concierge in view, for %s", async (_what, site) => {
  await reads(site);
  const view = ship();
  expect(intro(view)).toBeNull();
  expect(view.querySelector("header > .deploy-document")).not.toBeNull();
});

it("doesn't say nothing has shipped when GitHub or the note couldn't be read", async () => {
  await reads({});
  const repository = "acme/garden";
  expect(intro(ship({ repository, warnings: [], open_pulls: [] }))).not.toBeNull();
  expect(intro(ship({ repository, warnings: [], open_pulls: null }))).toBeNull();
  expect(intro(ship({ repository, warnings: ["Could not inspect GitHub releases."], open_pulls: [] }))).toBeNull();
  expect(intro(ship({ warnings: [NO_ORIGIN, "The deployment note couldn't be read."] }))).toBeNull();
});

it("drops Ship's first words once something ships or is on its way", async () => {
  await reads({});
  for (const more of [{ methods: [{ name: "Release", evidence: "v1", candidate: true }] }, { repository: "acme/garden", warnings: [], open_pulls: [{ number: 1 }] }, { instructions: "How", needs_instructions: false }]) expect(intro(ship(more))).toBeNull();
  expect(intro(ship({}, { sent: true }))).toBeNull();
});

it("offers Build's example to whoever can ask for a task, and only the words to a Viewer or on the server", () => {
  const says = "Build shows this project's tasks: what's waiting, what agents are working on, and what's done.";
  const button = () => { const el = noTasks(project); expect(el.textContent).toContain(says); return el.querySelector("button"); };
  button()!.click();
  expect(writeRequest).toHaveBeenCalledWith(project, expect.stringMatching(/^Break the first version/));
  role.access = "viewer";
  expect(button()).toBeNull();
  role.access = "contributor";
  role.server = {};
  expect(button()).toBeNull();
  role.server = undefined;
});

it.each(["deploy_inspect", "site_deploy_state"])("takes back that nothing has shipped when a Refresh can't read %s, until a read works again", async (failing) => {
  let answer: () => Promise<void> = async () => {};
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === failing) await answer();
    return cmd === "deploy_inspect" ? value : cmd === "site_deploy_state" ? folder : null;
  });
  const settle = () => new Promise((done) => setTimeout(done));
  const refresh = async () => { deployView(project).querySelector<HTMLButtonElement>(".deploy-refresh")!.click(); await settle(); };
  const says = () => deployView(project).querySelector("h2")!.textContent;
  deployView(project);
  await settle();
  expect(says()).toBe("Nothing shipped from Yoke yet");
  answer = () => Promise.reject(new Error("offline"));
  await refresh();
  expect(says()).toBe("Document how the Garden project ships");
  expect(deployView(project).querySelector("header > .deploy-document")).not.toBeNull();
  let arrive!: () => void;
  answer = () => new Promise((done) => { arrive = done; });
  await refresh();
  expect(says()).toBe("Document how the Garden project ships");
  arrive();
  await settle();
  expect(says()).toBe("Nothing shipped from Yoke yet");
});

it("goes by the last read of the site, not by how a deploy went", async () => {
  let deploy: () => Promise<object> = async () => ({ ok: false, reason: "No credits left." });
  let fails = false;
  app.call.mockImplementation(async (cmd: string) => {
    if (cmd === "site_deploy") return deploy();
    if (cmd === "site_deploy_state" && fails) throw new Error("offline");
    return cmd === "deploy_inspect" ? value : cmd === "site_deploy_state" ? { ...folder, site: "dist" } : null;
  });
  const settle = () => new Promise((done) => setTimeout(done));
  const press = async (what: string) => { deployView(project).querySelector<HTMLButtonElement>(what)!.click(); await settle(); };
  const says = () => deployView(project).querySelector("h2")!.textContent;
  deployView(project);
  await settle();
  await press(".deploy-site");
  expect(deployView(project).textContent).toContain("No credits left.");
  expect(says()).toBe("Nothing shipped from Yoke yet");
  fails = true;
  await press(".deploy-refresh");
  deploy = () => new Promise(() => {});
  await press(".deploy-site");
  expect(says()).toBe("Document how the Garden project ships");
});

it("keeps the other ways to say how it ships closed once closed, with a note half typed or after a failed request", async () => {
  await reads({});
  for (const [words, over] of [["Ships from CI", {}], [null, { sendError: "Couldn't send" }]] as const) {
    typed(words);
    const s = state({}, over);
    const draw = () => { const v = discoveryView(project, s as never, vi.fn()); document.body.replaceChildren(v); return v.querySelector<HTMLDetailsElement>(".deploy-already")!; };
    const first = draw();
    expect(first.open).toBe(true);
    first.open = false;
    first.dispatchEvent(new Event("toggle"));
    expect(draw().open).toBe(false);
  }
});

it("opens the other ways again when a request sent from there fails after they were closed", async () => {
  await reads({});
  const s = state();
  const draw = () => { const v = discoveryView(project, s as never, vi.fn()); document.body.replaceChildren(v); return v.querySelector<HTMLDetailsElement>(".deploy-already")!; };
  const first = draw();
  let fail!: (e: Error) => void;
  chat.sendMessage.mockReturnValue(new Promise((_, no) => (fail = no)));
  first.querySelector<HTMLButtonElement>(".deploy-document")!.click();
  first.open = false;
  first.dispatchEvent(new Event("toggle"));
  expect(draw().open).toBe(false);
  fail(new Error("offline"));
  await vi.waitFor(() => expect(draw().open).toBe(true));
});

it("opens both folds again when saving the note fails after they were closed", async () => {
  await reads({});
  typed("Ships from CI");
  const s = state();
  const draw = () => { const v = discoveryView(project, s as never, vi.fn()); document.body.replaceChildren(v); return [".deploy-already", ".deploy-note-write"].map((c) => v.querySelector<HTMLDetailsElement>(c)!); };
  const first = draw();
  let fail!: (e: Error) => void;
  app.call.mockReturnValue(new Promise((_, no) => (fail = no)));
  first[1].querySelector<HTMLButtonElement>(".deploy-note-save, button")!.click();
  for (const fold of first) { fold.open = false; fold.dispatchEvent(new Event("toggle")); }
  expect(draw().map((f) => f.open)).toEqual([false, false]);
  fail(new Error("offline"));
  await vi.waitFor(() => expect(draw().map((f) => f.open)).toEqual([true, true]));
  expect(document.querySelector(".deploy-note-write [role=alert]")!.textContent).toContain("couldn't save the note");
});

it("keeps the note's form open in its fold until the saved note is read back", async () => {
  await reads({});
  typed("Ships from CI");
  const s = state();
  let readBack!: () => void;
  const again = vi.fn(() => new Promise<void>((done) => (readBack = done)));
  const draw = () => { const v = discoveryView(project, s as never, again); document.body.replaceChildren(v); return [".deploy-already", ".deploy-note-write"].map((c) => v.querySelector<HTMLDetailsElement>(c)!); };
  const form = draw()[1];
  app.call.mockResolvedValue(null);
  form.querySelector<HTMLButtonElement>("button")!.click();
  await vi.waitFor(() => expect(again).toHaveBeenCalled());
  const folds = draw();
  expect(folds.map((f) => f.open)).toEqual([true, true]);
  expect(folds[1].querySelector("button")!.textContent).toBe("Saved");
  expect(folds[1].querySelector("textarea")!.value).toBe("Ships from CI");
  readBack();
  await vi.waitFor(() => expect(draw()[1].querySelector("textarea")!.value).toBe(""));
});
