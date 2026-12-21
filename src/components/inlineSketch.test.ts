// @vitest-environment happy-dom
import { stopped } from "../stopSignal";
import { afterEach, expect, it, vi } from "vitest";
import { openInlineSketch, inlineSketch, dropSketches, hasSketchDrafts, type SketchDraft, type SketchIO } from "./inlineSketch";
import type { CanvasScene } from "../canvas/adapter";
const scene=(id:string)=>JSON.stringify({type:"excalidraw",elements:[{id}],files:{}});
const flush=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
function rig(saved:SketchDraft|null=null){
 let current=saved?.scene??scene("first");let change:((scene:CanvasScene)=>void)=()=>{};
 const destroy=vi.fn();const mount=vi.fn((_host:HTMLElement,initial:string|null,onChange:(scene:CanvasScene)=>void)=>{change=onChange;current=initial??current;return{destroy,toScene:()=>current,toPng:async()=>new Blob([current])};});
 const io:SketchIO={load:vi.fn(async()=>saved),save:vi.fn(async()=>{}),attach:vi.fn(async()=>{}),snapshot:vi.fn(),adapter:async()=>({mount,preview:vi.fn(async text=>new Blob([text]))}),changed:vi.fn(),running:()=>true};
 const open=async()=>{openInlineSketch("p1",io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);return root;};
 return{io,open,mount,destroy,edit:(id:string)=>{current=scene(id);change({text:current,empty:false});}};
}
afterEach(()=>{dropSketches(new Set());document.body.replaceChildren();vi.useRealTimers();});
it("reopens a disk draft and preserves its editor and note when hidden",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading"});const root=await r.open();
 expect(r.mount.mock.calls[0][1]).toBe(scene("saved"));expect(root.querySelector("input")!.value).toBe("Move the heading");
 [...root.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="Keep draft")!.click();
 expect(inlineSketch("p1")).toBeNull();await r.open();expect(r.mount).toHaveBeenCalledTimes(1);expect(hasSketchDrafts()).toBe(true);
});
it("exports one frozen revision and retains edits made while it attaches",async()=>{
 const r=rig();let finish:(png:Blob)=>void=()=>{};const exportScene=vi.fn((_scene:string)=>new Promise<Blob>(resolve=>{finish=resolve;}));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();r.edit("first");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();r.edit("later");finish(new Blob(["picture of first"]));await flush();
 expect(exportScene).toHaveBeenCalledWith(scene("first"));expect(r.io.attach).toHaveBeenCalledWith({scene:scene("first"),note:""},expect.any(Blob));
 expect(inlineSketch("p1")).toBe(root);expect(root.textContent).toContain("later edits remain a draft");expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
});
it("hands over a snapshot of the drawing as it was pressed, once there is one, and stays open",async()=>{
 const r=rig();const exportScene=vi.fn(async(_scene:string)=>new Blob(["picture"]));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();
 const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(snapshot.title).toBe("Add snapshot to library");expect(snapshot.disabled).toBe(true);
 r.edit("first");expect(snapshot.disabled).toBe(false);snapshot.click();r.edit("later");
 const [draft,png]=vi.mocked(r.io.snapshot).mock.calls[0];expect(draft).toEqual({scene:scene("first"),note:""});
 await png();expect(exportScene).toHaveBeenCalledWith(scene("first"));
 expect(inlineSketch("p1")).toBe(root);expect(r.io.attach).not.toHaveBeenCalled();expect(vi.mocked(r.io.save).mock.calls.some(([saved])=>saved===null)).toBe(false);
});
it("does not attach after Stop wins during raster export",async()=>{
 const r=rig();let running=true;let finish:(png:Blob)=>void=()=>{};r.io.running=()=>running;r.io.adapter=async()=>({mount:r.mount,preview:()=>new Promise(resolve=>{finish=resolve;})});
 const root=await r.open();r.edit("first");root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();running=false;stopped();finish(new Blob(["picture"]));await flush();
 expect(r.io.attach).not.toHaveBeenCalled();expect(inlineSketch("p1")).toBe(root);expect(root.textContent).toContain("Stopped. Resume before attaching.");
});
it("retries clearing a saved draft without staging an already attached revision twice",async()=>{
 const r=rig();let failed=false;r.io.save=vi.fn(async draft=>{if(draft===null&&!failed){failed=true;throw Error("disk busy");}});
 const root=await r.open();r.edit("first");root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();expect(root.textContent).toContain("Sketch attached");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();expect(r.io.attach).toHaveBeenCalledTimes(1);expect(inlineSketch("p1")).toBeNull();expect(r.destroy).toHaveBeenCalled();
});
it("serializes draft writes so an older response cannot overwrite newer strokes",async()=>{
 vi.useFakeTimers();const r=rig();const writes:{draft:SketchDraft|null,finish:()=>void}[]=[];let disk:SketchDraft|null=null;
 r.io.save=vi.fn(draft=>new Promise<void>(resolve=>writes.push({draft,finish:()=>{disk=draft;resolve();}})));
 await r.open();r.edit("first");await vi.advanceTimersByTimeAsync(200);r.edit("latest");await vi.advanceTimersByTimeAsync(200);
 expect(writes).toHaveLength(1);writes[0].finish();await flush();expect(writes).toHaveLength(2);writes[1].finish();await flush();expect(disk).toEqual({scene:scene("latest"),note:""});
});

