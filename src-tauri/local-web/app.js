const $ = selector => document.querySelector(selector);
const plow = location.pathname.startsWith("/plow");
const launchCode = /^#[a-f0-9]{64}$/.test(location.hash) ? location.hash.slice(1) : "";
if (location.hash) history.replaceState(null, "", location.pathname);
// Retire the old tab-scoped credential. Never persist a copy of the Mac's key.
try { sessionStorage.removeItem("yoke-local-session"); } catch { /* Private browsing. */ }

const encoder = new TextEncoder();
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "");
const decode = value => Uint8Array.from(atob(value.replaceAll("-","+").replaceAll("_","/")), c=>c.charCodeAt(0));
const signing = {name:"ECDSA", namedCurve:"P-256"};
let identity, connected=false, connecting=false;
const changes = typeof BroadcastChannel === "function" ? new BroadcastChannel("yoke-local-access") : null;

// WebKit can refuse to clone CryptoKey objects. Persist only encrypted
// bytes there. The wrapping key is specific to this installation and public
// key, lives in memory only, and cannot itself authenticate a request.
async function wrappingKey(browser) {
  const {key}=await post("/wrapping-key","{}",{"X-Yoke-Browser":browser});
  return crypto.subtle.importKey("raw",decode(key),"AES-GCM",false,["wrapKey","unwrapKey"]);
}

async function candidate(wrapped) {
  const pair=await crypto.subtle.generateKey(signing,wrapped,["sign","verify"]);
  const browser=encode(await crypto.subtle.exportKey("raw",pair.publicKey));
  if (!wrapped) return {browser,key:pair.privateKey};
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const blob=await crypto.subtle.wrapKey("pkcs8",pair.privateKey,await wrappingKey(browser),{name:"AES-GCM",iv});
  return {browser,iv,blob};
}

// Recheck in a write transaction so simultaneous first tabs choose one key.
async function browserIdentity() {
  const db=await new Promise((resolve,reject)=>{
    const opening=indexedDB.open("yoke-local",1);
    opening.onupgradeneeded=()=>opening.result.createObjectStore("profiles");
    opening.onsuccess=()=>resolve(opening.result);
    opening.onerror=()=>reject(opening.error);
  });
  function readOrCreate(entry,replacing) {
    return new Promise((resolve,reject)=>{
      const tx=db.transaction("profiles", entry ? "readwrite" : "readonly");
      const store=tx.objectStore("profiles");
      const read=store.get("signing");
      let chosen;
      read.onsuccess=()=>{
        chosen=read.result;
        if (entry && (!chosen || chosen.browser===replacing)) {
          try { store.put(entry,"signing"); chosen=entry; }
          catch(e) { reject(e); tx.abort(); }
        }
      };
      tx.oncomplete=()=>resolve(chosen);
      tx.onabort=()=>reject(tx.error);
    });
  }
  try {
    let record=await readOrCreate();
    if (!record) {
      try { record=await readOrCreate(await candidate(false)); }
      catch(e) {
        if(e.name!=="DataCloneError")throw e;
        record=await readOrCreate(await candidate(true));
      }
    }
    for (let i=0;i<2;i++) {
      if (record.key) return record;
      const wrapping=await wrappingKey(record.browser);
      try {
        const key=await crypto.subtle.unwrapKey("pkcs8",record.blob,wrapping,
          {name:"AES-GCM",iv:record.iv},signing,false,["sign"]);
        return {browser:record.browser,key};
      } catch(e) {
        if (i) throw e;
        // The user may have reset all local browser access on the Mac.
        record=await readOrCreate(await candidate(true),record.browser);
      }
    }
  } finally { db.close(); }
}

async function post(path,body="{}",extra={}) {
  let res;
  try {
    res=await fetch(path,{method:"POST",cache:"no-store",redirect:"error",credentials:"omit",
      headers:{"Content-Type":"application/json","X-Yoke-Browser":identity?.browser,...extra},body});
  } catch {
    throw Error("Can’t reach Yoke. Open or resume the Mac app, then refresh.");
  }
  if(!res.ok) {
    const error=Error(await res.text());
    if (res.status===403) {
      error.denied=true;
      if (connected) lock("This browser’s access has ended.");
    }
    throw error;
  }
  return res.json();
}

async function api(op, data = {}) {
  const body=JSON.stringify({op,...data});
  const {nonce}=await post("/challenge");
  const proof=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},identity.key,encoder.encode(nonce+"\n"+body));
  return post("/api",body,{"X-Yoke-Nonce":nonce,"X-Yoke-Proof":encode(proof)});
}

function lock(reason="") {
  revision++;
  connected=false;
  selected=undefined;
  mode="tasks";
  drafts.clear();
  $("dialog").close();
  for(const area of [list,title,tools,body,notice,$("article")]) area.replaceChildren();
  document.body.classList.add("locked");
  $("#access-note").textContent=reason;
  $("#match").hidden=true;
  $("#connect").disabled=false;
  $("#connect").textContent="Connect this browser";
}

async function connect() {
  if(connecting)return;
  connecting=true;
  const connectButton=$("#connect");
  connectButton.disabled=true;
  connectButton.textContent="Waiting for approval…";
  $("#access-note").textContent="";
  try {
    const {code}=await post("/request");
    $("#match").textContent=code;
    $("#match").hidden=false;
    $("#access-note").textContent="Check that this code matches the one in Yoke on this Mac, then click Allow in Yoke.";
    const until=Date.now()+90000;
    while(!connected && Date.now()<until) {
      await new Promise(resolve=>setTimeout(resolve,750));
      if(connected)return;
      const {approved}=await post("/approval");
      if(approved===false) return lock("The request was declined or expired. You can try again.");
      if(approved) {
        changes?.postMessage("paired");
        return await refresh();
      }
    }
    if (!connected) lock("Approval expired. Try again.");
  } catch(e) { if(!connected)lock(e.message); }
  finally { connecting=false; }
}

async function forget() {
  if(!confirm("Disconnect this browser profile from both Yoke and Plow? All its tabs will need approval again."))return;
  try {
    await api("forget");
    lock("Browser disconnected.");
    changes?.postMessage("forgotten");
  } catch(e) { warn(e); }
}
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
function warn(e) { if (connected) notice.textContent = e.message || "Open Yoke on this Mac and try again."; }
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
  if (!identity) return;
  try {
    const response=await api(plow?"plow":"projects");
    if(seq!==revision) return;
    connected=true;
    document.body.classList.remove("locked");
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
  } catch(e){
    if(seq!==revision)return;
    if(!connected)lock(e.denied ? "" : e.message);
    else warn(e);
  }
}

$("#connect").onclick=connect;
$("#forget").onclick=forget;
if(changes) changes.onmessage=({data})=>{
  if(data==="forgotten")lock("Browser disconnected.");
  if(data==="paired" && !connected && identity)void refresh();
};
window.addEventListener("pageshow",e=>{if(e.persisted) location.reload();});

async function start() {
  try { identity=await browserIdentity(); }
  catch(e) {
    lock(e.name==="Error" ? e.message : "Allow this site to store data in this browser, then reload the page.");
    $("#connect").textContent="Reload";
    $("#connect").onclick=()=>location.reload();
    return;
  }
  if(launchCode) {
    try {
      await post("/pair","{}",{"X-Yoke-Local":launchCode});
      changes?.postMessage("paired");
    } catch(e) {
      if (!e.denied) return lock(e.message);
    }
  }
  await refresh();
}
await start();
