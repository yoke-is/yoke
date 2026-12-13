import './visualPrototype.css';

const app = document.querySelector<HTMLDivElement>('#app')!;
const image = (label: string, shade: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300" viewBox="0 0 600 300"><rect width="600" height="300" fill="${shade}"/><rect x="40" y="40" width="520" height="220" rx="6" fill="#faf9f5"/><text x="70" y="95" fill="#15140f" font-family="sans-serif" font-size="22">${label}</text><rect x="70" y="125" width="200" height="12" fill="#d4d1c8"/><rect x="70" y="150" width="300" height="12" fill="#d4d1c8"/><rect x="70" y="190" width="110" height="34" rx="4" fill="#ffb200"/></svg>`)}`;
const options = ['A · Quiet', 'B · Editorial', 'C · Compact'];
const pageImage = image('Make room for the work.', '#e7e4dc');
const images = options.map((label, i) => image(label, ['#e7e4dc', '#deded4', '#d5dce0'][i]));
app.className = 'visual-prototype';
app.innerHTML = `<header><strong>Yoke</strong><span>Studio / Website</span><small>Design study · local demo only</small></header>
<main><section class="vp-chat" aria-label="Conversation"><div class="vp-heading"><h1>Website, together</h1><span>Alex + Agent</span></div>
<article><small>Agent · just now</small><p>Three directions. I recommend A.</p><div class="vp-options">${options.map((label, i) => `<button data-image="${i}"><img src="${images[i]}" alt="${label} website option"><span>${label}</span></button>`).join('')}</div></article>
<article><small>Agent</small><p>A is ready to try.</p><div class="vp-page"><div class="vp-toolbar"><span>Local demo · live</span><button data-refresh>Reload</button><button data-expand>Expand</button></div><iframe title="Live website preview" sandbox="allow-scripts" src="/dev/visualPrototypePage.html"></iframe></div></article>
<article class="vp-sketch"><small>You · sketch a change</small><div class="vp-toolbar"><span>Draw where words get in the way</span><button data-undo>Undo stroke</button><button data-clear>Clear</button></div><canvas width="900" height="210" aria-label="Draw feedback with a pointer"></canvas><div class="vp-toolbar"><label>Note <input aria-label="Sketch note" placeholder="Move the title here…"></label><button data-share>Attach sketch</button></div><p role="status" class="vp-status">Draft · stays here until attached</p></article>
</section><aside aria-label="Task"><small>Task · Website</small><h2>Choose the landing page</h2><p>Review the page and mark what to change.</p><h3>Media <span data-count>4</span></h3><div class="vp-media"><button data-expand><img src="${pageImage}" alt=""><span>Page · Local demo</span></button>${options.map((label,i)=>`<button data-image="${i}"><img src="${images[i]}" alt="${label}"><span>${label}</span></button>`).join('')}</div><h3>Mentioned in chat</h3><a href="#vp-source">Alex + Agent · Three directions</a><p><small>Images and page linked from this conversation.</small></p></aside></main><dialog aria-label="Media viewer"><div class="vp-toolbar"><strong data-title>Preview</strong><button data-close>Close</button></div><div data-viewer></div></dialog>`;
app.querySelector('article')!.id = 'vp-source';
const dialog = app.querySelector('dialog')!;
const viewer = app.querySelector<HTMLDivElement>('[data-viewer]')!;
function openPage() {
  viewer.innerHTML = '<iframe title="Expanded live website" sandbox="allow-scripts" src="/dev/visualPrototypePage.html"></iframe>';
  app.querySelector('[data-title]')!.textContent = 'Local demo · live page';
  dialog.showModal();
}
app.querySelectorAll<HTMLElement>('[data-expand]').forEach(b => b.onclick = openPage);
app.querySelectorAll<HTMLElement>('[data-image]').forEach(b => b.onclick = () => {
  const i = Number(b.dataset.image);
  viewer.innerHTML = `<img src="${images[i]}" alt="${options[i]} enlarged">`;
  app.querySelector('[data-title]')!.textContent = `${options[i]} · image`;
  dialog.showModal();
});
app.querySelector<HTMLElement>('[data-close]')!.onclick = () => dialog.close();
app.querySelector<HTMLElement>('[data-refresh]')!.onclick = () => {
  const frame = app.querySelector<HTMLIFrameElement>('.vp-page iframe')!;
  frame.src = '/dev/visualPrototypePage.html';
};
const canvas = app.querySelector('canvas')!;
const ctx = canvas.getContext('2d')!;
type Point = [number, number];
let strokes: Point[][] = [];
let active: Point[] | null = null;
function paint() {
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.strokeStyle = '#15140f'; ctx.lineWidth = 3; ctx.lineCap = 'round';
  for (const stroke of strokes) {
    if (stroke.length === 1) { ctx.beginPath(); ctx.arc(stroke[0][0], stroke[0][1], 1.5, 0, Math.PI * 2); ctx.fillStyle = '#15140f'; ctx.fill(); continue; }
    ctx.beginPath(); stroke.forEach(([x,y], i) => i ? ctx.lineTo(x,y) : ctx.moveTo(x,y)); ctx.stroke();
  }
}
canvas.onpointerdown = e => {
  if (e.button !== 0 || active) return;
  app.querySelector('.vp-status')!.textContent = 'Draft · stays here until attached';
  active = []; strokes.push(active); canvas.setPointerCapture(e.pointerId);
  addPoint(e);
};
function addPoint(e: PointerEvent) {
  if (!active) return;
  const r = canvas.getBoundingClientRect();
  active.push([(e.clientX-r.left)*canvas.width/r.width, (e.clientY-r.top)*canvas.height/r.height]); paint();
}
canvas.onpointermove = addPoint;
canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = () => { active = null; };
app.querySelector<HTMLElement>('[data-undo]')!.onclick = () => { active = null; strokes.pop(); paint(); };
app.querySelector<HTMLElement>('[data-clear]')!.onclick = () => { active = null; strokes = []; paint(); };
app.querySelector<HTMLElement>('[data-share]')!.onclick = () => {
  const status = app.querySelector<HTMLElement>('.vp-status')!;
  if (!strokes.length) { status.textContent = 'Draw a stroke before attaching.'; return; }
  const url = canvas.toDataURL();
  const note = app.querySelector<HTMLInputElement>('input[aria-label="Sketch note"]')!.value || 'Sketch feedback';
  const message = document.createElement('article');
  const caption = document.createElement('p'); caption.textContent = `You · ${note}`;
  const img = document.createElement('img'); img.src = url; img.alt = note; img.className = 'vp-attached';
  message.append(caption, img); app.querySelector('.vp-sketch')!.before(message);
  const thumb = document.createElement('button');
  const small = img.cloneNode() as HTMLImageElement; small.className = '';
  const label = document.createElement('span'); label.textContent = 'Sketch · You'; thumb.append(small, label);
  thumb.onclick = () => { viewer.replaceChildren(img.cloneNode()); app.querySelector('[data-title]')!.textContent = note; dialog.showModal(); };
  app.querySelector('.vp-media')!.append(thumb);
  app.querySelector('[data-count]')!.textContent = String(app.querySelectorAll('.vp-media button').length);
  active = null; strokes = []; paint(); app.querySelector<HTMLInputElement>('input[aria-label="Sketch note"]')!.value = '';
  status.textContent = 'Attached to conversation and task · local demo only';
};

paint();
app.querySelector('[data-count]')!.textContent = String(app.querySelectorAll('.vp-media button').length);
