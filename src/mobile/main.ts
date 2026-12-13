// Yoke for iPhone: the entry point of the phone app's page.

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import {
  cancel,
  checkPermissions,
  Format,
  requestPermissions,
  scan,
} from "@tauri-apps/plugin-barcode-scanner";
import { shellView, type ShellState } from "./shell";
import { scanAndPair, type PairedView } from "./pairingLogic";
import type { Tab } from "./shellLogic";
import "./mobile.css";

/** A pairing step is under way: a second tap waits for it. */
let busy = false;
/** Pairing changed since launch, so the launch-time read of it is stale. */
let changed = false;

const state: ShellState = {
  tab: "projects",
  link: { kind: "unpaired" },
  version: null,
  scanning: false,
  pairError: null,
};

function render() {
  document.documentElement.classList.toggle("scanning", state.scanning);
  const root = document.getElementById("app")!;
  root.replaceChildren(shellView(state, { go, scan: startScan, cancelScan, unpair }));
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
  if (r.kind === "paired") {
    state.link = { kind: "paired", mac: r.mac };
    changed = true;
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
    changed = true;
  } catch (e) {
    state.pairError = typeof e === "string" ? e : "The pairing couldn't be forgotten. Try again.";
  } finally {
    busy = false;
    render();
  }
}

render();
// Outside the app (the mock page in a browser) there is no version or pairing to read.
getVersion().then(
  (v) => {
    state.version = v;
    render();
  },
  () => {},
);
invoke<PairedView | null>("paired").then(
  (p) => {
    if (p && !changed) state.link = { kind: "paired", mac: p.mac };
    render();
  },
  (e) => {
    if (typeof e === "string" && !changed) state.pairError = e;
    render();
  },
);
