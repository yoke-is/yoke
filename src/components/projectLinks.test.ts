// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const site = { id: "site", name: "Site" }, plans = { id: "plans", name: "Plans" };
const call = vi.hoisted(() => vi.fn());
vi.mock("../app", () => ({ call, state: { role: "host", projects: [{ id: "site", name: "Site" }], selected: "site" }, render: () => {}, setMode: () => {} }));
const guest = vi.hoisted(() => ({ is: false }));
vi.mock("../role", () => ({ isGuestIn: () => guest.is }));

import { openLinkDialog, plusMenu, type LinksView, type ProjectLink } from "./projectLinks";
import { sharingChanged, sharingSection } from "../sharingSettings";

const link = (over: Partial<ProjectLink> = {}): ProjectLink => ({ id: "lnk_1", way: "reads", project: "plans", name: "Plans", by_name: "Sam", at: 1, paused: null, may_remove: true, ...over });
const view = (over = {}): LinksView => ({ on: true, share_data: "admins", may_set: true, links: [], offers: [{ project: "plans", name: "Plans" }], left_out: null, ...over });
const pickPlans = (pick = $<HTMLSelectElement>(".link-dialog select")!) => { pick.value = "plans"; pick.dispatchEvent(new Event("change")); };
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);
const flush = () => new Promise((r) => setTimeout(r));

beforeEach(() => {
  call.mockReset();
  guest.is = false;
  document.body.innerHTML = '<div class="vc-box"><button id="attach"></button></div>';
});
const plus = () => plusMenu($("#attach")!);
async function settings(answer: () => Promise<unknown>) {
  call.mockImplementation(answer);
  const el = sharingSection(call as never)!;
  document.body.append(el);
  await flush();
  return el;
}

it.each([
  ["off", async () => ({ on: false })],
  ["not there yet", async () => null],
  ["missing from this Yoke", async () => { throw { kind: "failed", message: "Command project_links not found" }; }],
])("shows nothing when the feature is %s: no + on the page, and no Sharing section", async (_, answer) => {
  const before = document.body.innerHTML;
  call.mockImplementation(answer);
  plus()(site as never);
  await flush();
  expect(call).toHaveBeenCalledWith("project_links", { project: "site" });
  expect(document.body.innerHTML).toBe(before);
  expect((await settings(answer)).hidden).toBe(true);
});

it("shows + only in a project that answers on, whichever answer comes last", async () => {
  let late = (_: LinksView) => {};
  call.mockImplementation((_: string, a: { project: string }) => (a.project === "site" ? new Promise((r) => (late = r)) : Promise.resolve({ on: false })));
  const show = plus();
  show(site as never);
  show(plans as never);
  late(view());
  await flush();
  expect($(".plus-button")).toBeNull();
  show(site as never);
  late(view());
  await flush();
  expect($(".plus-button")!.nextElementSibling!.id).toBe("attach");
  show(plans as never);
  expect($(".plus-button")).toBeNull();
});

it("says what linking opens up before Link can be pressed, then links", async () => {
  call.mockResolvedValue(view({ left_out: "elsewhere" }));
  openLinkDialog(site as never, $("#attach")!);
  await flush();
  const go = $<HTMLButtonElement>(".link-actions .primary")!;
  expect([go.disabled, $(".link-words")!.hidden]).toEqual([true, true]);
  expect($(".link-dialog [role=status]")!.textContent).toBe("Only projects run by the same Mac's Yoke can be linked, so some of yours aren't here.");
  pickPlans();
  const words = $(".link-words:not([hidden])")!.textContent!;
  for (const said of ["will be able to read the Library, tasks and Memory of Plans", "Everyone in Site, Viewers included", "can go on to projects that read Site", "It can't catch private talk", "can't be taken back", "a rule and a log, not a wall"]) expect(words).toContain(said);
  go.click();
  await flush();
  expect(call).toHaveBeenLastCalledWith("project_link_add", { project: "site", source: "plans" });
  expect($(".link-dialog")).toBeNull();
  expect(document.activeElement!.id).toBe("attach");
});

it("keeps the dialog open with the reason when a link is refused, and says it even once closed", async () => {
  let refuse = (_: unknown) => {};
  call.mockImplementation((cmd: string) => (cmd === "project_links" ? Promise.resolve(view()) : new Promise((_, no) => (refuse = no))));
  for (const closed of [false, true]) {
    openLinkDialog(site as never, $("#attach")!);
    await flush();
    pickPlans();
    $(".link-actions .primary")!.click();
    if (closed) $(".link-dialog .dialog-x")!.click();
    refuse({ kind: "failed", message: "This version of Yoke can't link projects." });
    await flush();
    expect($(closed ? ".toast" : ".link-dialog [role=status]")!.textContent).toBe("This version of Yoke can't link projects.");
    $(".link-dialog .dialog-x")?.click();
  }
});

it("lets the Owner change who can share, and puts back what is in force when that fails", async () => {
  const el = await settings(async () => view());
  const select = () => el.querySelector("select")!;
  const pick = async (value: string) => { select().value = value; select().dispatchEvent(new Event("change")); await flush(); await flush(); };
  expect([...select().options].map((o) => o.textContent)).toEqual(["Owner and Admins", "Owner only", "No one"]);
  call.mockResolvedValue(view({ share_data: "none" }));
  await pick("none");
  expect(call).toHaveBeenLastCalledWith("project_links_set", { project: "site", share_data: "none" });
  expect(select().value).toBe("none");
  call.mockImplementation(async (cmd: string) => { if (cmd === "project_links") return view({ share_data: "none" }); throw { kind: "failed", message: "Yoke couldn't save that, so nothing changed." }; });
  await pick("admins");
  expect([select().value, el.querySelector("[role=status]")!.textContent]).toEqual(["none", "Yoke couldn't save that, so nothing changed."]);
});

