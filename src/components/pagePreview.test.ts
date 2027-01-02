// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pagePreview } from "./pagePreview";
import { keepingFocus } from "../dom";
import { stopped } from "../stopSignal";
import type { PageMedia } from "../pageMediaLogic";
const page: PageMedia={kind:"page",id:"landing",src:"https://example.test/work",alt:"Landing page",snapshot:"data:image/png;base64,YQ=="};
const flush=async()=>{for(let i=0;i<4;i++)await Promise.resolve();};
const access=()=>({guest:false,running:()=>true,open:vi.fn(async()=>{}),frame:vi.fn(async()=>"/isolated-preview-token")});
beforeEach(() => {
 const create=document.createElement.bind(document);
 vi.spyOn(document,"createElement").mockImplementation(((...args:Parameters<typeof document.createElement>)=>{
   const element=create(...args);if(args[0]==="iframe")element.setAttribute("srcdoc","");return element;
 }) as typeof document.createElement);
});
afterEach(() => { stopped();document.body.replaceChildren();vi.restoreAllMocks(); });
const action=(root:HTMLElement,text:string)=>[...root.querySelectorAll<HTMLButtonElement>("button")].find(button=>button.textContent===text)!;
it("lets a guest open the published build instead of the host's dev server",async()=>{
 const local={...page,src:"http://localhost:3000/"};
 const publication={...page,src:"https://published.example.test/",publishedFrom:local.src};
 const io={...access(),guest:true,publications:[publication]};
 const root=pagePreview(local,io);document.body.append(root);
 expect(action(root,"Load live page").disabled).toBe(false);
 action(root,"Load live page").click();await flush();
 expect(io.frame).toHaveBeenCalledWith(publication.src);
 expect(io.frame).not.toHaveBeenCalledWith(local.src);
 expect(root.textContent).toContain("Published build");
});

it("offers deployment only to the host and never starts it while stopped",async()=>{
 const local={...page,src:"http://localhost:3000/"};const deploy=vi.fn(async()=>{});
 let running=true;const io={...access(),running:()=>running,deploy};
 const root=pagePreview(local,io);document.body.append(root);
 expect(action(root,"Deploy preview")).toBeDefined();
 action(root,"Deploy preview").click();await flush();expect(deploy).toHaveBeenCalledWith(local);
 running=false;action(root,"Deploy preview").click();await flush();expect(deploy).toHaveBeenCalledTimes(1);
 const guest=pagePreview(local,{...io,guest:true});
 expect(action(guest,"Deploy preview")).toBeUndefined();
});

