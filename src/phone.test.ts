// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { phoneSection, SHOW_MS, WATCH_MS } from "./phone";

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const LINK = "yoke://pair/r#k=secret-room-key&r=https://relay";
const SVG = "<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>";
const PHONE = { id: "0123456789abcdef", name: "iPhone 16 Pro", env: "production", created: 1 };

function fake(devices = [PHONE], paired = devices.length > 0) {
  const state = { devices, paired, testServer: false, failList: false, listError: null as string | null, failUnpair: false, pairs: 0 };
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "phone_devices") {
      if (state.failList) throw { kind: "failed", message: "offline" };
      return { paired: state.paired, devices: state.devices, error: state.listError, test_server: state.testServer };
    }
    if (cmd === "phone_pair") {
      state.pairs++;
      state.paired = true;
      return { link: LINK, svg: SVG };
    }
    if (cmd === "phone_unpair") {
      if (state.failUnpair) throw { kind: "failed", message: "The pairing couldn't be forgotten." };
      state.devices = [];
      state.paired = false;
      state.testServer = false;
      return null;
    }
    throw new Error(cmd);
  });
  return { call, state };
}
const unpairAll = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Unpair all phones");

const ANA = { user_id: "user_ana", email: "ana@example.com" };
function mountAs(call: unknown, who: () => typeof ANA | null, now = () => Date.now()) {
  const s = phoneSection(call as never, who, now);
  document.body.append(s.element);
  return s;
}
const mount = (call: unknown, now = () => Date.now()) => mountAs(call, () => ANA, now).element;
const pairButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>("button.primary")!;