it("gives nothing to press to someone who may not change it, and reads an unknown setting as No one", async () => {
  const el = await settings(async () => view({ may_set: false, share_data: "later", links: [link({ may_remove: false })] }));
  expect(el.querySelectorAll("select, button")).toHaveLength(0);
  expect(el.textContent).toContain("Who can share Site with other projects: No one");
});

it("lists links both ways, names the project whose setting pauses one, and removes one", async () => {
  const el = await settings(async () => view({ links: [link(), link({ paused: "owner_only" }), link({ paused: "" as never }), link({ id: "lnk_2", way: "read_by", paused: "locked" })] }));
  expect([...el.querySelectorAll("li > div")].map((x) => x.textContent)).toEqual(["Site reads PlansLinked by Sam.", "Site reads PlansLinked by Sam. Paused: only the Owner of Plans can share it now, and an Admin made this link.", "Site reads PlansLinked by Sam. Paused: nothing is read through it for now.", "Plans reads SiteLinked by Sam. Paused: Site is set to share with no one."]);
  call.mockResolvedValue(view());
  el.querySelectorAll<HTMLButtonElement>("li button")[3].click();
  await flush();
  expect(call).toHaveBeenLastCalledWith("project_link_remove", { project: "site", id: "lnk_2" });
  expect(el.querySelectorAll("li")).toHaveLength(0);
});

it("tells the Owner when the settings can't be read", async () => {
  const message = "Yoke couldn't read this project's sharing settings, so nothing is shared.";
  const el = await settings(async () => { throw { kind: "refused", message }; });
  expect([el.hidden, el.querySelector("[role=status]")!.textContent]).toEqual([false, message]);
});

it("keeps Sharing hidden when the first read fails without the app saying the feature is on", async () => {
  const lost = async () => { throw { kind: "io", message: "connection reset (os error 54)" }; };
  expect((await settings(lost)).hidden).toBe(true);
  // One already on stays, and claims nothing about what is shared.
  const el = await settings(async () => view());
  call.mockImplementation(lost);
  sharingChanged();
  await flush();
  expect([el.hidden, el.querySelector("select")]).toEqual([false, null]);
  expect(el.querySelector("[role=status]")!.textContent).toMatch(/^Yoke couldn't read this project's sharing settings\. Try again/);
});

/** Settings with a change to "none" under way, left and opened again before its answer. */
async function leftWhileSaving() {
  let inForce = "admins", answer = { ok: () => {}, fail: () => {} };
  const answers = async (cmd: string) => {
    if (cmd !== "project_links_set") return view({ share_data: inForce });
    return new Promise((yes, no) => (answer = {
      ok: () => { inForce = "none"; yes(view({ share_data: inForce })); },
      fail: () => no({ kind: "refused", message: "Yoke couldn't save that, so nothing changed." }),
    }));
  };
  const left = await settings(answers as never);
  const select = left.querySelector("select")!;
  select.value = "none";
  select.dispatchEvent(new Event("change"));
  left.remove();
  const el = await settings(answers as never);
  const shown = () => el.querySelector("select")!;
  expect(shown().value).toBe("admins");
  shown().focus();
  return { answer, shown };
}

it("shows the setting in force when a change is answered after Settings was left and opened again", async () => {
  const { answer, shown } = await leftWhileSaving();
  answer.ok();
  await flush();
  await flush();
  expect(shown().value).toBe("none");
  expect(document.activeElement).toBe(shown());
  expect($(".toast")).toBeNull();
});

it("says in a notice that a change failed after Settings was left", async () => {
  const { answer, shown } = await leftWhileSaving();
  answer.fail();
  await flush();
  await flush();
  expect($(".toast")!.textContent).toBe("Sharing settings for Site: Yoke couldn't save that, so nothing changed.");
  expect(shown().value).toBe("admins");
});

it("shows a link in Settings that was opened before the link was made", async () => {
  let made = () => {}, links: ProjectLink[] = [];
  const answers = async (cmd: string) => (cmd === "project_link_add" ? new Promise((yes) => (made = () => { links = [link()]; yes(view({ links })); })) : view({ links }));
  call.mockImplementation(answers);
  openLinkDialog(site as never, $("#attach")!);
  await flush();
  pickPlans();
  $(".link-actions .primary")!.click();
  $(".link-dialog .dialog-x")!.click();
  const el = await settings(answers as never);
  expect(el.querySelectorAll("li")).toHaveLength(0);
  made();
  await flush();
  await flush();
  expect(el.querySelectorAll("li")).toHaveLength(1);
});

it("draws the newest answer, whichever read comes last", async () => {
  const reads: ((v: LinksView) => void)[] = [];
  const el = await settings(() => new Promise((r) => reads.push(r)));
  sharingChanged();
  await flush();
  reads[1](view({ share_data: "none" }));
  await flush();
  reads[0](view());
  await flush();
  expect(el.querySelector("select")!.value).toBe("none");
});

it("takes the + away when the project on screen becomes one this Mac joined", async () => {
  call.mockResolvedValue(view());
  const show = plus();
  show(site as never);
  await flush();
  expect($(".plus-button")).not.toBeNull();
  guest.is = true;
  show(site as never);
  expect($(".plus-button")).toBeNull();
});

it("asks nothing about a project shared with this Mac", () => {
  guest.is = true;
  plus()(site as never);
  expect(sharingSection(call as never)).toBeNull();
  expect(call).not.toHaveBeenCalled();
});
