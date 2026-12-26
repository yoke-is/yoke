// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), showNotice: vi.fn(), render: vi.fn() }));
vi.mock("../app", () => app);
vi.mock("../signin", () => ({ signedIn: (_why: string, go: () => void) => go() }));
const clipboard = vi.hoisted(() => ({ write: vi.fn(async (_text: string) => {}) }));
vi.mock("./copyButton", async (original) => ({ ...(await original<object>()), writeClipboard: clipboard.write }));
import type { Project } from "../logic";
import { stopped } from "../stopSignal";
import { forgetVideoLinks, LIST_POLL_MS, openedVideoLinks, videoLinkRows } from "./videoLinks";
import { NOT_REDACTED, openVideoShare, VIDEO_POLL_MS, type VideoLink } from "./videoShare";

const PATH = "/data/screen-videos/Yoke-video-1.mp4";
const URL = "https://yoke.is/s/v/room/id#k=key";
const video = (over: Partial<VideoLink> = {}): VideoLink => ({
  path: PATH, title: "How it works", status: "live", url: URL, visibility: "members", unconfirmed: false, sent: 4, total: 4, problem: null, ...over,
});
const uploading = (sent: number, problem: string | null = null) => video({ status: "uploading", url: null, sent, problem });

/** What the Mac holds, and what each command does; a test replaces either. */
let links: VideoLink[];
let does: Record<string, (args: Record<string, unknown>) => unknown>;
const calls = (cmd: string) => app.call.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const settle = () => vi.advanceTimersByTimeAsync(0);
const dialog = () => document.querySelector<HTMLDialogElement>(".video-share");
const shown = (name: string) => [...dialog()!.querySelectorAll("button")].find((b) => b.textContent === name && !b.hidden);
const press = (name: string) => shown(name)!.click();
const status = () => dialog()!.querySelector("[role=status]")!.textContent;
const select = () => dialog()!.querySelector("select")!;
const choose = (value: string) => { select().value = value; select().dispatchEvent(new Event("change")); };
const title = () => dialog()!.querySelector<HTMLInputElement>("[aria-label=Title]")!;
const address = () => dialog()!.querySelector<HTMLInputElement>("[aria-label='Secret link']")!;
/** A command held open until the test answers it. */
function held(cmd: string) {
  let answer!: () => void;
  let refuse!: (e: unknown) => void;
  does[cmd] = () => new Promise<void>((resolve, reject) => { answer = resolve; refuse = reject; });
  return { answer: () => answer(), refuse: (e: unknown) => refuse(e) };
}
async function open() {
  openVideoShare("p", PATH);
  await settle();
}

it("finishes the saved-preview handoff only when sharing closes", async () => {
  const finished = vi.fn();
  openVideoShare("p", PATH, finished); await settle();
  expect(finished).not.toHaveBeenCalled();
  press("Close");
  expect(finished).toHaveBeenCalledExactlyOnceWith();
});

it("returns a read failure to the saved preview", async () => {
  const error = { kind: "failed", message: "Can't read the link" };
  does.video_links = () => { throw error; };
  const finished = vi.fn();
  openVideoShare("p", PATH, finished); await settle();
  expect(dialog()).toBeNull();
  expect(finished).toHaveBeenCalledExactlyOnceWith(error);
});

beforeEach(() => {
  vi.useFakeTimers();
  links = [];
  does = { video_links: () => links, item_share_members_apart: () => false, screen_video_frame: () => "data:image/jpeg;base64,AA" };
  app.call.mockReset().mockImplementation(async (cmd: string, args: Record<string, unknown>) => does[cmd]?.(args) ?? null);
  clipboard.write.mockClear();
  app.showNotice.mockClear();
});
afterEach(() => {
  dialog()?.dispatchEvent(new Event("cancel"));
  forgetVideoLinks();
  vi.useRealTimers();
});

it("starts at project members only, with the first frame and that nothing is hidden", async () => {
  await open();
  expect(select().value).toBe("members");
  expect(select().selectedOptions[0].textContent).toBe("Project members only");
  expect(dialog()!.textContent).toContain(NOT_REDACTED);
  expect(dialog()!.querySelector("img")!.hidden).toBe(false);
  expect(shown("Revoke link")).toBeUndefined();
  title().value = "The board";
  does.video_link_share = () => { links = [uploading(0)]; };
  press("Share video");
  await settle();
  expect(calls("video_link_share")).toEqual([{ id: "p", path: PATH, title: "The board", visibility: "members" }]);
});

