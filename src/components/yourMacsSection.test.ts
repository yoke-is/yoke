// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { REVOKED, type NodeMac } from "../yourMacsLogic";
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
  expect(texts(s.element)).toEqual(["StudioOnlineRemove", "AirLast seen 2 h agoRemove"]);
  expect(s.element.querySelector(".help")!.textContent).toContain("until you unpair it: even while Yoke is closed, after you sign out");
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
  expect(texts(s.element)).toEqual(["StudioOnlineRemove"]);
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(true);
});

it("shows why pairing was refused, and keeps the button for another try", async () => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_pair") throw { kind: "invalid", message: "This Mac is already pairing." };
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

it("shows a plain line, not the system's own text, when the node's files can't be written", async () => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_pair") throw { kind: "refused", message: "couldn't make the node's folder: Permission denied (os error 13)" };
    return [];
  });
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await settle();
  s.element.querySelector<HTMLButtonElement>(".your-macs-pair")!.click();
  await settle();
  await settle();
  expect(s.element.querySelector(".your-macs-error")!.textContent).toBe(
    "Yoke couldn't pair this Mac. Try again, and use Report a problem if it keeps happening.",
  );
  expect(call).toHaveBeenCalledWith("log_ui", { line: "the window left out: refused: couldn't make the node's folder: Permission denied (os error 13)" });
});

it("a failed read drops the old rows and says why, without offering Pair", async () => {
  vi.useFakeTimers();
  let answer: () => NodeMac[] = () => [studio];
  const call = vi.fn(async () => answer());
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(0);
  expect(texts(s.element)).toEqual(["StudioOnlineRemove"]);
  answer = () => { throw { kind: "invalid", message: "Sign up or log in to Yoke first, then try again." }; };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(texts(s.element)).toEqual([]);
  expect(s.element.querySelector(".your-macs-note")!.textContent).toBe("Sign up or log in to Yoke first, then try again.");
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(false);
  // Settings closed: no more reads.
  stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(call).toHaveBeenCalledTimes(2);
});

it("keeps Pair and Unpair disabled after they worked until a read begun since then shows it", async () => {
  let macs = [studio];
  const reads: (() => void)[] = [];
  const call = vi.fn((cmd: string) => {
    if (cmd === "node_pair") {
      macs = [mine, studio];
      return Promise.resolve("n-m");
    }
    if (cmd === "node_unpair") {
      macs = [studio];
      return Promise.resolve(null);
    }
    // Each read answers with the list as it was when the read began.
    const then = macs;
    return new Promise((r) => reads.push(() => r(then)));
  });
  const asked = (cmd: string) => call.mock.calls.filter(([c]) => c === cmd).length;
  vi.useFakeTimers();
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  reads.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  const pair = s.element.querySelector<HTMLButtonElement>(".your-macs-pair")!;
  // A read is on its way when Pair is pressed: its answer is from before the pairing.
  await vi.advanceTimersByTimeAsync(10_000);
  pair.click();
  await vi.advanceTimersByTimeAsync(0);
  expect([pair.disabled, pair.textContent]).toEqual([true, "Updating your Macs…"]);
  reads.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(pair.disabled).toBe(true);
  pair.click();
  expect(asked("node_pair")).toBe(1);
  reads.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(shown(pair)).toBe(false);

  const unpair = () => s.element.querySelector<HTMLButtonElement>(".your-macs-unpair");
  expect(unpair()!.disabled).toBe(false);
  unpair()!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(unpair()!.disabled).toBe(true);
  reads.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(unpair()).toBeNull();
  expect([shown(pair), pair.disabled, pair.textContent]).toEqual([true, false, "Pair this Mac"]);
  expect(asked("node_unpair")).toBe(1);
});

