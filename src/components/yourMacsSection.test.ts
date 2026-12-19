// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { NodeMac } from "../yourMacsLogic";
import { yourMacsSection } from "./yourMacsSection";

const NOW = 1_800_000_000_000;
const settle = () => new Promise((r) => setTimeout(r, 0));
const studio: NodeMac = { id: "n-s", name: "Studio", online: true, seen: NOW, this_mac: false };
const air: NodeMac = { id: "n-a", name: "Air", online: false, seen: NOW - 2 * 3_600_000, this_mac: false };
const mine: NodeMac = { id: "n-m", name: "MacBook Pro", online: true, seen: NOW, this_mac: true };
let stop = () => {};
afterEach(() => { stop(); vi.useRealTimers(); });

const texts = (el: HTMLElement) => [...el.querySelectorAll(".your-macs li")].map((li) => li.textContent);
const shown = (el: HTMLElement | null) => !!el && !el.hidden;

it("lists the person's Macs, online or last seen, and offers Pair while this Mac isn't paired", async () => {
  let macs = [air, studio];
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_pair") {
      macs = [mine, ...macs];
      return "n-m";
    }
    return macs;
  });
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await settle();
  expect(texts(s.element)).toEqual(["StudioOnline", "AirLast seen 2 h ago"]);
  const pair = s.element.querySelector<HTMLButtonElement>(".your-macs-pair")!;
  expect(shown(pair)).toBe(true);
  expect(s.element.querySelector(".your-macs-unpair")).toBeNull();

  pair.click();
  await settle();
  await settle();
  expect(call).toHaveBeenCalledWith("node_pair");
  expect(texts(s.element)[0]).toBe("MacBook ProThis MacOnlineUnpair");
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(false);
});

it("Unpair is on this Mac's row alone and calls node_unpair", async () => {
  let macs = [mine, studio];
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_unpair") {
      macs = [studio];
      return null;
    }
    return macs;
  });
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await settle();
  const unpair = [...s.element.querySelectorAll<HTMLButtonElement>(".your-macs-unpair")];
  expect(unpair.length).toBe(1);
  expect(unpair[0].closest("li")!.textContent).toContain("This Mac");
  unpair[0].click();
  await settle();
  await settle();
  expect(call).toHaveBeenCalledWith("node_unpair");
  expect(texts(s.element)).toEqual(["StudioOnline"]);
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(true);
});

it("shows why pairing was refused, and keeps the button for another try", async () => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_pair") throw "This Mac is already pairing.";
    return [];
  });
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await settle();
  expect(s.element.querySelector(".your-macs-note")!.textContent).toBe("No Mac is paired with your account yet.");
  s.element.querySelector<HTMLButtonElement>(".your-macs-pair")!.click();
  await settle();
  await settle();
  const alert = s.element.querySelector<HTMLElement>(".your-macs-error")!;
  expect([alert.hidden, alert.textContent]).toEqual([false, "This Mac is already pairing."]);
  expect(s.element.querySelector<HTMLButtonElement>(".your-macs-pair")!.disabled).toBe(false);
});

it("a failed read drops the old rows and says why, without offering Pair", async () => {
  vi.useFakeTimers();
  let answer: () => NodeMac[] = () => [studio];
  const call = vi.fn(async () => answer());
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(0);
  expect(texts(s.element)).toEqual(["StudioOnline"]);
  answer = () => { throw "Sign in to Yoke first, then try again."; };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(texts(s.element)).toEqual([]);
  expect(s.element.querySelector(".your-macs-note")!.textContent).toBe("Sign in to Yoke first, then try again.");
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(false);
  // Settings closed: no more reads.
  stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(call).toHaveBeenCalledTimes(2);
});
