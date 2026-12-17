// AsoPay server: collect aso-ebi money, track who paid, hand over fabric with pickup codes.
// Plain Node (>=20), no dependencies. Data lives in ./data as one JSON file per event.
//   node server.js                       -> http://localhost:5330
// Env (optional, or put them in .env.local):
//   PAYSTACK_SECRET_KEY  sk_test_... / sk_live_...  (without it, guests use a clearly-labelled demo payment)
//   PUBLIC_URL           https://asopay.example     (used for Paystack callback links)
//   ALLOWED_ORIGINS      comma list of extra origins allowed to POST (when the pages are hosted elsewhere)
//   RECEIPT_EMAIL        email Paystack sends receipts to (guests are not asked for email)
//   PORT, HOST, DATA_DIR
import http from 'node:http';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
try {
  for (const line of readFileSync(path.join(ROOT, '.env.local'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PUB = path.join(ROOT, 'public');
// On Vercel the code folder is read-only, so data goes to /tmp (temporary: the demo event re-seeds itself on a cold start).
const DATA = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/asopay-data' : path.join(ROOT, 'data'));
const PORT = Number(process.env.PORT) || 5330;
const HOST = process.env.HOST || '127.0.0.1';
const PSK = process.env.PAYSTACK_SECRET_KEY || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const DEMO_SLUG = 'tola-and-dami';
const DEMO_KEY = 'demo-2026';
const DEMO_PHONE = '2348030000000', DEMO_PW = 'demo2026'; // demo organiser log in: 0803 000 0000 / demo2026

for (const d of ['events', 'images', 'proofs', 'accounts']) await fs.mkdir(path.join(DATA, d), { recursive: true });

// ---------------- small helpers ----------------
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rid = (n = 8, abc = ABC) => { const b = crypto.randomBytes(n); let s = ''; for (let i = 0; i < n; i++) s += abc[b[i] % abc.length]; return s; };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const now = () => Date.now();
const str = (v, max = 120) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const int = (v, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null; };
const phone = (v) => str(v, 20).replace(/[^\d+]/g, '');
const color = (v, d) => (/^#[0-9a-f]{6}$/i.test(String(v)) ? String(v).toLowerCase() : d);
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
async function readBody(req, limit) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('too_big'), { code: 413 }); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
async function json(req, limit = 64 * 1024) {
  const raw = await readBody(req, limit);
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('bad_json'), { code: 400 }); }
}
const fail = (code, msg) => Object.assign(new Error(msg), { code });

// rate limits (memory)
const hits = new Map();
function limited(ip, bucket, max, windowMs) {
  const k = bucket + '|' + ip, t = now();
  const arr = (hits.get(k) || []).filter((x) => t - x < windowMs);
  arr.push(t); hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => { const t = now(); for (const [k, a] of hits) if (!a.some((x) => t - x < 3600e3)) hits.delete(k); }, 600e3).unref();
const clientIp = (req) => String(req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// images from data URLs
function decodeImage(dataUrl, maxBytes) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > maxBytes) throw fail(413, 'image_too_big');
  const sig = buf.subarray(0, 12).toString('hex');
  const ok = (m[1] === 'jpeg' && sig.startsWith('ffd8ff')) || (m[1] === 'png' && sig.startsWith('89504e47')) || (m[1] === 'webp' && sig.startsWith('52494646') && buf.subarray(8, 12).toString() === 'WEBP');
  if (!ok) throw fail(400, 'not_an_image');
  return { buf, ext: m[1] === 'jpeg' ? 'jpg' : m[1] };
}

// ---------------- storage ----------------
const cache = new Map();
const locks = new Map();
const evFile = (slug) => path.join(DATA, 'events', slug + '.json');
const validSlug = (s) => /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/.test(String(s));
async function getEvent(slug) {
  if (!validSlug(slug)) return null;
  if (cache.has(slug)) return cache.get(slug);
  try { const ev = JSON.parse(await fs.readFile(evFile(slug), 'utf8')); cache.set(slug, ev); return ev; } catch { return null; }
}
async function saveEvent(ev) {
  const f = evFile(ev.slug), tmp = `${f}.${rid(6)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(ev));
  await fs.rename(tmp, f);
  cache.set(ev.slug, ev);
}
function locked(slug, fn) {
  const prev = locks.get(slug) || Promise.resolve();
  const p = prev.then(fn, fn);
  locks.set(slug, p.catch(() => {}));
  return p;
}
async function mutate(slug, fn) {
  return locked(slug, async () => {
    const ev = await getEvent(slug);
    if (!ev) throw fail(404, 'no_event');
    const out = await fn(ev);
    ev.updatedAt = now();
    await saveEvent(ev);
    return out;
  });
}

// ---------------- money logic ----------------
const paidOf = (o) => o.payments.reduce((s, p) => s + p.amount, 0);
function statusOf(o) {
  const paid = paidOf(o);
  if (paid >= o.amount) return 'paid';
  if (o.claims.some((c) => c.state === 'pending')) return 'awaiting';
  if (paid > 0) return 'part';
  return 'unpaid';
}
function cleanPackages(list) {
  if (!Array.isArray(list)) throw fail(400, 'packages');
  const out = list.slice(0, 8).map((p) => ({
    id: str(p.id, 12) || rid(5),
    name: str(p.name, 50),
    price: int(p.price, 0, 50_000_000),
    yards: p.yards === '' || p.yards == null ? null : int(p.yards, 0, 100),
    desc: str(p.desc, 90),
  })).filter((p) => p.name && p.price != null && p.price > 0);
  if (!out.length) throw fail(400, 'add_a_package');
  return out;
}
function publicEvent(ev) {
  const paid = ev.orders.filter((o) => statusOf(o) === 'paid');
  const recent = [...paid].sort((a, b) => (b.paidAt || 0) - (a.paidAt || 0)).slice(0, 6)
    .map((o) => ({ name: shortName(o.name), at: o.paidAt || o.createdAt }));
  return {
    slug: ev.slug, title: ev.title, hosts: ev.hosts, date: ev.date, deadline: ev.deadline, venue: ev.venue, pickup: ev.pickup,
    colors: ev.colors, image: ev.image ? `/api/events/${ev.slug}/image?v=${ev.image.v}` : null, packages: ev.packages,
    bank: ev.payModes.transfer ? ev.bank : null, organiser: ev.organiser, closed: !!ev.closed || (ev.deadline && Date.parse(ev.deadline + 'T23:59:59') < now()),
    stats: { paid: paid.length, orders: ev.orders.length }, recent,
    pay: { paystack: !!PSK && ev.payModes.online, test: !PSK && ev.payModes.online, testKey: PSK.startsWith('sk_test_'), transfer: !!ev.payModes.transfer },
    instal: instalOf(ev),
    delivery: deliveryOf(ev),
    demo: ev.slug === DEMO_SLUG,
  };
}
const shortName = (n) => { const p = String(n).trim().split(/\s+/); return p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]; };
function orderView(ev, o, admin = false) {
  const v = {
    id: o.id, name: o.name, phone: o.phone, note: o.note, items: o.items, amount: o.amount, paid: paidOf(o), status: statusOf(o),
    payments: o.payments.map((p) => ({ amount: p.amount, method: p.method, at: p.at })),
    claims: o.claims.map((c) => ({ id: c.id, amount: c.amount, note: c.note, state: c.state, at: c.at, proof: admin && c.proof ? c.proof : null })),
    code: o.code, collectedAt: o.collectedAt || null, createdAt: o.createdAt, paidAt: o.paidAt || null,
    plan: planView(o),
    fulfil: o.fulfil || 'pickup', address: o.address || '', deliveryFee: o.deliveryFee || 0,
  };
  if (admin) v.token = o.token;
  return v;
}
// ---------------- pickup / doorstep delivery ----------------
// Old events only had a pickup place, so they default to pickup only.
const deliveryOf = (ev) => ({ pickup: ev.delivery?.pickup !== false, door: !!ev.delivery?.door, fee: ev.delivery?.fee || 0, note: ev.delivery?.note || '' });
function cleanDelivery(d, prev = {}) {
  const out = { pickup: d?.pickup !== false, door: !!d?.door, fee: int(d?.fee ?? prev.fee ?? 0, 0, 200_000) ?? 0, note: str(d?.note ?? prev.note ?? '', 120) };
  if (!out.pickup && !out.door) throw fail(400, 'pickup_or_delivery');
  return out;
}

// ---------------- instalments ----------------
// A plan splits the order into 2–4 parts. Part 1 is due the day you order, the last part on the
// event's closing date (or 6 weeks out if it has none); the parts in between are spread evenly.
const DAY = 864e5;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const instalOf = (ev) => ({ on: ev.instal?.on !== false, max: ev.instal?.max || 3 });
function makePlan(ev, amount, parts, start = now()) {
  const n = int(parts, 1, instalOf(ev).max);
  if (!instalOf(ev).on || !n || n < 2 || amount < n * 1000) return null;
  const s = Date.parse(isoDay(start));
  const deadline = ev.deadline ? Date.parse(ev.deadline) : NaN;
  const end = Number.isFinite(deadline) ? deadline : s + 42 * DAY;
  const step = Math.floor((end - s) / DAY / (n - 1));
  if (step < 1) return null; // too close to the deadline to split
  const base = Math.floor(amount / n / 100) * 100;
  return { parts: Array.from({ length: n }, (_, i) => ({ amount: i === 0 ? amount - base * (n - 1) : base, by: isoDay(i === n - 1 ? end : s + i * step * DAY) })) };
}
function planView(o) {
  if (!o.plan) return null;
  const paid = paidOf(o), today = isoDay(now());
  let cum = 0, next = null;
  const parts = o.plan.parts.map((p, i) => {
    cum += p.amount;
    const done = paid >= cum;
    if (!done && !next) next = { i, amount: Math.min(cum - paid, o.amount - paid), by: p.by, late: p.by < today };
    return { amount: p.amount, by: p.by, done };
  });
  return { parts, next, done: parts.filter((p) => p.done).length };
}
function addPayment(o, p) {
  if (p.ref && o.payments.some((x) => x.ref === p.ref)) return false;
  o.payments.push({ ...p, at: p.at || now() });
  if (!o.paidAt && paidOf(o) >= o.amount) o.paidAt = now();
  return true;
}

// ---------------- Paystack ----------------
async function paystack(p, opts = {}) {
  const r = await fetch('https://api.paystack.co' + p, { ...opts, headers: { Authorization: `Bearer ${PSK}`, 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) throw fail(502, j.message || 'paystack_error');
  return j.data;
}
async function settle(slug, ref) {
  if (!PSK || !/^[A-Za-z0-9._=-]{6,100}$/.test(ref)) return null;
  const d = await paystack('/transaction/verify/' + encodeURIComponent(ref));
  if (d.status !== 'success' || d.currency !== 'NGN') return { ok: false, status: d.status };
  const meta = typeof d.metadata === 'string' ? JSON.parse(d.metadata || '{}') : d.metadata || {};
  const evSlug = meta.slug || slug;
  return mutate(evSlug, (ev) => {
    const o = ev.orders.find((x) => x.id === meta.order || x.pending?.some((p) => p.ref === ref));
    if (!o) throw fail(404, 'no_order');
    addPayment(o, { ref, amount: Math.round(d.amount / 100), method: 'paystack', channel: d.channel });
    o.pending = (o.pending || []).filter((p) => p.ref !== ref);
    return { ok: true, order: orderView(ev, o) };
  });
}

// ---------------- auth for organisers ----------------
async function adminEvent(req, slug, keyParam) {
  const ev = await getEvent(slug);
  if (!ev) throw fail(404, 'no_event');
  const key = req.headers['x-admin-key'] || keyParam || '';
  if (!key || !safeEq(sha(key), ev.adminHash)) throw fail(401, 'wrong_key');
  return ev;
}

// organiser accounts: WhatsApp number + password -> the events they created
// 0803 123 4567, 803..., +234 803... all become 2348031234567
function normPhone(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '0') d = '234' + d.slice(1);
  else if (d.length === 10 && /^[789]/.test(d)) d = '234' + d;
  return d.length >= 10 && d.length <= 15 ? d : '';
}
const acctFile = (ph) => path.join(DATA, 'accounts', sha('acct:' + ph).slice(0, 40) + '.json');
async function getAccount(ph) { try { return JSON.parse(await fs.readFile(acctFile(ph), 'utf8')); } catch { return null; } }
async function saveAccount(a) { const f = acctFile(a.phone), tmp = `${f}.${rid(6)}.tmp`; await fs.writeFile(tmp, JSON.stringify(a)); await fs.rename(tmp, f); }
const pwHash = (pw, salt) => new Promise((ok, no) => crypto.scrypt(String(pw), salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? no(e) : ok(k.toString('hex')))));
async function pwOk(a, pw) { return safeEq(await pwHash(pw, a.salt), a.hash); }

// ---------------- demo event ----------------
const NAMES = ['Bisi Adeyemi', 'Chioma Okafor', 'Funke Bello', 'Tolu Ajayi', 'Ngozi Eze', 'Kemi Ogunleye', 'Yetunde Bakare', 'Amaka Nwosu', 'Halima Sule', 'Sade Oyelaran',
  'Ifeoma Obi', 'Ronke Alabi', 'Zainab Musa', 'Titi Fashola', 'Ada Umeh', 'Bukola Adebayo', 'Joy Etim', 'Grace Okon', 'Lola Akande', 'Nkechi Ibe',
  'Femi Adeleke', 'Seun Oladipo', 'Emeka Nnamdi', 'Tunde Bakre', 'Dayo Coker', 'Uche Obiora', 'Ayo Lawal', 'Kunle Ojo', 'Moji Olaniyan', 'Esther Danjuma',
  'Bola Ige', 'Ruth Adamu', 'Peace Akpan', 'Shola Ogun', 'Mary Ekanem', 'Wale Adisa', 'Yemisi Oke', 'Toyin Shittu'];
async function seedDemo() {
  const t = now(), DAY = 864e5;
  const d = (n) => new Date(t + n * DAY).toISOString().slice(0, 10);
  const ev = {
    slug: DEMO_SLUG, adminHash: sha(DEMO_KEY), createdAt: t - 12 * DAY, updatedAt: t,
    title: "Tola & Dami's Wedding", hosts: 'Tola & Dami', date: d(19), deadline: d(5), venue: 'Eko Hotel, Victoria Island, Lagos',
    pickup: 'Bisola’s shop, 14 Allen Avenue, Ikeja · from 10am', colors: { a: '#0f6b4f', b: '#d4a017' }, image: null,
    packages: [
      { id: 'fab', name: 'Fabric only', price: 25000, yards: 5, desc: '5 yards of the ankara' },
      { id: 'gele', name: 'Fabric + Gele', price: 40000, yards: 5, desc: '5 yards + matching gele' },
      { id: 'cap', name: 'Fila (cap) for men', price: 8000, yards: null, desc: 'Matching cap' },
    ],
    bank: { bank: 'GTBank', number: '0123456789', name: 'Bisola Adeyemi' },
    payModes: { online: true, transfer: true },
    organiser: { name: 'Bisola', phone: '08030000000' },
    delivery: { pickup: true, door: true, fee: 2500, note: 'Lagos only · within 3 days of full payment' },
    closed: false, orders: [],
  };
  const ADDR = ['12 Admiralty Way, Lekki Phase 1', '4 Bode Thomas Street, Surulere', '27 Adeniyi Jones Avenue, Ikeja', '9 Ogudu Road, Ojota', '15 Akin Adesola Street, Victoria Island', '3 Fola Agoro Street, Yaba', '41 Isaac John Street, GRA Ikeja', '8 Ajose Adeogun Street, VI'];
  const pk = Object.fromEntries(ev.packages.map((p) => [p.id, p]));
  NAMES.forEach((name, i) => {
    const pid = i % 7 === 3 || i >= 20 && i % 3 === 0 ? 'cap' : i % 3 === 0 ? 'fab' : 'gele';
    const qty = i % 11 === 5 ? 2 : 1;
    const p = pk[pid];
    const created = t - (11 - (i % 11)) * DAY - (i * 37 % 600) * 6e4;
    const o = {
      id: rid(8), token: rid(16), code: rid(6), name, phone: '080' + String(31000000 + i * 7919).slice(0, 8), note: pid === 'cap' && i % 2 ? 'Size L' : '',
      items: [{ packageId: pid, name: p.name, price: p.price, yards: p.yards, qty }], amount: p.price * qty,
      payments: [], claims: [], pending: [], createdAt: created, fulfil: 'pickup', address: '', deliveryFee: 0,
    };
    if (i % 4 === 1) { o.fulfil = 'door'; o.address = ADDR[(i >> 2) % ADDR.length]; o.deliveryFee = ev.delivery.fee; o.amount += o.deliveryFee; }
    const roll = i % 10;
    if (roll <= 5) addPayment(o, { ref: 'demo-' + o.id, amount: o.amount, method: i % 4 ? 'paystack' : 'transfer', at: created + 36e5 });
    else if (roll === 6 || (roll === 9 && i < 30)) {
      // instalment guests: part 1 paid, the rest on a plan (some parts already late)
      const start = i === 19 ? t - 10 * DAY : created; // one guest who started early and missed part 2
      o.createdAt = start;
      o.plan = makePlan(ev, o.amount, roll === 6 ? 2 : 3, start);
      if (o.plan) addPayment(o, { ref: 'demo-' + o.id, amount: o.plan.parts[0].amount, method: i % 2 ? 'paystack' : 'transfer', at: start + 36e5 });
    }
    else if (roll === 7) o.claims.push({ id: rid(6), amount: o.amount, note: 'Sent from Opay, narration: ' + name.split(' ')[0], proof: null, state: 'pending', at: created + 2 * 36e5 });
    if (o.paidAt) o.paidAt = created + 36e5;
    if (roll <= 2 && i < 18) o.collectedAt = created + 2 * DAY;
    ev.orders.push(o);
  });
  await locked(DEMO_SLUG, () => saveEvent(ev));
  return ev;
}
if (!(await getEvent(DEMO_SLUG))) await seedDemo();

// ---------------- routes ----------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const PAGES = [[/^\/$/, 'index.html'], [/^\/e\/[a-z0-9-]+\/?$/, 'e.html'], [/^\/o\/[a-z0-9-]+\/[A-Z0-9]+\/?$/, 'o.html'], [/^\/a\/[a-z0-9-]+\/?$/, 'admin.html']];

async function serveStatic(req, res, pathname) {
  const page = PAGES.find(([re]) => re.test(pathname));
  const rel = page ? page[1] : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB)) { res.writeHead(404); return res.end(); }
  try {
    let data = await fs.readFile(file);
    if (page && page[1] === 'e.html') data = await withPreview(req, data, pathname.split('/')[2]);
    if (page && page[1] === 'index.html') data = Buffer.from(data.toString('utf8').replace('content="/og.png"', `content="${escHtml(siteOrigin(req))}/og.png"`));
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': page || /\.(html|js|css)$/.test(file) ? 'no-cache' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    res.end(data);
  } catch { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); }
}

// Link previews for WhatsApp / X: put the event's name, prices and fabric in the guest page's meta tags.
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function withPreview(req, buf, slug) {
  const ev = await getEvent(slug).catch(() => null);
  if (!ev) return buf;
  const base = siteOrigin(req);
  const low = Math.min(...ev.packages.map(p => p.price));
  const title = `Aso-ebi for ${ev.title}`;
  const desc = `Pick your package and pay, from ₦${low.toLocaleString('en-NG')}. You get a pickup code once you've paid.`;
  const img = ev.image ? `${base}/api/events/${ev.slug}/image?v=${ev.image.v}` : `${base}/og.png`;
  const tags = `<title>${escHtml(title)} · AsoPay</title>
<meta name="description" content="${escHtml(desc)}">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(desc)}">
<meta property="og:image" content="${escHtml(img)}">
<meta name="twitter:card" content="summary_large_image">`;
  return Buffer.from(buf.toString('utf8').replace('<title>Aso-ebi · AsoPay</title>', tags));
}

function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try {
    const u = new URL(o);
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return u.host === host || ALLOWED.includes(u.origin);
  } catch { return false; }
}
function siteOrigin(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}

