// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("./app", () => app);

const { avatar, memberAvatar, photoAt, picture, PHOTO_RETRY_MS } = await import("./photos");
const { SOON } = await import("./renderSoon");

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  app.call.mockReset();
  app.render.mockReset();
});

describe("picture", () => {
  it("is asked for once, however often it is drawn, and redraws when it lands", async () => {
    const ask = vi.fn(async () => "data:a");
    const p = picture(ask);
    expect([p.now(), p.now()]).toEqual([undefined, undefined]);
    await settle();
    expect([p.now(), p.failed(), ask.mock.calls.length]).toEqual(["data:a", false, 1]);
    expect(app.render.mock.calls).toEqual([[SOON]]);
    const none = vi.fn(async () => null);
    const q = picture(none);
    q.now();
    await settle();
    expect([q.now(), q.now(), none.mock.calls.length]).toEqual([null, null, 1]);
  });

  it("that couldn't be read is asked for again a minute later, or when told to", async () => {
    const ask = vi.fn<() => Promise<string | null>>().mockRejectedValue(new Error("offline"));
    const p = picture(ask);
    p.now();
    await settle();
    expect([p.now(), p.failed()]).toEqual([undefined, true]);
    await vi.advanceTimersByTimeAsync(PHOTO_RETRY_MS - 1);
    p.now();
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    p.now();
    expect(ask).toHaveBeenCalledTimes(2);
    await settle();
    ask.mockResolvedValue("data:a");
    p.again();
    await settle();
    expect([p.now(), p.failed(), ask.mock.calls.length]).toEqual(["data:a", false, 3]);
  });

  it("set while a read is out keeps what was set", async () => {
    let answer!: (src: string) => void;
    const p = picture(() => new Promise((r) => (answer = r)));
    p.now();
    p.set("data:new");
    answer("data:old");
    await settle();
    expect(p.now()).toBe("data:new");
    p.set(null);
    expect(p.now()).toBeNull();
  });
});

describe("a member's photo", () => {
  it("is read once for each address, and none is read without one", async () => {
    app.call.mockImplementation(async (_cmd: string, { photo }: { photo: string }) => `data:${photo.slice(-1)}`);
    expect([photoAt(null), photoAt(undefined), photoAt("")]).toEqual([null, null, null]);
    expect(app.call).not.toHaveBeenCalled();
    expect([photoAt("https://img.clerk.com/a"), photoAt("https://img.clerk.com/a"), photoAt("https://img.clerk.com/b")]).toEqual([null, null, null]);
    await settle();
    expect([photoAt("https://img.clerk.com/a"), photoAt("https://img.clerk.com/b")]).toEqual(["data:a", "data:b"]);
    expect(app.call.mock.calls).toEqual([["person_photo", { photo: "https://img.clerk.com/a" }], ["person_photo", { photo: "https://img.clerk.com/b" }]]);
  });

  it("that can't be read leaves their letters, and is asked for again later", async () => {
    app.call.mockResolvedValue(null);
    photoAt("https://img.clerk.com/gone");
    await settle();
    expect(photoAt("https://img.clerk.com/gone")).toBeNull();
    expect(app.call).toHaveBeenCalledTimes(1);
    app.call.mockResolvedValue("data:back");
    await vi.advanceTimersByTimeAsync(PHOTO_RETRY_MS);
    photoAt("https://img.clerk.com/gone");
    await settle();
    expect(photoAt("https://img.clerk.com/gone")).toBe("data:back");
  });
});

describe("avatars", () => {
  it("show the photo in place of the letters, and still say who it is", () => {
    const el = memberAvatar("SO", "Sam Ortiz", "data:a");
    expect([el.textContent, el.querySelector("img")!.getAttribute("src"), el.title, el.getAttribute("aria-label")]).toEqual(["", "data:a", "Sam Ortiz", "Sam Ortiz"]);
    expect(memberAvatar("SO", "Sam Ortiz", null).innerHTML).toBe("SO");
    // Beside the name itself it is only a picture, so nobody hears the name twice.
    const beside = memberAvatar("SO", "Sam Ortiz", "data:a", null);
    expect([beside.getAttribute("aria-hidden"), beside.hasAttribute("role"), beside.hasAttribute("aria-label")]).toEqual(["true", false, false]);
    expect(avatar("Ana", "data:a").querySelector("img")).not.toBeNull();
    expect(avatar("ana", null).innerHTML).toBe("A");
    expect(avatar("", null).textContent).toBe("?");
  });

  it("go back to the letters when the picture won't draw", () => {
    const el = avatar("Ana", "data:broken");
    el.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(el.innerHTML).toBe("A");
  });
});
