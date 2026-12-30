// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const site = { id: "site", name: "Site" }, plans = { id: "plans", name: "Plans" };
const call = vi.hoisted(() => vi.fn());
vi.mock("../app", () => ({ call, state: { role: "host", projects: [{ id: "site", name: "Site" }], selected: "site" }, render: () => {}, setMode: () => {} }));
const guest = vi.hoisted(() => ({ is: false, room: null as null | { connected: boolean; host_online: boolean; server?: object } }));
vi.mock("../role", () => ({ isGuestIn: () => guest.is, admittedOwner: () => guest.room, callOwner: (s: string) => (guest.is ? s.replace(/[Tt]he owner/, "Marlow") : s) }));

import { answeredOn, openLinkDialog, plusMenu, type LinksView, type ProjectLink } from "./projectLinks";
import { sharingDrawn, sharingSection } from "../sharingSettings";

const link = (over: Partial<ProjectLink> = {}): ProjectLink => ({ id: "lnk_1", way: "reads", project: "plans", name: "Plans", by_name: "Sam", at: 1, paused: null, may_remove: true, ...over });
const view = (over = {}): LinksView => ({ on: true, share_data: "admins", may_set: true, links: [], offers: [{ project: "plans", name: "Plans" }], left_out: null, ...over });
const pickPlans = (pick = $<HTMLSelectElement>(".link-dialog select")!) => { pick.value = "plans"; pick.dispatchEvent(new Event("change")); };
const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);
const flush = () => new Promise((r) => setTimeout(r));