it("exposes publishing while the host's local live frame is open",async()=>{
 const deploy=vi.fn(async()=>{});const local={...page,src:"http://localhost:3000/"};
 const root=pagePreview(local,{...access(),deploy});document.body.append(root);
 action(root,"Load live page").click();await flush();
 const live=document.querySelector<HTMLElement>(".page-live-layer")!;
 expect(action(live,"Deploy preview")).toBeDefined();
 action(live,"Deploy preview").click();await flush();
 expect(deploy).toHaveBeenCalledWith(local);
});
it("loads only after requesting a scoped wrapper, then returns to its still",async()=>{
 const io=access();const root=pagePreview(page,io);document.body.append(root);
 expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();expect(io.frame).not.toHaveBeenCalled();
 action(root,"Load live page").click();await flush();const first=document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")!;
 expect(io.frame).toHaveBeenCalledWith(page.src);expect(first.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
 expect(first.getAttribute("referrerpolicy")).toBe("no-referrer");expect(first.getAttribute("src")).toBe("/isolated-preview-token");
 expect(first.getAttribute("allow")).toContain("microphone 'none'");
 action(root,"Reload").click();await flush();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).not.toBe(first);
 action(root,"Snapshot").click();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();expect(root.querySelector("img")?.src).toBe(page.snapshot);
});
it("never connects guests to a host-only server",async()=>{
 const io={...access(),guest:true};const root=pagePreview({...page,src:"http://localhost:3000/"},io);document.body.append(root);
 action(root,"Load live page").click();action(root,"Reload").click();action(root,"Open externally").click();await flush();
 expect(root.textContent).toContain("Owner only");expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();expect(io.open).not.toHaveBeenCalled();expect(io.frame).not.toHaveBeenCalled();
});
it("removes frames on Stop and requires another explicit load after Resume",async()=>{
 let running=true;const root=pagePreview(page,{...access(),running:()=>running});document.body.append(root);
 action(root,"Load live page").click();await flush();const frame=document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")!;
 running=false;stopped();frame.dispatchEvent(new Event("load"));expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();expect(root.textContent).toContain("Stopped");
 action(root,"Load live page").click();await flush();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();
 running=true;expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();action(root,"Load live page").click();await flush();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).not.toBeNull();
});
it("does not attach a late wrapper after Stop",async()=>{
 let running=true;let finish:(url:string)=>void=()=>{};const root=pagePreview(page,{...access(),running:()=>running,frame:()=>new Promise(resolve=>{finish=resolve;})});document.body.append(root);
 action(root,"Load live page").click();running=false;stopped();running=true;finish("/isolated-preview-token");await flush();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();
});
/** A page whose requests stay out until the test refuses or answers them, oldest first. */
const held=()=>{
 const out:{answer:(src:string)=>void;refuse:()=>void}[]=[];
 const io={...access(),frame:()=>new Promise<string>((resolve,reject)=>{out.push({answer:resolve,refuse:()=>reject(new Error("refused"))});})};
 const root=pagePreview(page,io);document.body.append(root);
 const frame=()=>document.querySelector<HTMLIFrameElement>(".page-live-layer iframe");
 return {root,out,frame,status:()=>root.querySelector('[role="status"]')!.textContent};
};
it("keeps the live page a Reload brought up when the request before it is refused",async()=>{
 const {root,out,frame,status}=held();
 action(root,"Load live page").click();action(root,"Reload").click();
 out[1].answer("/isolated-preview-token");await flush();const shown=frame();expect(shown).not.toBeNull();
 out[0].refuse();await flush();
 expect(frame()).toBe(shown);expect(status()).toBe("Loading the page…");
 shown!.dispatchEvent(new Event("load"));expect(status()).toBe("Live page requested. If it stays blank, use Open externally.");
});
it("goes on waiting for the newest request when an older one is refused, and says when the newest is",async()=>{
 const {root,out,frame,status}=held();
 action(root,"Load live page").click();action(root,"Reload").click();
 out[0].refuse();await flush();
 expect(status()).toBe("Loading the page…");expect(action(root,"Load live page").disabled).toBe(true);
 out[1].refuse();await flush();
 expect(frame()).toBeNull();expect(status()).toBe("Unavailable. Open the page externally or retry.");
});
it("changes nothing when a request that Snapshot ended is refused",async()=>{
 const {root,out,frame,status}=held();
 action(root,"Load live page").click();action(root,"Snapshot").click();
 out[0].refuse();await flush();expect(status()).toBe("Snapshot · not live");
 // Expanded, the page stays open on its snapshot.
 action(root,"Expand").click();const layer=document.querySelector<HTMLElement>(".page-live-layer")!;
 action(layer,"Load live page").click();action(layer,"Snapshot").click();
 out[1].refuse();await flush();expect(layer.querySelector('[role="status"]')!.textContent).toBe("Snapshot · not live");
 // Loaded again since, the page is a new one.
 action(layer,"Load live page").click();action(layer,"Close preview").click();action(root,"Snapshot").click();
 action(root,"Load live page").click();out[3].answer("/isolated-preview-token");await flush();const shown=frame();
 out[2].refuse();await flush();
 expect(frame()).toBe(shown);expect(action(root,"Load live page").hidden).toBe(true);expect(status()).toBe("Loading the page…");
});
it("still says Stopped when a request that Stop ended is refused",async()=>{
 const {root,out,status}=held();
 action(root,"Load live page").click();stopped();
 out[0].refuse();await flush();expect(status()).toBe("Stopped. Load the page again after Resume.");
});
it("keeps the still after failure and returns focus after expansion",async()=>{
 const root=pagePreview(page,access());document.body.append(root);action(root,"Load live page").click();await flush();document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")!.dispatchEvent(new Event("error"));
 expect(root.textContent).toContain("Unavailable");expect(root.querySelector("img")?.src).toBe(page.snapshot);
 const expand=action(root,"Expand");const parent=root.parentElement;expand.click();expect(document.querySelector('.page-live-layer[aria-modal="true"]')).not.toBeNull();expect(root.parentElement).toBe(parent);
 document.querySelector(".page-live-layer")!.dispatchEvent(new Event("cancel",{cancelable:true}));
 expect(document.querySelector('.page-live-layer[aria-modal="true"]')).toBeNull();expect(document.activeElement).toBe(expand);
});

