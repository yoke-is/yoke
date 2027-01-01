// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { wishBody, WISH_SCRIPT } from "../hosting/src/wishPage";

const ask = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const settled = () => new Promise((done) => setTimeout(done));
const status = () => document.querySelector('[role="status"]')!.textContent;
const sent = () => ask.mock.calls.map(([path, init]) => [init.method, path, ...(init.body ? [JSON.parse(init.body as string)] : [])]);

/** The page as the hosting server answers it, for someone with these wishes, or null before they sign in. */
function open(mine: object[] | null, { takes = true, blocked = false, hash = "" } = {}) {
  history.replaceState(null, "", "/__yoke/wish" + hash);
  document.body.innerHTML = `<main>${mine ? wishBody(takes, blocked) : "<p>Sign up or log in</p>"}</main><script type="application/json" id="state"></script>`;
  document.getElementById("state")!.textContent = JSON.stringify(mine);
  new Function(WISH_SCRIPT)();
}
const box = () => document.querySelector("textarea")!;
async function send(words?: string) {
  if (words !== undefined) box().value = words;
  document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await settled();
}

beforeEach(() => { sessionStorage.clear(); ask.mockReset(); vi.stubGlobal("fetch", ask); });
afterEach(() => vi.unstubAllGlobals());

it("sends nothing until Send is pressed, and then shows the wish with Take it back", async () => {
  ask.mockResolvedValue(Response.json({ status: "kept" }, { status: 201 }));
  open([], { hash: "#text=" + encodeURIComponent("it reminded me & the club") });
  expect(box().value).toBe("it reminded me & the club");
  expect(location.hash).toBe("");
  await settled();
  expect(ask).not.toHaveBeenCalled();
  await send();
  expect(sent()).toEqual([["POST", "/__yoke/wishes", { id: expect.stringMatching(/^[0-9a-f]{32}$/), wish: "it reminded me & the club" }]]);
  expect([status(), box().value]).toEqual(["Sent.", ""]);
  const [item] = document.querySelectorAll("li");
  expect(item.textContent).toContain("it reminded me & the club");
  ask.mockClear();
  ask.mockResolvedValue(new Response(null, { status: 204 }));
  item.querySelector("button")!.click();
  await settled();
  expect(sent()).toEqual([["DELETE", expect.stringMatching(/^\/__yoke\/wishes\/[0-9a-f]{32}$/)]]);
  expect(document.querySelectorAll("li")).toHaveLength(0);
  expect(document.querySelector("section")!.hidden).toBe(true);
});

it("sends the same words again under the same id, and others under another", async () => {
  ask.mockRejectedValue(new Error("offline"));
  open([]);
  await send("larger letters"); await send(); await send("a darker map");
  const ids = sent().map(([, , body]) => (body as { id: string }).id);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
  expect(status()).toBe("That couldn't be sent. Try again.");
  expect(box().value).toBe("a darker map");
});

it("keeps the words in this tab while someone signs in", () => {
  open(null, { hash: "#text=larger%20letters" });
  expect(location.hash).toBe("");
  open([]);
  expect(box().value).toBe("larger letters");
  open([]);
  expect(box().value).toBe("");
});

it("keeps the words when the sign-in ended before Send", async () => {
  ask.mockResolvedValue(Response.json({ error: "sign_in_required" }, { status: 403 }));
  open([]);
  await send("a darker map");
  open(null);
  open([]);
  expect(box().value).toBe("a darker map");
  expect(ask).toHaveBeenCalledTimes(1);
  // Signed in again in another tab, and sent from this one: they don't come back.
  await send();
  ask.mockResolvedValue(Response.json({ status: "kept" }, { status: 201 }));
  await send();
  open([]);
  expect(box().value).toBe("");
});

it("lists earlier wishes as text, without a box when none can be sent", () => {
  const wishes = [{ id: "a".repeat(16), at: 1798502400000, state: "kept", wish: "<b>bigger</b>" }, { id: "b".repeat(16), at: 1798498800000, state: "taken" }, { id: "c".repeat(16), at: 1795820400000, state: "expired" }];
  for (const how of [{ takes: false }, { blocked: true }]) {
    open(wishes, how);
    expect(document.querySelector("textarea")).toBeNull();
    const items = [...document.querySelectorAll("li")];
    expect(items.map((i) => i.querySelector("button")!.textContent)).toEqual(["Take it back", "Take it back", "Take it back"]);
    expect(items[0].querySelector("p")!.textContent).toBe("<b>bigger</b>");
    expect(items[1].querySelector("p")).toBeNull();
    expect(items[2].querySelector("p")!.textContent).toBe("Nobody collected this one in time, so its words are gone.");
  }
});

it("doesn't say a wish was taken back when the relay no longer had it", async () => {
  ask.mockResolvedValue(Response.json({ error: "not_found" }, { status: 404 }));
  open([{ id: "a".repeat(16), at: 1798502400000, state: "taken" }]);
  document.querySelector("li")!.querySelector("button")!.click();
  await settled();
  expect(status()).toBe("That wish isn't kept here any more, so it can't be taken back.");
  expect(document.querySelectorAll("li")).toHaveLength(1);
});

it("says why a wish was refused, and leaves it in the box", async () => {
  ask.mockResolvedValue(Response.json({ error: "too_many" }, { status: 429 }));
  open([]);
  await send("one more");
  expect(status()).toBe("That's all you can send here today. Try again tomorrow.");
  expect(box().value).toBe("one more");
});
