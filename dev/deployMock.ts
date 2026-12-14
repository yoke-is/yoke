import { button, h } from "../src/dom";
import { HOOLI_BEADS } from "./memoryFixture";
import "./deployMock.css";

export const STATIONS = ["Opened", "Reviewed", "Checks", "Merged", "Live"] as const;
type Station = typeof STATIONS[number];
type Tone = "moving" | "waiting" | "person";
export interface PullRequest { pr: number; task: string; agent: string; commit: string; station: Station; tone: Tone; verdict: string; detail: string; x: number; y: number }
export const HOOLI_PRS: PullRequest[] = [
  { pr:128,task:"srch-52",agent:"query",commit:"a18e490",station:"Opened",tone:"moving",verdict:"Not reviewed",detail:"Ready for Knightwatch to pick up",x:156,y:260 },
  { pr:127,task:"srch-44",agent:"crawler",commit:"e72ad10",station:"Reviewed",tone:"person",verdict:"1 blocking probe",detail:"Needs Marcus: approve the larger crawl budget before proceeding",x:300,y:224 },
  { pr:129,task:"srch-42",agent:"ranker",commit:"f82bc40",station:"Reviewed",tone:"waiting",verdict:"Queued",detail:"Waiting for a review slot",x:278,y:262 },
  { pr:130,task:"srch-43",agent:"tests",commit:"c92d810",station:"Reviewed",tone:"waiting",verdict:"Review running",detail:"Waiting for Knightwatch's final verdict",x:322,y:294 },
  { pr:126,task:"srch-43",agent:"tests",commit:"b06ae10",station:"Checks",tone:"moving",verdict:"Approved",detail:"CI running · 6 of 8 checks passed",x:478,y:244 },
  { pr:125,task:"srch-42",agent:"ranker",commit:"d12cf90",station:"Checks",tone:"waiting",verdict:"Approved",detail:"Merge queue #2 · waiting for the queue checks",x:522,y:281 },
  { pr:124,task:"srch-45",agent:"ranker",commit:"f04ba21",station:"Merged",tone:"waiting",verdict:"Approved",detail:"Merged 18 minutes ago · app release still waiting",x:700,y:260 },
  { pr:123,task:"srch-43",agent:"tests",commit:"a03dc61",station:"Live",tone:"moving",verdict:"Approved",detail:"Website target confirms this commit is live",x:850,y:260 },
  { pr:122,task:"srch-42",agent:"ranker",commit:"d02ec40",station:"Live",tone:"moving",verdict:"Approved",detail:"Relay target confirms this commit is live",x:850,y:400 },
];
export interface TargetAdapter { id:string; label:string; summary:string; isCommitLive:(commit:string)=>boolean | null; }
export function sampleTargets(released = false): TargetAdapter[] {
  return [
    {id:"app",label:"App release",summary:released ? "v2.8.1 · 0 / 920 users updated" : "v2.8.0 · 684 / 920 users updated",isCommitLive:c=>c === "f04ba21" ? released : c === "a03dc61" || c === "d02ec40" ? true : null},
    {id:"site",label:"yoke.is deploy",summary:"Production · deployment complete",isCommitLive:c=>["f04ba21","a03dc61","d02ec40"].includes(c) ? true : null},
    {id:"relay",label:"Relay deploy",summary:"Production · deployment complete",isCommitLive:c=>["f04ba21","a03dc61","d02ec40"].includes(c) ? true : null},
  ];
}
const pill = (text:string) => h("span",{class:"deploy-pill"},text);
const taskLabel = (id:string) => `task-${id.replace(/^srch-/, "")}`;
const title = (r:PullRequest) => HOOLI_BEADS.find(b=>b.id===r.task)?.title ?? r.task;
const label = (tone:Tone) => ({moving:"Moving",waiting:"Waiting",person:"Needs a person"})[tone];
function tracks(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 1100 530"); svg.setAttribute("class","deploy-rails"); svg.setAttribute("preserveAspectRatio","none"); svg.setAttribute("aria-hidden","true");
  for (const d of ["M100 260 H730 Q760 260 780 210 L810 140 Q825 120 850 120", "M730 260 H850", "M730 260 Q760 260 780 310 L810 380 Q825 400 850 400"]) {
    const path=document.createElementNS(svg.namespaceURI,"path");path.setAttribute("d",d);svg.append(path);
  }
  for (const [x,y] of [[100,260],[300,260],[500,260],[700,260],[850,120],[850,260],[850,400]]) {
    const circle=document.createElementNS(svg.namespaceURI,"circle");circle.setAttribute("cx",String(x));circle.setAttribute("cy",String(y));circle.setAttribute("r","13");svg.append(circle);
  }
  return svg;
}

