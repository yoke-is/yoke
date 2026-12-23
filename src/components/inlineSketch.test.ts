// @vitest-environment happy-dom
import { stopped } from "../stopSignal";
import { afterEach, expect, it, vi } from "vitest";
import { openInlineSketch, inlineSketch, dropSketches, hasSketchDrafts, type SketchDraft, type SketchHistory, type SketchHistoryItem, type SketchIO } from "./inlineSketch";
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
// happy-dom draws nothing: what shows at any point, for the expanded sketch to ask. An open <dialog> is
// over everything.
let shown:Element|null=null;let asked:number[]=[];document.elementFromPoint=(x,y)=>{asked=[x,y];return shown??document.querySelector("dialog[open]");};
afterEach(()=>{shown=null;dropSketches(new Set());document.body.replaceChildren();document.querySelectorAll("dialog").forEach(d=>d.remove());vi.useRealTimers();});
const button=(root:HTMLElement,text:string)=>[...root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent===text)!;
const field=(root:HTMLElement,label:string)=>root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
it("reopens a disk draft and preserves its editor, name and note when hidden",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading",name:"Wider header"});const root=await r.open();
 expect(r.mount.mock.calls[0][1]).toBe(scene("saved"));expect(field(root,"Sketch note").value).toBe("Move the heading");
 expect(field(root,"Sketch name").value).toBe("Wider header");
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBeNull();await r.open();expect(r.mount).toHaveBeenCalledTimes(1);expect(hasSketchDrafts()).toBe(true);
});
it("exports one frozen revision and retains edits made while it attaches",async()=>{
 const r=rig();let finish:(png:Blob)=>void=()=>{};const exportScene=vi.fn((_scene:string)=>new Promise<Blob>(resolve=>{finish=resolve;}));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();r.edit("first");
 root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();r.edit("later");finish(new Blob(["picture of first"]));await flush();
 expect(exportScene).toHaveBeenCalledWith(scene("first"));expect(r.io.attach).toHaveBeenCalledWith({scene:scene("first"),note:"",name:""},expect.any(Blob));
 expect(inlineSketch("p1")).toBe(root);expect(root.textContent).toContain("later edits remain a draft");expect(vi.mocked(r.io.save).mock.calls.some(([draft])=>draft===null)).toBe(false);
});
it("hands over a snapshot of the drawing as it was pressed, once there is one, and stays open",async()=>{
 const r=rig();const exportScene=vi.fn(async(_scene:string)=>new Blob(["picture"]));
 r.io.adapter=async()=>({mount:r.mount,preview:exportScene});const root=await r.open();
 const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(snapshot.title).toBe("Add snapshot to library");expect(snapshot.disabled).toBe(true);
 r.edit("first");expect(snapshot.disabled).toBe(false);snapshot.click();r.edit("later");
 const [draft,png]=vi.mocked(r.io.snapshot).mock.calls[0];expect(draft).toEqual({scene:scene("first"),note:"",name:""});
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
 expect(writes).toHaveLength(1);writes[0].finish();await flush();expect(writes).toHaveLength(2);writes[1].finish();await flush();expect(disk).toEqual({scene:scene("latest"),note:"",name:""});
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
 expect(r.mount).toHaveBeenCalledTimes(1);expect(r.destroy).not.toHaveBeenCalled();expect(field(root,"Sketch note").value).toBe("Bigger logo");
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
 const [draft,png]=vi.mocked(r.io.snapshot).mock.calls[0];expect(draft).toEqual({scene:scene("first"),note:"",name:""});
 await png();expect(exportScene).toHaveBeenCalledWith(scene("first"));
 expect(root.classList.contains("expanded")).toBe(true);expect(root.getAttribute("aria-modal")).toBe("true");
});
it("Save as draft while expanded reopens the sketch inline",async()=>{
 const r=rig();let root=await r.open();root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 button(root,"Save as draft").click();
 root=await r.open();expect(root.classList.contains("expanded")).toBe(false);
});
it("expanding takes the focus and the caret out of the message box it covers, and leaves the note's focus alone",async()=>{
 const r=rig();const root=await r.open();const box=document.createElement("div");box.contentEditable="true";box.tabIndex=0;box.textContent="draft";document.body.append(box);
 const expander=root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 // A click on a button doesn't focus it in WebKit, so the box still has the focus when expanding.
 box.focus();getSelection()!.selectAllChildren(box);expander.click();
 expect(document.activeElement).toBe(expander);expect(getSelection()!.rangeCount).toBe(0);
 expander.click();const note=root.querySelector("input")!;note.focus();expander.click();expect(document.activeElement).toBe(note);
 // Expanded by the keyboard, the expander has the focus already but the box can still have the caret.
 expander.click();expander.focus();getSelection()!.selectAllChildren(box);expander.click();expect(getSelection()!.rangeCount).toBe(0);
});
it("while expanded, focus that lands behind the sketch comes back to it; collapsed or destroyed, it doesn't",async()=>{
 const r=rig();const root=await r.open();const behind=document.createElement("button");document.body.append(behind);
 const expander=root.querySelector<HTMLButtonElement>(".sketch-expand")!;
 behind.focus();expect(document.activeElement).toBe(behind);behind.blur();
 expander.click();behind.focus();expect(document.activeElement).toBe(expander);
 expander.click();behind.focus();expect(document.activeElement).toBe(behind);behind.blur();
 // An overlay keeps the focus when it is what shows there, not when the sketch covers it too.
 const overlay=document.createElement("div");const cancel=document.createElement("button");overlay.append(cancel);document.body.append(overlay);
 expander.click();shown=root;cancel.focus();expect(document.activeElement).toBe(expander);
 shown=overlay;cancel.focus();expect(document.activeElement).toBe(cancel);cancel.blur();
 // Asked at the control's middle, or at the nearest edge when it is off the window (1024 by 768 here).
 const at=(...r:[number,number,number,number])=>{cancel.getBoundingClientRect=()=>new DOMRect(...r);cancel.focus();cancel.blur();return asked;};
 expect(at(100,200,40,20)).toEqual([120,210]);expect(at(2000,-500,40,20)).toEqual([1023,0]);expect(at(-90,900,40,20)).toEqual([0,767]);shown=null;
 dropSketches(new Set());behind.focus();expect(document.activeElement).toBe(behind);
});

