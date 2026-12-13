// The canvas hides the editor's controls that need excalidraw.com or an iframe. These tests read the
// editor as installed, so an upgrade that renames the markup fails here instead of showing them again.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dist = join(__dirname, "../../node_modules/@excalidraw/excalidraw/dist");
const css = readFileSync(join(__dirname, "canvas.css"), "utf8");
const adapter = readFileSync(join(__dirname, "excalidraw.ts"), "utf8");

function editor(build: string): string {
  if (!existsSync(join(dist, build))) throw new Error(`No ${build} build of @excalidraw/excalidraw: its layout changed, so recheck what canvas.css hides`);
  return readdirSync(join(dist, build))
    .filter((f) => f.endsWith(".js"))
    .map((f) => readFileSync(join(dist, build, f), "utf8"))
    .join("\n");
}

describe("canvas controls that can't work in the app", () => {
  it("hides them in canvas.css", () => {
    expect(css).toContain(".canvas-panel .excalidraw .library-menu-browse-button");
    expect(css).toContain('.canvas-panel .excalidraw [data-testid="lib-dropdown--remove"]');
    expect(css).toContain('.canvas-panel .excalidraw [data-testid="toolbar-frame"] + [data-testid="toolbar-embeddable"]');
    expect(css).toMatch(/toolbar-embeddable"\]\s*\{\s*display:\s*none;\s*\}/);
    expect(css).toMatch(/no-items__hint\s*\{\s*display:\s*none;\s*\}/);
    expect(css).toMatch(/no-items::after\s*\{\s*content:\s*"Select an item on canvas to add it here\.";/);
  });

  it("turns pasted links into links, not embeds", () => {
    expect(adapter).toMatch(/validateEmbeddable:\s*false/);
  });

  it("leaves no other way to the Web Embed tool", () => {
    // Its only other entry is the command palette's action, and the palette exists only if the host renders it.
    const code = adapter.replace(/\/\*[^]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toContain("CommandPalette");
  });

  for (const build of ["prod", "dev"]) {
    it(`match the ${build} editor's markup`, () => {
      const raw = editor(build);
      const js = raw.replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, "");
      expect(js).toContain('className:"library-menu-browse-button"');
      expect(js).toMatch(/className:"library-menu-items__no-items__hint",children:[^]{0,80}"library\.hint_emptyLibrary"/);
      // The replacement is Excalidraw's own English hint for a library with nothing to browse.
      const hint = /hint_emptyPrivateLibrary:\s*"([^"]*)"/.exec(raw)?.[1];
      expect(hint).toBeTruthy();
      expect(css).toContain(`content: "${hint}"`);
      // The publish item carries the remove item's test id, and nothing else does.
      expect(js.split('"data-testid":"lib-dropdown--remove"').length - 1).toBe(1);
      expect(js).toMatch(/"data-testid":"lib-dropdown--remove",children:\w+\("buttons\.publishLibrary"\)/);
      // Web Embed is the next item after Frame; Mermaid reuses its test id elsewhere.
      const frame = js.indexOf('"data-testid":"toolbar-frame"');
      expect(frame).toBeGreaterThan(-1);
      const after = js.slice(frame + 1);
      const next = after.indexOf('"data-testid":');
      expect(after.slice(next, next + 34)).toBe('"data-testid":"toolbar-embeddable"');
      expect(after.slice(0, next)).toContain('setActiveTool({type:"embeddable"})');
    });
  }
});