// Fake timers throughout, so no section's watch outlives its test.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("Your phone", () => {
  it("keeps a test-server pairing when unpairing fails, and shows none when the new code fails", async () => {
    const { call, state } = fake();
    state.testServer = true;
    state.failUnpair = true;
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    expect(call.mock.calls.some(([c]) => c === "phone_pair")).toBe(false);
    expect([pairButton(el).textContent, !!unpairAll(el)]).toEqual(["Pair again on the live server", true]);
    // Unpaired, then the new code fails: nothing is shown as paired.
    state.failUnpair = false;
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "phone_pair") throw { kind: "failed", message: "couldn't reach Yoke's server" };
      if (cmd === "phone_unpair") { state.paired = false; state.testServer = false; state.devices = []; return null; }
      return { paired: state.paired, devices: state.devices, error: null, test_server: state.testServer };
    });
    pairButton(el).click();
    await flush();
    expect([pairButton(el).textContent, unpairAll(el), el.querySelector(".notice")?.textContent]).toEqual(["Pair iPhone", undefined, "couldn't reach Yoke's server"]);
  });

  it("says a pairing is on the test server, and pairs again on the live server in one press", async () => {
    const { call, state } = fake();
    state.testServer = true;
    const el = mount(call);
    await flush();
    expect(el.querySelector(".notice")?.textContent).toContain("paired through Yoke's test server");
    expect(pairButton(el).textContent).toBe("Pair again on the live server");
    pairButton(el).click();
    await flush();
    // The old room is forgotten before the new code is made, so the code is on the live server.
    expect(call.mock.calls.map(([c]) => c).filter((c) => c !== "phone_devices")).toEqual(["phone_unpair", "phone_pair"]);
    expect(el.querySelector("img.phone-qr")).not.toBeNull();
    expect(el.textContent).not.toContain("test server");
    // Paired on the live server, Pair iPhone makes a code and unpairs nothing.
    vi.advanceTimersByTime(SHOW_MS);
    await flush();
    call.mockClear();
    pairButton(el).click();
    await flush();
    expect(call.mock.calls.map(([c]) => c).filter((c) => c !== "phone_devices")).toEqual(["phone_pair"]);
  });

  it("shows the pairing code as an image of the SVG, never as markup, and never the link", async () => {
    const { call } = fake([]);
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    const img = el.querySelector<HTMLImageElement>("img.phone-qr")!;
    expect(decodeURIComponent(img.src)).toBe(`data:image/svg+xml;charset=utf-8,${SVG}`);
    expect(el.querySelector("svg, script")).toBeNull();
    expect(el.innerHTML).not.toContain("secret-room-key");
    // The iPhone's Camera app reads the code too, but only Yoke's own scanner pairs with it.
    expect(el.querySelector(".phone-pair")!.textContent).toMatch(/tap Scan the code.*the Camera app can't pair/);
  });

  it("makes one code however often Pair is clicked while it's being made", async () => {
    const { call, state } = fake([]);
    const el = mount(call);
    await flush();
    pairButton(el).click();
    pairButton(el).click();
    await flush();
    expect(state.pairs).toBe(1);
  });

  const whose = (el: HTMLElement) => el.querySelector(".phone-account")!.textContent;
  const SAME = "To connect your iPhone to this Mac, log in on the phone with the same Yoke account as this Mac.";
  const AS_ANA = "To connect your iPhone to this Mac, log in on the phone with the same Yoke account as this Mac: ana@example.com.";
  const AS_SAM = "To connect your iPhone to this Mac, log in on the phone with the same Yoke account as this Mac: sam@example.com.";
  const AS_PAIRED = "To connect your iPhone to this Mac, log in on the phone with the Yoke account that paired it. If that isn't the account signed in here, unpair all phones, then pair again.";
  const BOTH = "To connect your iPhone to this Mac, sign in on both with the same Yoke account.";
  const SAM = { user_id: "user_sam", email: "sam@example.com" };

  it("says which account the phone needs, before a code, beside it and once paired", async () => {
    const { call, state } = fake([]);
    const el = mount(call);
    expect(whose(el)).toBe(SAME);
    await flush();
    expect(whose(el)).toBe(AS_ANA);
    pairButton(el).click();
    await flush();
    expect([!!el.querySelector("img.phone-qr"), whose(el)]).toEqual([true, AS_ANA]);
    state.devices = [PHONE];
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect([!!el.querySelector("img.phone-qr"), whose(el)]).toEqual([false, AS_ANA]);
  });

  it("names no address while signed out or with none on the account", async () => {
    const { element } = mountAs(fake([]).call, () => ({ user_id: "user_ana", email: "" }));
    await flush();
    expect(whose(element)).toBe(SAME);
    // Signed out, the phones of a pairing can't be listed either: that is no reason to unpair.
    for (const phones of [[], [PHONE]]) {
      const { call, state } = fake(phones);
      state.listError = phones.length ? "signed out; sign in again" : null;
      const { element } = mountAs(call, () => null);
      await flush();
      expect(whose(element)).toBe(BOTH);
    }
  });

  it("names no address when the paired phones can't be listed, and says how to get out of another account's pairing", async () => {
    const { call, state } = fake();
    state.listError = "you don't have access to it";
    const el = mount(call);
    await flush();
    expect(whose(el)).toBe(AS_PAIRED);
    // Unpaired, the next code is this account's own.
    state.listError = null;
    unpairAll(el)!.click();
    await flush();
    expect(whose(el)).toBe(AS_ANA);
  });

  it("follows a sign-out and another account at once, and takes down the code made before", async () => {
    const { call } = fake([]);
    let who: typeof ANA | null = ANA;
    const { element: el, redraw } = mountAs(call, () => who);
    await flush();
    pairButton(el).click();
    await flush();
    const code = el.querySelector("img.phone-qr");
    // The app draws often: the same account leaves the code alone.
    redraw();
    expect([el.querySelector("img.phone-qr") === code, whose(el)]).toEqual([true, AS_ANA]);
    who = null;
    redraw();
    expect([el.querySelector("img.phone-qr"), whose(el)]).toEqual([null, BOTH]);
    await flush();
    who = SAM;
    redraw();
    expect(whose(el)).toBe(SAME);
    await flush();
    expect(whose(el)).toBe(AS_SAM);
  });

  it("doesn't name the new account by a list read for the one before", async () => {
    const { call, state } = fake();
    let who = ANA;
    let answer!: () => void;
    let held = true;
    const slow = vi.fn((cmd: string) => cmd === "phone_devices" && held
      ? new Promise((r) => (answer = () => r({ paired: true, devices: [PHONE], error: null, test_server: false })))
      : call(cmd));
    const { element: el, redraw } = mountAs(slow, () => who);
    who = SAM;
    redraw();
    held = false;
    // Ana's pairing: Sam can't list its phones.
    state.listError = "you don't have access to it";
    const seen: (string | null)[] = [];
    const watch = new MutationObserver(() => seen.push(whose(el)));
    watch.observe(el, { childList: true });
    answer();
    await flush();
    await flush();
    watch.disconnect();
    expect(whose(el)).toBe(AS_PAIRED);
    expect(seen).not.toContain(AS_SAM);
  });

  it("takes down a code that comes after another account signed in", async () => {
    const { call } = fake([]);
    let who = ANA;
    let give!: (p: unknown) => void;
    const slow = vi.fn((cmd: string) => cmd === "phone_pair" ? new Promise((r) => (give = r)) : call(cmd));
    const { element: el, redraw } = mountAs(slow, () => who);
    await flush();
    pairButton(el).click();
    who = SAM;
    redraw();
    give({ link: LINK, svg: SVG });
    await flush();
    expect(el.querySelector("img.phone-qr")).toBeNull();
    expect(pairButton(el).disabled).toBe(false);
  });

  it("hides the code and says so once the phone pairs", async () => {
    const { call, state } = fake([]);
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    state.devices = [PHONE];
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(el.querySelector("img.phone-qr")).toBeNull();
    expect(el.textContent).toContain("Paired: iPhone 16 Pro.");
    expect(el.querySelector(".phone-list")!.textContent).toContain("iPhone 16 Pro");
  });

  it("hides an unused code after a few minutes, and on Hide code", async () => {
    let t = 0;
    const { call } = fake([]);
    const el = mount(call, () => t);
    await flush();
    pairButton(el).click();
    await flush();
    t = SHOW_MS;
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(el.querySelector("img.phone-qr")).toBeNull();
    pairButton(el).click();
    await flush();
    [...el.querySelectorAll("button")].find((b) => b.textContent === "Hide code")!.click();
    expect(el.querySelector("img.phone-qr")).toBeNull();
  });

  it("leaves the code and its buttons alone while nothing changes, and hides it once Settings closes", async () => {
    const { call } = fake([]);
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    const img = el.querySelector("img.phone-qr");
    await vi.advanceTimersByTimeAsync(WATCH_MS * 3);
    expect(el.querySelector("img.phone-qr")).toBe(img);
    el.remove();
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(el.querySelector("img.phone-qr")).toBeNull();
  });

  it("unpairs every phone at once, since they all hold the one key", async () => {
    const { call } = fake();
    const el = mount(call);
    await flush();
    expect(el.querySelector(".phone-list")!.textContent).toContain("iPhone 16 Pro");
    expect(el.querySelector(".phone-list button")).toBeNull();
    unpairAll(el)!.click();
    await flush();
    expect(call).toHaveBeenCalledWith("phone_unpair");
    expect(el.querySelector(".phone-list")).toBeNull();
    expect(unpairAll(el)).toBeUndefined();
    expect(el.textContent).toContain("none can reach this Mac until you pair one again");
  });

  it("offers Unpair for a phone with alerts off, and while the list can't be read", async () => {
    const { call, state } = fake([], true);
    const el = mount(call);
    await flush();
    expect(el.querySelector(".phone-list")).toBeNull();
    expect(unpairAll(el)!.classList.contains("danger")).toBe(true);
    state.listError = "couldn't reach Yoke's server";
    pairButton(el).click();
    await flush();
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(el.textContent).toContain("Can't list your phones: couldn't reach Yoke's server");
    expect(unpairAll(el)).toBeDefined();
  });

  it("offers no Unpair before any code was made", async () => {
    const { call } = fake([], false);
    const el = mount(call);
    await flush();
    expect(unpairAll(el)).toBeUndefined();
  });

  it("hides a code on screen when unpairing, since it carries the forgotten key", async () => {
    const { call } = fake();
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    expect(el.querySelector("img.phone-qr")).not.toBeNull();
    unpairAll(el)!.click();
    await flush();
    expect(el.querySelector("img.phone-qr")).toBeNull();
  });

  it("drops a list error once the list reads again", async () => {
    const { call, state } = fake([]);
    state.failList = true;
    const el = mount(call);
    await flush();
    expect(el.textContent).toContain("Can't list your phones: offline");
    state.failList = false;
    pairButton(el).click();
    await flush();
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(el.textContent).not.toContain("Can't list your phones");
    expect(el.querySelector("img.phone-qr")).not.toBeNull();
  });

  it("shows an unpair that failed, and keeps the button", async () => {
    const { call, state } = fake();
    state.failUnpair = true;
    const el = mount(call);
    await flush();
    unpairAll(el)!.click();
    await flush();
    expect(el.textContent).toContain("The pairing couldn't be forgotten.");
    expect(unpairAll(el)).toBeDefined();
  });

  it("checks the list once at a time", async () => {
    let answer: (v: unknown) => void = () => {};
    const call = vi.fn((cmd: string) => {
      if (cmd === "phone_pair") return Promise.resolve({ link: LINK, svg: SVG });
      return new Promise((r) => (answer = r));
    });
    const el = mount(call);
    answer([]);
    await flush();
    pairButton(el).click();
    await flush();
    await vi.advanceTimersByTimeAsync(WATCH_MS * 3);
    const reads = () => call.mock.calls.filter(([c]) => c === "phone_devices").length;
    expect(reads()).toBe(2);
    // The ones asked for meanwhile come down to one more read, then checks go on.
    answer([]);
    await flush();
    expect(reads()).toBe(3);
    answer([]);
    await vi.advanceTimersByTimeAsync(WATCH_MS);
    expect(reads()).toBe(4);
  });

  it("unpairs once however often the button is pressed meanwhile", async () => {
    let done: (v: unknown) => void = () => {};
    const call = vi.fn((cmd: string) => {
      if (cmd === "phone_unpair") return new Promise((r) => (done = r));
      return Promise.resolve({ paired: true, devices: [PHONE], error: null });
    });
    const el = mount(call);
    await flush();
    unpairAll(el)!.click();
    await flush();
    const busy = [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Unpairing…")!;
    expect(busy.disabled).toBe(true);
    busy.click();
    done(null);
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "phone_unpair").length).toBe(1);
  });

  it("won't pair and unpair at once, so no code for a forgotten key shows", async () => {
    let made: (v: unknown) => void = () => {};
    const call = vi.fn((cmd: string) => {
      if (cmd === "phone_pair") return new Promise((r) => (made = r));
      return Promise.resolve({ paired: true, devices: [PHONE], error: null });
    });
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    expect(unpairAll(el)!.disabled).toBe(true);
    unpairAll(el)!.click();
    made({ link: LINK, svg: SVG });
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "phone_unpair").length).toBe(0);
  });

  it("won't make a code while unpairing", async () => {
    let gone: (v: unknown) => void = () => {};
    const call = vi.fn((cmd: string) => {
      if (cmd === "phone_unpair") return new Promise((r) => (gone = r));
      if (cmd === "phone_pair") return Promise.resolve({ link: LINK, svg: SVG });
      return Promise.resolve({ paired: true, devices: [PHONE], error: null });
    });
    const el = mount(call);
    await flush();
    unpairAll(el)!.click();
    await flush();
    expect(pairButton(el).disabled).toBe(true);
    gone(null);
    await flush();
    expect(call.mock.calls.filter(([c]) => c === "phone_pair").length).toBe(0);
  });

  it("says why pairing failed", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "phone_devices") return { paired: false, devices: [], error: null };
      throw { kind: "failed", message: "Sign up or log in first to pair a phone." };
    });
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    expect(el.textContent).toContain("Sign up or log in first to pair a phone.");
    expect(pairButton(el).disabled).toBe(false);
  });
});
