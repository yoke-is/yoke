// @vitest-environment happy-dom
import { stopped } from "../stopSignal";
import { afterEach, expect, it, vi } from "vitest";
import { openInlineSketch, inlineSketch, dropSketches, discardSketch, hasSketchDrafts, type SketchDraft, type SketchIO } from "./inlineSketch";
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
afterEach(()=>{dropSketches(new Set());document.body.replaceChildren();document.querySelectorAll("dialog").forEach(d=>d.remove());vi.useRealTimers();});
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
it("forgets what a reload carried for a project gone from the list",async()=>{
 const {restore}=await import("../carry");
 restore([{project:"gone",place:"sketch",key:"gone",text:JSON.stringify({scene:scene("carried"),note:""})}]);
 expect(hasSketchDrafts()).toBe(true);
 dropSketches(new Set(["p1"]));
 expect(hasSketchDrafts()).toBe(false);
});
it("counts a sketch a reload carried as one started, until it opens",async()=>{
 const {restore}=await import("../carry");
 const {sketchInProgress,hasSketchDrafts}=await import("./inlineSketch");
 restore([{project:"p1",place:"sketch",key:"p1",text:JSON.stringify({scene:scene("carried"),note:""})}]);
 expect(sketchInProgress("p1")).toBe(true);expect(hasSketchDrafts()).toBe(true);
 // Opening it uses the carried copy up.
 const r=rig();await r.open();expect(r.mount.mock.calls[0][1]).toBe(scene("carried"));
 discardSketch("p1");
});
it("keeps a sketch a reload carried while that project's sketch is already open, apart, and opens it next",async()=>{
 const {gather,restore}=await import("../carry");
 const r=rig();await r.open();r.edit("typed since");
 const carried={scene:scene("from before the reload"),note:"Carried note"};
 restore([{project:"p1",place:"sketch",key:"p1",text:JSON.stringify(carried)}]);
 const kept=(await gather()).filter(c=>c.place==="sketch").map(c=>[c.key,JSON.parse(c.text)]);
 expect(kept).toContainEqual(["p1#held",carried]);expect(kept).toContainEqual(["p1",{scene:scene("typed since"),note:""}]);
 discardSketch("p1");
 const next=rig();await next.open();
 expect(next.mount.mock.calls[0][1]).toBe(scene("from before the reload"));
});

