// Shared helpers for every AsoPay page.
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const naira = (n) => '₦' + Math.round(Number(n) || 0).toLocaleString('en-NG');
export const initials = (s) => String(s || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
export const firstName = (s) => String(s || '').trim().split(/\s+/)[0];

const ERR = {
  name: 'Enter your full name', phone: 'Enter a working phone number', pick_a_package: 'Pick at least one package', closed: 'Orders are closed for this event',
  title: 'Give the event a name', add_a_package: 'Add at least one package with a price', bank_details: 'Add the bank, a 10-digit account number and the account name',
  pay_mode: 'Turn on at least one way to pay', wrong_key: 'That organiser link is not right', no_event: 'We could not find this event', no_order: 'We could not find this order',
  slow_down: 'Too many tries. Wait a minute and try again', image_too_big: 'That photo is too big', not_an_image: 'That file is not a photo', no_code: 'No order has that pickup code',
  not_paid: 'This order is not fully paid yet', already_collected: 'This order has already been collected', origin: 'Request blocked', paystack_error: 'Payment could not start. Try again',
  address: 'Add your delivery address', no_delivery: 'This event does not offer delivery', delivery_only: 'This event only offers delivery',
  password: 'Choose a password of at least 6 characters', org_phone: 'Add your WhatsApp number so you can log in on any phone',
  account_password: 'This number already has an AsoPay account. Use the same password as before',
  bad_login: 'That number and password do not match', demo_phone: 'That is the demo number. Use your own WhatsApp number', no_account: 'No events for that number yet',
  pickup_or_delivery: 'Turn on pickup, delivery or both', no_instalments: 'Instalments are not available for this order', amount: 'Enter an amount between ₦500 and what you owe',
};
export async function api(path, { method = 'GET', body, key } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['X-Admin-Key'] = key;
  let r;
  try { r = await fetch('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new Error('No internet connection. Try again'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(ERR[j.error] || 'Something went wrong. Try again'); e.code = j.error; e.status = r.status; throw e; }
  return j;
}

export function toast(msg, kind = '') {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg; t.className = 'toast on ' + kind;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = 'toast ' + kind), 3200);
}

export function dateLong(d) {
  if (!d) return '';
  const x = new Date(d + 'T12:00:00');
  return x.toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}
export function daysLeft(d) {
  if (!d) return null;
  return Math.ceil((Date.parse(d + 'T23:59:59') - Date.now()) / 864e5);
}
export function ago(ts) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  const d = Math.floor(s / 86400);
  return d === 1 ? 'yesterday' : d < 7 ? d + ' days ago' : new Date(ts).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });
}
export const when = (ts) => new Date(ts).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

export function waLink(phone, text) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '234' + d.slice(1);
  return `https://wa.me/${d}?text=${encodeURIComponent(text)}`;
}