it("shows Sketch a change until named, and Save as draft asks for a name before it keeps the draft",async()=>{
 const r=rig();const root=await r.open();r.edit("first");const name=field(root,"Sketch name");
 expect(name.value).toBe("");expect(name.placeholder).toBe("Sketch a change");
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBe(root);expect(document.activeElement).toBe(name);
 expect(root.querySelector('[role="status"]')!.textContent).toBe("Name this sketch to save it as a draft.");
 expect(root.classList.contains("naming")).toBe(true);
 name.value="Wider header";name.dispatchEvent(new Event("input"));expect(root.classList.contains("naming")).toBe(false);
 name.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(inlineSketch("p1")).toBeNull();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("first"),note:"",name:"Wider header"});
});
it("renames from the title: Enter only ends the rename unless Save as draft asked for the name",async()=>{
 const r=rig({scene:scene("saved"),note:"",name:"Old name"});const root=await r.open();const name=field(root,"Sketch name");
 name.focus();name.value="New name";name.dispatchEvent(new Event("input"));
 name.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(inlineSketch("p1")).toBe(root);expect(document.activeElement).not.toBe(name);
 button(root,"Save as draft").click();await flush();
 expect(inlineSketch("p1")).toBeNull();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("saved"),note:"",name:"New name"});
});
it("attaches again under a name changed after attaching",async()=>{
 const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});
 const root=await r.open();r.edit("first");button(root,"Attach sketch").click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);
 const name=field(root,"Sketch name");name.value="Wider header";name.dispatchEvent(new Event("input"));
 button(root,"Attach sketch").click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(2);expect(vi.mocked(r.io.attach).mock.calls[1][0]).toEqual({scene:scene("first"),note:"",name:"Wider header"});
});
it("hides without asking for a name while the canvas is still opening",async()=>{
 const r=rig();let release:()=>void=()=>{};r.io.load=vi.fn(()=>new Promise<SketchDraft|null>(resolve=>{release=()=>resolve(null);}));
 openInlineSketch("p1",r.io);await flush();const root=inlineSketch("p1")!;document.body.replaceChildren(root);
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBeNull();expect(root.classList.contains("naming")).toBe(false);release();await flush();
});
it("leaving the title after Save as draft asked for a name lets Enter only end a rename again",async()=>{
 const r=rig();const root=await r.open();r.edit("first");const name=field(root,"Sketch name");
 button(root,"Save as draft").click();expect(document.activeElement).toBe(name);name.blur();
 expect(root.querySelector('[role="status"]')!.textContent).toBe("");
 name.focus();name.value="Wider header";name.dispatchEvent(new Event("input"));name.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(inlineSketch("p1")).toBe(root);
});
it("hides an untouched sketch on Save as draft without asking for a name",async()=>{
 const r=rig();const root=await r.open();
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBeNull();expect(root.classList.contains("naming")).toBe(false);
 expect(root.querySelector('[role="status"]')!.textContent).toBe("Keeping draft on this Mac…");await flush();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("first"),note:"",name:""});
});
it("asks for a name when the sketch has only a note",async()=>{
 const r=rig();const root=await r.open();const note=field(root,"Sketch note");note.value="Move the heading";note.dispatchEvent(new Event("input"));
 button(root,"Save as draft").click();
 expect(inlineSketch("p1")).toBe(root);expect(root.classList.contains("naming")).toBe(true);
});

