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
import { scanAndPair } from "./pairingLogic";
import type { Tab } from "./shellLogic";
import "./mobile.css";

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
  state.pairError = null;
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
      }
    },
    pair: (link) => invoke("pair", { link }),
  });
  if (r.kind === "paired") state.link = { kind: "paired" };
  if (r.kind === "error") state.pairError = r.message;
  render();
}

function cancelScan() {
  cancel().catch(() => {});
}

async function unpair() {
  try {
    await invoke("unpair");
    state.link = { kind: "unpaired" };
    state.pairError = null;
  } catch (e) {
    state.pairError = typeof e === "string" ? e : "The pairing couldn't be forgotten. Try again.";
  }
  render();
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
invoke<{ relay: string } | null>("paired").then(
  (p) => {
    if (p) state.link = { kind: "paired" };
    render();
  },
  (e) => {
    if (typeof e === "string") state.pairError = e;
    render();
  },
);
