// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { turns, type ChatEvent } from "../thread";

type Listed = { project: string; target: { kind: string; id: string }; ids_shown?: boolean; by_place?: boolean };
const message: Listed = { project: "p", target: { kind: "message", id: "01MADEBEFORE0000000000HIDE" } };
const task: Listed = { project: "p", target: { kind: "task", id: "yoke-mb1" } };
let held: Listed[] = [];
let refuse: string | null = null;
const call = vi.fn(async (cmd: string, args: { target?: Listed["target"] } = {}) => {
  if (cmd === "item_shares_made_before") return held;
  if (cmd === "item_share_revoke") {
    if (refuse) throw { kind: "failed", message: refuse };
    held = held.filter((l) => l.target.id !== args.target?.id);
  }
  return null;
});
const select = vi.fn();
const showInChat = vi.fn();
const pressToMakeAgain = vi.fn();
vi.mock("../app", () => ({ call, render: vi.fn(), select, setMode: vi.fn(), state: { projects: [{ id: "p", name: "Garden" }] } }));
let thread: ChatEvent[] = [];
vi.mock("../chat", () => ({ threadTurns: () => turns(thread) }));
vi.mock("./chatView", () => ({ showInChat }));
vi.mock("./secretLinkButton", () => ({ pressToMakeAgain }));
vi.mock("../context", () => ({ controlContext: vi.fn(), withContext: (el: HTMLElement) => el }));

const settle = () => new Promise((r) => setTimeout(r));
const { madeBeforeBar, forgetMadeBefore } = await import("./madeBeforeHide");
const { resetClosedBanners } = await import("./bannerClose");
const rows = () => [...(madeBeforeBar()?.querySelectorAll(".made-before-row") ?? [])].map((r) => r.textContent);
const press = (row = 0) => [...madeBeforeBar()!.querySelectorAll(".made-before-row")][row].querySelector("button")!.click();

beforeEach(() => {
  forgetMadeBefore();
  resetClosedBanners();
  localStorage.clear();
  call.mockClear();
  select.mockClear();
  showInChat.mockClear();
  pressToMakeAgain.mockClear();
  document.body.replaceChildren();
  held = [message, task];
  refuse = null;
  thread = [];
});

it("lists each link made before Hide sensitive data with Revoke, and revokes only the one pressed", async () => {
  expect(madeBeforeBar()).toBeNull();
  await settle();
  expect(madeBeforeBar()!.textContent).toContain("These 2 links were made before Hide sensitive data and still show their original text");
  expect(rows()).toEqual(["Garden: message msg-01MADEBEFORE0000000000HIDERevoke", "Garden: task-mb1Revoke"]);
  // Listing revokes nothing.
  expect(call.mock.calls.map(([cmd]) => cmd)).toEqual(["item_shares_made_before"]);
  press(0);
  await settle();
  expect(call).toHaveBeenCalledWith("item_share_revoke", { id: "p", target: message.target });
  expect(rows()).toEqual(["Garden: task-mb1Revoke"]);
  expect(madeBeforeBar()!.textContent).toContain("This link was made before Hide sensitive data and still shows its original text");
  expect(madeBeforeBar()!.textContent).toContain("Revoked. That link no longer opens.");
});

it("keeps a link whose revoke failed, and says why", async () => {
  madeBeforeBar();
  await settle();
  refuse = "The relay couldn't be reached.";
  press(1);
  await settle();
  expect(rows()).toHaveLength(2);
  expect(madeBeforeBar()!.textContent).toContain("The relay couldn't be reached.");
});

it("stays closed once closed, until the list changes", async () => {
  madeBeforeBar();
  await settle();
  madeBeforeBar()!.querySelector<HTMLButtonElement>(".banner-close")!.click();
  expect(madeBeforeBar()).toBeNull();
  held = [message, task, { project: "p", target: { kind: "epic", id: "yoke-mb2" } }];
  const { rereadMadeBefore } = await import("./madeBeforeHide");
  await rereadMadeBefore();
  expect(rows()).toHaveLength(3);
});

it("shows nothing when there is none, or the list can't be read", async () => {
  held = [];
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()).toBeNull();
  forgetMadeBefore();
  call.mockRejectedValueOnce({ kind: "host_only", message: "Only the owner can do that." });
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()).toBeNull();
});

