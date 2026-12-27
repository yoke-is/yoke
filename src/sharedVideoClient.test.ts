// @vitest-environment happy-dom
// The video link page's own script, run on the page the relay serves: what it opens, what it asks for
// again, and whose session it reads with. dev/sharedVideo.check.mjs plays a real video in a browser.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The relay inlines the scripts as text; here the page is built without them and the script run apart.
vi.mock("../relay/src/shared-item-client.js", () => ({ default: "" }));
vi.mock("../relay/src/shared-video-client.js", () => ({ default: "" }));
vi.mock("../relay/src/shared-link-session.js", async (original) => ({ ...await original<object>(), default: "" }));
vi.mock("../relay/src/sign-in", () => ({ signInPage: () => new Response("") }));

const ROOM = "0123456789abcdef0123456789abcdef";
const VIDEO = "fedcba9876543210fedcba9876543210";
const MIB = 1_048_576;
const PATH = `/api/rooms/${ROOM}/videos/${VIDEO}`;
/** Three chunks' worth, each chunk its own number over and over. */
const file = new Uint8Array(2 * MIB + 3).map((_, i) => 1 + Math.floor(i / MIB));

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** A session token `seconds` from its end, for `sub`. The relay checks it, not the page. */
const session = (seconds: number, sub = "user_ann", mark = "") =>
  ["{}", JSON.stringify({ sub, mark, exp: Math.floor(Date.now() / 1000) + seconds }), "sig"].map((part) => b64(new TextEncoder().encode(part))).join(".");

/** What the page asked for: the path after the video's own, and with whose session. */
let asked: { path: string; token: string | null }[] = [];
/** Answers in place of the stored one, when a test sets it. */
let refuse: (path: string, token: string | null) => Response | null | Promise<Response | null> = () => null;
let made: Blob | null = null;
const chunksAsked = () => asked.filter((a) => a.path.startsWith("/chunks/")).map((a) => Number(a.path.slice(8))).sort();
const says = () => document.querySelector('[role="status"]')!.textContent;
/** Chunks 0 and 1 have loaded, so what happens to chunk 2 next comes after them. Whoever waits for
 *  that waits longer than this can take. */
const othersLoaded = () => vi.waitFor(() => expect(document.querySelector("progress")!.value).toBe(2), { timeout: 4000 });
const video = () => document.querySelector("video")!;

/** Serve the page and run its script. `label` names the words chunk `n` is bound to when sealed. */
async function open({ label = (n: number) => `yoke video v1 ${n} of 3`, bytes = file.length } = {}) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const seal = async (plain: Uint8Array<ArrayBuffer>, bound: string) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(bound) }, key, plain);
    return new Uint8Array([...iv, ...new Uint8Array(cipher)]);
  };
  const about = await seal(new TextEncoder().encode(JSON.stringify({ title: "Fixture <i>video</i>", project: "Fixture project", bytes })), "yoke video v1 about");
  const chunks = await Promise.all([0, 1, 2].map((n) => seal(file.slice(n * MIB, (n + 1) * MIB), label(n))));
  const { sharedVideoPage } = await vi.importActual<{ sharedVideoPage: (room: string, id: string) => Response }>("../relay/src/sharedItemPage");
  const page = await sharedVideoPage(ROOM, VIDEO).text();
  document.body.innerHTML = /<body>([\s\S]*?)<script/.exec(page)![1];
  location.hash = "#k=" + b64(raw);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(url.startsWith(PATH)).toBe(true);
    const path = url.slice(PATH.length);
    const token = (init.headers as Record<string, string>).authorization?.replace("Bearer ", "") ?? null;
    asked.push({ path, token });
    return await refuse(path, token) ?? (path ? new Response(chunks[Number(path.slice(8))]) : Response.json({ sealed: b64(about), bytes: 1 }));
  }));
  await vi.importActual("../relay/src/shared-video-client.js");
}

