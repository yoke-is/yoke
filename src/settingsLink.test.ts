// @vitest-environment happy-dom
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS_SECTIONS, settingsPlaces, withSettingsLinks } from "./settingsLink";

describe("settingsPlaces", () => {
  it("finds each Settings section a message names, the longest heading first", () => {
    expect(settingsPlaces("Add one in Settings → Accounts.")).toEqual(["Add one in ", { label: "Settings → Accounts", section: "Accounts" }, "."]);
    expect(settingsPlaces("Open Settings → Tool paths on this Mac and check it, or Settings > Usage limits")).toEqual([
      "Open ", { label: "Settings → Tool paths on this Mac", section: "Tool paths on this Mac" }, " and check it, or ",
      { label: "Settings > Usage limits", section: "Usage limits" },
    ]);
  });

  it("still finds the names the Macs section's parts had as sections", () => {
    expect(settingsPlaces("See Settings → Your Macs, Settings → Paired Macs or Settings → Macs.")).toEqual([
      "See ", { label: "Settings → Your Macs", section: "Your Macs" }, ", ", { label: "Settings → Paired Macs", section: "Paired Macs" },
      " or ", { label: "Settings → Macs", section: "Macs" }, ".",
    ]);
  });

  it("leaves macOS's System Settings, another product's settings and plain text alone", () => {
    expect(settingsPlaces("Allow it in System Settings → Privacy & Security.")).toEqual(["Allow it in System Settings → Privacy & Security."]);
    expect(settingsPlaces("Open memory-stack.com and choose Settings → API Keys.")).toEqual(["Open memory-stack.com and choose Settings → API Keys."]);
    expect(settingsPlaces("Settings → Accountsy")).toEqual(["Settings → Accountsy"]);
    expect(settingsPlaces("")).toEqual([""]);
  });
});

describe("withSettingsLinks", () => {
  it("makes each place a link that opens its section, after `before`", () => {
    const seen: string[] = [];
    const listen = (e: Event) => seen.push(`open ${(e as CustomEvent).detail}`);
    window.addEventListener("yoke:open-settings", listen);
    try {
      const p = document.createElement("p");
      p.append(...withSettingsLinks("Sign in again in Settings → Accounts.", () => seen.push("closed")));
      const a = p.querySelector("a")!;
      expect(p.textContent).toBe("Sign in again in Settings → Accounts.");
      expect(a.textContent).toBe("Settings → Accounts");
      // An a with an href takes the keyboard's Tab and Enter as a link does.
      expect(a.getAttribute("href")).toBe("#settings-accounts");
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      a.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(seen).toEqual(["closed", "open Accounts"]);
    } finally {
      window.removeEventListener("yoke:open-settings", listen);
    }
  });
});

// The messages Yoke itself writes, in the UI and in the core, that can name a Settings section.
const ROOTS = ["src", "src-tauri/src"];
// Shown only in a dialog with a link to Settings beside it, not in a banner, notice or toast.
const DIALOG_ONLY: Record<string, string> = {
  "src/components/blogShare.ts": "the image viewer's Share panel, which the viewer's own Close dismisses",
};
// A logic file's text reaches the screen through the component that draws it.
const DRAWN_BY: Record<string, string> = { "src/limitBannerLogic.ts": "src/components/limitBanner.ts", "src/addAgent.ts": "src/components/dialogs.ts", "src/startAgentsLogic.ts": "src/components/startAgents.ts" };
// Other products' settings (Memory Stack's, the 1Password app's), named in Yoke's help text.
const ELSEWHERE = ["API Keys", "Developer"];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|rs)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe("every message that names a Settings section", () => {
  const files = ROOTS.flatMap(sources);
  const named = files.flatMap((file) => {
    const lines = readFileSync(file, "utf8").split("\n");
    return lines.flatMap((line, i) => {
      // Comments and Rust test asserts aren't messages.
      if (/^\s*(\/\/|\*|\/\*)/.test(line) || /assert/.test(line)) return [];
      return [...line.matchAll(/(?<!System )Settings (?:→|>) ([A-Z0-9][\w ]*)/g)].map((m) => ({ file, line: i + 1, after: m[1] }));
    });
  });

  it("names one of Yoke's sections, so the shared helper links it", () => {
    expect(named.length).toBeGreaterThan(5);
    const unknown = named.filter(({ after }) => !SETTINGS_SECTIONS.some((s) => after.startsWith(s)) && !ELSEWHERE.some((s) => after.startsWith(s)));
    expect(unknown.map(({ file, line, after }) => `${file}:${line} Settings → ${after}`)).toEqual([]);
  });

  it("is drawn through withSettingsLinks wherever the UI writes it", () => {
    const plain = named
      .filter(({ file, after }) => file.endsWith(".ts") && !ELSEWHERE.some((s) => after.startsWith(s)) && !(file in DIALOG_ONLY))
      .filter(({ file }) => !readFileSync(DRAWN_BY[file] ?? file, "utf8").includes("withSettingsLinks"));
    expect(plain.map(({ file, line }) => `${file}:${line}`)).toEqual([]);
  });

  it("lists only headings Settings has", () => {
    const ui = files.filter((f) => f.endsWith(".ts")).map((f) => readFileSync(f, "utf8")).join("\n");
    expect(SETTINGS_SECTIONS.filter((s) => !ui.includes(`h("h2", {}, "${s}")`))).toEqual([]);
  });
});

describe("a redraw of the same message", () => {
  it("keeps the keyboard on its link", async () => {
    const { keepingFocus } = await import("./dom");
    const draw = () => {
      const p = document.createElement("p");
      p.append(...withSettingsLinks("Add one in Settings → Accounts."));
      document.body.replaceChildren(p);
    };
    draw();
    document.querySelector<HTMLAnchorElement>("a.settings-link")!.focus();
    keepingFocus(draw);
    expect(document.activeElement).toBe(document.querySelector("a.settings-link"));
    expect(document.activeElement?.textContent).toBe("Settings → Accounts");
  });
});
