// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { adapter } from "./excalidraw";

const { render } = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock("react-dom/client", () => ({ createRoot: () => ({ render, unmount: vi.fn() }) }));
vi.mock("@excalidraw/excalidraw", () => ({
  Excalidraw: () => null,
  MainMenu: { DefaultItems: { SaveAsImage: () => null, ChangeCanvasBackground: () => null, ClearCanvas: () => null } },
  serializeAsJSON: (elements: unknown) => JSON.stringify({ elements }),
}));

it("publishes a newly drawn shape only after it reaches its final size", () => {
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  const save = vi.fn();
  const edit = vi.fn();
  const editor = adapter.mount(document.createElement("div"), null, save, {
    edit, viewOnly: false, onRemote: () => () => {},
  });
  try {
    const { onChange } = render.mock.calls[0][0].props;
    const start = { id: "rectangle", type: "rectangle", version: 1, versionNonce: 1, width: 0, height: 0 };
    const final = { ...start, width: 70, height: 50 };
    onChange([start], { viewBackgroundColor: "#ffffff", activeTool: { type: "rectangle" }, newElement: start }, {});
    expect(edit).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    onChange([final], { viewBackgroundColor: "#ffffff", activeTool: { type: "rectangle" }, newElement: null }, {});
    expect(edit).toHaveBeenCalledExactlyOnceWith([final], {});
    expect(save).toHaveBeenCalledExactlyOnceWith({ text: JSON.stringify({ elements: [final] }), empty: false });
  } finally {
    editor.destroy();
    vi.unstubAllGlobals();
  }
});