it("offers the link only once the whole video is up", async () => {
  links = [uploading(1)];
  await open();
  expect(status()).toBe("Uploading: 25%");
  expect(shown("Copy link")?.closest("section")?.hidden).toBe(true);
  expect(address().value).toBe("");
  expect(select().disabled).toBe(true);
  links = [uploading(3, "Yoke can't reach the sharing service.")];
  await vi.advanceTimersByTimeAsync(VIDEO_POLL_MS);
  expect(status()).toBe("Yoke can't reach the sharing service.");
  links = [video()];
  await vi.advanceTimersByTimeAsync(VIDEO_POLL_MS);
  expect(address().value).toBe(URL);
  press("Copy link");
  expect(clipboard.write).toHaveBeenCalledWith(URL);
  const reads = calls("video_links").length;
  await vi.advanceTimersByTimeAsync(VIDEO_POLL_MS * 3);
  expect(calls("video_links")).toHaveLength(reads);
});

it("says why the Mac couldn't share it and offers it again with what was typed", async () => {
  await open();
  title().value = "Mine";
  choose("anyone");
  does.video_link_share = () => { links = [video({ status: "failed", url: null, title: "Mine", visibility: "anyone", problem: "Your shared videos take up all the space they can." })]; };
  press("Share video");
  await settle();
  expect(status()).toBe("Your shared videos take up all the space they can.");
  expect(shown("Share video")!.disabled).toBe(false);
  expect([title().value, select().value]).toEqual(["Mine", "anyone"]);
  dialog()!.dispatchEvent(new Event("cancel"));
  await open();
  expect([title().value, select().value, status()]).toEqual(["Mine", "anyone", "Your shared videos take up all the space they can."]);
});

// Each action held open, against what can come during it, for both ways it can end.
for (const [action, cmd, start] of [
  ["sharing", "video_link_share", () => press("Share video")],
  ["changing who can open it", "video_link_visibility", () => choose("anyone")],
  ["revoking", "video_link_revoke", () => { press("Revoke link"); press("Revoke: it stops opening for everyone"); }],
] as const) {
  const before = () => (cmd === "video_link_share" ? [] : [video()]);
  it(`${action}: every control waits, and a refusal says why and gives them back`, async () => {
    links = before();
    await open();
    const { refuse } = held(cmd);
    start();
    await settle();
    for (const b of dialog()!.querySelectorAll<HTMLButtonElement>("footer button")) if (!b.hidden && b.textContent !== "Close") expect(b.disabled, b.textContent!).toBe(true);
    expect(select().disabled).toBe(true);
    refuse({ kind: "failed", message: "The Mac said no." });
    await settle();
    expect(status()).toBe("The Mac said no.");
    expect(select().disabled).toBe(false);
    expect(select().value).toBe(cmd === "video_link_share" ? "members" : links[0].visibility);
    expect(calls(cmd)).toHaveLength(1);
  });
  it(`${action}: closed meanwhile, its end draws nothing and starts no poll`, async () => {
    links = before();
    await open();
    const { answer } = held(cmd);
    start();
    await settle();
    press("Close");
    links = [uploading(1)];
    answer();
    await settle();
    const reads = calls("video_links").length;
    await vi.advanceTimersByTimeAsync(VIDEO_POLL_MS * 3);
    expect(dialog()).toBeNull();
    expect(calls("video_links")).toHaveLength(reads);
  });
  it(`${action}: everything stopped meanwhile closes it`, async () => {
    links = before();
    await open();
    held(cmd);
    start();
    stopped();
    expect(dialog()).toBeNull();
  });
}

it("a read sent before Cancel upload doesn't bring the upload back", async () => {
  links = [uploading(1)];
  await open();
  let late!: (l: VideoLink[]) => void;
  does.video_links = () => new Promise<VideoLink[]>((r) => { late = r; });
  await vi.advanceTimersByTimeAsync(VIDEO_POLL_MS);
  does.video_links = () => links;
  does.video_link_revoke = () => { links = []; };
  press("Cancel upload");
  await settle();
  late([uploading(2)]);
  await settle();
  expect(dialog()!.querySelector("progress")!.closest("section")!.hidden).toBe(true);
  expect(shown("Share video")).toBeDefined();
  expect(calls("video_link_revoke")).toHaveLength(1);
});

it("asks before revoking a link that opens, and Keep link leaves it", async () => {
  links = [video()];
  await open();
  press("Revoke link");
  expect(calls("video_link_revoke")).toHaveLength(0);
  press("Keep link");
  expect(shown("Revoke link")).toBeDefined();
  does.video_link_revoke = () => { links = [video({ status: "revoking", url: null })]; throw { kind: "failed", message: "Can't reach it." }; };
  press("Revoke link");
  press("Revoke: it stops opening for everyone");
  await settle();
  expect(address().value).toBe("");
  expect(status()).toBe("Can't reach it.");
  expect(shown("Revoke link")!.disabled).toBe(false);
});

it("draws at once, then drops a link the server says has ended", async () => {
  let answer!: (l: VideoLink[]) => void;
  does.video_links = (a) => a.check ? new Promise<VideoLink[]>((r) => { answer = r; }) : [video()];
  await open();
  expect(address().value).toBe(URL);
  expect(calls("video_links")).toEqual([{ id: "p" }, { id: "p", check: true, path: PATH }]);
  answer([]);
  await settle();
  expect(address().value).toBe("");
  expect(status()).toBe("This video's link has ended. Share it again for a new one.");
  expect(shown("Share video")).toBeDefined();
});