function withHistory(r:ReturnType<typeof rig>,items:SketchHistoryItem[]=[]){
 const scenes=new Map<string,string>(items.map(i=>[i.id,scene(`kept-${i.id}`)]));let next=0;
 const history:SketchHistory={list:vi.fn(async()=>items.map(i=>({...i}))),scene:vi.fn(async(id:string)=>scenes.get(id)!),
  keep:vi.fn(async(keep,_thumb)=>{const id=keep.id??`new-${++next}`;scenes.set(id,keep.scene);items=[{id,name:keep.name,note:keep.note,kind:keep.kind,at:1,thumb:"data:image/png;base64,AA=="},...items.filter(i=>i.id!==id)];return{id};})};
 r.io.history=history;return history;
}
const type=(root:HTMLElement,label:string,text:string)=>{const f=field(root,label);f.value=text;f.dispatchEvent(new Event("input"));};
const strip=(root:HTMLElement)=>[...root.querySelectorAll(".sketch-history-item")].map(b=>b.textContent);
it("keeps a draft in the history with its name, and keeping it again updates that entry",async()=>{
 const r=rig();const history=withHistory(r);let root=await r.open();r.edit("logo");
 type(root,"Sketch name","Bigger logo");type(root,"Sketch note","Twice the size");button(root,"Save as draft").click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:null,name:"Bigger logo",note:"Twice the size",kind:"draft",scene:scene("logo")});
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("logo"),note:"Twice the size",name:"Bigger logo",entry:"new-1"});
 root=await r.open();expect(strip(root)).toEqual(["Bigger logoDraft"]);expect(root.querySelector(".sketch-history-item")!.getAttribute("aria-current")).toBe("true");
 r.edit("logo-left");button(root,"Save as draft").click();await flush();
 expect(vi.mocked(history.keep).mock.calls[1][0]).toEqual({id:"new-1",name:"Bigger logo",note:"Twice the size",kind:"draft",scene:scene("logo-left")});
});
it("keeps a draft reopened from disk as the entry it was kept as",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading",name:"Header",entry:"old-1"});const history=withHistory(r,[{id:"old-1",name:"Header",note:"Move the heading",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();r.edit("saved-2");button(root,"Save as draft").click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0].id).toBe("old-1");
});
it("shows past sketches by name under the panel, and clicking one opens it after keeping the current one",async()=>{
 const r=rig();const history=withHistory(r,[{id:"a1",name:"Red button",kind:"attached",at:2,thumb:"data:image/png;base64,AA=="},{id:"d1",name:"",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();expect(strip(root)).toEqual(["Red buttonAttached","Untitled sketchDraft"]);
 expect(root.querySelector(".sketch-history img")!.getAttribute("src")).toBe("data:image/png;base64,AA==");
 r.edit("current");root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Untitled sketch"]')!.click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:null,name:"",note:"",kind:"draft",scene:scene("current")});
 expect(history.scene).toHaveBeenCalledWith("d1");expect(r.destroy).toHaveBeenCalledTimes(1);expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("kept-d1"));
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("kept-d1"),note:"",name:"",entry:"d1"});
 expect(strip(root)).toEqual(["Untitled sketchDraft","Red buttonAttached","Untitled sketchDraft"]);
 expect([...root.querySelectorAll(".sketch-history-item")].map(b=>b.getAttribute("aria-current"))).toEqual([null,null,"true"]);
 root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
 expect(field(root,"Sketch note").value).toBe("Red button");expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("kept-a1"));
 // What was sent stays as it was: the reopened copy is a new draft.
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("kept-a1"),note:"Red button",name:""});
 // Switching away from sketches opened and left unchanged keeps no copies of them.
 root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Untitled sketch"]')!.click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("current"));
});
it("opening a kept sketch while expanded keeps the keyboard in the sketch, so Escape still collapses it",async()=>{
 const r=rig();withHistory(r,[{id:"d1",name:"Logo",kind:"draft",at:1,thumb:null}]);const root=await r.open();
 root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 const item=root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Logo"]')!;item.focus();item.click();await flush();
 expect(field(root,"Sketch note").value).toBe("Logo");expect(item.isConnected).toBe(false);
 expect(root.contains(document.activeElement)).toBe(true);
 document.activeElement!.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
 expect(root.classList.contains("expanded")).toBe(false);
});
it("keeps edits made while the sketch to open is still being read",async()=>{
 const r=rig();const history=withHistory(r,[{id:"d1",name:"Logo",kind:"draft",at:1,thumb:null}]);let read:(s:string)=>void=()=>{};
 history.scene=vi.fn(()=>new Promise<string>(resolve=>{read=resolve;}));
 const root=await r.open();r.edit("first");root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Logo"]')!.click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0].scene).toBe(scene("first"));
 r.edit("second");read(scene("logo"));await flush();
 expect(vi.mocked(history.keep).mock.calls[1][0]).toEqual({id:"new-1",name:"",note:"",kind:"draft",scene:scene("second")});
 expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("logo"));
});
it("records an attached sketch in the history as the draft entry it was kept as",async()=>{
 const r=rig({scene:scene("saved"),note:"Move the heading",entry:"old-1"});const history=withHistory(r,[{id:"old-1",name:"Move the heading",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(r.io.attach).toHaveBeenCalledTimes(1);
 expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:"old-1",name:"",note:"Move the heading",kind:"attached",scene:scene("saved")});
 expect(inlineSketch("p1")).toBeNull();
});
it("keeps a draft restored from disk into its entry before switching, since it may hold later edits",async()=>{
 const r=rig({scene:scene("later"),note:"Logo",entry:"d1"});const history=withHistory(r,[{id:"d1",name:"Logo",kind:"draft",at:2,thumb:null},{id:"a1",name:"Button",kind:"attached",at:1,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Button"]')!.click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(1);expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:"d1",name:"",note:"Logo",kind:"draft",scene:scene("later")});
 expect(r.mount.mock.calls.at(-1)![1]).toBe(scene("kept-a1"));
});
it("a sketch reopened from the history can be added to the Library as it was reopened",async()=>{
 const r=rig();withHistory(r,[{id:"a1",name:"Red button",kind:"attached",at:2,thumb:null}]);
 const root=await r.open();const snapshot=root.querySelector<HTMLButtonElement>(".sketch-snapshot")!;
 expect(snapshot.disabled).toBe(true);
 root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
 expect(snapshot.disabled).toBe(false);snapshot.click();
 expect(vi.mocked(r.io.snapshot).mock.calls[0][0]).toEqual({scene:scene("kept-a1"),note:"Red button",name:""});
});
it("reopens a kept sketch with both its name and its note, and lists an unnamed one by its note",async()=>{
 const r=rig();const history=withHistory(r,[{id:"d1",name:"Header",note:"Make it wider",kind:"draft",at:2,thumb:null},{id:"d2",name:"",note:"Move the logo",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();expect(strip(root)).toEqual(["HeaderDraft","Move the logoDraft"]);
 root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Header"]')!.click();await flush();
 expect([field(root,"Sketch name").value,field(root,"Sketch note").value]).toEqual(["Header","Make it wider"]);
 expect(vi.mocked(r.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("kept-d1"),note:"Make it wider",name:"Header",entry:"d1"});
 // A rename alone is a change to keep before switching away.
 type(root,"Sketch name","Wide header");root.querySelector<HTMLButtonElement>('[aria-label="Open draft sketch Move the logo"]')!.click();await flush();
 expect(history.keep).toHaveBeenCalledTimes(2);expect(vi.mocked(history.keep).mock.calls[1][0]).toEqual({id:"d1",name:"Wide header",note:"Make it wider",kind:"draft",scene:scene("kept-d1")});
 expect([field(root,"Sketch name").value,field(root,"Sketch note").value]).toEqual(["","Move the logo"]);
});
it("Save as draft puts nothing in the history until an unnamed sketch has its name",async()=>{
 const r=rig();const history=withHistory(r);const root=await r.open();r.edit("logo");
 button(root,"Save as draft").click();await flush();expect(history.keep).not.toHaveBeenCalled();
 type(root,"Sketch name","Logo");field(root,"Sketch name").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));await flush();
 expect(vi.mocked(history.keep).mock.calls.map(c=>c[0])).toEqual([{id:null,name:"Logo",note:"",kind:"draft",scene:scene("logo")}]);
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
it("discards an expanded sketch: the question keeps its focus, Cancel leaves the sketch expanded, and focus is free afterwards",async()=>{
 const r=rig();const root=await r.open();r.edit("stroke");root.querySelector<HTMLButtonElement>(".sketch-expand")!.click();
 discardX(root).click();expect(document.activeElement).toBe(dialogButton("Cancel"));
 dialogButton("Cancel").click();await flush();
 expect(root.classList.contains("expanded")).toBe(true);expect(document.activeElement).toBe(discardX(root));
 discardX(root).click();dialogButton("Discard sketch").click();await flush();expect(inlineSketch("p1")).toBeNull();
 const behind=document.createElement("button");document.body.append(behind);behind.focus();expect(document.activeElement).toBe(behind);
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
it("asks before discarding a sketch that holds only a name",async()=>{
 const r=rig({scene:JSON.stringify({type:"excalidraw",elements:[],files:{}}),note:"",name:"Wider header"});const root=await r.open();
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
 r.edit("during");[...root.querySelectorAll<HTMLButtonElement>("button")].find(b=>b.textContent==="Save as draft")!.click();
 expect(inlineSketch("p1")).toBe(root);expect(vi.mocked(r.io.save).mock.calls).toEqual([[null]]);
 fail();await flush();
 expect(vi.mocked(r.io.save).mock.calls.at(-1)).toEqual([{scene:scene("during"),note:"",name:""}]);
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");
});
it("keeps an edit made just before the X when the delete then fails",async()=>{
 vi.useFakeTimers();const r=rig();r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");});
 const root=await r.open();r.edit("just before");discardX(root).click();dialogButton("Discard sketch").click();
 await vi.advanceTimersByTimeAsync(0);await flush();
 expect(vi.mocked(r.io.save).mock.calls).toEqual([[null],[{scene:scene("just before"),note:"",name:""}]]);
 expect(root.textContent).toContain("Couldn't delete this sketch's saved draft.");
});
it("a draft left by an attach whose clean-up failed is kept as a sketch of its own once it is opened again",async()=>{
 const r=rig({scene:scene("saved"),note:"",name:"Logo",entry:"old-1"});let disk:unknown={scene:scene("saved"),note:"",name:"Logo",entry:"old-1"};
 r.io.save=vi.fn(async draft=>{if(draft===null)throw Error("disk busy");disk=draft;});
 withHistory(r,[{id:"old-1",name:"Logo",kind:"draft",at:1,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>(".primary")!.click();await flush();
 expect(root.textContent).toContain("Couldn't clear its saved draft");
 dropSketches(new Set());
 // The core makes a new entry for it, since the one it names is attached.
 const again=rig(disk as never);const history=withHistory(again,[{id:"old-1",name:"Logo",kind:"attached",at:2,thumb:null}]);
 history.keep=vi.fn(async()=>({id:"new-1"}));
 const root2=await again.open();again.edit("later");button(root2,"Save as draft").click();await flush();
 expect(vi.mocked(history.keep).mock.calls[0][0]).toEqual({id:"old-1",name:"Logo",note:"",kind:"draft",scene:scene("later")});
 expect(vi.mocked(again.io.save).mock.calls.at(-1)![0]).toEqual({scene:scene("later"),note:"",name:"Logo",entry:"new-1"});
});
it("a discard's question says a copy stays for a sketch reopened from an attached one, and one edited after attaching",async()=>{
 const detail=()=>document.querySelector("dialog.confirm-dialog p")!.textContent;
 const stays="Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.";
 const r=rig();withHistory(r,[{id:"a1",name:"Red button",kind:"attached",at:2,thumb:null}]);
 const root=await r.open();root.querySelector<HTMLButtonElement>('[aria-label="Open attached sketch Red button"]')!.click();await flush();
 discardX(root).click();expect(detail()).toBe(stays);
 document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-cancel")!.click();dropSketches(new Set());
 // Attached for the first time, with strokes drawn while it went.
 const late=rig({scene:scene("saved"),note:"Logo"});const history=withHistory(late,[]);let sent:()=>void=()=>{};
 late.io.attach=vi.fn(()=>new Promise<void>(resolve=>{sent=resolve;}));
 history.keep=vi.fn(async()=>{history.list=vi.fn(async()=>[{id:"new-1",name:"Logo",kind:"attached" as const,at:3,thumb:null}]);return{id:"new-1"};});
 const other=await late.open();other.querySelector<HTMLButtonElement>(".primary")!.click();await flush();late.edit("more");sent();await flush();
 expect(other.textContent).toContain("Your later edits remain a draft.");
 discardX(other).click();expect(detail()).toBe(stays);
});
it("a discard's question says any copy in the sketch history stays, whether or not the history could be read",async()=>{
 const detail=()=>document.querySelector("dialog.confirm-dialog p")!.textContent;
 // Reopened from disk as a draft kept in the history.
 const kept=rig({scene:scene("saved"),note:"Move the heading",entry:"h1"});const root=await kept.open();
 discardX(root).click();
 expect(detail()).toBe("Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.");
 document.querySelector<HTMLButtonElement>("dialog.confirm-dialog .confirm-dialog-cancel")!.click();
 dropSketches(new Set());
 const unread=rig({scene:scene("saved"),note:"Move the heading"});withHistory(unread,[]).list=vi.fn(async()=>{throw Error("disk busy");});const other=await unread.open();
 discardX(other).click();
 expect(detail()).toBe("Its drawing and note are deleted from this Mac. Any copy of it in your sketches stays.");
});
