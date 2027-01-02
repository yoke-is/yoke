import { callOwner } from "../role";
import { messagePill } from "./messageReference";
import { button, focusKeyed, h } from "../dom";
import { hostOnlyPage, type PageMedia } from "../pageMediaLogic";
import { onStop, connectionPauseReason } from "../stopSignal";
import "./pagePreview.css";
import { publishedPage } from "../pagePublicationLogic";
import { browserGuest } from "../platform";

export interface PageAccess {
  guest: boolean;
  scope?: string;
  running: () => boolean;
  open: (url: string) => Promise<unknown>;
  frame: (url: string) => Promise<string>;
  show?: (message: string) => void;
  publications?: PageMedia[];
  deploy?: (page: PageMedia) => Promise<void>;
}

const live = new Map<string, Viewer>();
let generation = 0;
let scheduled = false;
function schedule() {
  if (scheduled || !live.size) return;
  scheduled = true;
  requestAnimationFrame(() => { scheduled = false; for (const viewer of [...live.values()]) viewer.sync(); });
}
let stopWatching: (() => void) | null = null;
function watch() {
  if (stopWatching) return;
  const observer=new MutationObserver(schedule);
  observer.observe(document.body,{childList:true,subtree:true});
  for(const event of ["resize","scroll"])window.addEventListener(event,schedule,true);
  stopWatching=()=>{
    observer.disconnect();
    for(const event of ["resize","scroll"])window.removeEventListener(event,schedule,true);
    stopWatching=null;
  };
}
onStop(() => { generation++;for(const viewer of [...live.values()]) viewer.destroy("Stopped. Load the page again after Resume."); });
const surfaces = (key: string) => [...document.querySelectorAll<HTMLElement>(".page-surface[data-page-key]")].filter(surface=>surface.dataset.pageKey===key);
/** The button in `tools` that does what `held` does: a card and its live page have the same ones. */
const sameButton = (tools: HTMLElement, held: Element) =>
  [...tools.querySelectorAll<HTMLButtonElement>("button")].find(b=>!b.disabled&&b.textContent===held.textContent);
/** A held Enter presses one of these buttons once, and never the one that focus moves on to. */
const pressOnce = (tools: HTMLElement) => {
  tools.addEventListener("keydown",e=>{if(e.key==="Enter"&&e.repeat)e.preventDefault();});
  return tools;
};
const write = (element: HTMLElement, text: string) => { if(element.textContent!==text)element.textContent=text; };

function deploymentButton(page: PageMedia, access: PageAccess, status: HTMLElement): HTMLButtonElement | null {
  if (access.guest || !access.deploy || !hostOnlyPage(page.publishedFrom ?? page.src)) return null;
  const deploy = button(page.publishedFrom ? "Deploy again" : "Deploy preview", () => {
    if (!access.running()) { write(status, connectionPauseReason("deploying a preview")); return; }
    deploy.disabled = true;
    void access.deploy!(page).catch(() => write(status, "Couldn't share the preview. Try again.")).finally(() => { deploy.disabled = false; });
  }, "btn page-deploy");
  return deploy;
}

/** A live frame stays outside redrawable messages. Moving an iframe, even into a new parent,
 *  destroys its browsing context and would consume its private one-use address again. */
class Viewer {
  readonly surface = h("div", {class:"page-live-surface"});
  readonly status = h("p", {class:"page-status",role:"status"});
  readonly close = button("Close preview",()=>this.collapse(),"btn");
  readonly viewer: HTMLDialogElement;
  private readonly start = button("Load live page",()=>void this.load(),"btn");
  private readonly reload = button("Reload",()=>void this.load(),"btn");
  private frame: HTMLIFrameElement | null = null;
  private pending = false;
  private expanded = false;
  private serial = 0;
  private css = "";
  private positions: {el:HTMLElement;top:number;left:number}[] = [];
  private observer: ResizeObserver | null = null;
  private observed: HTMLElement | null = null;

  constructor(readonly key: string, readonly page: PageMedia, readonly access: PageAccess) {
    this.surface.append(page.snapshot ? h("img",{src:page.snapshot,alt:page.alt}) : h("p",{},"No snapshot supplied."));
    this.status.textContent=page.snapshot ? "Snapshot · not live" : "No snapshot supplied.";
    const still=button("Snapshot",()=>this.snapshot(),"btn");
    const expand=button("Expand",()=>this.expand(),"btn page-inline-expand");
    const hostOnly=access.guest&&hostOnlyPage(page.src);
    const external=button("Open externally",()=>{if(!hostOnly)void access.open(page.src).catch(()=>write(this.status,"Couldn't open the page in your browser."));},"btn");
    this.start.disabled=hostOnly;this.reload.disabled=hostOnly;external.disabled=hostOnly;
    this.viewer=h("dialog",{class:"page-live-layer",open:"","aria-label":page.alt,"aria-modal":"false"},
      h("header",{},h("strong",{},page.alt),h("span",{},new URL(page.src).origin)),
      pressOnce(h("div",{class:"page-live-tools"},this.start,this.reload,still,expand,external,deploymentButton(page,access,this.status),this.close)),this.surface,this.status);
    this.viewer.addEventListener("cancel",event=>{event.preventDefault();this.collapse();});
    // In a thread it goes inside the panel: over the panel's messages, under its menus, and gone when it closes.
    live.set(key,this);(surfaces(key)[0]?.closest(".thread-panel")??document.body).append(this.viewer);watch();
    if(typeof ResizeObserver!=="undefined")this.observer=new ResizeObserver(schedule);
  }