it("a half-finished unpair keeps Unpair on this Mac's row, so it can be pressed again", async () => {
  let macs = [mine, studio];
  let fails = true;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_unpair") {
      // The server revokes the key first; then the node on this Mac doesn't answer.
      macs = fails ? [{ ...mine, online: false, revoked: { at: NOW, reason: "revoked" } }, studio] : [studio];
      if (fails) throw { kind: "refused", message: "This Mac's Yoke node didn't answer." };
      return null;
    }
    return macs;
  });
  const s = yourMacsSection(call as never, () => NOW);
  stop = s.stop;
  await settle();
  const unpair = () => s.element.querySelector<HTMLButtonElement>(".your-macs-unpair");
  unpair()!.click();
  await settle();
  await settle();
  expect(s.element.querySelector(".your-macs-error")!.textContent).toBe("This Mac's Yoke node didn't answer.");
  expect(texts(s.element)[0]).toBe(`MacBook ProThis Mac${REVOKED}Unpair`);
  expect(unpair()!.disabled).toBe(false);
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(false);
  fails = false;
  unpair()!.click();
  await settle();
  await settle();
  expect(texts(s.element)).toEqual(["StudioOnlineRemove"]);
  expect(shown(s.element.querySelector(".your-macs-pair"))).toBe(true);
});

it("never shows one account's Macs to another: a read that answers after a switch is read again", async () => {
  let who: string | null = "user_a";
  let answer: (m: NodeMac[]) => void = () => {};
  const call = vi.fn(() => new Promise<NodeMac[]>((r) => (answer = r)));
  const s = yourMacsSection(call as never, () => NOW, () => who);
  stop = s.stop;
  // Signed in as someone else while Ana's list loads.
  who = "user_b";
  answer([mine, studio]);
  await settle();
  expect(texts(s.element)).toEqual([]);
  expect(s.element.querySelector(".your-macs-note")!.textContent).toBe("Checking your Macs…");
  expect(call).toHaveBeenCalledTimes(2);
  answer([air]);
  await settle();
  expect(texts(s.element)).toEqual(["AirLast seen 2 h agoRemove"]);
});

it("drops the list at the first draw after a sign-out, and reads again", async () => {
  let who: string | null = "user_a";
  const call = vi.fn(async () => {
    if (!who) throw "Sign up or log in to Yoke first, then try again.";
    return [mine, studio];
  });
  const s = yourMacsSection(call as never, () => NOW, () => who);
  stop = s.stop;
  await settle();
  expect(texts(s.element)).toEqual(["MacBook ProThis MacOnlineUnpair", "StudioOnlineRemove"]);
  who = null;
  s.redraw();
  expect(texts(s.element)).toEqual([]);
  expect(s.element.querySelector(".your-macs-unpair")).toBeNull();
  await settle();
  expect(s.element.querySelector(".your-macs-note")!.textContent).toBe("Sign up or log in to Yoke first, then try again.");
});

it("forgets what Unpair said to the account before", async () => {
  let who: string | null = "user_a";
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_unpair") throw "This Mac is paired with another Yoke account. Sign in with that account to unpair it.";
    return [mine];
  });
  const s = yourMacsSection(call as never, () => NOW, () => who);
  stop = s.stop;
  await settle();
  s.element.querySelector<HTMLButtonElement>(".your-macs-unpair")!.click();
  await settle();
  await settle();
  expect(shown(s.element.querySelector(".your-macs-error"))).toBe(true);
  who = "user_b";
  s.redraw();
  expect(shown(s.element.querySelector(".your-macs-error"))).toBe(false);
});

it("doesn't show the next account a refusal that came after the switch", async () => {
  let who: string | null = "user_a";
  let refuse: () => void = () => {};
  const call = vi.fn((cmd: string) => cmd === "node_unpair"
    ? new Promise((_, no) => (refuse = () => no("This Mac is paired with another Yoke account. Sign in with that account to unpair it.")))
    : Promise.resolve([mine]));
  const s = yourMacsSection(call as never, () => NOW, () => who);
  stop = s.stop;
  await settle();
  s.element.querySelector<HTMLButtonElement>(".your-macs-unpair")!.click();
  who = "user_b";
  refuse();
  await settle();
  await settle();
  await settle();
  expect(shown(s.element.querySelector(".your-macs-error"))).toBe(false);
});

