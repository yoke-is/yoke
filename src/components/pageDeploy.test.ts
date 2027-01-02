// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { observeStop, stopped } from "../stopSignal";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { role: "host", projects: [
  { id: "p", kitchen: { host: "local" } }, { id: "remote", kitchen: { host: "worker" } },
] } }));
const chat = vi.hoisted(() => ({ chat: { threads: new Map() }, replaceThread: vi.fn() }));
vi.mock("../app", () => app);
vi.mock("../chat", () => chat);
import { deployPage, pageDeployAccess } from "./pageDeploy";
import { onPreviewChange } from "./sitePreview";
const page = { kind: "page" as const, id: "landing", src: "http://localhost:3000/", alt: "Landing", revision: "r1" };
const project = app.state.projects[0] as never;
const url = "https://built.example.test/";
const event = { type: "posted", id: "pub", file: "yoke-preview/pub.json", at: 1, text: "preview" };
const site = { local: true, site: "dist", live: null as string | null, access: "permissioned", pack: { state: "none", price_credits: 5, paid_until: null } };
const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>(".page-deploy-dialog button")].find(b => b.textContent === text)!;
const question = () => document.querySelector<HTMLDialogElement>("dialog.confirm-dialog");
/** Press the dialog's own close button, and yes to its question. */
const closeAnyway = (label: string) => {
  button(label).click();
  expect(question()!.querySelector("h2")!.textContent).toBe("Close without sharing?");
  question()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
};
beforeEach(() => {
  observeStop(false); app.call.mockReset(); app.render.mockClear(); chat.replaceThread.mockReset(); chat.chat.threads.clear();
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? site : cmd === "site_deploy" ? { ok: true, url } : event);
});
afterEach(() => { stopped(); document.body.replaceChildren(); });

it("offers no publishing or automatic settings read to guests, remote projects or missing projects", () => {
  expect(pageDeployAccess("p", true).deploy).toBeUndefined();
  expect(pageDeployAccess("remote", false).deploy).toBeUndefined();
  expect(pageDeployAccess("missing", false).deploy).toBeUndefined();
  expect(pageDeployAccess("p", false).deploy).toBeTypeOf("function");
  expect(app.call).not.toHaveBeenCalled();
});

it("shows built-file scope, membership and price before publishing, then updates the shared thread", async () => {
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  expect(document.body.textContent).toContain("Publishes dist");
  expect(document.body.textContent).toContain("5 credits");
  expect(document.body.textContent).toContain("only signed-in project members");
  expect(app.call.mock.calls.map(c => c[0])).toEqual(["site_deploy_state"]);
  const changed: string[] = [];
  const stop = onPreviewChange((id) => changed.push(id));
  button("Deploy and share").click(); await done;
  stop();
  // Other copies of the preview (the Deploy tab's, an epic panel's) are told to read it again.
  expect(changed).toEqual(["p"]);
  expect(app.call).toHaveBeenCalledWith("page_preview_share", { id: "p", url, source: { id: "landing", url: page.src, title: page.alt, revision: "r1" } });
  expect(chat.replaceThread).toHaveBeenCalledWith("p", [event]);
});

it("says a page card's project deploys as its own Worker, or why it can't deploy", async () => {
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? { ...site, site: "public", worker: "wrangler.jsonc" } : null);
  void deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  expect(document.body.textContent).toContain("Builds the Worker in wrangler.jsonc, then publishes it with public/. This shares the Worker and uploaded files, not the dev server.");
  document.body.replaceChildren();
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? { ...site, site: null, refused: "wrangler.toml couldn't be read as a wrangler config." } : null);
  void deployPage(project, page);
  await vi.waitFor(() => expect(document.body.textContent).toContain("wrangler.toml couldn't be read as a wrangler config."));
  expect(document.body.textContent).not.toContain("No built site found");
  expect(button("Deploy and share").disabled).toBe(true);
});

it("retries only sharing after a successful upload whose share failed", async () => {
  let attempts = 0;
  app.call.mockImplementation(async cmd => {
    if (cmd === "site_deploy_state") return site;
    if (cmd === "site_deploy") return { ok: true, url };
    if (!attempts++) throw new Error("disk unavailable");
    return event;
  });
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  await vi.waitFor(() => expect(button("Retry sharing").disabled).toBe(false));
  expect(document.body.textContent).toContain("Preview deployed, but its link wasn't shared");
  button("Retry sharing").click(); await done;
  expect(app.call.mock.calls.filter(c => c[0] === "site_deploy")).toHaveLength(1);
  expect(app.call.mock.calls.filter(c => c[0] === "page_preview_share")).toHaveLength(2);
});

it("tells other copies of the preview to read it again when a deploy fails", async () => {
  app.call.mockImplementation(async cmd => {
    if (cmd === "site_deploy_state") return site;
    throw new Error("connection reset");
  });
  const changed: string[] = [];
  const stop = onPreviewChange((id) => changed.push(id));
  try {
    void deployPage(project, page);
    await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
    button("Deploy and share").click();
    await vi.waitFor(() => expect(document.body.textContent).toContain("The preview wasn't deployed. Try again."));
    // It may have reached the relay before the answer was lost.
    expect(changed).toEqual(["p"]);
  } finally { stop(); }
});

it("labels a settings read as reading, not sharing", async () => {
  let answer!: (value: object) => void;
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? new Promise(resolve => { answer = resolve; }) : event);
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Reading settings…").disabled).toBe(true));
  expect(document.body.textContent).not.toContain("Sharing");
  answer(site);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Close").click(); await done;
});

