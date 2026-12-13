// Yoke for iPhone: the entry point of the phone app's page.

import { getVersion } from "@tauri-apps/api/app";
import { shellView, type ShellState } from "./shell";
import type { Tab } from "./shellLogic";
import "./mobile.css";

const state: ShellState = { tab: "projects", link: { kind: "unpaired" }, version: null };

function render() {
  const root = document.getElementById("app")!;
  root.replaceChildren(shellView(state, go));
}

function go(tab: Tab) {
  state.tab = tab;
  render();
}

render();
// Outside the app (the mock page in a browser) there is no version to read.
getVersion().then(
  (v) => {
    state.version = v;
    render();
  },
  () => {},
);