const removeOf = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll<HTMLLIElement>(".your-macs li")].find((li) => li.querySelector("strong")!.textContent === name)!.querySelector<HTMLButtonElement>(".your-macs-remove");

it("Remove is on other Macs' rows, asks first naming the Mac, and removes nothing on Cancel", async () => {
  let macs = [mine, studio, air];
  const call = vi.fn(async (cmd: string, args?: { id: string }) => {
    if (cmd === "node_revoke") {
      macs = macs.filter((m) => m.id !== args!.id);
      return null;
    }
    return macs;
  });
  const s = yourMacsSection(call as never, () => NOW, () => "user_a");
  stop = s.stop;
  document.body.append(s.element);
  await settle();
  expect(texts(s.element)).toEqual(["MacBook ProThis MacOnlineUnpair", "StudioOnlineRemove", "AirLast seen 2 h agoRemove"]);
  expect(s.element.querySelectorAll(".your-macs-remove")).toHaveLength(2);

  removeOf(s.element, "Air")!.click();
  const dialog = document.querySelector("dialog.confirm-dialog")!;
  expect(dialog.querySelector("h2")!.textContent).toBe("Remove Air?");
  expect(dialog.querySelector("p")!.textContent).toBe(
    "Air stops receiving your projects and can't connect to Yoke's server again with its current key. What it already saved stays on it. To use it again, unpair and pair it from that Mac's Settings.",
  );
  dialog.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
  await settle();
  expect(call.mock.calls.filter(([c]) => c === "node_revoke")).toEqual([]);
  expect(texts(s.element)).toHaveLength(3);

  removeOf(s.element, "Air")!.click();
  document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
  expect(removeOf(s.element, "Air")!.textContent).toBe("Removing…");
  expect(removeOf(s.element, "Studio")!.disabled).toBe(true);
  await settle();
  await settle();
  expect(call).toHaveBeenCalledWith("node_revoke", { id: "n-a", account: "user_a" });
  expect(texts(s.element)).toEqual(["MacBook ProThis MacOnlineUnpair", "StudioOnlineRemove"]);
  expect(shown(s.element.querySelector(".your-macs-error"))).toBe(false);
  s.element.remove();
});

it.each([
  ["refuses a Mac another account paired", "Yoke's server has no such Mac on your account, so nothing was removed. Read the list again."],
  ["fails", "Yoke couldn't remove that Mac. It is still paired. Try again."],
])("when the server %s, Remove says so and leaves the row as it was", async (_case, words) => {
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_revoke") throw { kind: "refused", message: words };
    return [mine, studio, air];
  });
  const s = yourMacsSection(call as never, () => NOW, () => "user_a");
  stop = s.stop;
  await settle();
  removeOf(s.element, "Studio")!.click();
  document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
  await settle();
  await settle();
  expect(call).toHaveBeenCalledWith("node_revoke", { id: "n-s", account: "user_a" });
  const alert = s.element.querySelector<HTMLElement>(".your-macs-error")!;
  expect([alert.hidden, alert.textContent]).toEqual([false, words]);
  expect(texts(s.element)).toEqual(["MacBook ProThis MacOnlineUnpair", "StudioOnlineRemove", "AirLast seen 2 h agoRemove"]);
  expect(removeOf(s.element, "Studio")!.disabled).toBe(false);
});

it("a confirm given as one account removes nothing once another is signed in", async () => {
  let who: string | null = "user_a";
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_revoke") return null;
    return who === "user_a" ? [mine, studio] : [{ ...studio, this_mac: false }];
  });
  const s = yourMacsSection(call as never, () => NOW, () => who);
  stop = s.stop;
  await settle();
  removeOf(s.element, "Studio")!.click();
  // The person signs in to another account while the question is up.
  who = "user_b";
  s.redraw();
  document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
  await settle();
  await settle();
  expect(call.mock.calls.filter(([c]) => c === "node_revoke")).toEqual([]);
  const alert = s.element.querySelector<HTMLElement>(".your-macs-error")!;
  expect([alert.hidden, alert.textContent]).toEqual([false, "You're signed in to a different account than when you chose Remove, so nothing was removed."]);
  expect(texts(s.element)).toEqual(["StudioOnlineRemove"]);
});