// colour helpers
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function rgbToHex(r, g, b) { return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join(''); }
export function mix(a, b, t) { const x = hexToRgb(a), y = hexToRgb(b); return rgbToHex(x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t); }
export function lum(h) { const [r, g, b] = hexToRgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
export const onColor = (h) => (lum(h) > 0.45 ? '#1a1410' : '#ffffff');
export function applyTheme(colors) {
  const a = colors?.a || '#0f6b4f', b = colors?.b || '#d4a017';
  const r = document.documentElement.style;
  r.setProperty('--a', a); r.setProperty('--b', b);
  r.setProperty('--a-ink', onColor(a)); r.setProperty('--b-ink', onColor(b));
  r.setProperty('--a-soft', mix(a, '#ffffff', 0.88)); r.setProperty('--b-soft', mix(b, '#ffffff', 0.84));
  r.setProperty('--a-deep', mix(a, '#000000', 0.25));
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = a;
}

// An original ankara-style print, drawn from the event's two colours.
function rng(seed) { let h = 2166136261; for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return () => { h += 0x6D2B79F5; let t = h; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
export function fabricSVG(a = '#0f6b4f', b = '#d4a017', seed = 'aso', { w = 1200, h = 720 } = {}) {
  const R = rng(seed);
  const s = 150 + Math.floor(R() * 4) * 15;
  const light = mix(b, '#ffffff', 0.55), dark = mix(a, '#000000', 0.35), mid = mix(a, b, 0.5);
  const motif = Math.floor(R() * 3);
  const c = s / 2;
  let tile = `<rect width="${s}" height="${s}" fill="${a}"/>`;
  if (motif === 0) {
    tile += `<circle cx="${c}" cy="${c}" r="${s * 0.36}" fill="${b}"/><circle cx="${c}" cy="${c}" r="${s * 0.27}" fill="${dark}"/><circle cx="${c}" cy="${c}" r="${s * 0.2}" fill="${light}"/><circle cx="${c}" cy="${c}" r="${s * 0.11}" fill="${a}"/>`;
    for (let k = 0; k < 12; k++) { const t = (k / 12) * Math.PI * 2; tile += `<circle cx="${c + Math.cos(t) * s * 0.315}" cy="${c + Math.sin(t) * s * 0.315}" r="${s * 0.022}" fill="${light}"/>`; }
    for (const [x, y] of [[0, 0], [s, 0], [0, s], [s, s]]) tile += `<path d="M${x} ${y - s * 0.12}L${x + s * 0.12} ${y}L${x} ${y + s * 0.12}L${x - s * 0.12} ${y}Z" fill="${b}"/><circle cx="${x}" cy="${y}" r="${s * 0.04}" fill="${dark}"/>`;
  } else if (motif === 1) {
    tile += `<path d="M${c} ${s * 0.08}C${s * 0.86} ${s * 0.2} ${s * 0.86} ${s * 0.8} ${c} ${s * 0.92}C${s * 0.14} ${s * 0.8} ${s * 0.14} ${s * 0.2} ${c} ${s * 0.08}Z" fill="${b}"/>`;
    tile += `<path d="M${c} ${s * 0.2}C${s * 0.74} ${s * 0.3} ${s * 0.74} ${s * 0.7} ${c} ${s * 0.8}C${s * 0.26} ${s * 0.7} ${s * 0.26} ${s * 0.3} ${c} ${s * 0.2}Z" fill="${dark}"/>`;
    tile += `<path d="M${c} ${s * 0.22}V${s * 0.78}" stroke="${light}" stroke-width="${s * 0.025}"/>`;
    for (let k = 1; k < 6; k++) tile += `<path d="M${c} ${s * (0.22 + k * 0.09)}l${s * 0.12} -${s * 0.07}M${c} ${s * (0.22 + k * 0.09)}l-${s * 0.12} -${s * 0.07}" stroke="${light}" stroke-width="${s * 0.018}" stroke-linecap="round"/>`;
    for (const [x, y] of [[0, 0], [s, 0], [0, s], [s, s]]) tile += `<circle cx="${x}" cy="${y}" r="${s * 0.16}" fill="${mid}"/><circle cx="${x}" cy="${y}" r="${s * 0.09}" fill="${light}"/>`;
  } else {
    tile += `<path d="M0 ${c}L${c} 0L${s} ${c}L${c} ${s}Z" fill="${b}"/><path d="M${s * 0.16} ${c}L${c} ${s * 0.16}L${s * 0.84} ${c}L${c} ${s * 0.84}Z" fill="${dark}"/>`;
    tile += `<path d="M${s * 0.3} ${c}L${c} ${s * 0.3}L${s * 0.7} ${c}L${c} ${s * 0.7}Z" fill="${light}"/><circle cx="${c}" cy="${c}" r="${s * 0.07}" fill="${a}"/>`;
    for (let k = 0; k < 6; k++) tile += `<rect x="${s * 0.04 + k * s * 0.03}" y="${s * 0.04 + k * s * 0.03}" width="${s * 0.02}" height="${s * 0.02}" fill="${light}" transform="rotate(45 ${c} ${c})"/>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid slice"><defs><pattern id="p" width="${s}" height="${s}" patternUnits="userSpaceOnUse" patternTransform="rotate(${R() > 0.5 ? 0 : 45})">${tile}</pattern>
  <pattern id="weave" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M0 0L6 6M-1 5L1 7M5 -1L7 1" stroke="#000" stroke-opacity=".08" stroke-width="1"/></pattern>
  <linearGradient id="sheen" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".16"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".18"/></linearGradient></defs>
  <rect width="${w}" height="${h}" fill="url(#p)"/><rect width="${w}" height="${h}" fill="url(#weave)"/><rect width="${w}" height="${h}" fill="url(#sheen)"/></svg>`;
}
export const fabricURL = (a, b, seed, opts) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(fabricSVG(a, b, seed, opts));
export const cover = (ev) => ev.image || fabricURL(ev.colors.a, ev.colors.b, ev.slug);

// shrink a photo before upload
export function shrinkImage(file, max = 1400, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => reject(new Error('That file is not a photo'));
    img.src = URL.createObjectURL(file);
  });
}

// bottom sheet
export function sheet(title, body, foot = '') {
  let s = $('#sheet');
  if (!s) {
    document.body.insertAdjacentHTML('beforeend', `<div class="scrim" id="scrim"></div><div class="sheet" id="sheet" role="dialog" aria-modal="true"><div class="grab"></div><div class="sh"><h3 id="sheetTitle"></h3><button class="x" id="sheetX" aria-label="Close">✕</button></div><div class="sb" id="sheetBody"></div><div class="sf" id="sheetFoot"></div></div>`);
    s = $('#sheet');
    $('#scrim').onclick = closeSheet; $('#sheetX').onclick = closeSheet;
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
  }
  $('#sheetTitle').textContent = title;
  $('#sheetBody').innerHTML = body;
  $('#sheetFoot').innerHTML = foot;
  $('#sheetFoot').style.display = foot ? '' : 'none';
  requestAnimationFrame(() => { s.classList.add('on'); $('#scrim').classList.add('on'); });
  sheet.onclose = null;
  return s;
}
export function closeSheet() {
  $('#sheet')?.classList.remove('on'); $('#scrim')?.classList.remove('on');
  const f = sheet.onclose; sheet.onclose = null; if (f) f();
}

export function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.append(s); });
}
export async function qrSVG(text, cell = 6) {
  if (!window.qrcode) await loadScript('https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js');
  const q = window.qrcode(0, 'M'); q.addData(text); q.make();
  return q.createSvgTag({ cellSize: cell, margin: 2, scalable: true });
}