it("reads the list again once it is a minute old, which also retries a failed read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    call.mockRejectedValueOnce({ kind: "failed", message: "The links couldn't be read." });
    madeBeforeBar();
    await settle();
    expect(madeBeforeBar()).toBeNull();
    vi.setSystemTime(Date.now() + 60_000);
    madeBeforeBar();
    await settle();
    expect(rows()).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("runs a read asked for while one is under way once it ends", async () => {
  let answer!: (v: Listed[]) => void;
  call.mockImplementationOnce(() => new Promise((r) => (answer = r)));
  const { rereadMadeBefore } = await import("./madeBeforeHide");
  const first = rereadMadeBefore();
  void rereadMadeBefore();
  // The second read finds what the Mac holds after the first answered.
  held = [task];
  answer([message, task]);
  await first;
  await settle();
  expect(rows()).toEqual(["Garden: task-mb1Revoke"]);
});

it("leaves out links of a project no longer on the list", async () => {
  held = [message, { project: "gone", target: { kind: "task", id: "yoke-mb9" } }];
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()!.textContent).toContain("This link was made before");
  expect(rows()).toEqual(["Garden: message msg-01MADEBEFORE0000000000HIDERevoke"]);
});

it("tells two replies of one message apart", async () => {
  const id = "01MADEBEFORE0000000000HIDE";
  held = [0, 1].map((n) => ({ project: "p", target: { kind: "message", id: `${id}#${n}` } }));
  madeBeforeBar();
  await settle();
  expect(rows()).toEqual([`Garden: message msg-${id} reply 1Revoke`, `Garden: message msg-${id} reply 2Revoke`]);
});

const shown: Listed = { project: "p", target: { kind: "message", id: "01IDSSHOWN0000000000000000" }, ids_shown: true };

it("offers Make again beside Revoke for a message link that still shows ids, and makes nothing again unpressed", async () => {
  held = [shown];
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()!.querySelector(".made-before-head")!.textContent).toBe("This message link was made before Hide sensitive data hid task, epic and PR numbers and still shows them to anyone who has it. Make it again to hide them, or revoke it.");
  expect(rows()).toEqual(["Garden: message msg-01IDSSHOWN0000000000000000still shows task, epic and PR numbersMake againRevoke"]);
  expect(call.mock.calls.map(([cmd]) => cmd)).toEqual(["item_shares_made_before"]);
  expect(showInChat).not.toHaveBeenCalled();
});

it("says what each row still shows when both kinds are listed", async () => {
  held = [message, shown];
  madeBeforeBar();
  await settle();
  expect(madeBeforeBar()!.querySelector(".made-before-head")!.textContent).toBe("These 2 links show anyone who has them more than Hide sensitive data hides now. Make a message link again to hide its task, epic and PR numbers, or revoke any you no longer want open.");
  expect(rows()).toEqual([
    "Garden: message msg-01MADEBEFORE0000000000HIDEstill shows its original textRevoke",
    "Garden: message msg-01IDSSHOWN0000000000000000still shows task, epic and PR numbersMake againRevoke",
  ]);
});

it("opens the message and presses its link button to make the link again", async () => {
  held = [shown];
  madeBeforeBar();
  await settle();
  const linkButton = document.createElement("button");
  linkButton.dataset.focusKey = "message-secret-link:p:01IDSSHOWN0000000000000000";
  document.body.append(linkButton);
  [...madeBeforeBar()!.querySelectorAll("button")].find((b) => b.textContent === "Make again")!.click();
  expect(select).toHaveBeenCalledWith("p");
  expect(showInChat).toHaveBeenCalledWith("p", "01IDSSHOWN0000000000000000");
  expect(pressToMakeAgain).toHaveBeenCalledWith(linkButton);
});

it("makes an answer's old link again from the answer it is surely for", async () => {
  held = [{ ...shown, target: { kind: "message", id: "ask#1" } }];
  madeBeforeBar();
  await settle();
  const linkButton = document.createElement("button");
  linkButton.dataset.focusKey = "message-secret-link:p:ask#1000000000007";
  linkButton.dataset.linkWas = "message-secret-link:p:ask#1";
  document.body.append(linkButton);
  [...madeBeforeBar()!.querySelectorAll("button")].find((b) => b.textContent === "Make again")!.click();
  expect(pressToMakeAgain).toHaveBeenCalledWith(linkButton);
});

