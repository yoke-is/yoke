// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { hostBoard, hostTask } from "./boardTestFixtures";

beforeEach(() => {
  const saved = new Map<string,string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string,v: string) => saved.set(k,v) });
});

afterEach(() => { stopBoard(); document.body.replaceChildren(); vi.unstubAllGlobals(); });

async function open() {
  const fixture = hostBoard();
  await vi.waitFor(() => expect(fixture.el.querySelector('[data-bead]')).not.toBeNull());
  await openBead(hostTask.id);
  return fixture;
}

describe("task panel resizing", () => {
  it("leaves the stylesheet's half-window default in place until someone resizes", async () => {
    const {el}=await open();
    expect(el.querySelector('.drawer')).not.toBeNull();
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("");
  });

  it("has a left resize edge and remembers a drag across a new Board instance", async () => {
    const saved = new Map<string,string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string,v: string) => saved.set(k,v) });
    const {el,call} = await open();
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:1000} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    expect(handle).not.toBeNull();
    expect(handle.getAttribute("role")).toBe("separator");
    handle.dispatchEvent(new PointerEvent("pointerdown",{button:0,clientX:580,bubbles:true}));
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:400}));
    window.dispatchEvent(new PointerEvent("pointerup"));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("600px");
    expect(el.querySelector('.task-panel-shade')).not.toBeNull();
    stopBoard();
    const fresh=boardView({id:"p1",name:"Yoke",folder:"/work/yoke",kitchen:{host:"local",name:"kitchen"}},call as never,false);
    document.body.replaceChildren(fresh);
    await openBead(hostTask.id);
    expect(fresh.style.getPropertyValue("--task-panel-w")).toBe("600px");
    fresh.querySelector<HTMLButtonElement>('.drawer button.close')!.click();
    await vi.waitFor(() => expect(fresh.querySelector('.task-panel-shade')).toBeNull());
  });

  it("supports arrow keys, clamps widths, and ends a drag on cancel",async()=>{
    const {el}=await open();
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:1000} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    expect(handle).not.toBeNull();
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("436px");
    handle.dispatchEvent(new PointerEvent("pointerdown",{button:0,clientX:500,bubbles:true}));
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:-2000}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("900px");
    window.dispatchEvent(new PointerEvent("pointercancel"));
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:900}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("900px");
    expect(document.body.classList.contains('resizing')).toBe(false);
  });
  it("widens to nine tenths of a large Board, and keeps that width for the next one", async () => {
    const {el}=await open();
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:2300} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    handle.dispatchEvent(new PointerEvent("pointerdown",{button:0,clientX:1900,bubbles:true}));
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:-2000}));
    window.dispatchEvent(new PointerEvent("pointerup"));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("2070px");
    expect(handle.getAttribute("aria-valuemax")).toBe("2070");
    stopBoard();
    document.body.replaceChildren();
    expect((await open()).el.style.getPropertyValue("--task-panel-w")).toBe("2070px");
  });

  it("shrinks from the visible width after the Board narrows", async () => {
    const {el}=await open();
    const rect=vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:1000} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    handle.dispatchEvent(new PointerEvent("pointerdown",{button:0,clientX:500,bubbles:true}));
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:-2000}));
    window.dispatchEvent(new PointerEvent("pointerup"));
    rect.mockReturnValue({width:800} as DOMRect);
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("704px");
    expect(handle.getAttribute("aria-valuenow")).toBe("704");
    expect(handle.getAttribute("aria-valuemax")).toBe("720");
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("720px");
  });

  it("keeps the handle focused and shares drag width across changed-task redraws", async () => {
    const {el,comments}=await open();
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:1000} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    const refresh = async (text: string) => {
      comments.push({author:"AD",text,created_at:null});
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(el.querySelector('.drawer')?.textContent).toContain(text));
    };
    handle.focus();
    await refresh("An update while resizing with the keyboard.");
    expect(el.querySelector('.task-panel-resize')).toBe(handle);
    expect(document.activeElement).toBe(handle);
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("436px");
    handle.dispatchEvent(new PointerEvent("pointerdown",{button:0,clientX:500,bubbles:true}));
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:450}));
    await refresh("An update during a pointer drag.");
    expect(el.querySelector('.task-panel-resize')).toBe(handle);
    window.dispatchEvent(new PointerEvent("pointermove",{clientX:400}));
    window.dispatchEvent(new PointerEvent("pointerup"));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("536px");
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("520px");
    expect(document.activeElement).toBe(handle);
  });

  it("reports the half-window default once mounted and resizes from it first", async () => {
    const {el}=await open();
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:1400} as DOMRect);
    const drawer=el.querySelector<HTMLElement>('.drawer')!;
    vi.spyOn(drawer,"getBoundingClientRect").mockReturnValue({width:700} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    handle.dispatchEvent(new FocusEvent("focus"));
    expect(handle.getAttribute("aria-valuenow")).toBe("700");
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("716px");
  });

  it("keeps the announced range valid when the default panel is wider than a drag may reach", async () => {
    const {el}=await open();
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:300} as DOMRect);
    vi.spyOn(el.querySelector<HTMLElement>('.drawer')!,"getBoundingClientRect").mockReturnValue({width:300} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    handle.dispatchEvent(new FocusEvent("focus"));
    expect(handle.getAttribute("aria-valuenow")).toBe("300");
    expect(handle.getAttribute("aria-valuemax")).toBe("300");
  });

  it("caps a remembered width at the same 90% of the Board that drags use", async () => {
    const {el}=await open();
    expect(el.style.getPropertyValue("--task-panel-cap")).toBe("");
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:1000} as DOMRect);
    el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-cap")).toBe("90%");
  });

  it("announces the width shown, not a remembered width the Board can't fit", async () => {
    localStorage.setItem("yoke.task-panel-width.main","900");
    const {el}=await open();
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("900px");
    vi.spyOn(el.querySelector<HTMLElement>('.drawer')!,"getBoundingClientRect").mockReturnValue({width:421} as DOMRect);
    const handle=el.querySelector<HTMLElement>('[aria-label="Resize the task panel"]')!;
    vi.spyOn(el,"getBoundingClientRect").mockReturnValue({width:468} as DOMRect);
    expect(el.style.getPropertyValue("--task-panel-cap")).toBe("90%");
    handle.dispatchEvent(new FocusEvent("focus"));
    expect(handle.getAttribute("aria-valuenow")).toBe("421");
    expect(handle.getAttribute("aria-valuemax")).toBe("421");
    handle.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));
    expect(el.style.getPropertyValue("--task-panel-w")).toBe("405px");
  });

});