it("acknowledges a staged sketch when Stop wins before draft cleanup",async()=>{
 const r=rig();let running=true;r.io.running=()=>running;
 r.io.attach=vi.fn(async()=>{running=false;stopped();});const root=await r.open();r.edit("first");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);expect(root.textContent).toContain("Sketch attached");expect(root.textContent).toContain("Stopped");
 running=true;root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();expect(r.io.attach).toHaveBeenCalledTimes(1);
});
it("expands the same sketch over the window and collapses it back, drawing and note kept",async()=>{
 const r=rig({scene:scene("saved"),note:"Bigger logo"});const root=await r.open();
 const expander=()=>root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 expect(expander().getAttribute("aria-label")).toBe("Expand sketch to the whole window");
 expander().click();
 expect(root.classList.contains("expanded")).toBe(true);expect(inlineSketch("p1")).toBe(root);
 expect(root.getAttribute("role")).toBe("dialog");expect(root.getAttribute("aria-modal")).toBe("true");
 expect(expander().getAttribute("aria-label")).toBe("Collapse sketch back above the message box");
 expander().click();
 expect(root.classList.contains("expanded")).toBe(false);expect(root.hasAttribute("role")).toBe(false);expect(root.hasAttribute("aria-modal")).toBe(false);
 expect(r.mount).toHaveBeenCalledTimes(1);expect(r.destroy).not.toHaveBeenCalled();expect(root.querySelector("input")!.value).toBe("Bigger logo");
});
it("Escape collapses an expanded sketch, except on the drawing, where the canvas keeps it",async()=>{
 const r=rig();const root=await r.open();const outside=vi.fn();window.addEventListener("keydown",outside);
 const note=root.querySelector("input")!;
 note.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));expect(outside).toHaveBeenCalledTimes(1);
 root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 note.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,isComposing:true}));expect(root.classList.contains("expanded")).toBe(true);
 root.querySelector(".inline-sketch-editor")!.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
 expect(root.classList.contains("expanded")).toBe(true);
 root.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
 expect(root.classList.contains("expanded")).toBe(false);expect(outside).toHaveBeenCalledTimes(3);
 expect(document.activeElement).toBe(root.querySelector(".sketch-expand"));
 window.removeEventListener("keydown",outside);
});
it("while expanded, the snapshot button keeps its focus and hands over the drawing without collapsing it",async()=>{
 const r=rig();const exportScene=vi.fn(async(_scene:string)=>new Blob(["picture"]));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 r.edit("first");const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 // The focus trap's focusin listener runs on focus(), so a trap that pulled focus to the expander fails here.
 snapshot.focus();expect(document.activeElement).toBe(snapshot);snapshot.click();r.edit("later");expect(document.activeElement).toBe(snapshot);
 const [draft,png]=vi.mocked(r.io.snapshot).mock.calls[0];expect(draft).toEqual({scene:scene("first"),note:""});
 await png();expect(exportScene).toHaveBeenCalledWith(scene("first"));
 expect(root.classList.contains("expanded")).toBe(true);expect(root.getAttribute("aria-modal")).toBe("true");
});
it("Keep draft while expanded reopens the sketch inline",async()=>{
 const r=rig();let root=await r.open();root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 [...root.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent==="Keep draft")!.click();
 root=await r.open();expect(root.classList.contains("expanded")).toBe(false);
});
it("while expanded, focus that lands behind the sketch comes back to it; collapsed or destroyed, it doesn't",async()=>{
 const r=rig();const root=await r.open();const behind=document.createElement("button");document.body.append(behind);
 const expander=root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 behind.focus();expect(document.activeElement).toBe(behind);behind.blur();
 expander.click();behind.focus();expect(document.activeElement).toBe(expander);
 expander.click();behind.focus();expect(document.activeElement).toBe(behind);behind.blur();
 const dialog=document.createElement("dialog");dialog.setAttribute("open","");const confirm=document.createElement("button");dialog.append(confirm);document.body.append(dialog);
 expander.click();confirm.focus();expect(document.activeElement).toBe(confirm);
 dropSketches(new Set());behind.focus();expect(document.activeElement).toBe(behind);
});