it("the check's late answer doesn't undo what the person did meanwhile", async () => {
  let answer!: (l: VideoLink[]) => void;
  let now = [video()];
  does.video_links = (a) => a.check ? new Promise<VideoLink[]>((r) => { answer = r; }) : now;
  does.video_link_visibility = () => { now = [video({ visibility: "anyone" })]; };
  await open();
  choose("anyone");
  await settle();
  answer([video()]);
  await settle();
  expect(select().value).toBe("anyone");
});

it("pressed again while it opens or is open, there is one dialog", async () => {
  openVideoShare("p", PATH);
  openVideoShare("p", PATH);
  await settle();
  openVideoShare("p", PATH);
  await settle();
  expect(document.querySelectorAll(".video-share")).toHaveLength(1);
});

it("an unconfirmed change shows neither choice as made, and either can be chosen", async () => {
  links = [video({ unconfirmed: true, url: null })];
  await open();
  expect(select().value).toBe("");
  expect(dialog()!.textContent).toContain("treat it as open to anyone");
  expect(dialog()!.textContent).not.toContain("Only signed-in members");
  does.video_link_visibility = () => { links = [video()]; };
  choose("members");
  await settle();
  expect(calls("video_link_visibility")).toEqual([{ id: "p", path: PATH, visibility: "members" }]);
  expect(select().value).toBe("members");
  expect([...select().options].map((o) => o.value)).toEqual(["members", "anyone"]);
});

it("Dismiss takes a video that couldn't be shared off the list", async () => {
  links = [video({ status: "failed", url: null, problem: "No space." })];
  await open();
  does.video_link_revoke = () => { links = []; };
  press("Dismiss");
  await settle();
  expect(calls("video_link_revoke")).toEqual([{ id: "p", path: PATH }]);
  expect(shown("Dismiss")).toBeUndefined();
  expect(status()).toBe("");
});

it("a failed read opens nothing", async () => {
  does.video_links = () => { throw { kind: "failed", message: "Yoke couldn't read the video links saved on this Mac." }; };
  await open();
  expect(dialog()).toBeNull();
  expect(app.showNotice).toHaveBeenCalledWith("Yoke couldn't read the video links saved on this Mac.");
});

it("a read answered with nothing isn't asked again at once", async () => {
  const p = { id: "p", name: "Yoke" } as Project;
  does.video_links = () => null;
  app.render.mockImplementation(() => void videoLinkRows(p));
  videoLinkRows(p);
  await settle();
  expect(calls("video_links")).toHaveLength(1);
  app.render.mockReset();
});

it("Share this Project reads again after a failed read, and drops a link that has ended", async () => {
  const p = { id: "p", name: "Yoke" } as Project;
  app.render.mockImplementation(() => void videoLinkRows(p));
  does.video_links = () => { throw { kind: "failed", message: "no" }; };
  openedVideoLinks("p");
  await settle();
  expect(calls("video_links")).toHaveLength(2);
  expect(videoLinkRows(p)).toBeNull();
  does.video_links = (a) => a.check ? [] : [video()];
  openedVideoLinks("p");
  await settle();
  expect(calls("video_links").slice(2)).toEqual([{ id: "p" }, { id: "p", check: true }]);
  expect(videoLinkRows(p)).toBeNull();
  app.render.mockReset();
});

it("a change during the read under way doesn't lose the look at which links still open", async () => {
  const p = { id: "p", name: "Yoke" } as Project;
  let answer!: (l: VideoLink[]) => void;
  does.video_links = () => new Promise<VideoLink[]>((r) => { answer = r; });
  videoLinkRows(p);
  openedVideoLinks("p");
  window.dispatchEvent(new CustomEvent("yoke:video-links", { detail: "p" }));
  answer([video()]);
  await settle();
  expect(calls("video_links")).toEqual([{ id: "p" }, { id: "p", check: true }]);
});

it("Share this Project lists each shared video and follows an upload", async () => {
  const p = { id: "p", name: "Yoke" } as Project;
  const rows = () => videoLinkRows(p)?.map((r) => [...r.children].map((c) => c.textContent).join(" | "));
  expect(rows()).toBeUndefined();
  links = [uploading(2), video({ path: "/b", title: "Older", visibility: "anyone" })];
  forgetVideoLinks();
  rows();
  await settle();
  expect(rows()).toEqual(["How it works | Uploading: 50% | Manage", "Older | Anyone with the link | Manage"]);
  links = [video()];
  await vi.advanceTimersByTimeAsync(LIST_POLL_MS);
  expect(rows()).toEqual(["How it works | Project members | Manage"]);
  const reads = calls("video_links").length;
  await vi.advanceTimersByTimeAsync(LIST_POLL_MS * 3);
  expect(calls("video_links")).toHaveLength(reads);
});