it("says the page was requested on load and gives the redirect hint only when it fails",async()=>{
 const root=pagePreview(page,access());document.body.append(root);action(root,"Load live page").click();await flush();
 const frame=document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")!;frame.dispatchEvent(new Event("load"));
 const status=root.querySelector<HTMLElement>('[role="status"]')!;
 expect(status.textContent).toBe("Live page requested. If it stays blank, use Open externally.");
 frame.dispatchEvent(new Event("error"));
 expect(status.textContent).toMatch(/^Unavailable · redirects to another site may be blocked/);expect(root.querySelector("img")?.src).toBe(page.snapshot);
});

it("moves focus to the same button of the live page, and back to the card's when the page goes",async()=>{
 const io=access();const root=pagePreview(page,io);document.body.append(root);
 const layer=()=>document.querySelector<HTMLElement>(".page-live-layer")!;
 const press=(from:HTMLElement,text:string)=>{const b=action(from,text);b.focus();b.click();};
 let open:(src:string)=>void=()=>{};io.frame.mockImplementationOnce(()=>new Promise(resolve=>{open=resolve;}));
 press(root,"Load live page");
 expect(document.activeElement).toBe(action(layer(),"Reload"));
 open("/isolated-preview-token");await flush();
 expect(action(layer(),"Load live page").hidden).toBe(true);
 expect(document.activeElement).toBe(action(layer(),"Reload"));
 // A second Enter leaves the page live.
 (document.activeElement as HTMLElement).click();await flush();expect(layer().querySelector("iframe")).not.toBeNull();
 press(layer(),"Snapshot");expect(layer()).toBeNull();
 expect(document.activeElement).toBe(action(root,"Snapshot"));
 press(root,"Reload");await flush();
 expect(document.activeElement).toBe(action(layer(),"Reload"));
 io.frame.mockRejectedValueOnce(new Error("refused"));press(layer(),"Reload");await flush();
 expect(layer()).toBeNull();expect(document.activeElement).toBe(action(root,"Reload"));
 press(root,"Expand");press(layer(),"Load live page");await flush();
 expect(document.activeElement).toBe(action(layer(),"Reload"));
 press(layer(),"Close preview");expect(document.activeElement).toBe(action(layer(),"Expand"));
 press(layer(),"Expand");press(layer(),"Snapshot");press(layer(),"Close preview");
 expect(layer()).toBeNull();expect(document.activeElement).toBe(action(root,"Expand"));
});

