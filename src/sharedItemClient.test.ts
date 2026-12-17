// @vitest-environment happy-dom
// The shared item page's own script, run on the page the relay serves: where its Open in app button
// sits, and where it goes for each kind of reader.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The relay inlines the script as text; here the page is built without it and the script run apart.
vi.mock("../relay/src/shared-item-client.js", () => ({ default: "" }));
// Sign-in is another page, with HTML the Worker bundles; this page only links to it.
vi.mock("../relay/src/sign-in", () => ({ signInPage: () => new Response("") }));

const ROOM = "0123456789abcdef0123456789abcdef";
const SHARE = "fedcba9876543210fedcba9876543210";
const WEB = "https://app.yoke.test";
const item = { kind: "task", id: "fixture-2.5", title: "Public fixture task", text: "One selected item." };
const target = new URLSearchParams({ room: ROOM, kind: item.kind, id: item.id });

let answers: ((token: string | null) => Response)[] = [];
const fetched: (string | null)[] = [];

async function sealed(key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(item))));
  return btoa(String.fromCharCode(...iv, ...cipher)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Serve the page, open it with the link's key, and run its script. */
async function open(webApp = WEB) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
  // Loaded at run time: the page module is Worker code, typed by the relay's own tsconfig.
  const { sharedItemPage } = await vi.importActual<{ sharedItemPage: (room: string, id: string, webApp: string) => Response }>("../relay/src/sharedItemPage");
  const page = await sharedItemPage(ROOM, SHARE, webApp).text();
  document.body.innerHTML = /<body>([\s\S]*?)<script/.exec(page)![1];
  location.hash = "#k=" + btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const seal = await sealed(key);
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const token = (init.headers as Record<string, string>).authorization?.replace("Bearer ", "") ?? null;
    fetched.push(token);
    const answer = answers.shift();
    return answer ? answer(token) : new Response(JSON.stringify({ sealed: seal }), { status: 200 });
  }));
  (globalThis as { __seal?: string }).__seal = seal;
  await vi.importActual("../relay/src/shared-item-client.js");
}

const member = () => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal, member: true }), { status: 200 });
const notMember = () => new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal, member: false }), { status: 200 });
const membersOnly = () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
const link = (name: string) => [...document.querySelectorAll<HTMLAnchorElement>("nav a")].find((a) => a.textContent === name);
const status = () => document.querySelector('[role="status"]')!.textContent;

/** Finish sign-in in the "other tab": its session token comes back over the page's channel. */
function signIn(through: HTMLAnchorElement) {
  const channel = /^\/s\/auth\/([0-9a-f]{32})$/.exec(through.getAttribute("href")!)![1];
  const tab = new BroadcastChannel("yoke-item-share:" + channel);
  tab.postMessage({ token: "member-session" });
  tab.close();
}

beforeEach(() => {
  vi.resetModules();
  answers = [];
  fetched.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

it("puts Open in app at the top right, beside the title and above the message, opening the item in Yoke for Mac", async () => {
  await open();
  await vi.waitFor(() => expect(document.querySelector("article")!.textContent).toBe(item.text));
  const app = link("Open in app")!;
  expect(app.getAttribute("href")).toBe("yoke://shared-item?" + target);
  // The app opens in place, not in a new tab.
  expect(app.target).toBe("");
  const header = document.querySelector("header")!;
  expect(header.querySelector("h1")!.textContent).toBe(item.title);
  expect(app.closest("header")).toBe(header);
  expect(header.compareDocumentPosition(document.querySelector("article")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(link("Open in project")).toBeUndefined();
  // Not signed in here: the browser app is reached by signing in first.
  expect(link("Open in browser")!.getAttribute("href")).toMatch(/^\/s\/auth\/[0-9a-f]{32}$/);
  // The reply box sits under the message, not in the header.
  expect(document.querySelector(".reply")!.previousElementSibling).toBe(document.querySelector("article"));
  app.click();
  expect(status()).toBe("Opening in Yoke for Mac… If it doesn't open, get Yoke for Mac at yoke.is.");
  // Yoke for Mac taking focus clears the note.
  window.dispatchEvent(new Event("blur"));
  expect(status()).toBe("");
  // A note that has since been replaced stays, and clicking again still leaves one note to clear.
  app.click();
  app.click();
  document.querySelector('[role="status"]')!.textContent = "Sign in in the new tab, then return here.";
  window.dispatchEvent(new Event("blur"));
  expect(status()).toBe("Sign in in the new tab, then return here.");
  app.click();
  window.dispatchEvent(new Event("blur"));
  expect(status()).toBe("");
});

it("a signed-in member's click on Open in app opens the item in the app", async () => {
  answers = [membersOnly, member];
  await open();
  await vi.waitFor(() => expect(link("Sign in to Yoke")).toBeDefined());
  expect(link("Open in app")).toBeUndefined();
  signIn(link("Sign in to Yoke")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect(fetched).toEqual([null, "member-session"]);
  const app = link("Open in app")!;
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  app.dispatchEvent(click);
  // Nothing stops the browser following it: the yoke:// address hands this item to Yoke for Mac.
  expect(click.defaultPrevented).toBe(false);
  expect(app.getAttribute("href")).toBe("yoke://shared-item?" + target);
  expect(status()).toBe("Opening in Yoke for Mac… If it doesn't open, get Yoke for Mac at yoke.is.");
  expect(link("Open in browser")!.getAttribute("href")).toBe(WEB + "/#" + target);
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app", "Open in browser"]);
});

it("a reader signed in here with an account that isn't a member still gets the app, which checks its own account", async () => {
  answers = [(t) => (t ? notMember() : new Response(JSON.stringify({ sealed: (globalThis as { __seal?: string }).__seal }), { status: 200 })), notMember];
  await open();
  await vi.waitFor(() => expect(link("Open in browser")).toBeDefined());
  signIn(link("Open in browser")!);
  await vi.waitFor(() => expect(status()).toBe("This account isn't a project member, so it can't open this item in the browser."));
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
  expect(link("Open in app")!.getAttribute("href")).toBe("yoke://shared-item?" + target);
});

it("without a browser app, a signed-in member gets only Open in app", async () => {
  answers = [membersOnly, member];
  await open("");
  await vi.waitFor(() => expect(link("Sign in to Yoke")).toBeDefined());
  signIn(link("Sign in to Yoke")!);
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
});

it("without a browser app, a reader who isn't signed in gets only Open in app", async () => {
  await open("");
  await vi.waitFor(() => expect(link("Open in app")).toBeDefined());
  expect([...document.querySelectorAll("nav a")].map((a) => a.textContent)).toEqual(["Open in app"]);
});