  async load() {
    if(!this.access.running()){this.destroy(connectionPauseReason("loading a page"));return;}
    if(this.access.guest&&hostOnlyPage(this.page.src)){this.destroy("Owner only");return;}
    const serial=++this.serial;const started=generation;
    this.frame?.remove();this.frame=null;
    this.surface.replaceChildren(this.page.snapshot?h("img",{src:this.page.snapshot,alt:this.page.alt}):h("p",{},"Loading the page…"));
    this.pending=true;write(this.status,"Loading the page…");this.sync();
    try{
      const src=await this.access.frame(this.page.src);
      if(live.get(this.key)!==this||serial!==this.serial||started!==generation||!this.access.running())return;
      const frame=h("iframe",{title:this.page.alt,sandbox:"allow-scripts allow-forms",referrerpolicy:"no-referrer",allow:"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"});
      frame.addEventListener("load",()=>{if(this.frame===frame&&frame.isConnected){write(this.status,"Live page requested. If it stays blank, use Open externally.");this.sync();}});
      // Best effort: browsers rarely fire error on a frame, so the load status above carries the blank-page cue.
      frame.addEventListener("error",()=>{if(this.frame===frame)this.snapshot("Unavailable · redirects to another site may be blocked. Open externally; the last snapshot is still available.");});
      this.frame=frame;frame.src=src;this.surface.replaceChildren(frame);
    }catch{if(serial===this.serial)this.snapshot("Unavailable. Open the page externally or retry.");}
    finally{if(serial===this.serial){this.pending=false;if(live.get(this.key)===this)this.sync();}}
  }

  snapshot(text=this.page.snapshot?"Snapshot · not live":"No snapshot supplied.") {
    if(!this.expanded){this.destroy(text);return;}
    const inside=!!this.frame&&document.activeElement===this.frame;
    this.serial++;this.pending=false;this.frame?.remove();this.frame=null;
    this.surface.replaceChildren(this.page.snapshot?h("img",{src:this.page.snapshot,alt:this.page.alt}):h("p",{},"No snapshot supplied."));
    write(this.status,text);this.sync();
    if(inside)this.start.focus({preventScroll:true});
  }

  expand() {
    if(this.expanded)return;
    const source=surfaces(this.key)[0];this.positions=[];
    for(let el=source?.parentElement;el;el=el.parentElement)this.positions.push({el,top:el.scrollTop,left:el.scrollLeft});
    this.viewer.close();this.viewer.removeAttribute("style");this.css="";this.viewer.showModal();
    this.expanded=true;this.viewer.setAttribute("aria-modal","true");this.close.focus();
  }

  collapse() {
    if(!this.expanded)return;
    this.expanded=false;this.viewer.close();this.viewer.show();this.viewer.setAttribute("aria-modal","false");
    for(const saved of this.positions)if(saved.el.isConnected){saved.el.scrollTop=saved.top;saved.el.scrollLeft=saved.left;}
    this.viewer.querySelector<HTMLButtonElement>(".page-inline-expand")!.focus({preventScroll:true});
    if(!this.frame&&!this.pending)this.destroy(this.status.textContent??undefined);else this.sync();
  }

  adopt(card: HTMLElement) {
    card.querySelector(".page-surface")!.classList.add("page-live");
    const load=card.querySelector<HTMLButtonElement>(".page-load")!;
    load.hidden=!!this.frame;load.disabled=this.pending;
    write(card.querySelector<HTMLElement>('[role="status"]')!,this.status.textContent??"");
  }

  sync() {
    const source=surfaces(this.key)[0];
    if(!source||!this.viewer.isConnected){this.destroy();return;}
    const card=source.closest(".page-preview")!;
    const tools=card.querySelector<HTMLElement>(".page-tools")!;
    const held=tools.contains(document.activeElement)?document.activeElement:null;
    this.adopt(card as HTMLElement);
    if(this.frame&&document.activeElement===this.start)this.reload.focus({preventScroll:true});
    this.start.hidden=!!this.frame;
    if(this.observed!==source){this.observer?.disconnect();this.observer?.observe(source);this.observed=source;}
    if(this.expanded)return;
    const sourceRect=source.getBoundingClientRect();
    const toolbar=tools.getBoundingClientRect();
    const rect={left:sourceRect.left,right:sourceRect.right,top:toolbar.top,bottom:sourceRect.bottom,width:sourceRect.width,height:sourceRect.bottom-toolbar.top};let left=Math.max(0,rect.left),right=Math.min(innerWidth,rect.right),top=Math.max(0,rect.top),bottom=Math.min(innerHeight,rect.bottom);
    for(let el=source.parentElement;el;el=el.parentElement){
      const style=getComputedStyle(el);const clip=el.getBoundingClientRect();
      if(/auto|scroll|hidden|clip/.test(style.overflowY)){top=Math.max(top,clip.top);bottom=Math.min(bottom,clip.bottom);}
      if(/auto|scroll|hidden|clip/.test(style.overflowX)){left=Math.max(left,clip.left);right=Math.min(right,clip.right);}
    }
    const css=`left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;visibility:${right>left&&bottom>top?"visible":"hidden"};clip-path:inset(${Math.max(0,top-rect.top)}px ${Math.max(0,rect.right-right)}px ${Math.max(0,rect.bottom-bottom)}px ${Math.max(0,left-rect.left)}px)`;
    if(this.css!==css){this.viewer.style.cssText=css;this.css=css;}
    // These buttons cover the card's. Load live page goes once the page is there; Reload does the same and stays.
    if(held)this.reload.focus({preventScroll:true});
  }