it("keeps Revoke for each old link to an answer once the answers may have moved", async () => {
  const answered = (file: string, at: number, is_final: boolean): ChatEvent => ({ type: "reply", id: "ask", at, file, seq: null, is_final, text: file });
  const still: ChatEvent[] = [
    { type: "sent", id: "ask", at: 1, to: "p", label: "Concierge", text: "Is it out?" },
    answered("ask.1.md", 2, false),
    answered("ask.md", 3, true),
    { type: "posted", id: "post", at: 4, file: "post.md", text: "Out now" },
  ];
  const link = (id: string, more: Partial<Listed> = { by_place: true }): Listed => ({ project: "p", target: { kind: "message", id }, ...more });
  held = [link("ask#0"), link("ask#1"), link("post#0")];
  madeBeforeBar();
  await settle();
  // Nothing to say while its chat is unread, or each answer's own button still shows its link.
  expect(madeBeforeBar()).toBeNull();
  thread = still;
  expect(madeBeforeBar()).toBeNull();

  thread = [...still, answered("ask.2.md", 5, false)];
  const why = "the answers may have moved since, so no answer's button shows this link";
  expect(madeBeforeBar()!.querySelector(".made-before-head")!.textContent).toBe("These 2 older links still work. Revoke any you no longer want open.");
  expect(rows()).toEqual([`Garden: message msg-ask reply 1 when shared${why}Revoke`, `Garden: message msg-ask reply 2 when shared${why}Revoke`]);
  press(0);
  await settle();
  expect(call).toHaveBeenCalledWith("item_share_revoke", { id: "p", target: { kind: "message", id: "ask#0" } });
  expect(madeBeforeBar()!.querySelector(".made-before-head")!.textContent).toBe("This older link still works, but the chat no longer shows it on an answer. Revoke it if you no longer want it open.");
  expect(rows()).toEqual([`Garden: message msg-ask reply 2 when shared${why}Revoke`]);

  // One listed for what it shows still says so, and isn't made again from an answer it may not be.
  held = [link("ask#0", {}), link("ask#1", { ids_shown: true })];
  await (await import("./madeBeforeHide")).rereadMadeBefore();
  expect(rows()).toEqual([
    `Garden: message msg-ask reply 1 when sharedstill shows its original text; ${why}Revoke`,
    `Garden: message msg-ask reply 2 when sharedstill shows task, epic and PR numbers; ${why}Revoke`,
  ]);

  // Closed stays closed while the chats, read one by one at launch, bring its links back.
  held = [message, link("ask#1")];
  await (await import("./madeBeforeHide")).rereadMadeBefore();
  madeBeforeBar()!.querySelector<HTMLButtonElement>(".banner-close")!.click();
  thread = [];
  expect(madeBeforeBar()).toBeNull();

  // Closed over a moved answer's link, it leaves a line that opens it again, so Revoke stays in reach.
  thread = [...still, answered("ask.2.md", 5, false)];
  expect(madeBeforeBar()?.textContent).toBe("2 older links still work.Show");
  madeBeforeBar()!.querySelector("button")!.click();
  expect(rows()).toHaveLength(2);
  press(1);
  await settle();
  expect(call).toHaveBeenCalledWith("item_share_revoke", { id: "p", target: { kind: "message", id: "ask#1" } });
});

it("says the message isn't there when its chat never draws it", async () => {
  held = [shown];
  madeBeforeBar();
  await settle();
  vi.useFakeTimers();
  try {
    [...madeBeforeBar()!.querySelectorAll("button")].find((b) => b.textContent === "Make again")!.click();
    vi.advanceTimersByTime(10_100);
  } finally {
    vi.useRealTimers();
  }
  expect(pressToMakeAgain).not.toHaveBeenCalled();
  expect(madeBeforeBar()!.textContent).toContain("That message isn't in its project's chat now, so its link can't be made again from it. You can revoke it.");
});
