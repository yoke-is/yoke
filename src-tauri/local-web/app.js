const $ = selector => document.querySelector(selector);
const plow = location.pathname.startsWith("/plow");
const sessionKey = "yoke-local-session";
if (/^#[a-f0-9]{64}$/.test(location.hash)) {
  const code=location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  try {
    const res=await fetch("/api",{method:"POST",redirect:"error",credentials:"omit",
      headers:{"Content-Type":"application/json","X-Yoke-Local":code},body:"{}"});
    if (res.ok) {
      const {session}=await res.json();
      if(session) sessionStorage.setItem(sessionKey, session);
    }
  } catch { /* Show the launch instructions below. */ }
}
const token = sessionStorage.getItem(sessionKey);
const list = $("#list"), title = $("#heading"), tools = $("#tools"), body = $("#content"), notice = $("#notice");
const environments = { local: "Local (dev)", staging: "Staging", prod: "Prod" };
const trackers = { linear: "Linear", beads: "Beads", postgres: "Postgres" };
const memories = { ...trackers, markdown: "Markdown", memorycloud: "Memory Stack", memorystack: "MemoryStack API" };
let selected, mode = "tasks", revision = 0;
const drafts = new Map();
document.title = plow ? "Plow · On this Mac" : "Yoke · On this Mac";
$("#directory").textContent = plow ? "Plow chats" : "Projects";
$(plow ? 'a[href="/plow"]' : 'a[href="/"]').setAttribute("aria-current","page");
$("#close").onclick = () => $("dialog").close();
$("#refresh").onclick = refresh;