beforeEach(() => {
  call.mockReset();
  vi.useRealTimers();
  [guest.is, guest.room] = [false, null];
  answeredOn.clear();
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
  guest.is = true;
  show(site as never);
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

it.each(["io", "refused"])("shows nothing after another failed first read (%s), and claims nothing once it was on", async (kind) => {
  const lost = async () => { throw { kind, message: "connection reset (os error 54)" }; };
  expect((await settings(lost)).hidden).toBe(true);
  const left = await settings(async () => view()), el = await settings(async () => view());
  left.remove();
  call.mockImplementation(lost);
  left.querySelector("select")!.dispatchEvent(new Event("change"));
  await flush();
  expect([el.hidden, el.querySelector("select"), el.querySelector("[role=status]")!.textContent!.split(". ")[0]]).toEqual([false, null, "Yoke couldn't read this project's sharing settings"]);
});

it.each([["saved", "none", undefined], ["refused", "admins", "Sharing settings for Site: Not saved."]])("reads again in Settings opened since a change that is then %s, with a notice if it failed", async (_, inForce, notice) => {
  let answer = () => {}, share_data = "admins";
  const core = (cmd: string) => (cmd === "project_links" ? Promise.resolve(view({ share_data })) : new Promise((yes, no) => (answer = () => {
    share_data = inForce;
    notice ? no({ kind: "refused", message: "Not saved." }) : yes(view({ share_data }));
  })));
  const left = await settings(core as never);
  left.querySelector("select")!.dispatchEvent(new Event("change"));
  left.remove();
  const el = await settings(core as never);
  el.querySelector("select")!.focus();
  answer();
  await flush();
  expect([el.querySelector("select")!.value, document.activeElement, $(".toast")?.textContent]).toEqual([inForce, el.querySelector("select"), notice]);
});

it.each([["anyone but an Admin", null], ["an Admin of one on the server", { connected: true, host_online: true, server: {} }]])("asks nothing about a joined project for %s", (_, room) => {
  [guest.is, guest.room] = [true, room];
  plus()(site as never);
  expect(sharingSection(call as never)).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

const admin = (host_online = true) => { guest.is = true; guest.room = { connected: true, host_online }; };
const status = (el: HTMLElement) => el.querySelector("[role=status]")!.textContent;
const SLOW = { kind: "failed", message: "The owner's Yoke didn't answer. It has to be open and online for this; try again." };
const OLD = { kind: "failed", message: "The owner's Yoke needs an update before an Admin can do this." };

it("gives an Admin of a joined project the + and the links, and says why two are paused", async () => {
  admin();
  const el = await settings(async () => view({ may_set: false, links: [link({ paused: "offline" }), link({ way: "read_by", paused: "elsewhere" })] }));
  plus()(site as never);
  await flush();
  expect([!!$(".plus-button"), el.querySelector("select"), el.querySelectorAll("li button").length]).toEqual([true, null, 2]);
  expect([...el.querySelectorAll("li .help")].map((x) => x.textContent)).toEqual(["Linked by Sam. Paused: Yoke can't confirm right now that whoever made this link is still an Admin of Plans.", "Linked by Sam. Paused: one of these projects hasn't finished moving to a server."]);
});

it("takes the + away while the Owner's Yoke is offline, and asks one that didn't answer again after a while", async () => {
  admin();
  call.mockResolvedValue(view());
  const show = plus(), draw = async () => { show(site as never); await flush(); return [!!$(".plus-button"), call.mock.calls.length]; };
  expect(await draw()).toEqual([true, 1]);
  admin(false);
  $(".plus-button")!.focus();
  expect([await draw(), document.activeElement!.id]).toEqual([[false, 1], "attach"]);
  admin();
  call.mockRejectedValue(SLOW);
  expect([await draw(), await draw()]).toEqual([[false, 2], [false, 2]]);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
  call.mockRejectedValue(OLD);
  expect(await draw()).toEqual([false, 3]);
  vi.setSystemTime(Date.now() + 31_000);
  expect(await draw()).toEqual([false, 3]);
});

it("shows no old links while the Owner's Yoke is asked again or doesn't answer", async () => {
  admin();
  const el = await settings(async () => view({ may_set: false, links: [link()] }));
  let fail = (_: unknown) => {};
  call.mockImplementation(() => new Promise((_, no) => (fail = no)));
  admin(false);
  sharingDrawn();
  expect([el.querySelector("li"), status(el)]).toEqual([null, "Asking Marlow's Yoke…"]);
  fail(SLOW);
  await flush();
  expect(status(el)).toMatch(/^Marlow's Yoke didn't answer/);
  call.mockResolvedValue(view({ may_set: false, links: [link()] }));
  el.querySelector("button")!.click();
  await flush();
  // A Remove nobody answered: whether the link is still there isn't known, and nothing waits again.
  call.mockClear();
  call.mockRejectedValue(SLOW);
  el.querySelector<HTMLButtonElement>("li button")!.click();
  await flush();
  expect([el.querySelector("li"), el.querySelector("button")!.textContent, call.mock.calls.length]).toEqual([null, "Check again", 1]);
  expect(status(el)).toMatch(/^Marlow's Yoke didn't answer/);
  guest.room = null;
  sharingDrawn();
  expect(el.hidden).toBe(true);
});

it.each(["Remove", "read"].flatMap((ask) => ["role lost", "asked again"].flatMap((since) => ["answered", "refused"].map((end) => [ask, since, end]))))("draws nothing of a %s overtaken by something newer: %s, then %s", async (ask, since, end) => {
  admin();
  const el = await settings(async () => view({ links: [link()] }));
  let answer = () => {};
  call.mockImplementation(() => new Promise((yes, no) => (answer = () => (end === "answered" ? yes(view({ links: [link()] })) : no({ kind: "failed", message: "Late." })))));
  if (ask === "Remove") el.querySelector<HTMLButtonElement>("li button")!.click();
  else { admin(false); sharingDrawn(); }
  call.mockRejectedValue(SLOW);
  if (since === "role lost") guest.room = null;
  else admin(ask === "read");
  sharingDrawn();
  await flush();
  answer();
  await flush();
  const lost = since === "role lost";
  expect([el.hidden, el.querySelector("li"), el.querySelector("button")?.textContent, status(el)!.split(".")[0]]).toEqual([lost, null, lost ? undefined : "Check again", lost ? "" : "Marlow's Yoke didn't answer"]);
  // The person pressed Remove, so they hear that it failed.
  expect($(".toast")?.textContent).toBe(ask === "Remove" && end === "refused" ? "Sharing settings for Site: Late." : undefined);
});

it("says once that the Owner's Yoke is too old", async () => {
  admin();
  const old = async () => { throw OLD; };
  const first = await settings(old);
  expect([first.hidden, status(first), first.querySelector("button")]).toEqual([false, "Marlow's Yoke needs an update before an Admin can do this.", null]);
  expect((await settings(old)).hidden).toBe(true);
});