it("says closing after a failed share drops the retry, and reopening deploys again", async () => {
  let live: string | null = null;
  app.call.mockImplementation(async cmd => {
    if (cmd === "site_deploy_state") return { ...site, live };
    if (cmd === "site_deploy") { live = url; return { ok: true, url }; }
    throw new Error("disk unavailable");
  });
  const first = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  await vi.waitFor(() => expect(button("Retry sharing").disabled).toBe(false));
  expect(document.body.textContent).toContain("Closing or Stop drops this retry: sharing later uploads the build again.");
  button("Refresh").click();
  await vi.waitFor(() => expect(button("Retry sharing").disabled).toBe(false));
  expect(document.body.textContent).toContain("Closing or Stop drops this retry");
  closeAnyway("Close without sharing"); await first;
  const second = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  expect(button("Close")).toBeDefined();
  button("Deploy and share").click();
  await vi.waitFor(() => expect(button("Retry sharing").disabled).toBe(false));
  expect(app.call.mock.calls.filter(c => c[0] === "site_deploy")).toHaveLength(2);
  closeAnyway("Close without sharing"); await second;
});

it("keeps the dropped-retry warning when a Refresh after a failed share can't read settings", async () => {
  let reads = 0;
  app.call.mockImplementation(async cmd => {
    if (cmd === "site_deploy_state") { if (reads++) throw new Error("offline"); return site; }
    if (cmd === "site_deploy") return { ok: true, url };
    throw new Error("disk unavailable");
  });
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  await vi.waitFor(() => expect(button("Retry sharing").disabled).toBe(false));
  button("Refresh").click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Couldn't read preview settings"));
  expect(document.body.textContent).toContain("Closing or Stop drops this retry");
  closeAnyway("Close without sharing"); await done;
});

it.each(["public", "permissioned"])("redeploys existing %s access through the current room before sharing", async access => {
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? { ...site, live: url, access } : cmd === "site_deploy" ? { ok: true, url } : event);
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  expect(document.body.textContent).toContain(access === "public" ? "Public: anyone with its address" : "Only signed-in project members, and anyone who used a link from Use, can open this preview.");
  button("Deploy and share").click(); await done;
  expect(app.call.mock.calls.map(c => c[0])).toEqual(["site_deploy_state", "site_deploy", "page_preview_share"]);
});

// The relay gates both on this deploy, whatever they were before.
it.each([
  ["from before the sign-in gate", { access: "ungated", pack: { ...site.pack, state: "live" } }],
  ["that was taken down elsewhere", { access: null, pack: { ...site.pack, state: "down" } }],
])("says a preview %s will be Permissioned, not that it keeps its access", async (_, answer) => {
  app.call.mockImplementation(async () => ({ ...site, live: url, ...answer }));
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  expect(document.body.textContent).toContain("New previews are Permissioned");
  expect(document.body.textContent).not.toContain("couldn't be read");
  button("Close").click(); await done;
});

it.each([
  ["a removed project", { kind: "store", message: "settings: no project 01KABC" }, "The preview wasn't deployed. Try again."],
  ["an unreadable file", { kind: "store", message: "/Users/ana/Library/projects.json: Permission denied" }, "The preview wasn't deployed. Try again."],
  ["a refusal written for a person", { kind: "invalid", message: "This project was removed from Yoke, so nothing was deployed." }, "This project was removed from Yoke, so nothing was deployed."],
  ["Stop", { kind: "stopped", message: "Everything is stopped. Resume to deploy a preview." }, "Everything is stopped. Resume to deploy a preview."],
])("says in plain words why a deploy failed: %s", async (_, error, shown) => {
  app.call.mockImplementation(async cmd => { if (cmd === "site_deploy_state") return site; throw error; });
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  expect(document.querySelector(".page-deploy-dialog [role=status]")!.textContent).toBe(shown);
  expect(app.call.mock.calls.some(c => c[0] === "page_preview_share")).toBe(false);
  button("Close").click(); await done;
});

it("does not share a refused deployment or a late upload after Stop and Resume", async () => {
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? site : { ok: false, reason: "Build the site first." });
  const refused = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("Build the site first."));
  expect(app.call.mock.calls.some(c => c[0] === "page_preview_share")).toBe(false);
  button("Close").click(); await refused;
  let finish!: (value: object) => void;
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? site : new Promise(resolve => { finish = resolve; }));
  const late = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  stopped(); observeStop(false); finish({ ok: true, url }); await late;
  await Promise.resolve();
  expect(app.call.mock.calls.some(c => c[0] === "page_preview_share")).toBe(false);
  expect(chat.replaceThread).not.toHaveBeenCalled();
});

it("the Close button asks while a preview is being shared, and Cancel lets the sharing finish", async () => {
  let finish!: (value: object) => void;
  app.call.mockImplementation(async cmd => cmd === "site_deploy_state" ? site : cmd === "site_deploy" ? new Promise(resolve => { finish = resolve; }) : event);
  const done = deployPage(project, page);
  await vi.waitFor(() => expect(button("Deploy and share").disabled).toBe(false));
  button("Deploy and share").click();
  button("Close").click();
  expect(question()!.querySelector("h2")!.textContent).toBe("Close without sharing?");
  question()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
  finish({ ok: true, url }); await done;
  expect(chat.replaceThread).toHaveBeenCalledWith("p", [event]);
});
