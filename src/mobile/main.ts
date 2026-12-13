// Yoke for iPhone: the entry point of the phone app's page.

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  cancel,
  checkPermissions,
  Format,
  requestPermissions,
  scan,
} from "@tauri-apps/plugin-barcode-scanner";
import { afterFailure, failure, type Account } from "./accountLogic";
import { shellView, type ShellState } from "./shell";
import { scanAndPair, type PairedView } from "./pairingLogic";
import { followLink } from "./linkLogic";
import { afterAck, type Acked } from "./stopLogic";
import type { Link, Tab } from "./shellLogic";
import "./mobile.css";

/** A pairing step is under way: a second tap waits for it. */
let busy = false;

const state: ShellState = {
  tab: "projects",
  link: { kind: "unpaired" },
  version: null,
  scanning: false,
  pairError: null,
  account: null,
  pending: null,
  accountError: null,
  stop: { kind: "idle" },
};
/** Bumped by each sign-in and sign-out, so the launch read can't overwrite what they found. */
let accountTurn = 0;

function render() {
  document.documentElement.classList.toggle("scanning", state.scanning);
  const root = document.getElementById("app")!;
  root.replaceChildren(shellView(state, { go, scan: startScan, cancelScan, unpair, signIn, signOut, stop }));
}

function go(tab: Tab) {
  state.tab = tab;
  render();
}

async function startScan() {
  if (busy) return;
  busy = true;
  state.pairError = null;
  try {
    await pairByScanning();
  } finally {
    busy = false;
    render();
  }
}

async function pairByScanning() {
  const r = await scanAndPair({
    checkPermissions,
    requestPermissions,
    scan: async () => {
      state.scanning = true;
      render();
      try {
        return (await scan({ windowed: true, formats: [Format.QRCode] })).content;
      } finally {
        state.scanning = false;
        render();
      }
    },
    pair: (link) => invoke<PairedView>("pair", { link }),
  });
  if (r.kind === "paired" && state.link.kind === "unpaired") {
    state.link = { kind: "connecting", mac: r.mac ?? "your Mac" };
  }
  if (r.kind === "error") state.pairError = r.message;
}

function cancelScan() {
  cancel().catch(() => {});
}

async function unpair() {
  if (busy) return;
  busy = true;
  try {
    await invoke("unpair");
    state.link = { kind: "unpaired" };
    state.pairError = null;
    // The core drops a stop queued for the Mac this phone just left.
    state.stop = { kind: "idle" };
  } catch (e) {
    state.pairError = typeof e === "string" ? e : "The pairing couldn't be forgotten. Try again.";
  } finally {
    busy = false;
    render();
  }
}

async function accountCall(cmd: "sign_in" | "sign_out", fallback: string) {
  if (state.pending) return;
  accountTurn++;
  state.pending = cmd;
  state.accountError = null;
  render();
  try {
    state.account = await invoke<Account>(cmd);
  } catch (e) {
    Object.assign(state, afterFailure(state.account, failure(e, fallback)));
  } finally {
    state.pending = null;
  }
  render();
}

const signIn = () => accountCall("sign_in", "Sign-in didn't finish. Try again.");
const signOut = () => accountCall("sign_out", "Sign-out didn't finish. Try again.");

async function stop(does: "ask" | "send" | "cancel") {
  if (does !== "send") {
    state.stop = { kind: does === "ask" ? "confirm" : "idle" };
    return render();
  }
  if (state.stop.kind !== "confirm") return;
  try {
    state.stop = { kind: "sent", id: await invoke<string>("stop_mac") };
  } catch (e) {
    state.stop = { kind: "error", message: typeof e === "string" ? e : "The stop couldn't be sent. Try again." };
  }
  render();
}

listen<Acked>("control-ack", (e) => {
  state.stop = afterAck(state.stop, e.payload);
  render();
}).catch(() => {});

render();
// Outside the app (the mock page in a browser) there is no version or pairing to read.
getVersion().then(
  (v) => {
    state.version = v;
    render();
  },
  () => {},
);
// The app core says where the link stands, now and whenever it changes.
followLink({
  listen: (on) => listen<Link>("link", (e) => on(e.payload)),
  read: () => invoke<Link | null>("link_state"),
  apply: (l) => {
    state.link = l;
    render();
  },
}).catch(() => {});
// iOS drops the connection in the background: coming back connects again and catches up.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") invoke("link_wake").catch(() => {});
});
const launchTurn = accountTurn;
invoke<Account>("account_state").then(
  (a) => {
    if (accountTurn !== launchTurn) return;
    state.account = a;
    render();
  },
  (e) => {
    if (accountTurn !== launchTurn) return;
    state.account = { kind: "unknown", error: failure(e, "Yoke couldn't check your sign-in.") };
    render();
  },
);