async function api(req, res, url) {
  const p = url.pathname.replace(/^\/api/, '');
  const m = (re) => p.match(re);
  const ip = clientIp(req);
  const method = req.method;
  if (limited(ip, 'all', 600, 60e3)) throw fail(429, 'slow_down');
  if (method === 'POST' && p !== '/pay/webhook' && !originOk(req)) throw fail(403, 'origin');
  let r;

  if (p === '/config' && method === 'GET') return send(res, 200, { paystack: !!PSK, testKey: PSK.startsWith('sk_test_'), demo: { slug: DEMO_SLUG, key: DEMO_KEY } });

  // create event
  if (p === '/events' && method === 'POST') {
    if (limited(ip, 'create', 12, 3600e3)) throw fail(429, 'slow_down');
    const b = await json(req, 2.5 * 1024 * 1024);
    const title = str(b.title, 70);
    if (title.length < 3) throw fail(400, 'title');
    const packages = cleanPackages(b.packages);
    // short links: about 20 letters of the name (cut at a word) + 4 random letters
    const words = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const base = (words.length > 20 ? words.slice(0, 21).replace(/-[^-]*$/, '') || words.slice(0, 20) : words) || 'event';
    let slug = `${base}-${rid(4, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
    while (await getEvent(slug)) slug = `${base}-${rid(4, 'abcdefghjkmnpqrstuvwxyz23456789')}`;
    const key = rid(10, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'); // 55^10 ≈ 2.5e17, admin logins are rate-limited
    const ev = {
      slug, adminHash: sha(key), createdAt: now(), updatedAt: now(),
      title, hosts: str(b.hosts, 60), date: str(b.date, 10), deadline: str(b.deadline, 10), venue: str(b.venue, 90), pickup: str(b.pickup, 120),
      colors: { a: color(b.colors?.a, '#0f6b4f'), b: color(b.colors?.b, '#d4a017') }, image: null, packages,
      bank: { bank: str(b.bank?.bank, 40), number: str(b.bank?.number, 12).replace(/\D/g, ''), name: str(b.bank?.name, 60) },
      payModes: { online: b.payModes?.online !== false, transfer: !!b.payModes?.transfer },
      organiser: { name: str(b.organiser?.name, 40), phone: phone(b.organiser?.phone) },
      closed: false, orders: [],
      delivery: cleanDelivery(b.delivery),
    };
    if (ev.payModes.transfer && !(ev.bank.number.length === 10 && ev.bank.bank && ev.bank.name)) throw fail(400, 'bank_details');
    if (!ev.payModes.online && !ev.payModes.transfer) throw fail(400, 'pay_mode');
    // a password links the event to the organiser's number so they can log in anywhere
    const pw = b.password == null ? null : String(b.password);
    const ph = normPhone(b.organiser?.phone);
    if (pw != null) {
      if (pw.length < 6 || pw.length > 72) throw fail(400, 'password');
      if (!ph) throw fail(400, 'org_phone');
      if (ph === DEMO_PHONE) throw fail(400, 'demo_phone');
    }
    const img = decodeImage(b.image, 1.6 * 1024 * 1024);
    const make = async () => {
      if (img) { await fs.writeFile(path.join(DATA, 'images', `${slug}.${img.ext}`), img.buf); ev.image = { ext: img.ext, v: rid(4) }; }
      await locked(slug, () => saveEvent(ev));
    };
    if (pw == null) { await make(); return send(res, 201, { slug, key }); }
    if (limited(ph, 'acct', 20, 3600e3)) throw fail(429, 'slow_down');
    const out = await locked('acct:' + ph, async () => {
      let a = await getAccount(ph);
      if (a && !(await pwOk(a, pw))) throw fail(409, 'account_password');
      if (!a) { const salt = rid(16); a = { phone: ph, name: ev.organiser.name, salt, hash: await pwHash(pw, salt), createdAt: now(), events: [] }; }
      await make();
      a.events.push({ slug, key, at: now() });
      if (ev.organiser.name) a.name = ev.organiser.name;
      await saveAccount(a);
      return { slug, key, account: true, events: a.events.length };
    });
    return send(res, 201, out);
  }

  // organiser log in: number + password -> every event on the account, with its organiser key
  if (p === '/login' && method === 'POST') {
    const b = await json(req, 4096);
    const ph = normPhone(b.phone), pw = String(b.password ?? '');
    if (limited(ip, 'login', 60, 600e3)) throw fail(429, 'slow_down');
    if (!ph) throw fail(400, 'phone');
    if (ph === DEMO_PHONE) { // shared demo account: never locked by the per-number limit
      if (pw !== DEMO_PW) throw fail(401, 'bad_login');
      const ev = await getEvent(DEMO_SLUG);
      return send(res, 200, { name: 'Bisola', demo: true, events: [{ slug: DEMO_SLUG, key: DEMO_KEY, title: ev.title, date: ev.date, createdAt: ev.createdAt }] });
    }
    if (limited(ph, 'loginph', 10, 3600e3)) throw fail(429, 'slow_down');
    const a = await getAccount(ph);
    if (!a) { await pwHash(pw, 'x'.repeat(16)); throw fail(401, 'bad_login'); } // same time either way
    if (!(await pwOk(a, pw))) throw fail(401, 'bad_login');
    const events = [];
    for (const x of a.events) {
      const ev = await getEvent(x.slug);
      if (ev && safeEq(sha(x.key), ev.adminHash)) events.push({ slug: x.slug, key: x.key, title: ev.title, date: ev.date, createdAt: ev.createdAt });
    }
    events.sort((x, y) => y.createdAt - x.createdAt);
    return send(res, 200, { name: a.name || '', events });
  }

  // public event
  if ((r = m(/^\/events\/([a-z0-9-]+)$/)) && method === 'GET') {
    const ev = await getEvent(r[1]);
    if (!ev) throw fail(404, 'no_event');
    return send(res, 200, publicEvent(ev));
  }
  if ((r = m(/^\/events\/([a-z0-9-]+)\/image$/)) && method === 'GET') {
    const ev = await getEvent(r[1]);
    if (!ev?.image) throw fail(404, 'no_image');
    const data = await fs.readFile(path.join(DATA, 'images', `${ev.slug}.${ev.image.ext}`));
    res.writeHead(200, { 'Content-Type': TYPES['.' + ev.image.ext], 'Cache-Control': 'public, max-age=604800, immutable' });
    return res.end(data);
  }

  // guest places an order
  if ((r = m(/^\/events\/([a-z0-9-]+)\/orders$/)) && method === 'POST') {
    if (limited(ip, 'order', 40, 600e3)) throw fail(429, 'slow_down');
    const b = await json(req);
    const name = str(b.name, 60), ph = phone(b.phone);
    if (name.length < 2) throw fail(400, 'name');
    if (ph.replace(/\D/g, '').length < 10) throw fail(400, 'phone');
    const out = await mutate(r[1], (ev) => {
      if (publicEvent(ev).closed) throw fail(409, 'closed');
      const items = (Array.isArray(b.items) ? b.items : []).map((it) => {
        const pk = ev.packages.find((x) => x.id === it.packageId);
        const qty = int(it.qty, 0, 20);
        return pk && qty ? { packageId: pk.id, name: pk.name, price: pk.price, yards: pk.yards, qty } : null;
      }).filter(Boolean);
      if (!items.length) throw fail(400, 'pick_a_package');
      if (ev.orders.length >= 2000) throw fail(409, 'full');
      let code = rid(6);
      while (ev.orders.some((o) => o.code === code)) code = rid(6);
      const dv = deliveryOf(ev);
      const fulfil = b.fulfil === 'door' ? 'door' : b.fulfil === 'pickup' ? 'pickup' : dv.pickup ? 'pickup' : 'door';
      if (fulfil === 'door' && !dv.door) throw fail(400, 'no_delivery');
      if (fulfil === 'pickup' && !dv.pickup) throw fail(400, 'delivery_only');
      const address = fulfil === 'door' ? str(b.address, 160) : '';
      if (fulfil === 'door' && address.length < 8) throw fail(400, 'address');
      const deliveryFee = fulfil === 'door' ? dv.fee : 0;
      const o = { id: rid(8), token: rid(16), code, name, phone: ph, note: str(b.note, 120), items, amount: items.reduce((s, x) => s + x.price * x.qty, 0) + deliveryFee, fulfil, address, deliveryFee, payments: [], claims: [], pending: [], createdAt: now() };
      if (b.parts > 1) { o.plan = makePlan(ev, o.amount, b.parts); if (!o.plan) throw fail(400, 'no_instalments'); }
      ev.orders.push(o);
      return { id: o.id, token: o.token, amount: o.amount, plan: planView(o) };
    });
    return send(res, 201, out);
  }

  // guest views their order
  if ((r = m(/^\/orders\/([a-z0-9-]+)\/([A-Z0-9]+)$/)) && method === 'GET') {
    const ev = await getEvent(r[1]);
    const o = ev?.orders.find((x) => x.id === r[2]);
    if (!o || !safeEq(url.searchParams.get('k') || '', o.token)) throw fail(404, 'no_order');
    return send(res, 200, { order: orderView(ev, o), event: publicEvent(ev) });
  }

  // guest pays (Paystack or demo payment)
  if ((r = m(/^\/orders\/([a-z0-9-]+)\/([A-Z0-9]+)\/pay$/)) && method === 'POST') {
    if (limited(ip, 'pay', 30, 600e3)) throw fail(429, 'slow_down');
    const k = url.searchParams.get('k') || '';
    const ev = await getEvent(r[1]);
    const o = ev?.orders.find((x) => x.id === r[2]);
    if (!o || !safeEq(k, o.token)) throw fail(404, 'no_order');
    if (!ev.payModes.online) throw fail(400, 'online_off');
    const left = o.amount - paidOf(o);
    if (left <= 0) return send(res, 200, { paid: true });
    // pay everything left, the next instalment, or (when asked) any amount from ₦500 up
    const b = await json(req);
    const asked = b.amount == null ? null : Math.round(Number(b.amount));
    if (asked != null && !(asked >= Math.min(500, left) && asked <= left)) throw fail(400, 'amount');
    if (asked != null && asked < left && !instalOf(ev).on) throw fail(400, 'no_instalments'); // part payments are the organiser's choice
    const due = asked ?? (b.full ? left : planView(o)?.next?.amount ?? left);
    if (!PSK) {
      // demo payment: no real money moves; only possible when no Paystack key is configured
      const out = await mutate(ev.slug, (e) => { const x = e.orders.find((y) => y.id === o.id); addPayment(x, { ref: 'test-' + rid(10), amount: Math.min(due, x.amount - paidOf(x)), method: 'test' }); return orderView(e, x); });
      return send(res, 200, { paid: out.status === 'paid', test: true, order: out });
    }
    const ref = `aso-${o.id}-${rid(6)}`.toLowerCase();
    const email = process.env.RECEIPT_EMAIL ? process.env.RECEIPT_EMAIL.replace('@', `+${ref}@`) : `guest+${ref}@example.com`;
    const data = await paystack('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        email, amount: due * 100, currency: 'NGN', reference: ref,
        callback_url: `${siteOrigin(req)}/o/${ev.slug}/${o.id}?k=${o.token}`,
        metadata: { slug: ev.slug, order: o.id, custom_fields: [{ display_name: 'Guest', variable_name: 'guest', value: o.name }, { display_name: 'Event', variable_name: 'event', value: ev.title }] },
      }),
    });
    await mutate(ev.slug, (e) => { const x = e.orders.find((y) => y.id === o.id); (x.pending ||= []).push({ ref, amount: due, at: now() }); });
    return send(res, 200, { url: data.authorization_url, access_code: data.access_code, ref });
  }
  if (p === '/pay/verify' && method === 'GET') {
    if (limited(ip, 'verify', 60, 600e3)) throw fail(429, 'slow_down');
    const out = await settle('', url.searchParams.get('ref') || '');
    return send(res, 200, out || { ok: false });
  }
  if (p === '/pay/webhook' && method === 'POST') {
    const raw = await readBody(req, 256 * 1024);
    const sig = String(req.headers['x-paystack-signature'] || '');
    if (!PSK || !safeEq(crypto.createHmac('sha512', PSK).update(raw).digest('hex'), sig)) throw fail(401, 'signature');
    const evt = JSON.parse(raw);
    if (evt.event === 'charge.success') await settle('', evt.data?.reference).catch(() => null);
    return send(res, 200, { ok: true });
  }

  // guest says "I've transferred"
  if ((r = m(/^\/orders\/([a-z0-9-]+)\/([A-Z0-9]+)\/claim$/)) && method === 'POST') {
    if (limited(ip, 'claim', 12, 600e3)) throw fail(429, 'slow_down');
    const k = url.searchParams.get('k') || '';
    const b = await json(req, 1.6 * 1024 * 1024);
    const out = await mutate(r[1], async (ev) => {
      const o = ev.orders.find((x) => x.id === r[2]);
      if (!o || !safeEq(k, o.token)) throw fail(404, 'no_order');
      if (!ev.payModes.transfer) throw fail(400, 'transfer_off');
      if (o.claims.filter((c) => c.state === 'pending').length >= 3) throw fail(409, 'too_many_claims');
      const amount = int(b.amount, 1, 50_000_000) ?? o.amount - paidOf(o);
      const c = { id: rid(6), amount, note: str(b.note, 120), proof: null, state: 'pending', at: now() };
      const img = decodeImage(b.proof, 1.2 * 1024 * 1024);
      if (img) { c.proof = `${ev.slug}-${o.id}-${c.id}.${img.ext}`; await fs.writeFile(path.join(DATA, 'proofs', c.proof), img.buf); }
      o.claims.push(c);
      return orderView(ev, o);
    });
    return send(res, 200, { order: out });
  }

  // ----- organiser -----
  if ((r = m(/^\/admin\/([a-z0-9-]+)$/)) && method === 'GET') {
    if (limited(ip, 'admin-auth', 60, 600e3) && !req.headers['x-admin-key']) throw fail(429, 'slow_down');
    const ev = await adminEvent(req, r[1]);
    return send(res, 200, { event: { ...publicEvent(ev), bank: ev.bank, payModes: ev.payModes, closedFlag: !!ev.closed }, orders: ev.orders.map((o) => orderView(ev, o, true)) });
  }
  if ((r = m(/^\/admin\/([a-z0-9-]+)\/proof\/([a-z0-9A-Z.-]+)$/)) && method === 'GET') {
    const ev = await adminEvent(req, r[1], url.searchParams.get('key'));
    if (!r[2].startsWith(ev.slug + '-')) throw fail(404, 'no_proof');
    const data = await fs.readFile(path.join(DATA, 'proofs', path.basename(r[2]))).catch(() => null);
    if (!data) throw fail(404, 'no_proof');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(r[2])] || 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    return res.end(data);
  }
  if ((r = m(/^\/admin\/([a-z0-9-]+)\/orders\/([A-Z0-9]+)$/)) && method === 'POST') {
    await adminEvent(req, r[1]);
    const b = await json(req);
    const out = await mutate(r[1], (ev) => {
      const i = ev.orders.findIndex((x) => x.id === r[2]);
      if (i < 0) throw fail(404, 'no_order');
      const o = ev.orders[i];
      const c = o.claims.find((x) => x.id === b.claim);
      switch (b.action) {
        case 'confirm': if (!c || c.state !== 'pending') throw fail(409, 'claim'); c.state = 'accepted'; addPayment(o, { ref: 'claim-' + c.id, amount: int(b.amount, 1, 50_000_000) ?? c.amount, method: 'transfer' }); break;
        case 'reject': if (!c || c.state !== 'pending') throw fail(409, 'claim'); c.state = 'rejected'; break;
        case 'cash': { const a = int(b.amount, 1, 50_000_000); if (!a) throw fail(400, 'amount'); addPayment(o, { ref: 'cash-' + rid(8), amount: a, method: b.method === 'transfer' ? 'transfer' : 'cash' }); break; }
        case 'collect': if (o.collectedAt) throw fail(409, 'already_collected'); if (statusOf(o) !== 'paid' && !b.force) throw fail(409, 'not_paid'); o.collectedAt = now(); break;
        case 'uncollect': o.collectedAt = null; break;
        case 'delete': ev.orders.splice(i, 1); return { deleted: true };
        default: throw fail(400, 'action');
      }
      return { order: orderView(ev, o, true) };
    });
    return send(res, 200, out);
  }
  if ((r = m(/^\/admin\/([a-z0-9-]+)\/pickup$/)) && method === 'POST') {
    const ev = await adminEvent(req, r[1]);
    const b = await json(req);
    const code = str(b.code, 80).toUpperCase().replace(/^ASOPAY:[A-Z0-9-]+:/, '').replace(/[^A-Z0-9]/g, '');
    const o = ev.orders.find((x) => x.code === code);
    if (!o) throw fail(404, 'no_code');
    return send(res, 200, { order: orderView(ev, o, true) });
  }
  if ((r = m(/^\/admin\/([a-z0-9-]+)$/)) && method === 'PATCH') {
    await adminEvent(req, r[1]);
    const b = await json(req, 2.5 * 1024 * 1024);
    await mutate(r[1], async (ev) => {
      if ('title' in b) { const t = str(b.title, 70); if (t.length >= 3) ev.title = t; }
      for (const f of ['hosts', 'venue', 'pickup']) if (f in b) ev[f] = str(b[f], f === 'pickup' ? 120 : 90);
      for (const f of ['date', 'deadline']) if (f in b) ev[f] = str(b[f], 10);
      if ('closed' in b) ev.closed = !!b.closed;
      if (b.colors) ev.colors = { a: color(b.colors.a, ev.colors.a), b: color(b.colors.b, ev.colors.b) };
      if (b.packages) ev.packages = cleanPackages(b.packages);
      if (b.bank) ev.bank = { bank: str(b.bank.bank, 40), number: str(b.bank.number, 12).replace(/\D/g, ''), name: str(b.bank.name, 60) };
      if (b.payModes) ev.payModes = { online: b.payModes.online !== false, transfer: !!b.payModes.transfer };
      if (b.delivery) ev.delivery = cleanDelivery(b.delivery, ev.delivery);
      if (b.instal) ev.instal = { on: !!b.instal.on, max: int(b.instal.max, 2, 4) || 3 };
      if (b.organiser) ev.organiser = { name: str(b.organiser.name, 40), phone: phone(b.organiser.phone) };
      const img = decodeImage(b.image, 1.6 * 1024 * 1024);
      if (img) { await fs.writeFile(path.join(DATA, 'images', `${ev.slug}.${img.ext}`), img.buf); ev.image = { ext: img.ext, v: rid(4) }; }
    });
    return send(res, 200, { ok: true });
  }
  if (p === '/demo/reset' && method === 'POST') {
    if (limited(ip, 'reset', 6, 600e3)) throw fail(429, 'slow_down');
    cache.delete(DEMO_SLUG);
    await seedDemo();
    return send(res, 200, { ok: true });
  }
  throw fail(404, 'not_found');
}

export async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    const code = e.code && Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) console.error(e);
    if (!res.headersSent) send(res, code, { error: code === 500 ? 'server' : e.message });
  }
}

// Vercel imports this file and calls the default export; everywhere else, run a normal server.
if (!process.env.VERCEL) http.createServer(handler).listen(PORT, HOST, () => console.log(`AsoPay on http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}${PSK ? ' (Paystack ' + (PSK.startsWith('sk_test_') ? 'test' : 'LIVE') + ')' : ' (demo payments)'}`));
export default handler;