it("takes a held Enter as one press, on the card and on the live page",()=>{
 const io={...access(),frame:vi.fn(()=>new Promise<string>(()=>{}))};const root=pagePreview(page,io);document.body.append(root);
 // As a browser does: Enter clicks the button with focus, unless its keydown was refused.
 const enter=(repeat:boolean)=>{const b=document.activeElement as HTMLElement;if(b.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",repeat,bubbles:true,cancelable:true})))b.click();};
 const layer=()=>document.querySelector<HTMLElement>(".page-live-layer")!;
 action(root,"Load live page").focus();enter(false);enter(true);
 expect(io.frame).toHaveBeenCalledTimes(1);
 // A second press is still one more request.
 enter(false);expect(io.frame).toHaveBeenCalledTimes(2);
 action(layer(),"Snapshot").click();
 action(root,"Expand").focus();enter(false);action(layer(),"Close preview").focus();enter(false);
 expect(layer()).toBeNull();expect(document.activeElement).toBe(action(root,"Expand"));
 enter(true);expect(layer()).toBeNull();
});

it("gives focus to Load live page when an expanded page fails with focus inside it",async()=>{
 const root=pagePreview(page,access());document.body.append(root);
 action(root,"Expand").click();const layer=document.querySelector<HTMLElement>(".page-live-layer")!;
 action(layer,"Load live page").click();await flush();
 const frame=layer.querySelector("iframe")!;frame.focus();expect(document.activeElement).toBe(frame);
 frame.dispatchEvent(new Event("error"));
 expect(document.activeElement).toBe(action(layer,"Load live page"));
});

it("leaves focus where it is when the live page goes and focus is elsewhere",async()=>{
 const box=document.createElement("textarea");const root=pagePreview(page,access());document.body.append(root,box);
 action(root,"Load live page").focus();action(root,"Load live page").click();await flush();
 box.focus();
 document.querySelector(".page-live-layer iframe")!.dispatchEvent(new Event("error"));
 expect(document.querySelector(".page-live-layer")).toBeNull();expect(document.activeElement).toBe(box);
});

it("stops the previous frame before a delayed reload",async()=>{
 const io=access();const root=pagePreview(page,io);document.body.append(root);
 action(root,"Load live page").click();await flush();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).not.toBeNull();
 let finish:(src:string)=>void=()=>{};io.frame.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
 action(root,"Reload").click();expect(document.querySelector<HTMLIFrameElement>(".page-live-layer iframe")).toBeNull();
 stopped();finish("/isolated-preview-token");await flush();
});

it("puts a thread's live page inside the thread's panel, and it goes when the panel does",async()=>{
 const panel=document.createElement("aside");panel.className="thread-panel";
 const inThread=pagePreview(page,{...access(),scope:"thread"}),inChannel=pagePreview(page,{...access(),scope:"channel"});
 panel.append(inThread);document.body.append(inChannel,panel);
 action(inThread,"Load live page").click();action(inChannel,"Load live page").click();await flush();
 const layers=[...document.querySelectorAll(".page-live-layer")];
 expect(layers.map(l=>l.parentElement)).toEqual([panel,document.body]);
 // The thread opened again, before the next frame, in a panel of its own.
 panel.remove();const again=document.createElement("aside");again.className="thread-panel";again.append(inThread);document.body.append(again);
 await vi.waitFor(()=>expect(inThread.querySelector(".page-live")).toBeNull());
 expect([...document.querySelectorAll(".page-live-layer")]).toEqual([layers[1]]);
});

it("returns a task's page to its exact source message",()=>{
 const show=vi.fn();const root=pagePreview({...page,source:{task:"task-1",message:"m1#2",author:"Sam"}},{...access(),show});document.body.append(root);
 expect(root.textContent).toContain("From Sam");
 const source=root.querySelector<HTMLButtonElement>(".msg-pill")!;
 expect(source).not.toBeNull();expect(source.textContent).toBe("msg-m1");
 source.click();expect(show).toHaveBeenCalledWith("m1#2");
});

it("restores the conversation's scroll after expanded content leaves normal flow",()=>{
 const scroll=document.createElement("main");const root=pagePreview(page,access());scroll.append(root);document.body.append(scroll);scroll.scrollTop=120;
 action(root,"Expand").click();scroll.scrollTop=0;document.querySelector(".page-live-layer")!.dispatchEvent(new Event("cancel",{cancelable:true}));
 expect(scroll.scrollTop).toBe(120);
});

it("keeps a live browsing context through message redraws",async()=>{
 const app=document.createElement("main");document.body.append(app);const io={...access(),scope:"project:message"};
 const root=pagePreview(page,io);app.append(root);action(root,"Load live page").click();await flush();
 const frame=document.querySelector(".page-live-layer iframe");const redrawn=pagePreview(page,io);app.replaceChildren(redrawn);
 expect(action(app,"Load live page").hidden).toBe(true);
 await vi.waitFor(()=>expect(action(app,"Load live page").hidden).toBe(true));
 expect(document.querySelector(".page-live-layer iframe")).toBe(frame);expect(io.frame).toHaveBeenCalledTimes(1);
});

it("gives focus back to the same button of the same card once redrawn, also when the page was just published",()=>{
 const local={...page,src:"http://localhost:3000/",source:{task:"t",message:"m1#2"}};
 const io={...access(),deploy:vi.fn(async()=>{}),show:vi.fn(),scope:"second"};
 const other={...io,scope:"first"};
 document.body.append(pagePreview(local,other),pagePreview(local,io));
 const buttons=()=>[...document.querySelectorAll<HTMLButtonElement>(".page-preview:last-child button")];
 expect(buttons()).toHaveLength(7);
 const published=[{...local,src:"https://published.example.test/",publishedFrom:local.src}];
 for(const publications of [[],published])for(let i=0;i<buttons().length;i++){
   const was=buttons()[i];was.focus();
   keepingFocus(()=>document.body.replaceChildren(pagePreview(local,other),pagePreview(local,{...io,publications})));
   expect(was.isConnected).toBe(false);
   expect(document.activeElement).toBe(buttons()[i]);
 }
});