function el(tag, css, ...children) {
  const node = document.createElement(tag);
  if (css) node.className = css;
  node.append(...children);
  return node;
}
function button(words, action, css = "") {
  const b = el("button", css, words);
  b.type = "button";
  b.onclick = action;
  return b;
}
function warn(e) { notice.textContent = e.message || "Can’t reach Yoke. Open it on this Mac and try again."; }
async function api(op, data = {}) {
  const res = await fetch("/api", { method:"POST", cache:"no-store", redirect:"error", credentials:"omit",
    headers:{"Content-Type":"application/json","X-Yoke-Local":token}, body:JSON.stringify({op,...data}) });
  if (!res.ok) throw Error(await res.text());
  return res.json();
}
function empty(heading, description) {
  body.replaceChildren(el("div","empty", el("h2","",heading),el("p","",description)));
}
function taskInfo(t) {
  return el("div","info",el("span","code",t.id),el("span","priority",t.priority == null ? "" : "P"+t.priority),el("span","",t.assignee || "Unassigned"));
}
function details(t) {
  $("article").replaceChildren(taskInfo(t), el("h2","",t.title), el("p","content", t.description || "No description."),el("p","muted",(t.labels || []).join("  ·  ")));
  $("dialog").showModal();
}
function board(tasks) {
  const search = el("input");
  search.type = "search";
  search.placeholder = "Find a task or owner";
  search.setAttribute("aria-label",search.placeholder);
  const lanes = el("div","lanes");
  function filter() {
    const query = search.value.toLowerCase();
    const matches = tasks.filter(t => [t.title,t.id,t.assignee].join(" ").toLowerCase().includes(query));
    const columns = [["open","Backlog"],["in_progress","In progress"],["blocked","Blocked"],["closed","Done"]];
    lanes.replaceChildren(...columns.map(([status,name])=>{
      const rows = matches.filter(t=>(["in_progress","blocked","closed"].includes(t.status) ? t.status : "open") === status);
      const column = el("div","lane "+status,el("h3","",name,el("span","count",String(rows.length))));
      for (const task of rows) {
        const card=button(task.title,()=>details(task),"card");
        card.append(taskInfo(task));
        column.append(card);
      }
      if (!rows.length) column.append(el("p","muted","Nothing here"));
      return column;
    }));
  }
  search.oninput = filter;
  const tracker = selected.storage.tasks;
  const sync = button(tracker === "postgres" ? "Refresh" : tracker === "linear" ? "Linear sync" : "GitHub sync",async () => {
    const id=selected.id;
    if (tracker==="beads" && !confirm("Sync issues both ways between Beads and its configured GitHub repository? This can publish local tasks to everyone who has repository access.")) return;
    sync.disabled=true;
    try {
      const count=await api("sync",{id,tracker});
      if (selected?.id === id && mode === "tasks") {
        await show();
        if (!notice.textContent) notice.textContent = "Synced "+count+" issues.";
      }
    } catch(e) {warn(e);} finally {sync.disabled=false;}
  },"accent");
  body.replaceChildren(el("div","filters",search,el("span","muted",tasks.length+" issues in "+trackers[tracker]),sync),lanes);
  filter();
}
function messages(items) {
  const stream=el("div","stream");
  for (const item of items) {
    const mine=item.direction==="outbound" || item.direction==="outgoing" || item.name==="You";
    const when = item.at ? new Date(item.at).toLocaleString() : "";
    const label=item.name || (mine ? "You" : plow ? "Plow" : "Agent");
    stream.append(el("div","bubble"+(mine?" own":""),el("div","info",el("strong","",label),when),el("div","content",item.body || "Attachment")));
  }
  if(!items.length) stream.append(el("p","muted","No messages yet."));
  body.replaceChildren(stream);
  if (plow) {
    const chat=selected.uid;
    const input = el("textarea");
    input.rows=2;
    input.placeholder="Message "+selected.name+" as this Mac’s Plow agent";
    input.setAttribute("aria-label","Message");
    input.value=drafts.get(chat)||"";
    input.oninput=()=>drafts.set(chat,input.value);
    const send=button("Send",async()=>{
      const text=input.value.trim();
      if(!text || send.disabled)return;
      input.disabled=send.disabled=true;
      try {
        const r=await api("send",{chat,text});
        if(!r.confirmed) throw Error("Delivery unconfirmed. Check Plow before sending again.");
        drafts.delete(chat);
        if(selected?.uid===chat) await show();
      } catch(e){warn(e);}finally{input.disabled=send.disabled=false;}
    },"accent");
    body.append(el("div","composer",input,send));
  }
  stream.scrollTop=stream.scrollHeight;
}
async function show() {
  const seq=++revision;
  const entry=selected;
  notice.textContent="";
  title.replaceChildren(el("h1","",entry.name));
  tools.replaceChildren();
  for (const b of list.querySelectorAll("button")) b.classList.toggle("active",b.dataset.id===(entry.uid||entry.id));
  if(!plow) {
    const env=entry.storage.environment||"local";
    title.append(el("span","badge "+env,environments[env]));
    for(const [op,label] of [["tasks","Board"],["chat","Chat log"],["memory","Memory"]]) {
      tools.append(button(label,()=>{mode=op;void show();},mode===op?"active":""));
    }
  } else title.append(el("span","muted",entry.members.join(", ")));
  body.replaceChildren(el("p","muted","Loading…"));
  try {
    const data=await (plow ? api("messages",{chat:entry.uid}) : api(mode,{id:entry.id}));
    if(seq!==revision) return;
    if(plow || mode==="chat") messages(data);
    else if(mode==="tasks") board(data);
    else {
      body.replaceChildren(el("p","muted","Saved in "+memories[entry.storage.memories]));
      if(!data.length) body.append(el("p","muted","No saved memories yet."));
      for(const item of data) body.append(el("div","memory",el("h3","",item.key),el("p","content",item.text)));
    }
  } catch(e) {if(seq===revision){body.replaceChildren();warn(e);}}
}
async function refresh() {
  const seq=++revision;
  notice.textContent="";
  if(!token) return empty("Open this page from Yoke", "In the Mac app, choose Project registry → Local web, then open Yoke or Plow. The connection stays in this browser tab.");
  try {
    const response=await api(plow?"plow":"projects");
    if(seq!==revision) return;
    list.replaceChildren();
    title.replaceChildren();
    tools.replaceChildren();
    if(plow && response.state!=="ready") {
      empty("Connect your Plow agent", "Plow Latch and the chat agent use separate sign-ins. Run plow setup in Terminal on this Mac, then refresh this page.");
      const link=el("a","docs","Plow setup guide");
      link.href="https://plow.co/latch/docs/connect-an-agent";
      link.target="_blank";link.rel="noopener noreferrer";
      $(".empty").append(link);
      return;
    }
    const entries=plow?response.chats:response;
    if(!entries.length)return empty(plow?"No Plow chats":"No projects", plow?"Your agent’s chats will appear here.":"Add a project in Yoke on this Mac.");
    function add(entry) {
      const row=button(entry.name,()=>{selected=entry;void show();},"choice");
      row.dataset.id=entry.uid||entry.id;
      row.append(el("span","muted",plow?entry.members.join(", "):trackers[entry.storage.tasks]+" · "+memories[entry.storage.memories]));
      list.append(row);
    }
    if(plow) entries.forEach(add);
    else for(const [env,label] of Object.entries(environments)){
      const group=entries.filter(p=>(p.storage.environment||"local")===env);
      if(group.length){list.append(el("h3","muted",label));group.forEach(add);}
    }
    selected=entries.find(e=>(e.uid||e.id)===(selected?.uid||selected?.id))||entries[0];
    await show();
  } catch(e){ if(seq===revision)warn(e); }
}
await refresh();
