// The one-time note that an update switched automatic staffing on, above the window until the person
// closes it or sets the switch. The core keeps whether it is still owed (`announce` in
// src-tauri/src/autoscale.rs); each staffing state Settings reads updates it here too.
import { call, render, showNotice } from "../app";
import { h } from "../dom";
import { withSettingsLinks } from "../settingsLink";
import { iconButton } from "./icons";
import { X } from "lucide";

const TEXT = "Automatic staffing is now on by default, and this update turned it on. Yoke adds agents for ready work and retires idle agents it added. To turn it off, go to Settings → Automatic staffing.";
const RETRY_MS = 60_000;
let owed = false;
/** Closed in this window: a state read before the close landed can't bring it back. */
let closed = false;
/** States read so far, so the read at launch can't land over a newer one from Settings. */
let reads = 0;
/** When to ask the core: at the first draw, and a minute after a read that failed. */
let readFrom = 0;

/** What a staffing state says about the note. */
export function staffingRead(s: { announce?: boolean }): void {
  reads++;
  const now = !closed && s.announce === true;
  if (now === owed) return;
  owed = now;
  render();
}

async function read() {
  readFrom = Infinity;
  const before = reads;
  try {
    const s = await call<{ announce?: boolean } | null>("autoscale_state");
    if (reads === before) staffingRead(s ?? {});
  } catch {
    readFrom = Date.now() + RETRY_MS;
  }
}

async function close() {
  try {
    await call("autoscale_announced");
    closed = true;
    staffingRead({});
  } catch {
    showNotice("Yoke couldn't save that you closed the staffing note. Try again.");
  }
}

export function staffingNote(): HTMLElement | null {
  if (Date.now() >= readFrom) void read();
  if (!owed) return null;
  return h(
    "div",
    { class: "limit-bar limit-info", role: "region", "aria-label": "Automatic staffing is on" },
    h("div", { class: "limit-main" }, h("span", {}, ...withSettingsLinks(TEXT)), iconButton(X, "Close this notice", () => void close(), "banner-close")),
  );
}

/** Forget what was read (tests). */
export function forgetStaffingNote(): void {
  owed = closed = false;
  readFrom = 0;
}