const discardX=(root:HTMLElement)=>root.querySelector<HTMLButtonElement>('button.sketch-discard[aria-label="Discard sketch"]')!;
const dialogButton=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>("dialog.confirm-dialog button")].find(b=>b.textContent===label)!;
it("closes an untouched sketch from the header X without asking, and deletes its draft",async()=>{
 const r=rig();const root=await r.open();discardX(root).click();await flush();
 expect(document.querySelector("dialog.confirm-dialog")).toBeNull();
 expect(inlineSketch("p1")).toBeNull();expect(r.destroy).toHaveBeenCalled();expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([null]);expect(hasSketchDrafts()).toBe(false);
});
it("asks once before discarding a drawing, and Cancel keeps it",async()=>{
 const r=rig();const root=await r.open();r.edit("stroke");discardX(root).click();
 expect(document.querySelector("dialog.confirm-dialog h2")!.textContent).toBe("Discard this sketch?");
 dialogButton("Cancel").click();await flush();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
 discardX(root).click();dialogButton("Discard sketch").click();await flush();
 expect(inlineSketch("p1")).toBeNull();expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([null]);expect(hasSketchDrafts()).toBe(false);
});
it("asks before discarding a saved draft that failed to open",async()=>{
 const r=rig({scene:scene("saved"),note:""});r.io.load=vi.fn(async()=>{throw Error("unreadable");});const root=await r.open();
 expect(root.textContent).toContain("Couldn't open the saved sketch.");
 discardX(root).click();await flush();expect(document.querySelector("dialog.confirm-dialog")).not.toBeNull();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
});
it("asks before discarding a sketch that holds only a note",async()=>{
 const r=rig({scene:JSON.stringify({type:"excalidraw",elements:[],files:{}}),note:"Make it bigger"});const root=await r.open();
 discardX(root).click();expect(document.querySelector("dialog.confirm-dialog")).not.toBeNull();
});
it("keeps the sketch open and says so when its saved draft can't be deleted",async()=>{
 const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});const root=await r.open();r.edit("stroke");
 discardX(root).click();dialogButton("Discard sketch").click();await flush();
 expect(inlineSketch("p1")).toBe(root);expect(r.destroy).not.toHaveBeenCalled();
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft. It is still here; try again.");
});
it("starts no draft write while it discards, so a stroke then can't bring the draft back",async()=>{
 const r=rig();let finish:()=>void=()=>{};r.io.save=vi.fn(draft=>draft===null?new Promise<void>(resolve=>{finish=resolve;}):Promise.resolve());
 const root=await r.open();discardX(root).click();await flush();
 r.edit("late stroke");root.querySelector<HTMLInputElement>("input")!.dispatchEvent(new Event("input"));
 await new Promise(resolve=>setTimeout(resolve,250));
 expect(root.textContent).toContain("Discarding this sketch…");expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);
 finish();await flush();
 expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);expect(r.destroy).toHaveBeenCalled();expect(root.isConnected).toBe(false);
});
it("offers Attach again after a failed delete when the draft finished opening meanwhile",async()=>{
 let release:(d:SketchDraft|null)=>void=()=>{};let fail:()=>void=()=>{};const r=rig();
 r.io.load=vi.fn(()=>new Promise<SketchDraft|null>(resolve=>{release=resolve;}));
 r.io.save=vi.fn(draft=>draft===null?new Promise<void>((_resolve,reject)=>{fail=()=>reject(Error("disk busy"));}):Promise.resolve());
 openInlineSketch("p1",r.io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);
 discardX(root).click();dialogButton("Discard sketch").click();await flush();
 release({scene:scene("saved"),note:""});await flush();
 const attach=root.querySelector<HTMLButtonElement>(".primary")!;const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(attach.disabled).toBe(true);expect(snapshot.disabled).toBe(true);expect(root.textContent).toContain("Discarding this sketch…");
 fail();await flush();
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");expect(attach.disabled).toBe(false);expect(snapshot.disabled).toBe(false);
});
it("offers no snapshot of a sketch while it is being discarded, and offers it again when the delete fails",async()=>{
 let fail:()=>void=()=>{};const r=rig();
 r.io.save=vi.fn(draft=>draft===null?new Promise<void>((_resolve,reject)=>{fail=()=>reject(Error("disk busy"));}):Promise.resolve());
 const root=await r.open();discardX(root).click();await flush();
 const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 r.edit("during");expect(snapshot.disabled).toBe(true);snapshot.click();expect(r.io.snapshot).not.toHaveBeenCalled();
 fail();await flush();
 expect(snapshot.disabled).toBe(false);snapshot.click();expect(r.io.snapshot).toHaveBeenCalledTimes(1);
});
it("keeps a stroke made while a delete that then fails was under way",async()=>{
 let fail:()=>void=()=>{};const r=rig();
 r.io.save=vi.fn(draft=>draft===null?new Promise<void>((_resolve,reject)=>{fail=()=>reject(Error("disk busy"));}):Promise.resolve());
 const root=await r.open();discardX(root).click();await flush();
 r.edit("during");[...root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="Keep draft")!.click();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);
 fail();await flush();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([{scene:scene("during"),note:""}]);
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");
});
it("keeps an edit made just before the X when the delete then fails",async()=>{
 vi.useFakeTimers();const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});
 const root=await r.open();r.edit("just before");discardX(root).click();dialogButton("Discard sketch").click();
 await vi.advanceTimersByTimeAsync(0);await flush();
 expect(vi.mocked(r.io.save).mock.calls).toEqual([[null],[{scene:scene("just before"),note:""}]]);
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");
});