it("a failed Remove followed by a failed read keeps the rows and says both", async () => {
  vi.useFakeTimers();
  let reads = 0;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "node_revoke") throw { kind: "refused", message: "Yoke couldn't remove that Mac. It is still paired. Try again." };
    if (++reads > 1) throw { kind: "refused", message: "Yoke couldn't reach its server. Check your connection and try again." };
    return [mine, studio];
  });
  const s = yourMacsSection(call as never, () => NOW, () => "user_a");
  stop = s.stop;
  await vi.advanceTimersByTimeAsync(0);
  removeOf(s.element, "Studio")!.click();
  document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(texts(s.element)).toEqual(["MacBook ProThis MacOnlineUnpair", "StudioOnlineRemove"]);
  expect(s.element.querySelector(".your-macs-error")!.textContent).toBe("Yoke couldn't remove that Mac. It is still paired. Try again.");
  const note = s.element.querySelector<HTMLElement>(".your-macs-note")!;
  expect([note.hidden, note.textContent]).toEqual([false, "Yoke couldn't reach its server. Check your connection and try again."]);
  expect(removeOf(s.element, "Studio")!.disabled).toBe(false);
  // The next timed read that fails drops them, as any failed read does.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(texts(s.element)).toEqual([]);
});

it("a read already under way when Remove fails doesn't end the rows' protection for the read after it", async () => {
  vi.useFakeTimers();
  const reads: { ok: (m: NodeMac[]) => void; no: (e: unknown) => void }[] = [];
  const call = vi.fn((cmd: string) => {
    if (cmd === "node_revoke") return Promise.reject({ kind: "refused", message: "Yoke couldn't remove that Mac. It is still paired. Try again." });
    return new Promise<NodeMac[]>((ok, no) => reads.push({ ok, no }));
  });
  const s = yourMacsSection(call as never, () => NOW, () => "user_a");
  stop = s.stop;
  reads.shift()!.ok([mine, studio, air]);
  await vi.advanceTimersByTimeAsync(0);
  // A timed read starts, and Remove is confirmed and fails while it is still out.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toHaveLength(1);
  removeOf(s.element, "Air")!.click();
  document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-yes")!.click();
  await vi.advanceTimersByTimeAsync(0);
  // The read that began before Remove fails; then the one begun after it fails too.
  reads.shift()!.no({ kind: "refused", message: "Yoke couldn't reach its server. Check your connection and try again." });
  await vi.advanceTimersByTimeAsync(0);
  expect(reads).toHaveLength(1);
  reads.shift()!.no({ kind: "refused", message: "Yoke couldn't reach its server. Check your connection and try again." });
  await vi.advanceTimersByTimeAsync(0);
  expect(texts(s.element)).toEqual(["MacBook ProThis MacOnlineUnpair", "StudioOnlineRemove", "AirLast seen 2 h agoRemove"]);
  expect(s.element.querySelector(".your-macs-error")!.textContent).toBe("Yoke couldn't remove that Mac. It is still paired. Try again.");
  expect(s.element.querySelector(".your-macs-note")!.textContent).toBe("Yoke couldn't reach its server. Check your connection and try again.");
  expect(removeOf(s.element, "Air")!.disabled).toBe(false);
  // Once that read has ended, a failed read drops them again.
  await vi.advanceTimersByTimeAsync(10_000);
  reads.shift()!.no({ kind: "refused", message: "Yoke couldn't reach its server. Check your connection and try again." });
  await vi.advanceTimersByTimeAsync(0);
  expect(texts(s.element)).toEqual([]);
});