beforeEach(() => {
  vi.resetModules();
  asked = [];
  refuse = () => null;
  made = null;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { made = blob as Blob; return "blob:fixture"; });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Hands the page a session, as the tab its sign-in link opens does; `gone`: that tab then closes. */
const signIn = (token: string, gone = false) => {
  const tab = new BroadcastChannel("yoke-item-share:" + document.querySelector("nav a")!.getAttribute("href")!.split("/").at(-1));
  tab.postMessage({ token });
  if (gone) tab.postMessage({ gone });
  tab.close();
};
const played = () => vi.waitFor(() => expect(video().hidden).toBe(false), { timeout: 4000 });

it("opens every chunk in its place, and shows the title as text", async () => {
  await open();
  await played();
  expect(made!.type).toBe("video/mp4");
  expect(made!.size).toBe(2 * MIB + 3);
  const whole = new Uint8Array(await made!.arrayBuffer());
  expect([whole[0], whole[MIB - 1], whole[MIB], whole[2 * MIB], whole[2 * MIB + 2]]).toEqual([1, 1, 2, 3, 3]);
  expect(document.querySelector("h1")!.textContent).toBe("Fixture <i>video</i>");
  expect(chunksAsked()).toEqual([0, 1, 2]);
  expect(says()).toBe("");
});

it.each([
  ["a chunk sealed for another place", { label: (n: number) => `yoke video v1 ${n === 1 ? 2 : n} of 3` }],
  ["chunks of a video of another length", { label: (n: number) => `yoke video v1 ${n} of 4` }],
  ["fewer bytes than the sealed size says", { bytes: 2 * MIB + 4 }],
])("plays nothing given %s", async (_, given) => {
  await open(given);
  await vi.waitFor(() => expect(says()).toContain("This video is unavailable."), { timeout: 4000 });
  expect(video().hidden).toBe(true);
  expect(made).toBeNull();
});

it("asks again for only the chunks it lacks after a failure", async () => {
  refuse = async (path) => {
    if (path !== "/chunks/2") return null;
    await othersLoaded();
    throw new TypeError("offline");
  };
  await open();
  await vi.waitFor(() => expect(says()).toContain("Couldn't load the video."), { timeout: 5000 });
  expect(chunksAsked()).toEqual([0, 1, 2]);
  asked = [];
  refuse = () => null;
  document.querySelector<HTMLButtonElement>("nav button")!.click();
  await played();
  expect(chunksAsked()).toEqual([2]);
  expect(made!.size).toBe(2 * MIB + 3);
}, 15_000);

it("says when the day's loads are used up, whoever isn't a member", async () => {
  refuse = async (path) => {
    if (path !== "/chunks/2") return null;
    await othersLoaded();
    return Response.json({ error: "video_day_limit" }, { status: 429 });
  };
  await open();
  await vi.waitFor(() => expect(says()).toBe("Videos from this person have loaded as often as they can today. Try again tomorrow, or log in if you're a project member."), { timeout: 5000 });
  // Someone signed in who isn't a member has no share of their own.
  signIn(session(60, "user_bob"));
  await vi.waitFor(() => expect(says()).toBe("Videos from this person have loaded as often as they can today. Try again tomorrow."), { timeout: 5000 });
  expect(document.querySelector("nav a")).toBeNull();
  expect(document.querySelector("nav button")!.textContent).toBe("Try again");
}, 15_000);

it("offers a member whose session has ended a fresh sign-in at the day's limit", async () => {
  refuse = (path) => path === "/chunks/2" ? Response.json({ error: "video_day_limit" }, { status: 429 }) : null;
  await open();
  await vi.waitFor(() => expect(document.querySelector("nav a")!.textContent).toBe("Log in"), { timeout: 5000 });
  signIn(session(-1), true);
  await vi.waitFor(() => expect(document.querySelector("nav a")?.textContent).toBe("Log in again"), { timeout: 5000 });
  expect(says()).toContain("log in if you're a project member");
}, 15_000);

it("goes on from what it has once a member signs in past the day's loads", async () => {
  const member = session(60);
  refuse = async (path, token) => {
    if (path !== "/chunks/2" || token === member) return null;
    await othersLoaded();
    return Response.json({ error: "video_day_limit" }, { status: 429 });
  };
  await open();
  await vi.waitFor(() => expect(says()).toContain("log in if you're a project member"), { timeout: 5000 });
  asked = [];
  signIn(member);
  await played();
  expect(asked.filter((a) => a.path)).toEqual([{ path: "/chunks/2", token: member }]);
}, 15_000);

/** Opens a members' video signed out, then signs in from the other tab, which answers each ask with `fresh`. */
async function signedIn(first: string, fresh: string) {
  refuse = (_, token) => token ? null : Response.json({ error: "unauthorized" }, { status: 401 });
  await open();
  await vi.waitFor(() => expect(says()).toContain("Only project members can watch this video."));
  expect(document.querySelector("h1")!.textContent).toBe("Shared video");
  const link = document.querySelector<HTMLAnchorElement>("nav a")!;
  const tab = new BroadcastChannel("yoke-item-share:" + link.getAttribute("href")!.split("/").at(-1));
  tab.addEventListener("message", (event) => { if (event.data?.ask) tab.postMessage({ ask: event.data.ask, fresh }); });
  asked = [];
  tab.postMessage({ token: first });
  await played();
  tab.close();
}

it("reads with a fresh session from the sign-in tab once its own is about to end", async () => {
  const fresh = session(60, "user_ann", "fresh");
  await signedIn(session(5), fresh);
  expect(asked).toHaveLength(4);
  for (const { path, token } of asked) expect(token, path).toBe(fresh);
});

it("never goes on as another account the sign-in tab has switched to", async () => {
  const first = session(5);
  await signedIn(first, session(60, "user_bob"));
  for (const { path, token } of asked) expect(token, path).toBe(first);
});

it("offers a fresh sign-in when the session ends part way, keeping what it has loaded", async () => {
  const first = session(60);
  refuse = async (path, token) => {
    if (token && !(path === "/chunks/2" && token === first)) return null;
    if (token) await othersLoaded();
    return Response.json({ error: "unauthorized" }, { status: 401 });
  };
  await open();
  await vi.waitFor(() => expect(says()).toContain("Only project members can watch this video."));
  signIn(first);
  await vi.waitFor(() => expect(says()).toContain("Your sign-in here expired."), { timeout: 5000 });
  asked = [];
  signIn(session(60, "user_ann", "again"));
  await played();
  expect(chunksAsked()).toEqual([2]);
  expect(made!.size).toBe(2 * MIB + 3);
}, 15_000);

it("tells someone who isn't a member so, and shows nothing of the video", async () => {
  refuse = () => Response.json({ error: "not_member" }, { status: 403 });
  await open();
  await vi.waitFor(() => expect(says()).toContain("This account isn't a member of the project."));
  expect(document.querySelector("h1")!.textContent).toBe("Shared video");
  expect(video().hidden).toBe(true);
});
