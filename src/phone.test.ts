// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { phoneSection, SHOW_MS, WATCH_MS } from "./phone";

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const LINK = "yoke://pair/r#k=secret-room-key&r=https://relay";
const SVG = "<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>";
const PHONE = { id: "0123456789abcdef", name: "iPhone 16 Pro", env: "production", created: 1 };

function fake(devices = [PHONE]) {
  const state = { devices, failList: false, pairs: 0 };
  const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "phone_devices") {
      if (state.failList) throw { kind: "failed", message: "offline" };
      return state.devices;
    }
    if (cmd === "phone_pair") {
      state.pairs++;
      return { link: LINK, svg: SVG };
    }
    if (cmd === "phone_unpair") {
      if (args?.device === "bad") throw { kind: "failed", message: "No such phone." };
      state.devices = state.devices.filter((d) => d.id !== args?.device);
      return null;
    }
    throw new Error(cmd);
  });
  return { call, state };
}

function mount(call: unknown, now = () => Date.now()) {
  const el = phoneSection(call as never, now);
  document.body.append(el);
  return el;
}
const pairButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>("button.primary")!;

// Fake timers throughout, so no section's watch outlives its test.
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("Your phone", () => {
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

  it("lists paired phones and unpairs one, each button naming its phone", async () => {
    const { call } = fake();
    const el = mount(call);
    await flush();
    const b = el.querySelector<HTMLButtonElement>(".phone-list button")!;
    expect(b.getAttribute("aria-label")).toBe("Unpair iPhone 16 Pro");
    b.click();
    await flush();
    expect(call).toHaveBeenCalledWith("phone_unpair", { device: PHONE.id });
    expect(el.querySelector(".phone-list")).toBeNull();
    expect(el.textContent).toContain("won't get alerts");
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

  it("shows an unpair that failed even when the list didn't change", async () => {
    const { call } = fake([{ ...PHONE, id: "bad" }]);
    const el = mount(call);
    await flush();
    el.querySelector<HTMLButtonElement>(".phone-list button")!.click();
    await flush();
    expect(el.textContent).toContain("No such phone.");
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

  it("shows a second unpair's notice while the first one's read is slow", async () => {
    let answer: (v: unknown) => void = () => {};
    let list = [PHONE, { ...PHONE, id: "fedcba9876543210", name: "iPad" }];
    const call = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "phone_unpair") {
        list = list.filter((d) => d.id !== args?.device);
        return Promise.resolve(null);
      }
      return new Promise((r) => (answer = () => r(list)));
    });
    const el = mount(call);
    answer(null);
    await flush();
    const [a, b] = el.querySelectorAll<HTMLButtonElement>(".phone-list button");
    a.click();
    await flush();
    b.click();
    await flush();
    expect(el.textContent).toContain("iPad won't get alerts");
    answer(null);
    await flush();
    answer(null);
    await flush();
    expect(el.querySelector(".phone-list")).toBeNull();
  });

  it("says why pairing failed", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "phone_devices") return [];
      throw { kind: "failed", message: "Sign in first to pair a phone." };
    });
    const el = mount(call);
    await flush();
    pairButton(el).click();
    await flush();
    expect(el.textContent).toContain("Sign in first to pair a phone.");
    expect(pairButton(el).disabled).toBe(false);
  });
});