/** Browser-only transit diagram. Target answers and release changes are sample data, never network calls. */
export function deployMock(rows=HOOLI_PRS): HTMLElement {
  const data=rows.map(r=>({...r}));
  const main=h("main",{class:"deploy-mock","aria-label":"Deploy subway prototype"});
  let selected:number|null=null;
  let selectedOrigin:"map"|"table"="map";
  const open=(r:PullRequest,origin:"map"|"table")=>{selected=r.pr;selectedOrigin=origin;draw();main.querySelector<HTMLElement>(".deploy-panel h3")?.focus();};
  let released=false;
  const draw=()=>{
    const adapters=sampleTargets(released);
    const merged=data.find(r=>r.pr===124);
    const unconfirmed=data.filter(r=>r.station==="Merged" && !adapters.every(a=>a.isCommitLive(r.commit)===true));
    const appPending=!!merged && merged.station==="Merged" && adapters.find(a=>a.id==="app")?.isCommitLive(merged.commit)===false;
    const map=h("div",{class:"deploy-map","aria-label":"PR delivery map"},tracks());
    for (const [i,name] of STATIONS.entries()) {
      const count=data.filter(r=>r.station===name).length;
      const x=i===4 ? 850 : 100+i*200;
      map.append(h("div",{class:"deploy-station",style:`left:${x/11}%;top:${i===4?5:25}%`},h("strong",{},name),h("small",{},i===1?"Knightwatch verdict":i===4?"One answer per target":`${count} pull request${count===1?"":"s"}`)));
    }
    for (const station of ["Reviewed","Checks"] as const) {
      const count=data.filter(r=>r.station===station && r.tone!=="moving").length;
      if(count)map.append(h("div",{class:"deploy-bottleneck",style:`left:${(station==="Reviewed"?300:500)/11}%;top:68%`},h("b",{},`${count} ${station==="Reviewed"?"at review":"waiting"}`),h("span",{},station==="Reviewed"?"Review is the bottleneck":"Queue checks pending")));
    }
    adapters.forEach((a,i)=>{
      const answer=merged ? a.isCommitLive(merged.commit) : null;
      map.append(h("div",{class:"deploy-target",style:`top:${(120+i*140)/5.3}%`,"data-target":a.id},h("strong",{},a.label),h("span",{},a.summary),h("small",{},`${merged?`PR #${merged.pr}`:"Commit"}: ${answer===true?"live":answer===false?"waiting for release":"unknown"}`)));
    });
    for (const r of data) {
      const tip=h("span",{class:"deploy-hover",id:`deploy-tip-${r.pr}`,role:"tooltip"},h("strong",{},title(r)),h("span",{class:"deploy-pills"},pill(`PR #${r.pr}`),pill(taskLabel(r.task)),pill(r.agent)),h("span",{},`${label(r.tone)} · ${r.detail}`));
      const dot=button([h("span",{class:"deploy-dot-core","aria-hidden":"true"}),h("span",{class:"deploy-dot-number"},String(r.pr))],()=>open(r,"map"),`deploy-dot ${r.tone}`);
      dot.setAttribute("aria-label",`PR #${r.pr} · ${r.station} · ${label(r.tone)}`);dot.setAttribute("aria-describedby",tip.id);dot.setAttribute("aria-expanded",String(selected===r.pr));dot.setAttribute("data-pr",String(r.pr));
      map.append(h("div",{class:`deploy-pr${selected===r.pr?" selected":""}${r.y<180?" tip-below":""}${r.x<200?" near-start":""}`,style:`left:${r.x/11}%;top:${r.y/5.3}%`},dot,tip));
    }
    const panel=selected===null?null:details(data.find(r=>r.pr===selected)! ,adapters,()=>{const old=selected;selected=null;draw();main.querySelector<HTMLButtonElement>(selectedOrigin==="table"?`[data-detail-pr="${old}"]`:`[data-pr="${old}"]`)?.focus();});
    const release=button("Release",()=>{released=true;if(merged){merged.station="Live";merged.tone="moving";merged.x=850;merged.y=120;merged.detail="Sample app release published · all three targets confirm this commit";}draw();main.querySelector<HTMLButtonElement>('[data-pr="124"]')?.focus();},"deploy-release");
    release.disabled=!appPending;
    if(!appPending)release.setAttribute("aria-describedby","deploy-release-reason");
    const advance=button("Advance sample",()=>{const r=data.find(r=>r.pr===126);if(r){r.station="Merged";r.x=700;r.y=320;r.tone="waiting";r.detail="Merged in this simulation · target status unknown";}draw();main.querySelector<HTMLButtonElement>(".deploy-advance")?.focus();},"deploy-advance");
    main.replaceChildren(
      h("div",{class:"deploy-heading"},h("div",{},h("span",{class:"deploy-eyebrow"},"HOOLI / SEARCH"),h("h2",{},"The route to live"),h("p",{},"Every dot is a pull request. Follow the queues, then check each destination.")),pill("Prototype · sample data")),
      h("div",{class:"deploy-legend"},...["moving","waiting","person"].map(t=>h("span",{},h("i",{class:t,"aria-hidden":"true"}),label(t as Tone))),h("span",{class:"deploy-hint"},"Hover for context · click for details"),advance),
      h("section",{class:"deploy-banner","aria-live":"polite"},h("div",{},h("strong",{},`${unconfirmed.length} merged but not live`),h("p",{},appPending?`Website and relay are live for PR #124. Its app is waiting for release.${unconfirmed.length>1?" Additional merged commits need target verification.":""}`:released?"The sample app release is published. Updated users: 0 / 920. Unknown target answers remain unconfirmed.":"No real deployment is performed in this preview.")),unconfirmed.length?release:null),
      ...(unconfirmed.length&&!appPending?[h("p",{class:"deploy-release-reason",id:"deploy-release-reason"},"Release is unavailable while the remaining commits’ target status is unknown. Check the table below.")]:[]),
      h("div",{class:`deploy-workspace${panel?" has-panel":""}`},h("div",{class:"deploy-map-scroll"},map),panel),
      detailTable(data,adapters,r=>open(r,"table")),
      h("p",{class:"deploy-footnote"},"Example targets: app release, yoke.is and relay. Adapters answer “is this commit live?” independently. Green means moving, not necessarily live. All answers and user counts are fictional."),
    );
  };
  draw();return main;
}
function detailTable(rows:PullRequest[],adapters:TargetAdapter[],open:(r:PullRequest)=>void):HTMLElement {
  return h("section",{class:"deploy-table-section","aria-label":"Pull request details"},
    h("h3",{},"Pull request details"),h("p",{},"The same PRs, with review, checks and target evidence. Select a PR to open its panel."),
    h("div",{class:"deploy-table-scroll"},h("table",{class:"deploy-table"},
      h("thead",{},h("tr",{},...["Pull request","Task / agent","Station","Knightwatch","Checks / queue","Live targets"].map(word=>h("th",{scope:"col"},word)))),
      h("tbody",{},...rows.map(r=>{
        const pr=button(`PR #${r.pr}`,()=>open(r),"deploy-pill deploy-table-pr");
        pr.setAttribute("data-detail-pr",String(r.pr));pr.setAttribute("aria-label",`Open PR #${r.pr} details`);
        const checks=r.station==="Opened"||r.station==="Reviewed"?"Not started":r.pr===126&&r.station==="Checks"?"Running · 6/8":"Passed · 8/8";
        const queue=r.pr===125?"Queue #2":r.station==="Merged"||r.station==="Live"?"Queue complete":"Not queued";
        return h("tr",{"data-detail-row":String(r.pr)},
          h("td",{},pr,h("strong",{},title(r))),
          h("td",{},h("div",{class:"deploy-pills"},pill(taskLabel(r.task)),pill(r.agent))),
          h("td",{},r.station),h("td",{},r.verdict),h("td",{},checks,h("small",{},queue)),
          h("td",{},...adapters.map(a=>{const live=a.isCommitLive(r.commit);return h("span",{},`${a.label}: ${live===true?"Live":live===false?"Not yet":"Unknown"}`);})),
        );
      })),
    )),
  );
}
function details(r:PullRequest,adapters:TargetAdapter[],close:()=>void):HTMLElement {
  const exit=button("Close",close,"deploy-close");
  return h("aside",{class:"deploy-panel","aria-label":`PR #${r.pr} details`},h("div",{class:"deploy-panel-top"},pill(`PR #${r.pr}`),exit),h("h3",{tabindex:"-1"},title(r)),h("div",{class:"deploy-pills"},pill(taskLabel(r.task)),pill(r.agent)),h("p",{class:`deploy-panel-state ${r.tone}`},label(r.tone)),h("p",{},r.detail),h("dl",{},h("dt",{},"Station"),h("dd",{},r.station),h("dt",{},"Knightwatch"),h("dd",{},r.verdict),h("dt",{},"Commit"),h("dd",{},r.commit)),h("h4",{},"Is this commit live?"),...adapters.map(a=>{const yes=a.isCommitLive(r.commit);return h("div",{class:"deploy-answer","data-answer":a.id},h("strong",{},a.label),h("span",{},yes===true?"Live":yes===false?"Not yet":"Unknown"));}),h("p",{class:"deploy-panel-note"},"Sample adapter answers. Unknown is never treated as live."));
}
export function mountDeployMock(){
  const modes=h("div",{class:"modes view-toggle","aria-label":"View"});
  for(const v of ["Chat","Board","Memory","Deploy"]){const tab=button(v,()=>{if(v==="Deploy")return;localStorage.setItem("yoke.view",v.toLowerCase());const url=new URL(location.href);url.searchParams.delete("deploy");url.searchParams.set("hooli","1");location.href=url.href;});tab.setAttribute("aria-pressed",String(v==="Deploy"));modes.append(tab);}
  const side=h("aside",{class:"deploy-sidebar"},h("h1",{},"Yoke"),h("small",{},"PROJECTS"),h("div",{class:"deploy-project"},"Hooli / Search"),h("p",{},"Concierge · 5 agents"),h("small",{},"BROWSER PREVIEW"),h("p",{},"Fictional PRs and targets. No live actions."));
  document.querySelector("#app")!.replaceChildren(h("div",{class:"window no-panel"},side,h("header",{class:"app-bar"},h("h1",{},"Search"),modes),deployMock()));
}
