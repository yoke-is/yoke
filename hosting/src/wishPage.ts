// What the wish page looks like, and the script that runs in it.

export const WISH_STYLE = `
:root{font:16px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#15140f;background:#f7f6f2}
*{box-sizing:border-box}[hidden]{display:none}
body{margin:0;padding:24px;display:grid;justify-items:center}
main{width:min(100%,480px);padding:28px;background:#fff;border:1px solid #dddacf;border-radius:8px}
h1,label{display:block;margin:0 0 12px;font-size:24px;line-height:1.25;font-weight:600}h2{margin:28px 0 4px;font-size:16px}
.hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
textarea{width:100%;padding:10px 12px;font:inherit;color:inherit;background:#fff;border:1px solid #8b877a;border-radius:6px;resize:vertical}
p{margin:12px 0 0}.small,time{font-size:14px;color:#5d594d}a{color:inherit}
button,.button{display:inline-block;margin-top:16px;padding:10px 18px;font:inherit;font-weight:600;color:#15140f;background:#ffb200;border:0;border-radius:6px;cursor:pointer;text-decoration:none}
button:disabled{opacity:.6;cursor:default}:focus-visible{outline:2px solid #15140f;outline-offset:2px}
ul{margin:0;padding:0;list-style:none}li{padding:12px 0;border-top:1px solid #dddacf}li:first-child{border:0}
li p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}li div{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center}
li button{margin:0;padding:4px 0;background:none;font-size:14px;font-weight:400;text-decoration:underline}
`;

export const BACK = '<p><a href="/">Back</a></p>';

/** The box is there only for someone who can send; the script lists their wishes below it either way. */
export function wishBody(open: boolean, blocked: boolean): string {
  const box = open && !blocked;
  const top = box
    ? `<h1 class="hidden">I wish…</h1><form><label for="wish">I wish…</label><textarea id="wish" rows="4" maxlength="500" required></textarea><p class="small">Your words go to the people who make this. Your name doesn't, though they may guess who wrote it. Leave out anything private.</p><button>Send</button></form>`
    : `<h1>Your wishes</h1><p>${open ? "You can't send new wishes here." : "This isn't taking new wishes now."} You can still take yours back.</p>`;
  return `${top}<p role="status"></p><section hidden><h2>${box ? "Your wishes" : "Sent before"}</h2><ul></ul></section>${BACK}`;
}

/** Words an app puts after `#text=` fill the box, and wait in this tab while the person signs in. They leave
 *  the address, and are sent only when the person presses Send. */
export const WISH_SCRIPT = String.raw`
(() => {
  const mine = JSON.parse(document.getElementById("state").textContent);
  const KEY = "yoke-wish", MAX = 500;
  const store = (text) => { try { text ? sessionStorage.setItem(KEY, text) : sessionStorage.removeItem(KEY); } catch {} };
  const filled = () => {
    const text = new URLSearchParams(location.hash.slice(1)).get("text");
    const cut = text && Array.from(text).slice(0, MAX).join("");
    if (text !== null) { store(cut); history.replaceState(null, "", location.pathname); }
    try { return sessionStorage.getItem(KEY) || ""; } catch { return cut || ""; }
  };
  const start = filled();
  if (!mine) return;
  store("");
  const form = document.querySelector("form"), box = document.querySelector("textarea"), list = document.querySelector("ul");
  const say = (text) => { document.querySelector('[role="status"]').textContent = text; };
  const WHY = {
    sign_in_required: "You're signed out. Load this page again to sign in.", private_only: "Wishes work only while this is Private.",
    blocked: "You can't send new wishes here.", wishes_off: "This isn't taking new wishes now.", too_many: "That's all you can send here today. Try again tomorrow.",
    full: "There are too many wishes waiting here. Try again later.", paused: "This is paused.",
    // Taken back in another tab, or this was taken down since: then its makers may still have it.
    not_found: "That wish isn't kept here any more, so it can't be taken back.",
  };
  const ask = async (method, path, body) => {
    try {
      const answer = await fetch("/__yoke/wishes" + path, { method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
      if (answer.ok) return null;
      return (await answer.json().catch(() => ({}))).error || "unavailable";
    } catch { return "unavailable"; }
  };
  const made = (tag, text) => { const e = document.createElement(tag); e.textContent = text; return e; };
  const add = (wish, first) => {
    const item = document.createElement("li"), line = document.createElement("div"), back = made("button", "Take it back");
    const when = made("time", "Sent " + new Date(wish.at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }));
    back.type = "button";
    back.addEventListener("click", async () => {
      back.disabled = true;
      const error = await ask("DELETE", "/" + wish.id);
      if (error) { back.disabled = false; say(WHY[error] || "That couldn't be taken back. Try again."); return; }
      item.remove(); list.parentElement.hidden = !list.children.length; say("Taken back.");
      (box || document.querySelector("main a")).focus();
    });
    if (wish.wish) item.append(made("p", wish.wish));
    if (wish.state === "expired") item.append(made("p", "Nobody collected this one in time, so its words are gone."));
    line.append(when, back); item.append(line);
    first ? list.prepend(item) : list.append(item);
    list.parentElement.hidden = false;
  };
  mine.forEach((wish) => add(wish));
  if (!form) return;
  box.value = start;
  addEventListener("hashchange", () => { const text = filled(); store(""); if (text) box.value = text; });
  let tried = null;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const wish = box.value.trim(), button = form.querySelector("button");
    if (!wish || button.disabled) return;
    // The same words sent again after no answer are the same wish.
    if (tried?.wish !== wish) tried = { wish, id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("") };
    button.disabled = true; say("Sending…");
    const error = await ask("POST", "", tried);
    button.disabled = false;
    // The words wait in this tab, as the ones an app puts in the address do.
    if (error === "sign_in_required") store(box.value);
    if (error) { say(WHY[error] || "That couldn't be sent. Try again."); return; }
    add({ id: tried.id, at: Date.now(), wish }, true);
    tried = null; box.value = ""; store(""); say("Sent.");
  });
})();
`;
