import { render, state } from "../app";
import { agentRequestAction, agentRequestBusy, chat } from "../chat";
import { chatPreferencePerson } from "../agentChatPreference";
import { requestActions, requestStatus } from "../agentRequestLogic";
import type { AgentChat } from "../agentChatLogic";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { roleIn } from "../role";

type View = { el: HTMLElement; confirm: boolean; acknowledged: boolean; error: string };
/** Each log row's controls. The log drops rows it no longer draws, and their controls go with them. */
const views = new WeakMap<HTMLElement, View>();

/** Host actions stay inside the disclosure (`row`, one person's view of `event`) and never become questions in the stream. */
export function agentRequestControls(p: Project, event: AgentChat, row: HTMLElement): HTMLElement | null {
  const request = chat.agentRequests.get(p.id)?.find(r => r.id === event.id);
  if (roleIn(p.id) !== "host" || !request) return null;
  const person = chatPreferencePerson();
  let view = views.get(row);
  if (!view) {
    view = {el:h("div",{class:"agent-request-controls"}),confirm:false,acknowledged:false,error:""};
    views.set(row,view);
  }
  const current = view;
  const active = document.activeElement instanceof HTMLElement && current.el.contains(document.activeElement) ? document.activeElement.dataset.agentControl : undefined;
  const fallback = current.el.closest("details")?.querySelector<HTMLElement>("summary");
  const actions = requestActions(request,true);
  const busy = agentRequestBusy(p.id,event.id);
  if (!actions.resend) {current.confirm=false;current.acknowledged=false;}
  const control = (label: string, name: string, click: () => void, disabled = false) => {
    const el=button(label,click);el.dataset.agentControl=name;el.disabled=disabled;return el;
  };
  const run = async (action: "cancel" | "resend") => {
    current.error = await agentRequestAction(p,event.id,action,action === "resend" && current.acknowledged) ?? "";
    current.confirm=false;current.acknowledged=false;render();
  };
  const kids: Node[] = [h("span",{class:"agent-request-status"},[event.resend_of ? "Owner resend" : "",requestStatus(request)].filter(Boolean).join(" · "))];
  if (current.confirm) {
    const check=h("input",{type:"checkbox","data-agent-control":"acknowledge"}) as HTMLInputElement;
    check.checked=current.acknowledged;check.disabled=busy;
    check.addEventListener("change",()=>{current.acknowledged=check.checked;render()});
    kids.push(h("div",{class:"agent-request-confirm",role:"alertdialog","aria-label":`Resend request to ${event.to.name}`},
      h("p",{},`${event.to.name} may already have the first request. Resending can duplicate work.`),
      h("label",{},check," Send as a new request"),
      h("div",{class:"agent-request-actions"},
        control("Keep waiting","keep",()=>{current.confirm=false;current.acknowledged=false;render()},busy),
        control("Resend anyway","confirm",()=>void run("resend"),busy||!current.acknowledged))));
  } else {
    kids.push(h("div",{class:"agent-request-actions"},
      ...(actions.cancel?[control(request.resend_id ? "Cancel original request" : "Cancel request","cancel",()=>void run("cancel"),busy)]:[]),
      ...(actions.resend?[control("Resend…","resend",()=>{current.confirm=true;current.error="";render()},busy)]:[])));
  }
  if(current.error)kids.push(h("p",{class:"agent-request-error",role:"status"},current.error));
  current.el.replaceChildren(...kids);
  if(active)queueMicrotask(()=>{
    if(chatPreferencePerson()!==person || state.selected!==p.id || !current.el.isConnected)return;
    const next=current.el.querySelector<HTMLElement>(`[data-agent-control="${active}"]`) ?? current.el.querySelector<HTMLElement>('[data-agent-control="acknowledge"]') ?? fallback;
    next?.focus();
  });
  return current.el;
}