  destroy(text?:string) {
    const held=this.viewer.contains(document.activeElement)?document.activeElement:null;
    if(live.get(this.key)===this)live.delete(this.key);
    if(!live.size)stopWatching?.();
    this.serial++;this.observer?.disconnect();this.frame?.remove();this.viewer.close();this.viewer.remove();
    for(const source of surfaces(this.key)){
      source.classList.remove("page-live");const card=source.closest(".page-preview")!;
      const load=card.querySelector<HTMLButtonElement>(".page-load")!;load.hidden=false;load.disabled=this.access.guest&&hostOnlyPage(this.page.src);
      if(text)write(card.querySelector<HTMLElement>('[role="status"]')!,text);
    }
    const tools=surfaces(this.key)[0]?.closest(".page-preview")!.querySelector<HTMLElement>(".page-tools");
    if(!held||!tools)return;
    const next=sameButton(tools,held)??tools.querySelector<HTMLButtonElement>(".page-load")!;
    // The live page kept the card's buttons hidden. WebKit refuses to focus one until its style is worked out again.
    void getComputedStyle(next).visibility;
    next.focus({preventScroll:true});
  }
}

/** A still stays local; requesting the named origin is always a separate action. */
export function pagePreview(page:PageMedia,access:PageAccess):HTMLElement {
  page=publishedPage(page,access.publications??[]);
  const key=JSON.stringify([access.scope??"window",access.guest,page.id,page.revision??"",page.src]);
  const hostOnly=access.guest&&hostOnlyPage(page.src);
  const status=h("p",{class:"page-status",role:"status"},hostOnly?callOwner("Owner only · ask the owner to deploy a preview."):browserGuest?"Open externally to view the live page.":page.publishedFrom?"Load the published preview. Use Open externally if sign-in is needed.":page.snapshot?"Snapshot · not live":"No snapshot supplied. Load the page to view it.");
  const get=()=>live.get(key)??new Viewer(key,page,access);
  const load=button("Load live page",()=>{if(!access.running()){write(status,connectionPauseReason("loading a page"));return;}void get().load();},"btn page-load");load.disabled=hostOnly;
  const still=button("Snapshot",()=>{const viewer=live.get(key);if(viewer)viewer.snapshot();else write(status,page.snapshot?"Snapshot · not live":"No snapshot supplied.");},"btn");
  const reload=button("Reload",()=>{if(!hostOnly&&access.running())void get().load();},"btn");
  const expand=button("Expand",()=>get().expand(),"btn page-expand");
  const external=button("Open externally",()=>{if(!hostOnly)void access.open(page.src).catch(()=>write(status,"Couldn't open the page in your browser."));},"btn");external.disabled=hostOnly;
  const deploy=deploymentButton(page,access,status);
  const source=page.source?.message&&access.show?messagePill(page.source.message,(message)=>{live.get(key)?.collapse();access.show?.(message);}):null;
  // Named by where the page comes from, not `src`: publishing it gives it another address.
  const place=JSON.stringify([access.scope??"window",page.id,page.revision??"",page.publishedFrom??page.src]);
  for(const [name,control] of Object.entries({load,still,reload,expand,external,deploy,source}))if(control)focusKeyed(control,`page-${name}:${place}`);
  const surface=h("div",{class:"page-surface","data-page-key":key},page.snapshot?h("img",{src:page.snapshot,alt:page.alt}):h("p",{class:"page-placeholder"},page.alt));
  const card=h("article",{class:"page-preview","data-media-id":page.id},h("header",{},h("strong",{},page.alt),h("span",{class:"page-origin"},new URL(page.src).origin)),
    page.publishedFrom?h("small",{},"Published build · newer changes need another deploy."):null,
    page.source?.author?h("small",{},`From ${page.source.author}`):null,
    source,
    h("div",{class:"page-tools"},...(browserGuest ? [external] : [load,still,reload,expand,external,deploy])),surface,status,
    page.capturedAt?h("small",{},`Reported capture ${page.capturedAt}${page.revision?` · ${page.revision}`:""}`):null);
  pressOnce(card.querySelector(".page-tools")!);
  live.get(key)?.adopt(card);
  schedule();return card;
}
